/**
 * 합산/자동 채점 패널 (v1.5 Phase 3a — 설계서 §4 채점 위젯 확장, A-3·A-4)
 * - composite: 세부항목 입력표(항목별 0.5 간격 취득점) + 읽기전용 합계. 총점은 서버 파생값.
 * - auto: 기관 지표 수동 바인딩 + [lower, upper) 구간표 편집 + [계산] 스냅샷 + override(사유 필수).
 *   지표 미입력 = '입력값 없음'(0점/만점 아님). stale 이면 재계산 안내.
 *   직접 입력한 점수가 있으면 계산이 그 점수를 바꾸기 전에 확인받고, 그대로 확정하는 단추를 함께 둔다(R2-14).
 * - 데이터 로드/저장 자체 수행. 채점 변경은 question.rowVersion 을 올리므로 완료 시
 *   onQuestionChanged() 로 부모가 서버본을 재동기화한다.
 * - 모든 변경은 화면이 본 rowVersion 을 보낸다(CS-05). 409 의 서버본이 보던 문항, 보던 채점과 같으면(지적, 답변
 *   저장으로 버전만 오른 경우) 새 버전으로 한 번 더 보내고, 다르면 서버본으로 바꾸고 다시 확인하게 한다.
 * - 화면의 본문(question)과 이 패널은 따로 읽는다. 서로 다른 문항 내용이면 맞을 때까지 입력을 막고, 문항 화면이 더 새 채점을
 *   받았으면 다시 불러온다. 그때도 적던 것은 지우지 않는다(G2-4, G2-6, G2-8).
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ConflictError, type QuestionFull } from '../api';
import { fetchOrg, type OrgMetric } from '../api-phase1';
import {
  computeAutoScore,
  createCriterion,
  deleteCriterion,
  fetchScoring,
  overrideScore,
  patchCriterion,
  putAutoRule,
  type AutoBand,
  type Criterion,
  type ScoringInfo,
  type SeenMetric,
} from '../api-phase3';
import { errorMessage, fmtNum, withParen } from '../util';

interface Props {
  /** 화면에 본문이 보이는 문항 */
  question: Pick<QuestionFull, 'id' | 'scoringMode' | 'questionHash' | 'scoringHash' | 'rowVersion'>;
  canEdit: boolean;
  /** 채점 변경으로 question(score·rowVersion)이 바뀐 뒤 호출 — 부모 serverRef 재동기화.
   *  최신 rowVersion 을 동기 전달해 대기 중 자동저장의 거짓 409 창을 줄인다. mine: 이 패널에서 저장한 변경인가 */
  onQuestionChanged: (info: ScoringInfo, mine: boolean) => void;
}

export interface ScoringPanelHandle {
  /**
   * 지금 화면에 보이는 채점의 확인값. 가던 내 저장이 있으면 끝나길 기다려 그 값까지 넣는다.
   * rowVersion: 그 저장까지 반영한 문항의 판. problem: 저장하지 못한 점수가 있거나 아직 다 불러오지 못해, 보이는 점수가 저장된
   * 점수라고 할 수 없는 까닭
   */
  shown: () => Promise<{ scoringHash?: string; rowVersion?: number; problem?: string }>;
}

/** 적고 있거나 저장하지 못한 항목 점수 */
interface ScoreDraft {
  text: string;
  /** 적기 시작할 때 본 항목(itemKey). 그사이 다른 사람이 바꿨으면 저장하지 않는다 */
  base: string;
  /** 저장하지 못한 까닭 */
  error?: string;
}

/** 변경 요청의 결과. conflict: 다른 사람이 먼저 바꿔 최신 내용을 불러왔다 */
type RunResult = 'ok' | 'conflict' | 'failed';

const OVERTAKEN = '다른 사용자가 먼저 채점이나 지표를 바꿔 최신 내용을 불러왔습니다. 확인한 뒤 다시 입력하세요.';
const QUESTION_MOVED = '그 사이 문항 내용이나 배점이 바뀌어 최신 내용을 불러왔습니다. 바뀐 문항을 확인한 뒤 다시 입력하세요.';

const itemKey = (c: Criterion): string => JSON.stringify([c.label, c.maxScore, c.score]);
const ruleKey = (s: ScoringInfo): string => JSON.stringify([s.autoRule?.sourceMetricKey ?? null, s.autoRule?.bands ?? []]);

