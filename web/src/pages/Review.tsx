/**
 * 통합 검수 큐 (v1.5 Phase 1·3a·3b — 설계서 §4 #15)
 * - 유형 필터: 전체 / 지침서 연결(재앵커) / 자동배점(stale diff) / 재확인(개정·재인입·편차).
 * - 자동배점: "현재점 → 새점" diff + [재계산 확정] 원클릭 (A-3).
 * - 재확인: 사유(개정표 원문·편차)와 함께 [확인 완료] 해소 — 해소는 명시적 사용자 액션만.
 * - 확정과 해소는 목록이 보여 준 값(rowVersion, 새 점수, 지표의 id, 버전, 단위, 값)을 그대로 보낸다. 그 사이
 *   바뀌었으면 서버가 409 로 거부하고, 화면은 목록을 새로 불러와 바뀐 값을 다시 보게 한다(CS-04, REV-01, R2-15).
 *   새 목록에 그 행이 없으면 다른 사용자가 이미 처리한 것이라 그렇게 알린다(V2-SCORING-05).
 * - 첫 계산 전에는 규칙만 저장하고 점수를 비워 둔 문항을 올리지 않는다.
 * - 직접 입력한 점수가 있으면 그 점수와 사유를 보이고, 그대로 확정할지 계산값으로 바꿀지 고르게 한다(R2-14).
 * - 목록은 늘 지금 고른 연도의 마지막 요청 것만 보인다. 연도를 바꾼 뒤 온 확정 응답은 목록을 되돌리지 않는다(R2-29).
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ConflictError } from '../api';
import {
  fetchReviewSummary,
  resolveRecheck,
  type ReviewAutoStaleItem,
  type ReviewRecheckItem,
  type ReviewSummaryResponse,
} from '../api-phase1';
import { computeAutoScore } from '../api-phase3';
import { useAuth } from '../auth';
import CycleSelect, { MissingYearLinks } from '../components/CycleSelect';
import { scopeFromSearch, scopeQuery } from '../cycleScope';
import { scoreLabel } from '../status';
import { errorMessage, fmtNum, revisionNoteLabel, withParen } from '../util';

type ReviewFilter = 'all' | 'anchor' | 'stale' | 'recheck';

const REVIEW_FILTERS: { key: ReviewFilter; label: string; desc: string }[] = [
  { key: 'all', label: '전체', desc: '확인이 필요한 모든 항목을 표시합니다.' },
  {
    key: 'anchor',
    label: '근거자료 연결',
    desc: '근거자료가 개정되면서 자동으로 옮기지 못해 다시 연결해야 하는 근거만 표시합니다.',
  },
  {
    key: 'stale',
    label: '자동배점',
    desc: '계산 뒤 기관 지표나 구간표가 바뀌었거나 첫 계산 전에 점수를 직접 입력한 문항을 표시합니다.',
  },
  {
    key: 'recheck',
    label: '재확인',
    desc: '문항 개정이나 배점 변경으로 채점을 다시 확인해야 하는 문항만 표시합니다.',
  },
];

const metricName = (s: ReviewAutoStaleItem): string => s.metricLabel ?? s.metricKey ?? '지표 없음';

/** 직접 입력한 점수를 계산값으로 바꾸기 전에 묻는 글: 무엇이 무엇으로 바뀌는지 적는다 */
function replaceMessage(s: ReviewAutoStaleItem): string {
  const change =
    s.newScore == null
      ? `지표가 미입력이라 계산값이 없습니다. 직접 입력한 점수 ${fmtNum(s.currentScore)}점을 지우고 미채점으로 되돌립니다.`
      : `직접 입력한 점수 ${fmtNum(s.currentScore)}점을 계산값 ${fmtNum(s.newScore)}점으로 바꿉니다.`;
  return `${s.questionNo}: ${change}\n직접 입력한 점수와 사유는 변경 이력에만 남습니다. 계속할까요?`;
}

export default function Review() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const canEdit = user?.role === 'editor' || user?.role === 'admin';

  const [data, setData] = useState<ReviewSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ReviewFilter>('all');

  // 재확인, 자동배점 목록의 연도 (?year=, ?cycle=, 없으면 현재 주기: cycle-scope-4)
  const [searchParams] = useSearchParams();
  const scopeKey = scopeQuery(scopeFromSearch(searchParams.toString()));
  // 지금 보는 연도와 마지막 목록 요청의 순번: 늦게 온 응답을 가려낸다(R2-29)
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const loadSeq = useRef(0);
  /** 새로 받은 목록을 돌려준다. 실패했거나 그 사이 다른 요청이 나갔으면 null */
  const load = useCallback(async (): Promise<ReviewSummaryResponse | null> => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const d = await fetchReviewSummary(scopeFromSearch(scopeRef.current));
      if (seq !== loadSeq.current) return null;
      setData(d);
      return d;
    } catch (e) {
      if (seq === loadSeq.current) setError(errorMessage(e));
      return null;
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setRowError(null); // 앞서 보던 연도의 안내
    setData(null); // 앞서 보던 연도의 목록. 같은 연도를 다시 불러올 때는 목록을 그대로 둔다(보던 자리가 맨 위로 가지 않게)
    void load();
  }, [load, scopeKey]);

  /** 행 하나의 확정이나 해소를 보내고 목록을 새로 불러온다. 기다리는 사이 연도를 바꿨으면 지금 목록은 그대로 둔다 */
  const settle = useCallback(
    async (
      row: { questionId: number; questionNo: string },
      send: () => Promise<unknown>,
      /** changed: 행이 남아 있을 때, gone: 새 목록에서 빠졌을 때 */
      text: { action: string; changed: string; gone: string },
      listed: (d: ReviewSummaryResponse) => { questionId: number }[],
    ): Promise<void> => {
      const scope = scopeRef.current;
      const cycleName = data?.cycle?.name ?? '다른 연도';
      setBusyId(row.questionId);
      setRowError(null);
      try {
        await send();
        if (scopeRef.current === scope) void load();
        // 상단 검수 배지도 즉시 갱신한다: /review에 머무는 동안에는 pathname이 안 바뀐다(⑩)
        window.dispatchEvent(new Event('review:changed'));
      } catch (e) {
        const conflict = e instanceof ConflictError;
        if (conflict) window.dispatchEvent(new Event('review:changed'));
        const fresh = conflict && scopeRef.current === scope ? await load() : null;
        if (scopeRef.current !== scope) {
          // 지금 목록에 없는 문항이라 어느 연도 것인지 적는다
          setRowError(
            `${cycleName} ${row.questionNo}: ${text.action}하지 못했습니다. ${
              conflict ? '그 사이 문항이나 지표가 바뀌었으니 그 연도 목록에서 다시 확인하세요.' : errorMessage(e)
            }`,
          );
        } else if (conflict) {
          const gone = fresh !== null && !listed(fresh).some((x) => x.questionId === row.questionId);
          setRowError(`${row.questionNo}: ${gone ? text.gone : text.changed}`);
        } else {
          setRowError(errorMessage(e));
        }
      } finally {
        setBusyId((cur) => (cur === row.questionId ? null : cur));
      }
    },
    [data, load],
  );

  // 확정이나 해소를 보내고 새 목록을 받을 때까지는 어느 행도 누를 수 없다. 두 번 누르기의 둘째 클릭도 받지 않는다:
  // 처리한 행이 빠지면 다음 행의 단추가 포인터 아래로 올라와, 보지 않은 문항까지 처리됐다
  const working = busyId !== null || loading;
  const once = (act: () => void) => (e: MouseEvent) => {
    if (e.detail > 1) return;
    act();
  };

  const confirmStale = useCallback(
    (s: ReviewAutoStaleItem, override?: 'keep' | 'replace') => {
      if (override === 'replace' && !window.confirm(replaceMessage(s))) return;
      void settle(
        s,
        // 화면에 보인 새 점수와 바로 그 지표로만 확정한다: 그 사이 바뀌었으면 409
        () =>
          computeAutoScore(s.questionId, {
            rowVersion: s.rowVersion,
            expectedScore: s.newScore,
            expectedMetricId: s.metricId,
            expectedMetricVersion: s.metricVersion,
            expectedMetricUnit: s.metricUnit,
            expectedMetricValue: s.metricValue,
            override,
          }),
        {
          action: '확정',
          changed: '지표나 점수가 그 사이 바뀌었습니다. 목록을 새로 불러왔으니 새 값을 확인한 뒤 다시 확정하세요.',
          gone: '다른 사용자가 이미 확정했거나 채점 방식을 바꿔 목록에서 빠졌습니다.',
        },
        (d) => d.autoStale,
      );
    },
    [settle],
  );

  const confirmRecheck = useCallback(
    (r: ReviewRecheckItem) => {
      void settle(
        r,
        () => resolveRecheck(r.questionId, r.rowVersion),
        {
          action: '확인 완료',
          changed:
            '그 사이 이 문항이 바뀌었습니다. 목록을 새로 불러왔으니 문항에서 바뀐 내용을 확인한 뒤 다시 확인 완료하세요.',
          gone: '다른 사용자가 이미 확인 완료해 목록에서 빠졌습니다.',
        },
        (d) => d.recheck,
      );
    },
    [settle],
  );

  if (loading && !data) return <div className="page-status">불러오는 중…</div>;

  if (error) {
    return (
      <div className="page">
        <div className="error-card">
          <p>{error}</p>
          <MissingYearLinks />
          <button type="button" className="btn" onClick={() => void load()}>
            다시 시도
          </button>
        </div>
      </div>
    );
  }

  if (!data) return null;

  const anchorCount = data.docs.reduce((s, d) => s + d.needsReview, 0);
  const empty =
    data.docs.length === 0 && data.autoStale.length === 0 && data.recheck.length === 0;
  const show = (k: Exclude<ReviewFilter, 'all'>): boolean => filter === 'all' || filter === k;
  // 선택한 축만 0건 — 다른 축엔 항목이 있어 전역 empty는 아니지만 하단이 비는 경우(⑨)
  const filterEmpty =
    !empty &&
    ((filter === 'recheck' && data.recheck.length === 0) ||
      (filter === 'stale' && data.autoStale.length === 0) ||
      (filter === 'anchor' && data.docs.length === 0));

  return (
    <div className="page page-narrow">
      <div className="page-head">
        <h1>확인 필요</h1>
        {data.cycle && <span className="cycle-chip">주기: {data.cycle.name}</span>}
        <CycleSelect cycle={data.cycle} label="확인 필요 연도" />
        <span className="head-note">미처리 {data.total}건</span>
      </div>
      <p className="page-desc">
        문항이나 근거자료, 배점이 바뀌어 <strong>다시 확인해야 할 항목</strong>이 모입니다.
        점수 입력은 선택 사항이라 점수가 비어 있다는 이유만으로는 목록에 오르지 않습니다.
        재확인을 마친 문항은 [확인 완료]를 누르면 목록에서 빠집니다.
      </p>
      {rowError && <div className="error-inline">{rowError}</div>}

      <div className="chip-row">
        {REVIEW_FILTERS.map((f) => (
          <button
            type="button"
            key={f.key}
            className={'chip' + (filter === f.key ? ' is-on' : '')}
            onClick={() => setFilter(f.key)}
            title={f.desc}
          >
            {f.label}{' '}
            <span className="chip-count">
              {f.key === 'all'
                ? data.total
                : f.key === 'anchor'
                  ? anchorCount
                  : f.key === 'stale'
                    ? data.autoStale.length
                    : data.recheck.length}
            </span>
          </button>
        ))}
      </div>

      {empty ? (
        <div className="empty-state">
          <p className="empty-title">확인이 필요한 항목이 없습니다.</p>
          <p>
            근거자료 개정 때 자동으로 옮기지 못한 연결, 다시 계산해야 하는 자동배점, 문항 개정으로
            재확인이 필요한 문항이 여기에 모입니다.
          </p>
        </div>
      ) : filterEmpty ? (
        <div className="empty-state">
          <p className="empty-title">이 조건에 해당하는 항목이 없습니다.</p>
          <button type="button" className="btn" onClick={() => setFilter('all')}>
            전체 보기
          </button>
        </div>
      ) : (
        <>
          {show('recheck') && data.recheck.length > 0 && (
            <section className="summary-section">
              <h2 className="summary-cat-head">
                재확인 필요<span className="dim">({data.recheck.length})</span>
              </h2>
              <div className="simple-table-wrap">
                <table className="simple-table">
                  <thead>
                    <tr>
                      <th className="col-no">문항</th>
                      <th>사유</th>
                      <th className="col-right">점수</th>
                      <th className="col-center" aria-label="동작" />
                    </tr>
                  </thead>
                  <tbody>
                    {data.recheck.map((r) => (
                      <tr key={r.questionId}>
                        <td className="col-no">
                          <button
                            type="button"
                            className="linklike mono"
                            onClick={() => navigate(`/q/${r.questionId}`)}
                          >
                            {r.questionNo}
                          </button>
                        </td>
                        <td className="dim">
                          {revisionNoteLabel(r.revisionNote) ?? '문항 갱신/배점 차이'}
                          {r.blocker != null && <div className="error-inline recheck-blocker">{r.blocker}</div>}
                        </td>
                        <td className="col-right mono recheck-score">{scoreLabel(r)}</td>
                        <td className="col-center">
                          {canEdit && r.blocker != null ? (
                            // 배점을 벗어난 점수 등은 문항에서 먼저 고쳐야 끌 수 있다(SCO-01, SCO-02)
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => navigate(`/q/${r.questionId}`)}
                              title={r.blocker}
                            >
                              문항에서 고치기
                            </button>
                          ) : (
                            canEdit && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={working}
                                onClick={once(() => confirmRecheck(r))}
                                title="점수와 답변을 확인했으면 재확인 표시를 지웁니다"
                              >
                                {busyId === r.questionId ? '처리 중…' : '확인 완료'}
                              </button>
                            )
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {show('stale') && data.autoStale.length > 0 && (
            <section className="summary-section">
              <h2 className="summary-cat-head">
                자동배점 확정 필요<span className="dim">({data.autoStale.length})</span>
              </h2>
              <div className="simple-table-wrap">
                <table className="simple-table">
                  <thead>
                    <tr>
                      <th className="col-no">문항</th>
                      <th>지표</th>
                      <th className="col-right">현재 점수 → 새 점수</th>
                      <th className="col-center" aria-label="동작" />
                    </tr>
                  </thead>
                  <tbody>
                    {data.autoStale.map((s) => (
                      <tr key={s.questionId}>
                        <td className="col-no">
                          <button
                            type="button"
                            className="linklike mono"
                            onClick={() => navigate(`/q/${s.questionId}`)}
                          >
                            {s.questionNo}
                          </button>
                        </td>
                        <td className="dim">
                          {s.metricValue != null
                            ? `${metricName(s)} = ${s.metricValue}${s.metricUnit ?? ''}`
                            : withParen(metricName(s), '미입력')}
                          {s.overrideReason != null && <div>직접 입력 사유: {s.overrideReason}</div>}
                        </td>
                        <td className="col-right mono">
                          {s.currentScore != null
                            ? `${s.scoreOverridden ? '직접 입력 ' : ''}${fmtNum(s.currentScore)}`
                            : s.pending === 'uncomputed'
                              ? '계산 전'
                              : '미채점'}{' '}
                          →{' '}
                          <strong>{s.newScore == null ? '지표 미입력' : fmtNum(s.newScore)}</strong>
                          {s.problem != null && <div className="error-inline auto-problem">{s.problem}</div>}
                        </td>
                        <td className="col-center">
                          {canEdit && (
                            <div className="review-actions">
                              {s.scoreOverridden && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={working}
                                  onClick={once(() => confirmStale(s, 'keep'))}
                                  title="직접 입력한 점수를 그대로 두고, 지금 지표를 확인한 것으로 기록합니다"
                                >
                                  입력한 점수로 확정
                                </button>
                              )}
                              {s.problem != null ? (
                                // 구간표가 배점을 넘는 등 확정할 수 없으면 문항에서 구간표를 고친다(SCO-01)
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => navigate(`/q/${s.questionId}`)}
                                  title={s.problem}
                                >
                                  문항에서 고치기
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={working}
                                  onClick={once(() => confirmStale(s, s.scoreOverridden ? 'replace' : undefined))}
                                  title="화면에 보이는 지표값으로 계산한 새 점수를 확정합니다"
                                >
                                  {busyId === s.questionId
                                    ? '확정 중…'
                                    : s.scoreOverridden
                                      ? '계산값으로 확정'
                                      : s.pending === 'uncomputed'
                                        ? '계산해 확정'
                                        : '다시 계산해 확정'}
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {show('anchor') && data.docs.length > 0 && (
            <section className="summary-section">
              <h2 className="summary-cat-head">
                근거자료 연결 확인 필요<span className="dim">({anchorCount})</span>
              </h2>
              <div className="simple-table-wrap">
                <table className="simple-table">
                  <thead>
                    <tr>
                      <th>근거자료</th>
                      <th>현재 버전</th>
                      <th className="col-right">확인 필요</th>
                      <th className="col-center" aria-label="동작" />
                    </tr>
                  </thead>
                  <tbody>
                    {data.docs.map((d) => (
                      <tr key={d.documentId}>
                        <td>
                          {d.code && <span className="mono dim">{d.code} </span>}
                          {d.title}
                        </td>
                        <td className="dim">{d.versionLabel}</td>
                        <td className="col-right">
                          <span className="badge badge-recheck">{d.needsReview}건</span>
                        </td>
                        <td className="col-center">
                          <Link className="btn btn-sm" to={`/docs/${d.documentId}`}>
                            뷰어에서 확인
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