/** 구간 편집용 문자열 초안 */
interface BandDraft {
  lower: string; // '' = −∞ (첫 구간)
  upper: string; // '' = +∞ (마지막 구간)
  score: string;
}

/** 버전을 뺀 채점 내용과 문항 내용(questionHash)이 같은가 (409 의 원인이 채점 밖의 저장인지 가린다) */
function sameScoring(a: ScoringInfo, b: ScoringInfo): boolean {
  return JSON.stringify({ ...a, rowVersion: 0 }) === JSON.stringify({ ...b, rowVersion: 0 });
}

function bandsToDrafts(bands: AutoBand[]): BandDraft[] {
  if (bands.length === 0) return [{ lower: '', upper: '', score: '' }];
  return bands.map((b) => ({
    lower: b.lower == null ? '' : String(b.lower),
    upper: b.upper == null ? '' : String(b.upper),
    score: String(b.score),
  }));
}

const ScoringPanel = forwardRef<ScoringPanelHandle, Props>(function ScoringPanel(
  { question, canEdit, onQuestionChanged }: Props,
  ref,
) {
  const questionId = question.id;
  const [info, setInfo] = useState<ScoringInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // composite 초안
  const [addLabel, setAddLabel] = useState('');
  const [addMax, setAddMax] = useState('');
  const [scoreDrafts, setScoreDrafts] = useState<Record<number, ScoreDraft>>({});
  const scoreDraftsRef = useRef(scoreDrafts);
  const editScoreDraft = useCallback((id: number, draft: ScoreDraft | null) => {
    const next = { ...scoreDraftsRef.current };
    if (draft) next[id] = draft;
    else delete next[id];
    scoreDraftsRef.current = next;
    setScoreDrafts(next);
  }, []);

  // auto 초안
  const [metrics, setMetrics] = useState<OrgMetric[] | null>(null);
  const [metricKey, setMetricKey] = useState('');
  const [bandDrafts, setBandDrafts] = useState<BandDraft[]>([]);
  const [ruleDirty, setRuleDirtyState] = useState(false);
  const ruleDirtyRef = useRef(false);
  const setRuleDirty = useCallback((dirty: boolean) => {
    ruleDirtyRef.current = dirty;
    setRuleDirtyState(dirty);
  }, []);
  /** 구간표 초안이 바탕으로 삼은 서버 구간표(ruleKey) */
  const ruleBaseRef = useRef('');
  const [ovOpen, setOvOpen] = useState(false);
  const [ovScore, setOvScore] = useState('');
  const [ovReason, setOvReason] = useState('');

  const editable = canEdit;
  const infoRef = useRef<ScoringInfo | null>(null);

  const loadRule = useCallback(
    (s: ScoringInfo) => {
      ruleBaseRef.current = ruleKey(s);
      setMetricKey(s.autoRule?.sourceMetricKey ?? '');
      setBandDrafts(bandsToDrafts(s.autoRule?.bands ?? []));
      setRuleDirty(false);
    },
    [setRuleDirty],
  );

  /**
   * 서버본을 보인다. 저장하지 않은 입력은 그대로 둔다: 고치던 구간표와, 다른 항목에 적었거나 저장하지 못한 점수.
   * 문항 내용이 바뀌었으면 적던 점수는 옛 문항의 점수라 지운다. rejected: 내 변경이 거절됐다(바뀐 구간표를 보여 준다)
   */
  const applyInfo = useCallback(
    (s: ScoringInfo, rejected = false) => {
      const sameQuestion = infoRef.current?.questionHash === s.questionHash;
      infoRef.current = s;
      setInfo(s);
      for (const id of Object.keys(scoreDraftsRef.current).map(Number)) {
        if (!sameQuestion || !s.criteria.some((c) => c.id === id)) editScoreDraft(id, null);
      }
      if (!ruleDirtyRef.current || (rejected && ruleKey(s) !== ruleBaseRef.current)) loadRule(s);
    },
    [editScoreDraft, loadRule],
  );

  useEffect(() => {
    let alive = true;
    setInfo(null);
    setError(null);
    setOvOpen(false);
    fetchScoring(questionId)
      .then((s) => {
        if (alive) applyInfo(s);
      })
      .catch((e) => {
        if (alive) setError(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, [questionId, applyInfo]);

  useEffect(() => {
    if (!editable || info?.mode !== 'auto' || metrics != null) return;
    // 이 문항이 속한 연도의 지표 (자동배점은 문항 주기의 지표로 계산한다: cycle-scope-5)
    fetchOrg({ question: questionId })
      .then((r) => setMetrics(r.metrics))
      .catch(() => setMetrics([]));
  }, [editable, info?.mode, metrics]);

  /** 문항 화면에 알린 버전: 같은 것을 두 번 알리지 않는다 */
  const toldRef = useRef(0);
  const tellQuestion = useCallback(
    (s: ScoringInfo, mine: boolean) => {
      toldRef.current = s.rowVersion;
      onQuestionChanged(s, mine);
    },
    [onQuestionChanged],
  );

  // 화면의 본문과 이 패널 가운데 옛것을 다시 읽는다
  useEffect(() => {
    if (!info || busy) return;
    if (info.questionHash === question.questionHash && info.scoringHash === question.scoringHash) return;
    if (info.rowVersion >= question.rowVersion) {
      if (toldRef.current === info.rowVersion) return;
      if (info.questionHash !== question.questionHash) setError(QUESTION_MOVED); // 새 본문이 보인 뒤에 나온다
      tellQuestion(info, false);
      return;
    }
    let alive = true;
    fetchScoring(questionId)
      .then((s) => {
        if (!alive || s.rowVersion < info.rowVersion) return;
        applyInfo(s);
        if (s.questionHash !== info.questionHash) setError(QUESTION_MOVED);
        else if (s.scoringHash !== info.scoringHash) setError('다른 사용자가 바꾼 채점을 불러왔습니다. 점수를 확인하세요.');
      })
      .catch((e) => {
        if (alive) setError(`바뀐 채점을 불러오지 못했습니다. 새로고침해 주세요. ${errorMessage(e)}`);
      });
    return () => {
      alive = false;
    };
  }, [info, busy, questionId, question.questionHash, question.scoringHash, question.rowVersion, applyInfo, tellQuestion]);

  /** 본문과 이 패널이 서로 다른 문항 내용이다: 맞을 때까지 입력을 받지 않는다 */
  const locked = info != null && info.questionHash !== question.questionHash;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const workRef = useRef<Promise<RunResult> | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      shown: async () => {
        const seen = infoRef.current?.scoringHash;
        const result = await workRef.current;
        if (!infoRef.current || lockedRef.current) {
          return { scoringHash: seen, problem: '문항과 채점 정보를 다 불러온 뒤 누르세요.' };
        }
        if ((result ?? 'ok') !== 'ok' || Object.keys(scoreDraftsRef.current).length > 0) {
          return { scoringHash: seen, problem: '저장하지 못한 점수가 있습니다. 점수를 확인한 뒤 다시 누르세요.' };
        }
        return { scoringHash: result ? infoRef.current.scoringHash : seen, rowVersion: infoRef.current.rowVersion };
      },
    }),
    [],
  );

  /** 채점 변경 실행. op 는 받은 rowVersion(화면이 본 버전)으로 요청을 만든다. fail 은 저장하지 못한 까닭을 보이는 함수 */
  const send = useCallback(
    async (op: (rowVersion: number) => Promise<ScoringInfo>, fail: (why: string) => void): Promise<RunResult> => {
      const seen = infoRef.current;
      if (!seen) return 'failed';
      setBusy(true);
      setError(null);
      const attempt = async (rowVersion: number, retry: boolean): Promise<ScoringInfo | null> => {
        try {
          return await op(rowVersion);
        } catch (e) {
          const server = e instanceof ConflictError ? (e.server as ScoringInfo | null) : null;
          if (!server || typeof server.rowVersion !== 'number') throw e;
          // 보던 문항, 보던 채점 그대로이고 버전만 올랐다(지적, 답변 저장 등): 같은 변경을 새 버전으로 한 번 더
          if (retry && sameScoring(seen, server)) return attempt(server.rowVersion, false);
          applyInfo(server, true);
          tellQuestion(server, false);
          setError(server.questionHash === seen.questionHash ? OVERTAKEN : QUESTION_MOVED);
          return null;
        }
      };
      try {
        const s = await attempt(seen.rowVersion, true);
        if (!s) return 'conflict';
        applyInfo(s);
        tellQuestion(s, true);
        return 'ok';
      } catch (e) {
        fail(errorMessage(e));
        return 'failed';
      } finally {
        setBusy(false);
      }
    },
    [applyInfo, tellQuestion],
  );
  const run = useCallback(
    (op: (rowVersion: number) => Promise<ScoringInfo>, fail: (why: string) => void = setError): Promise<RunResult> => {
      const work = send(op, fail).finally(() => {
        if (workRef.current === work) workRef.current = null;
      });
      workRef.current = work;
      return work;
    },
    [send],
  );

  /** 항목 점수 저장. 저장한 항목의 입력만 지우고, 실패하면 적은 점수와 까닭을 그 항목에 남긴다 */
  const saveItem = (c: Criterion) => {
    const draft = scoreDraftsRef.current[c.id];
    if (!draft || busy || locked) return;
    const raw = draft.text.trim();
    const next = raw === '' ? null : Number(raw);
    if (next !== null && !Number.isFinite(next)) return;
    if (next === c.score) return editScoreDraft(c.id, null);
    if (draft.base !== itemKey(c)) {
      // 적는 사이 다른 사람이 이 항목을 바꿔 그 값으로 다시 불러왔다
      editScoreDraft(c.id, null);
      setError(OVERTAKEN);
      return;
    }
    void run(
      (rowVersion) => patchCriterion(c.id, { score: next, rowVersion }),
      (why) => editScoreDraft(c.id, { ...draft, error: why }),
    ).then((result) => {
      if (result !== 'failed') editScoreDraft(c.id, null);
    });
  };

  if (error && !info) return <div className="error-inline">{error}</div>;
  // 채점 방식이 다르면 문항 화면이 다시 읽어 이 패널을 새로 연다
  if (!info || info.mode !== (question.scoringMode ?? 'simple')) return <p className="dim">채점 정보 불러오는 중…</p>;

  const off = busy || locked;
  const messages = (
    <>
      {locked && <div className="notice-inline">문항 내용이 바뀌어 다시 불러오는 중입니다. 불러온 뒤 입력할 수 있습니다.</div>}
      {error && !(locked && error === QUESTION_MOVED) && <div className="error-inline">{error}</div>}
    </>
  );

  // ── 합산(composite) ────────────────────────────────────────────────────────
  if (info.mode === 'composite') {
    const maxMismatch =
      info.maxScore != null && Math.abs(info.criteriaTotal.maxScore - info.maxScore) > 1e-9;
    return (
      <div className="scoring-panel">
        {messages}
        {info.criteria.length === 0 ? (
          <p className="dim">세부 평가항목이 없습니다.{editable && ' 아래에서 항목을 추가하세요.'}</p>
        ) : (
          <table className="simple-table criteria-table">
            <thead>
              <tr>
                <th>세부 평가항목</th>
                <th className="col-right">점수</th>
                <th className="col-right">배점</th>
                {editable && <th className="col-center" aria-label="동작" />}
              </tr>
            </thead>
            <tbody>
              {info.criteria.map((c) => (
                <tr key={c.id} className={c.parentId != null ? 'criteria-child' : undefined}>
                  <td>{c.label}</td>
                  <td className="col-right">
                    {editable ? (
                      <input
                        className="score-input criteria-score"
                        type="number"
                        inputMode="decimal"
                        step={0.5}
                        min={0}
                        max={c.maxScore}
                        value={scoreDrafts[c.id]?.text ?? (c.score == null ? '' : String(c.score))}
                        placeholder="미채점"
                        readOnly={off} // disabled 로 잠그면 Tab 으로 옮겨 온 칸이 초점을 잃어 다음 숫자가 들어가지 않는다
                        onChange={(e) =>
                          editScoreDraft(c.id, { text: e.target.value, base: scoreDrafts[c.id]?.base ?? itemKey(c) })
                        }
                        onBlur={() => saveItem(c)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                        aria-label={`${c.label} 점수`}
                      />
                    ) : (
                      <span className="mono">{c.score == null ? '미채점' : fmtNum(c.score)}</span>
                    )}
                  </td>
                  <td className="col-right mono">{fmtNum(c.maxScore)}</td>
                  {editable && (
                    <td className="col-center">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={off}
                        onClick={() => {
                          if (window.confirm(`항목 '${c.label}'을(를) 삭제할까요? (기록은 보존됩니다)`))
                            void run((rowVersion) => deleteCriterion(c.id, rowVersion));
                        }}
                      >
                        삭제
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="criteria-total">
                <td>합계(자동 계산)</td>
                <td className="col-right mono">
                  {info.criteriaTotal.score == null ? '미채점' : fmtNum(info.criteriaTotal.score)}
                </td>
                <td className="col-right mono">{fmtNum(info.criteriaTotal.maxScore)}</td>
                {editable && <td />}
              </tr>
            </tfoot>
          </table>
        )}
        {info.criteria.map(
          (c) =>
            scoreDrafts[c.id]?.error && (
              <div key={c.id} className="error-inline">
                「{c.label}」 점수를 저장하지 못했습니다: {scoreDrafts[c.id]!.error} 점수 칸에서 Enter를 누르면 다시 저장합니다.
              </div>
            ),
        )}
        {maxMismatch && (
          <div className="notice-inline scoring-warn">
            세부항목 배점의 합({fmtNum(info.criteriaTotal.maxScore)})이 문항 배점(
            {fmtNum(info.maxScore)})과 다릅니다. 항목 구성을 확인하세요.
          </div>
        )}
        {editable && (
          <div className="criteria-add">
            <input
              className="attach-input"
              value={addLabel}
              disabled={off}
              onChange={(e) => setAddLabel(e.target.value)}
              placeholder="항목명(예: 절차 문서화)"
              aria-label="항목명"
            />
            <input
              className="attach-input criteria-max-input"
              type="number"
              inputMode="decimal"
              step={0.5}
              min={0.5}
              value={addMax}
              disabled={off}
              onChange={(e) => setAddMax(e.target.value)}
              placeholder="배점"
              aria-label="항목 배점"
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={off || addLabel.trim() === '' || !(Number(addMax) > 0)}
              onClick={() => {
                // 성공 시에만 입력 초기화 — 실패(0.5 간격 위반 등) 시 재입력 보호
                void run((rowVersion) =>
                  createCriterion(questionId, { label: addLabel.trim(), maxScore: Number(addMax), rowVersion }),
                ).then((result) => {
                  if (result === 'ok') {
                    setAddLabel('');
                    setAddMax('');
                  }
                });
              }}
            >
              + 항목 추가
            </button>
          </div>
        )}
      </div>
    );
  }

  // ── 자동배점(auto) ─────────────────────────────────────────────────────────
  const rule = info.autoRule;
  const bindableMetrics = (metrics ?? []).filter((m) => m.valueType !== 'text');
  const noValue = rule?.metric == null || rule.metric.value == null;
  // 확인 필요 목록에 올라 있는 문항(서버 domain/completion.ts autoPendingSql 과 같은 조건)
  const pending = rule?.state ? rule.state.stale : rule?.sourceMetricKey != null && info.score != null;
  // 화면에 보이는 지표로만 계산한다: 그 사이 지표가 바뀌었으면 409 로 새 지표를 먼저 보여 준다
  const seenMetric: SeenMetric = {
    expectedMetricId: rule?.metric?.id ?? null,
    expectedMetricVersion: rule?.metric?.rowVersion ?? null,
    expectedMetricUnit: rule?.metric?.unit ?? null,
    expectedMetricValue: rule?.metric?.value ?? null,
  };
  return (
    <div className="scoring-panel">
      {messages}

      <div className="auto-status">
        점수:{' '}
        <strong className="mono">
          {info.score == null ? (noValue && rule?.state ? '지표 미입력' : '미계산') : fmtNum(info.score)}
        </strong>{' '}
        / {fmtNum(info.maxScore)}
        {info.scoreOverridden && (
          <span className="badge badge-findings" title="자동 계산값을 직접 고쳤습니다. 사유는 변경 이력에 남습니다.">
            직접 수정함
          </span>
        )}
        {rule?.state?.stale && (
          <span
            className="badge badge-recheck"
            title={
              info.scoreOverridden
                ? '지표나 구간표가 바뀌었습니다. 입력한 점수로 확정하거나 다시 계산해 확정하세요.'
                : '지표나 구간표가 바뀌었습니다. 다시 계산해 확정하세요.'
            }
          >
            재계산 필요
          </span>
        )}
      </div>
      {info.overrideReason != null && <p className="dim auto-metric-line">직접 입력 사유: {info.overrideReason}</p>}
      {rule?.metric ? (
        <p className="dim auto-metric-line">
          지표: {rule.metric.label} ={' '}
          {rule.metric.value == null ? '미입력' : `${rule.metric.value}${rule.metric.unit ?? ''}`}
          {rule.state?.computedAt && `, 마지막 계산 ${rule.state.computedAt.slice(0, 10)}`}
        </p>
      ) : (
        <p className="dim auto-metric-line">
          아직 기관 지표를 연결하지 않았습니다.{editable && ' 아래에서 지표를 고르고 구간표를 저장하세요.'}
        </p>
      )}

      {editable && (
        <div className="auto-editor">
          <label className="field auto-metric-field">
            <span className="field-label">기관 지표(기관 정보 메뉴에서 관리)</span>
            <select
              value={metricKey}
              disabled={off}
              onChange={(e) => {
                setMetricKey(e.target.value);
                setRuleDirty(true);
              }}
            >
              <option value="">(선택 안 함)</option>
              {bindableMetrics.map((m) => (
                <option key={m.metricKey} value={m.metricKey}>
                  {withParen(m.label, m.metricKey)}{m.value != null ? ` = ${m.value}${m.unit ?? ''}` : ', 미입력'}
                </option>
              ))}
            </select>
          </label>

          <table className="simple-table bands-table">
            <thead>
              <tr>
                <th>하한(이상)</th>
                <th>상한(미만)</th>
                <th className="col-right">점수</th>
                <th className="col-center" aria-label="동작" />
              </tr>
            </thead>
            <tbody>
              {bandDrafts.map((b, i) => (
                <tr key={i}>
                  <td>
                    <input
                      className="attach-input band-input"
                      value={b.lower}
                      placeholder={i === 0 ? '−∞' : ''}
                      disabled={off || i === 0}
                      onChange={(e) => {
                        setBandDrafts((d) => {
                          const next = d.map((x, j) => (j === i ? { ...x, lower: e.target.value } : x));
                          // 연속성 유지 — 이전 구간 상한을 자동 동기화
                          if (i > 0) next[i - 1] = { ...next[i - 1]!, upper: e.target.value };
                          return next;
                        });
                        setRuleDirty(true);
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="attach-input band-input"
                      value={b.upper}
                      placeholder={i === bandDrafts.length - 1 ? '+∞' : ''}
                      disabled={off || i === bandDrafts.length - 1}
                      onChange={(e) => {
                        setBandDrafts((d) => {
                          const next = d.map((x, j) => (j === i ? { ...x, upper: e.target.value } : x));
                          // 연속성 유지 — 다음 구간 하한을 자동 동기화
                          if (i + 1 < next.length) next[i + 1] = { ...next[i + 1]!, lower: e.target.value };
                          return next;
                        });
                        setRuleDirty(true);
                      }}
                    />
                  </td>
                  <td className="col-right">
                    <input
                      className="attach-input band-input band-score"
                      value={b.score}
                      disabled={off}
                      onChange={(e) => {
                        setBandDrafts((d) => d.map((x, j) => (j === i ? { ...x, score: e.target.value } : x)));
                        setRuleDirty(true);
                      }}
                    />
                  </td>
                  <td className="col-center">
                    {bandDrafts.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={off}
                        onClick={() => {
                          setBandDrafts((d) => {
                            const removed = d[i]!;
                            const next = d.filter((_, j) => j !== i);
                            // 이웃 경계 잇기 — 중간 행 삭제로 구멍이 생기지 않게
                            if (i < next.length) next[i] = { ...next[i]!, lower: removed.lower };
                            if (next.length > 0) {
                              next[0] = { ...next[0]!, lower: '' };
                              next[next.length - 1] = { ...next[next.length - 1]!, upper: '' };
                            }
                            return next;
                          });
                          setRuleDirty(true);
                        }}
                      >
                        삭제
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="attach-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={off}
              onClick={() => {
                setBandDrafts((d) => {
                  const last = d[d.length - 1]!;
                  const mid = last.lower === '' ? '' : last.lower;
                  return [...d.slice(0, -1), { ...last, upper: mid }, { lower: mid, upper: '', score: '' }];
                });
                setRuleDirty(true);
              }}
            >
              + 구간 추가
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={off || !ruleDirty}
              onClick={() => {
                if (ruleKey(info) !== ruleBaseRef.current) {
                  // 고치는 사이 다른 사람이 구간표를 바꿨다: 보지 못한 구간표를 덮지 않고 보여 준다
                  loadRule(info);
                  setError(OVERTAKEN);
                  return;
                }
                // 빈 점수 칸은 Number('')===0 으로 조용히 0점이 되므로 명시 차단
                if (bandDrafts.some((b) => b.score.trim() === '')) {
                  setError('모든 구간의 점수를 입력하세요.');
                  return;
                }
                const bands: AutoBand[] = bandDrafts.map((b) => ({
                  lower: b.lower.trim() === '' ? null : Number(b.lower),
                  upper: b.upper.trim() === '' ? null : Number(b.upper),
                  score: Number(b.score),
                }));
                if (bands.some((b) => !Number.isFinite(b.score) || (b.lower !== null && !Number.isFinite(b.lower)) || (b.upper !== null && !Number.isFinite(b.upper)))) {
                  setError('구간표의 값은 숫자여야 합니다.');
                  return;
                }
                void run((rowVersion) =>
                  putAutoRule(questionId, { sourceMetricKey: metricKey === '' ? null : metricKey, bands, rowVersion }).then((s) => {
                    setRuleDirty(false); // 저장된 구간표를 다시 보인다
                    return s;
                  }),
                );
              }}
            >
              규칙 저장
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={off || rule?.sourceMetricKey == null || ruleDirty}
              title={ruleDirty ? '먼저 규칙을 저장하세요' : '지금 지표값으로 점수를 계산해 확정합니다'}
              onClick={() => {
                if (
                  info.scoreOverridden &&
                  !window.confirm(
                    `직접 입력한 점수 ${fmtNum(info.score)}점을 ${
                      noValue ? '지우고 미채점으로 되돌립니다(지표 미입력).' : '지금 지표로 계산한 점수로 바꿉니다.'
                    }\n직접 입력한 점수와 사유는 변경 이력에만 남습니다. 계속할까요?`,
                  )
                )
                  return;
                void run((rowVersion) =>
                  computeAutoScore(questionId, {
                    rowVersion,
                    ...seenMetric,
                    override: info.scoreOverridden ? 'replace' : undefined,
                  }),
                );
              }}
            >
              {rule?.state?.stale ? '다시 계산해 확정' : '계산'}
            </button>
            {info.scoreOverridden && pending && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={off || ruleDirty}
                title={ruleDirty ? '먼저 규칙을 저장하세요' : '직접 입력한 점수를 그대로 두고, 지금 지표를 확인한 것으로 기록합니다'}
                onClick={() =>
                  void run((rowVersion) => computeAutoScore(questionId, { rowVersion, ...seenMetric, override: 'keep' }))
                }
              >
                입력한 점수로 확정
              </button>
            )}
            {!ovOpen ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={off}
                onClick={() => {
                  setOvScore(info.score == null ? '' : String(info.score));
                  setOvReason('');
                  setOvOpen(true);
                }}
              >
                점수 직접 입력…
              </button>
            ) : (
              <div className="attach-link-form">
                <input
                  className="attach-input band-input"
                  type="number"
                  step={0.5}
                  min={0}
                  value={ovScore}
                  disabled={off}
                  onChange={(e) => setOvScore(e.target.value)}
                  placeholder="점수"
                  aria-label="직접 입력할 점수"
                />
                <input
                  className="attach-input"
                  value={ovReason}
                  disabled={off}
                  onChange={(e) => setOvReason(e.target.value)}
                  placeholder="사유(필수, 변경 이력에 남습니다)"
                  aria-label="점수를 직접 입력하는 사유"
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={off || ovReason.trim() === '' || ovScore.trim() === ''}
                  onClick={() => {
                    // 성공 시에만 폼 닫기 — 400(0.5 간격·배점 초과) 시 입력 보존
                    void run((rowVersion) =>
                      overrideScore(questionId, { score: Number(ovScore), reason: ovReason.trim(), rowVersion }),
                    ).then((result) => {
                      if (result === 'ok') setOvOpen(false);
                    });
                  }}
                >
                  확정
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOvOpen(false)}>
                  취소
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {!editable && rule && rule.bands.length > 0 && (
        <table className="simple-table bands-table">
          <thead>
            <tr>
              <th>구간</th>
              <th className="col-right">점수</th>
            </tr>
          </thead>
          <tbody>
            {rule.bands.map((b, i) => (
              <tr key={i}>
                <td className="mono">
                  {b.lower == null ? '−∞' : fmtNum(b.lower)} ~ {b.upper == null ? '+∞' : fmtNum(b.upper)}
                </td>
                <td className="col-right mono">{fmtNum(b.score)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
});

export default ScoringPanel;
