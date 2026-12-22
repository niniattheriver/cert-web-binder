/**
 * 통합 채점 라우트 (v1.5 Phase 3a — 설계서 §2 채점 정합(composite/auto)·§4 채점 위젯)
 * - GET    /api/questions/:id/scoring            → 모드·세부항목·자동배점 규칙/상태 (viewer 가능)
 * - PATCH  /api/questions/:id/scoring-mode       → simple/composite/auto 전환 (editor)
 * - POST   /api/questions/:id/criteria           → 세부항목 추가 (editor)
 * - PATCH  /api/questions/criteria/:cid          → 항목 배점/취득점/이름 수정 (editor)
 * - DELETE /api/questions/criteria/:cid          → soft delete (editor)
 * - PUT    /api/questions/:id/auto-rule          → 지표 바인딩 + 구간표 교체 (editor — 수동 바인딩만, A-3)
 * - POST   /api/questions/:id/auto-rule/compute  → 자동 계산 + 스냅샷 (editor, stale 검수 '원클릭 확정' 겸용.
 *                                                  직접 입력한 점수가 있으면 유지/교체를 골라 보내야 한다)
 * - POST   /api/questions/:id/scoring-override   → 자동 점수 수기 override (editor, 사유 필수)
 *
 * 원칙 (A-3·A-4):
 * - 합산/자동 모드의 question.score 는 서버만 쓴다 (구체화된 유효 총점 — UI 는 읽기 전용 합계).
 * - 지표 미입력(org_metric.value IS NULL)은 '입력값 없음' — 0점/만점이 아니라 계산 불가.
 * - 지표·구간 변경 시 조용한 재계산 금지: auto_score_state.stale=1 → 검수 큐에서 명시적 확정.
 * - 계산 시 입력(지표값·구간표)을 auto_score_state 에 동결 보관 — "왜 이 점수인지" 즉답.
 * - 변경 요청은 모두 화면이 본 문항 rowVersion 을 함께 보낸다. 다르면 409 + 서버본(scoringPayload),
 *   지는 쪽 요청은 change_log(conflict_lost)에 남긴다(설계서 §5 동시편집, CS-05). 채점 구성(세부항목, 구간표,
 *   계산 스냅샷)이 바뀌면 총점이 그대로여도 문항 버전을 올려 옛 화면을 가려낸다.
 * - 점수는 늘 0 ≤ score ≤ 문항 배점(SCO-01): 세부항목 배점 합이 문항 배점을 넘는 구성(CS-03),
 *   배점을 넘거나 배점이 없는 계산값, 수기 점수는 저장하지 않는다.
 */
import type Database from 'better-sqlite3';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { logChange } from '../db/change-log.js';
import { evaluateAutoScore, getAutoRule, getQuestionMetric, overrideReasonOf } from '../domain/auto-score.js';
import { createSaveOrder, sentOrderFields } from '../domain/save-order.js';
import { scoreRangeMessage, scoreWithinMax } from '../domain/scoring.js';
import { questionHash, sawScore, scoringHash, seenScoreFields } from '../domain/seen-question.js';
import { requireAuth, requireEditor } from '../middleware/auth.js';

// ── 행 타입 ──────────────────────────────────────────────────────────────────

interface QuestionRow {
  id: number;
  question_no: string;
  body: string;
  question_type: string | null;
  allow_na: number;
  max_score: number | null;
  scoring_mode: 'simple' | 'composite' | 'auto';
  score: number | null;
  answer_choice: 'yes' | 'no' | 'na' | null;
  score_overridden: number;
  row_version: number;
}

interface CriterionRow {
  id: number;
  question_id: number;
  parent_id: number | null;
  sort: number;
  label: string;
  max_score: number;
  score: number | null;
  deleted_at: string | null;
}

interface StateRow {
  question_id: number;
  metric_snapshot_json: string | null;
  band_snapshot_json: string | null;
  computed_score: number | null;
  stale: number;
  computed_at: string | null;
}

// ── 검증 스키마 ──────────────────────────────────────────────────────────────

/** 화면이 본 문항 버전: 모든 변경 요청에 필수 (설계서 §5, CS-05) */
/** 버전을 보내지 않는 요청(업데이트하기 전부터 열려 있던 화면)의 안내. 화면이 이 문장을 그대로 보인다 */
const rowVersionField = z
  .number({ error: '이 화면은 업데이트하기 전에 열린 것이라 저장하지 않았습니다. 화면을 새로 고친 뒤 다시 하세요.' })
  .int()
  .min(1);

const modeSchema = z.object({
  mode: z.enum(['simple', 'composite', 'auto']),
  rowVersion: rowVersionField,
  // 화면이 본 문항과 점수: 판만 최신이 된 화면이, 보지 못한 점수를 지우지 않게 한다
  questionHash: z.string().optional(),
  ...seenScoreFields,
});

/** 화면이 보낸 차례(domain/save-order.ts): 같은 요청이 두 번 온 것을 가린다 */
const sentOrderSchema = z.object(sentOrderFields);

const criterionCreateSchema = z.object({
  label: z.string().trim().min(1).max(300),
  maxScore: z.number().positive().refine(isHalfStep, '배점은 0.5 간격이어야 합니다.'),
  parentId: z.number().int().positive().nullable().optional(),
  rowVersion: rowVersionField,
});

const criterionPatchSchema = z.object({
  label: z.string().trim().min(1).max(300).optional(),
  maxScore: z.number().positive().refine(isHalfStep, '배점은 0.5 간격이어야 합니다.').optional(),
  score: z.number().nullable().optional(),
  rowVersion: rowVersionField,
});

const criterionDeleteSchema = z.object({ rowVersion: rowVersionField });

const bandSchema = z.object({
  lower: z.number().nullable(),
  upper: z.number().nullable(),
  score: z.number().min(0),
});

const autoRuleSchema = z.object({
  sourceMetricKey: z.string().trim().min(1).max(100).nullable(),
  bands: z.array(bandSchema).min(1).max(50),
  rowVersion: rowVersionField,
});

/**
 * 계산 확정. 확인 필요 화면은 미리 보여 준 새 점수와 지표값을 함께 보낸다: 다르면 확정하지 않고 409 (CS-04).
 * 지표는 값만이 아니라 화면이 본 바로 그 지표(id, 버전, 단위)여야 한다. 지표가 없었으면 null (R2-15)
 */
const computeSchema = z.object({
  rowVersion: rowVersionField,
  expectedScore: z.number().nullable().optional(),
  expectedMetricId: z.number().int().nullable().optional(),
  expectedMetricVersion: z.number().int().nullable().optional(),
  expectedMetricUnit: z.string().nullable().optional(),
  expectedMetricValue: z.string().nullable().optional(),
  /** 직접 입력한 점수가 있는 문항에서 필수(R2-14): keep = 그 점수로 확정, replace = 계산값으로 바꿈 */
  override: z.enum(['keep', 'replace']).optional(),
});

const overrideSchema = z.object({
  score: z.number().min(0),
  reason: z.string().trim().min(1).max(1000),
  rowVersion: rowVersionField,
});

/** 0.5 간격 검증 (simple 채점과 동일 규약 — §2) */
function isHalfStep(v: number): boolean {
  return Number.isInteger(v * 2);
}

/**
 * 구간표 검증 — 겹침·구멍 없이 전 구간(−∞..+∞)을 덮어야 한다 (A-3, 서버 강제).
 * 정렬: lower NULL(−∞) 먼저, 이후 lower 오름차순. 연속성: bands[i].upper === bands[i+1].lower.
 */
function validateBands(bands: { lower: number | null; upper: number | null; score: number }[]):
  | { ok: true; sorted: typeof bands }
  | { ok: false; reason: string } {
  const sorted = [...bands].sort((a, b) => {
    if (a.lower === null) return -1;
    if (b.lower === null) return 1;
    return a.lower - b.lower;
  });
  if (sorted[0]!.lower !== null) return { ok: false, reason: '첫 구간의 하한은 비어 있어야 합니다(−∞).' };
  if (sorted[sorted.length - 1]!.upper !== null)
    return { ok: false, reason: '마지막 구간의 상한은 비어 있어야 합니다(+∞).' };
  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i]!;
    if (b.lower !== null && b.upper !== null && b.lower >= b.upper)
      return { ok: false, reason: '구간의 하한은 상한보다 작아야 합니다.' };
    if (i < sorted.length - 1) {
      const next = sorted[i + 1]!;
      if (b.upper === null) return { ok: false, reason: '중간 구간의 상한이 비어 있습니다.' };
      if (next.lower === null || b.upper !== next.lower)
        return { ok: false, reason: '구간은 겹치지 않고 빈 곳 없이 이어져야 합니다. 각 구간의 상한은 다음 구간의 하한과 같아야 합니다.' };
    }
  }
  return { ok: true, sorted };
}

export function createScoringRouter(db: Database.Database): Router {
  const router = Router();
  const auth = requireAuth(db);
  const editor = requireEditor(db);

  const getQuestion = (id: number): QuestionRow | undefined =>
    db
      .prepare(
        `SELECT id, question_no, body, question_type, allow_na, max_score, scoring_mode, score,
                answer_choice, score_overridden, row_version
         FROM question WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(id) as QuestionRow | undefined;

  const getCriteria = (qid: number): CriterionRow[] =>
    db
      .prepare(
        `SELECT * FROM question_criterion
         WHERE question_id = ? AND deleted_at IS NULL ORDER BY sort, id`,
      )
      .all(qid) as CriterionRow[];

  /** 합산 대상 = 리프 항목(비삭제 자식이 없는 항목) — 2단 계층에서 이중 합산 방지 */
  const leafCriteria = (rows: CriterionRow[]): CriterionRow[] => {
    const parents = new Set(rows.filter((r) => r.parent_id != null).map((r) => r.parent_id));
    return rows.filter((r) => !parents.has(r.id));
  };

  /** 합산 총점: 리프 전부 미채점 → NULL, 일부라도 채점 → 채점분 합계(부분 진행 표시) */
  const compositeTotal = (rows: CriterionRow[]): { score: number | null; maxScore: number } => {
    const leaves = leafCriteria(rows);
    const scored = leaves.filter((l) => l.score != null);
    return {
      score: scored.length === 0 ? null : scored.reduce((s, l) => s + (l.score as number), 0),
      maxScore: leaves.reduce((s, l) => s + l.max_score, 0),
    };
  };

  /**
   * question.score 서버 기록 (합산/자동: 구체화된 유효 총점. A-4). 기록했으면 true.
   * 실변경이 없으면 버전 증가와 로그를 생략한다(override 사유 기록, force 는 강제 기록).
   */
  const writeQuestionScore = (
    q: QuestionRow,
    score: number | null,
    userId: number,
    via: string,
    extra?: Record<string, unknown>,
    force = false,
  ): boolean => {
    if (!force && q.score === score && via !== 'override') return false;
    db.prepare(
      `UPDATE question
       SET score = ?, score_autofilled = 0, row_version = row_version + 1,
           updated_at = ?, updated_by = ?
       WHERE id = ?`,
    ).run(score, new Date().toISOString(), userId, q.id);
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: q.id,
      action: 'update',
      before: { score: q.score, rowVersion: q.row_version },
      after: { score, via, rowVersion: q.row_version + 1, ...extra },
    });
    return true;
  };

  /** 채점 구성(세부항목, 구간표)만 바뀌고 총점은 그대로일 때도 문항 버전을 올린다: 옛 화면을 409 로 가려낸다(CS-05) */
  const touchQuestion = (qid: number, userId: number): void => {
    db.prepare(
      'UPDATE question SET row_version = row_version + 1, updated_at = ?, updated_by = ? WHERE id = ?',
    ).run(new Date().toISOString(), userId, qid);
  };

  /** 옛 화면(기대 버전 불일치)이나 본 값과 다른 확정 요청: 쓰지 않고 지는 쪽 요청을 change_log 에 남긴다(조용한 유실 금지, 설계서 §5) */
  const rejectStale = (
    q: QuestionRow,
    userId: number,
    submitted: unknown,
    route: string,
    extra?: Record<string, unknown>,
  ): void => {
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: q.id,
      action: 'conflict_lost',
      before: { rowVersion: q.row_version, note: '서버 최신본 유지' },
      after: { submitted, route, note: '409로 거부된 채점 요청', ...extra },
    });
  };

  const leafMaxSum = (rows: CriterionRow[]): number =>
    leafCriteria(rows).reduce((s, l) => s + l.max_score, 0);

  /**
   * 세부항목 배점 합(리프)이 문항 배점을 넘게 되는 변경은 거부한다(CS-03). 합이 모자라는 중간 상태는 허용(화면 경고).
   * 이미 넘는 옛 자료는 합을 줄이는 변경만 받는다. 문항 배점이 없으면 검사하지 않는다(점수 입력이 막힌다).
   */
  const capProblem = (q: QuestionRow, before: CriterionRow[], after: CriterionRow[]): string | null => {
    if (q.max_score == null) return null;
    const next = leafMaxSum(after);
    if (next > q.max_score + 1e-9 && next > leafMaxSum(before) + 1e-9)
      return `세부항목 배점 합(${next})이 문항 배점(${q.max_score})을 넘습니다. 항목 배점을 줄이세요.`;
    return null;
  };

  /** 합산 총점이 배점을 벗어나게 되는 변경 거부(배점 없는 문항의 점수 포함). 이미 벗어난 옛 자료는 줄이는 변경만 받는다 */
  const totalProblem = (q: QuestionRow, before: number | null, after: number | null): string | null => {
    if (after == null || scoreWithinMax(after, q.max_score)) return null;
    if (before != null && after <= before) return null;
    if (q.max_score == null) return '배점이 설정되지 않은 문항에는 점수를 입력할 수 없습니다.';
    return `세부항목 점수 합(${after})이 문항 배점(${q.max_score})을 넘습니다.`;
  };

  /** 모드 전환 뒤 점수가 지금 배점을 벗어나면(그 사이 배점이 바뀐 경우) 재확인으로 올린다(SCO-01) */
  const flagRecheckIfOutOfRange = (qid: number, userId: number): void => {
    const q = getQuestion(qid);
    if (!q || scoreWithinMax(q.score, q.max_score)) return;
    const cur = db.prepare('SELECT needs_recheck FROM question WHERE id = ?').get(qid) as {
      needs_recheck: number;
    };
    if (cur.needs_recheck === 1) return;
    db.prepare('UPDATE question SET needs_recheck = 1, row_version = row_version + 1 WHERE id = ?').run(qid);
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: qid,
      action: 'update',
      before: { needsRecheck: 0 },
      after: { needsRecheck: 1, reason: scoreRangeMessage(q.score as number, q.max_score) },
    });
  };

  const getRule = (qid: number) => getAutoRule(db, qid);

  const getState = (qid: number): StateRow | undefined =>
    db.prepare('SELECT * FROM auto_score_state WHERE question_id = ?').get(qid) as
      | StateRow
      | undefined;

  // 지표는 문항이 속한 주기에서 찾는다 — 2027 문항은 2027 지표를 본다 (활성 주기 아님)
  const getMetric = (key: string, questionId: number) => getQuestionMetric(db, key, questionId);

  /** GET/변경 응답 공용 페이로드 */
  const scoringPayload = (qid: number): Record<string, unknown> | null => {
    const q = getQuestion(qid);
    if (!q) return null;
    const criteria = getCriteria(qid);
    const totals = compositeTotal(criteria);
    const ruleInfo = getRule(qid);
    const state = getState(qid);
    const metric =
      ruleInfo?.rule.source_metric_key != null
        ? getMetric(ruleInfo.rule.source_metric_key, qid)
        : undefined;
    return {
      questionId: q.id,
      // 409 를 받은 화면이 서버본과 견줘, 보던 문항이 그대로일 때만 같은 변경을 다시 보낸다
      questionHash: questionHash(q),
      scoringHash: scoringHash(db, q),
      mode: q.scoring_mode,
      score: q.score,
      maxScore: q.max_score,
      scoreOverridden: q.score_overridden === 1,
      overrideReason: q.score_overridden === 1 ? overrideReasonOf(db, qid) : null,
      rowVersion: q.row_version,
      criteria: criteria.map((c) => ({
        id: c.id,
        parentId: c.parent_id,
        sort: c.sort,
        label: c.label,
        maxScore: c.max_score,
        score: c.score,
      })),
      criteriaTotal: totals,
      autoRule: ruleInfo
        ? {
            sourceMetricKey: ruleInfo.rule.source_metric_key,
            bands: ruleInfo.bands.map((b) => ({ lower: b.lower, upper: b.upper, score: b.score })),
            metric: metric
              ? {
                  id: metric.id,
                  rowVersion: metric.row_version,
                  metricKey: metric.metric_key,
                  label: metric.label,
                  value: metric.value,
                  unit: metric.unit,
                  valueType: metric.value_type,
                }
              : null,
            state: state
              ? {
                  computedScore: state.computed_score,
                  stale: state.stale === 1,
                  computedAt: state.computed_at,
                }
              : null,
          }
        : null,
    };
  };

  const parseQid = (raw: string | undefined, res: Response): number | null => {
    const id = Number(raw);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return null;
    }
    return id;
  };

  const parseCid = (raw: string | undefined, res: Response): number | null => {
    const cid = Number(raw);
    if (!Number.isInteger(cid)) {
      res.status(400).json({ error: 'validation', details: '항목 ID가 올바르지 않습니다.' });
      return null;
    }
    return cid;
  };

  type Outcome =
    | { kind: 'not_found' }
    | { kind: 'invalid'; reason: string }
    | { kind: 'conflict'; qid: number; extra?: Record<string, unknown> }
    | { kind: 'ok'; qid: number };

  /**
   * 답을 받기 전에 연결이 끊기면 브라우저가 같은 요청을 스스로 다시 보낸다. 이미 처리한 요청이면 쓰지 않고 지금 채점을 돌려준다:
   * 그대로 두면 판이 올라 있어 다른 사람이 먼저 채점했다고 잘못 알린다
   */
  const saveOrder = createSaveOrder();
  const orderOf = (req: Request) =>
    [`${req.user!.id}:${req.method}:${req.path}`, sentOrderSchema.safeParse(req.body).data ?? {}] as const;
  const once = (req: Request, res: Response, next: NextFunction): void => {
    if (!saveOrder.isRepeat(...orderOf(req))) return next();
    const criterion = db.prepare('SELECT question_id FROM question_criterion WHERE id = ?').get(Number(req.params.cid ?? 0)) as
      | { question_id: number }
      | undefined;
    const payload = scoringPayload(criterion?.question_id ?? Number(req.params.id));
    res.status(payload ? 200 : 404).json(payload ?? { error: 'not_found' });
  };

  /** 변경 응답 공통: 409 는 서버본(scoringPayload)을 실어 화면이 최신으로 바뀌게 한다(api.ts ConflictError) */
  const respond = (res: Response, outcome: Outcome, okStatus = 200): void => {
    if (outcome.kind === 'not_found') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (outcome.kind === 'invalid') {
      res.status(400).json({ error: 'validation', details: outcome.reason });
      return;
    }
    if (outcome.kind === 'conflict') {
      res.status(409).json({ error: 'conflict', ...outcome.extra, server: scoringPayload(outcome.qid) });
      return;
    }
    saveOrder.record(...orderOf(res.req));
    res.status(okStatus).json(scoringPayload(outcome.qid));
  };

  /** 채점 구성 변경 뒤 합산 총점 갱신. 총점이 그대로면 버전만 올린다 */
  const afterCriteriaChange = (qid: number, userId: number): void => {
    const q = getQuestion(qid)!;
    if (q.scoring_mode === 'composite') {
      if (writeQuestionScore(q, compositeTotal(getCriteria(qid)).score, userId, 'criterion')) return;
    }
    touchQuestion(qid, userId);
  };

  // ---------- GET /api/questions/:id/scoring ----------
  router.get('/questions/:id/scoring', auth, (req, res) => {
    const id = parseQid(req.params.id, res);
    if (id == null) return;
    const payload = scoringPayload(id);
    if (!payload) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(payload);
  });

  // ---------- PATCH /api/questions/:id/scoring-mode ----------
  router.patch('/questions/:id/scoring-mode', editor, once, (req, res) => {
    const id = parseQid(req.params.id, res);
    if (id == null) return;
    const parsed = modeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const q = getQuestion(id);
      if (!q) return { kind: 'not_found' };
      const seen = parsed.data;
      if (
        q.row_version !== seen.rowVersion ||
        (seen.questionHash !== undefined && seen.questionHash !== questionHash(q)) ||
        sawScore(db, q, seen) === false
      ) {
        rejectStale(q, userId, req.body, 'scoring-mode');
        return { kind: 'conflict', qid: id };
      }
      const mode = parsed.data.mode;
      if (mode === q.scoring_mode) return { kind: 'ok', qid: id }; // 멱등
      // 예/아니오/해당없음 선택은 simple 전용 의미 — 모드 전환 시 초기화(집계 오염 방지, 이전 값은 change_log 보존)
      db.prepare(
        `UPDATE question SET scoring_mode = ?, score_overridden = 0, answer_choice = NULL,
                             score_autofilled = 0, row_version = row_version + 1,
                             updated_at = ?, updated_by = ? WHERE id = ?`,
      ).run(mode, new Date().toISOString(), userId, id);
      logChange(db, {
        actorId: userId,
        entity: 'question',
        entityId: id,
        action: 'scoring_mode',
        before: { scoringMode: q.scoring_mode, score: q.score, answerChoice: q.answer_choice },
        after: { scoringMode: mode },
      });
      const fresh = getQuestion(id)!;
      if (mode === 'composite') {
        // 총점 = 세부항목 합 (항목 없으면 미채점 NULL — 기존 점수는 change_log 에 보존)
        writeQuestionScore(fresh, compositeTotal(getCriteria(id)).score, userId, 'mode_switch');
        // 그 사이 배점이 줄어 합이 배점을 넘으면 재확인으로 올린다(항목 점수를 고칠 수 있게 막지는 않는다, SCO-01)
        flagRecheckIfOutOfRange(id, userId);
      } else if (mode === 'auto') {
        const st = getState(id);
        const kept = st?.computed_score ?? null;
        if (scoreWithinMax(kept, fresh.max_score)) {
          writeQuestionScore(fresh, kept, userId, 'mode_switch');
        } else {
          // 옛 계산값이 지금 배점을 벗어나면 되살리지 않고 다시 계산할 대상으로 둔다(SCO-01).
          // 스냅샷 계산값도 비워 점수와 어긋나지 않게 한다(무결성 7번: score == computed_score). 옛 값은 change_log 에 남긴다
          writeQuestionScore(fresh, null, userId, 'mode_switch', { outOfRangeSnapshot: kept });
          db.prepare('UPDATE auto_score_state SET stale = 1, computed_score = NULL WHERE question_id = ?').run(id);
          logChange(db, {
            actorId: userId,
            entity: 'auto_score_state',
            entityId: id,
            action: 'update',
            before: { computedScore: kept, stale: st?.stale === 1 },
            after: { computedScore: null, stale: true, maxScore: fresh.max_score, note: '배점을 벗어난 옛 계산값은 되살리지 않음' },
          });
        }
      } else {
        // simple 복귀: 선택이 초기화됐으므로 점수도 미채점으로 (§2 — 선택 없음 → score NULL)
        writeQuestionScore(fresh, null, userId, 'mode_switch');
      }
      return { kind: 'ok', qid: id };
    })();
    respond(res, outcome);
  });

  // ---------- POST /api/questions/:id/criteria ----------
  router.post('/questions/:id/criteria', editor, once, (req, res) => {
    const id = parseQid(req.params.id, res);
    if (id == null) return;
    const parsed = criterionCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const body = parsed.data;
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const q = getQuestion(id);
      if (!q) return { kind: 'not_found' };
      if (q.row_version !== body.rowVersion) {
        rejectStale(q, userId, req.body, 'criteria:create');
        return { kind: 'conflict', qid: id };
      }
      if (body.parentId != null) {
        const parent = db
          .prepare(
            'SELECT id, parent_id FROM question_criterion WHERE id = ? AND question_id = ? AND deleted_at IS NULL',
          )
          .get(body.parentId, id) as { id: number; parent_id: number | null } | undefined;
        if (!parent) return { kind: 'invalid', reason: '상위 항목이 올바르지 않습니다.' };
        // 2단 계층까지만 (§2) — 3단 트리는 삭제 캐스케이드가 고아 리프를 남긴다
        if (parent.parent_id != null) return { kind: 'invalid', reason: '상위 항목이 올바르지 않습니다.' };
      }
      const before = getCriteria(id);
      const planned: CriterionRow = {
        id: -1,
        question_id: id,
        parent_id: body.parentId ?? null,
        sort: 0,
        label: body.label,
        max_score: body.maxScore,
        score: null,
        deleted_at: null,
      };
      const cap = capProblem(q, before, [...before, planned]);
      if (cap) return { kind: 'invalid', reason: cap };
      const sort =
        (db
          .prepare(
            'SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM question_criterion WHERE question_id = ? AND deleted_at IS NULL',
          )
          .get(id) as { s: number }).s;
      const info = db
        .prepare(
          `INSERT INTO question_criterion (question_id, parent_id, sort, label, max_score)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, body.parentId ?? null, sort, body.label, body.maxScore);
      logChange(db, {
        actorId: userId,
        entity: 'question_criterion',
        entityId: Number(info.lastInsertRowid),
        action: 'create',
        after: { questionId: id, label: body.label, maxScore: body.maxScore, parentId: body.parentId ?? null },
      });
      afterCriteriaChange(id, userId);
      return { kind: 'ok', qid: id };
    })();
    respond(res, outcome, 201);
  });

  // ---------- PATCH /api/questions/criteria/:cid ----------
  router.patch('/questions/criteria/:cid', editor, once, (req, res) => {
    const cid = parseCid(req.params.cid, res);
    if (cid == null) return;
    const parsed = criterionPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const body = parsed.data;
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const row = db
        .prepare('SELECT * FROM question_criterion WHERE id = ? AND deleted_at IS NULL')
        .get(cid) as CriterionRow | undefined;
      if (!row) return { kind: 'not_found' };
      const q = getQuestion(row.question_id);
      if (!q) return { kind: 'not_found' };
      if (q.row_version !== body.rowVersion) {
        rejectStale(q, userId, { criterionId: cid, ...req.body }, 'criteria:update');
        return { kind: 'conflict', qid: q.id };
      }
      const nextLabel = body.label ?? row.label;
      const nextMax = body.maxScore ?? row.max_score;
      const nextScore = 'score' in body ? (body.score ?? null) : row.score;
      if (nextScore != null) {
        if (nextScore < 0 || nextScore > nextMax)
          return { kind: 'invalid', reason: `점수는 0~${nextMax} 범위여야 합니다.` };
        if (!isHalfStep(nextScore)) return { kind: 'invalid', reason: '점수는 0.5 간격이어야 합니다.' };
      }
      if (!isHalfStep(nextMax)) return { kind: 'invalid', reason: '배점은 0.5 간격이어야 합니다.' };
      if (nextLabel === row.label && nextMax === row.max_score && nextScore === row.score)
        return { kind: 'ok', qid: row.question_id }; // 멱등
      const before = getCriteria(q.id);
      const after = before.map((c) =>
        c.id === cid ? { ...c, label: nextLabel, max_score: nextMax, score: nextScore } : c,
      );
      const cap = capProblem(q, before, after);
      if (cap) return { kind: 'invalid', reason: cap };
      if (q.scoring_mode === 'composite') {
        const total = totalProblem(q, compositeTotal(before).score, compositeTotal(after).score);
        if (total) return { kind: 'invalid', reason: total };
      }
      db.prepare(
        'UPDATE question_criterion SET label = ?, max_score = ?, score = ? WHERE id = ?',
      ).run(nextLabel, nextMax, nextScore, cid);
      logChange(db, {
        actorId: userId,
        entity: 'question_criterion',
        entityId: cid,
        action: 'update',
        before: { label: row.label, maxScore: row.max_score, score: row.score },
        after: { label: nextLabel, maxScore: nextMax, score: nextScore },
      });
      afterCriteriaChange(q.id, userId);
      return { kind: 'ok', qid: row.question_id };
    })();
    respond(res, outcome);
  });

  // ---------- DELETE /api/questions/criteria/:cid ----------
  router.delete('/questions/criteria/:cid', editor, once, (req, res) => {
    const cid = parseCid(req.params.cid, res);
    if (cid == null) return;
    const parsed = criterionDeleteSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const row = db
        .prepare('SELECT * FROM question_criterion WHERE id = ? AND deleted_at IS NULL')
        .get(cid) as CriterionRow | undefined;
      if (!row) return { kind: 'not_found' };
      const q = getQuestion(row.question_id);
      if (!q) return { kind: 'not_found' };
      if (q.row_version !== parsed.data.rowVersion) {
        rejectStale(q, userId, { criterionId: cid, ...req.body }, 'criteria:delete');
        return { kind: 'conflict', qid: q.id };
      }
      const before = getCriteria(q.id);
      // 하위 항목도 함께 지운다: 상위 항목이 다시 리프가 되면 그 배점, 점수가 합산에 돌아온다
      const after = before.filter((c) => c.id !== cid && c.parent_id !== cid);
      const cap = capProblem(q, before, after);
      if (cap) return { kind: 'invalid', reason: cap };
      if (q.scoring_mode === 'composite') {
        const total = totalProblem(q, compositeTotal(before).score, compositeTotal(after).score);
        if (total) return { kind: 'invalid', reason: total };
      }
      const now = new Date().toISOString();
      // 하위 항목도 함께 soft delete (부모 없는 리프로 승격돼 이중 합산되는 것 방지)
      db.prepare(
        `UPDATE question_criterion SET deleted_at = ?
         WHERE deleted_at IS NULL AND (id = ? OR parent_id = ?)`,
      ).run(now, cid, cid);
      logChange(db, {
        actorId: userId,
        entity: 'question_criterion',
        entityId: cid,
        action: 'delete',
        before: row,
      });
      afterCriteriaChange(q.id, userId);
      return { kind: 'ok', qid: row.question_id };
    })();
    respond(res, outcome);
  });

  // ---------- PUT /api/questions/:id/auto-rule ----------
  router.put('/questions/:id/auto-rule', editor, once, (req, res) => {
    const id = parseQid(req.params.id, res);
    if (id == null) return;
    const parsed = autoRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const body = parsed.data;
    const valid = validateBands(body.bands);
    if (!valid.ok) {
      res.status(400).json({ error: 'validation', details: valid.reason });
      return;
    }
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const q = getQuestion(id);
      if (!q) return { kind: 'not_found' };
      if (q.row_version !== body.rowVersion) {
        rejectStale(q, userId, req.body, 'auto-rule');
        return { kind: 'conflict', qid: id };
      }
      if (body.sourceMetricKey != null) {
        const metric = getMetric(body.sourceMetricKey, id);
        if (!metric)
          return { kind: 'invalid', reason: '문항이 속한 주기에 해당 키의 기관 지표가 없습니다.' };
        if (metric.value_type === 'text')
          return { kind: 'invalid', reason: '텍스트 형식 지표는 자동배점에 연결할 수 없습니다.' };
      }
      if (q.max_score != null) {
        const over = valid.sorted.find((b) => b.score > q.max_score!);
        if (over) return { kind: 'invalid', reason: `구간 점수가 배점(${q.max_score})을 초과합니다.` };
      }
      const now = new Date().toISOString();
      const existing = getRule(id);
      let ruleId: number;
      if (existing) {
        db.prepare('UPDATE auto_rule SET source_metric_key = ?, updated_at = ? WHERE id = ?').run(
          body.sourceMetricKey,
          now,
          existing.rule.id,
        );
        db.prepare('DELETE FROM auto_rule_band WHERE auto_rule_id = ?').run(existing.rule.id);
        ruleId = existing.rule.id;
      } else {
        const info = db
          .prepare(
            'INSERT INTO auto_rule (question_id, source_metric_key, created_at, updated_at) VALUES (?, ?, ?, ?)',
          )
          .run(id, body.sourceMetricKey, now, now);
        ruleId = Number(info.lastInsertRowid);
      }
      const insertBand = db.prepare(
        'INSERT INTO auto_rule_band (auto_rule_id, lower, upper, score, sort) VALUES (?, ?, ?, ?, ?)',
      );
      valid.sorted.forEach((b, i) => insertBand.run(ruleId, b.lower, b.upper, b.score, i + 1));
      logChange(db, {
        actorId: userId,
        entity: 'auto_rule',
        entityId: ruleId,
        action: existing ? 'update' : 'create',
        before: existing
          ? { sourceMetricKey: existing.rule.source_metric_key, bands: existing.bands }
          : undefined,
        after: { questionId: id, sourceMetricKey: body.sourceMetricKey, bands: valid.sorted },
      });
      // 규칙 변경 → 기존 계산 스냅샷은 재검토 대상 (조용한 재계산 금지 — A-3)
      db.prepare('UPDATE auto_score_state SET stale = 1 WHERE question_id = ?').run(id);
      touchQuestion(id, userId);
      return { kind: 'ok', qid: id };
    })();
    respond(res, outcome);
  });

  // ---------- POST /api/questions/:id/auto-rule/compute ----------
  // 최초 계산·재계산·stale 검수의 '원클릭 확정' 공용 경로. 스냅샷을 동결 보관한다.
  // 확인 필요 화면은 미리 본 새 점수와 지표(expectedScore, expectedMetric*)를 보낸다: 지금 계산과 다르면 409 (CS-04, R2-15).
  // 점수가 같아도 확정은 사건이라 늘 기록하고 버전을 올린다(PRE-14).
  // 직접 입력한 점수가 있으면 화면이 고른 것(override)만 한다: 고르지 않은 요청이 그 점수를 지우지 않게 거부한다(R2-14).
  router.post('/questions/:id/auto-rule/compute', editor, once, (req, res) => {
    const id = parseQid(req.params.id, res);
    if (id == null) return;
    const parsed = computeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const body = parsed.data;
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const q = getQuestion(id);
      if (!q) return { kind: 'not_found' };
      if (q.row_version !== body.rowVersion) {
        rejectStale(q, userId, req.body, 'auto-rule/compute');
        return { kind: 'conflict', qid: id };
      }
      if (q.scoring_mode !== 'auto')
        return { kind: 'invalid', reason: '자동배점 모드 문항이 아닙니다.' };
      // 미바인딩(규칙 없음/키 해제)이어도 확정은 가능해야 한다 — 검수 큐의 stale 항목이
      // '입력값 없음'으로 원클릭 확정되지 못하고 영구 잔류하는 것 방지
      const ev = evaluateAutoScore(db, id, q.max_score);
      const metricValue = ev.metric?.value ?? null;
      const current = {
        computedScore: ev.computed,
        metricId: ev.metric?.id ?? null,
        metricVersion: ev.metric?.row_version ?? null,
        metricUnit: ev.metric?.unit ?? null,
        metricValue,
      };
      const moved = (expected: unknown, now: unknown): boolean => expected !== undefined && expected !== now;
      if (
        moved(body.expectedScore, current.computedScore) ||
        moved(body.expectedMetricId, current.metricId) ||
        moved(body.expectedMetricVersion, current.metricVersion) ||
        moved(body.expectedMetricUnit, current.metricUnit) ||
        moved(body.expectedMetricValue, current.metricValue)
      ) {
        rejectStale(q, userId, req.body, 'auto-rule/compute', { ...current, reason: '본 지표나 새 점수가 지금과 다름' });
        return { kind: 'conflict', qid: id, extra: current };
      }
      const overridden = q.score_overridden === 1;
      if (overridden && body.override === undefined)
        return {
          kind: 'invalid',
          reason:
            '직접 입력한 점수가 있는 문항입니다. 화면을 새로고침한 뒤 입력한 점수로 확정할지, 계산값으로 바꿀지 고르세요.',
        };
      if (!overridden && body.override === 'keep')
        return { kind: 'invalid', reason: '직접 입력한 점수가 없는 문항입니다.' };
      const keep = overridden && body.override === 'keep';
      if (keep && !scoreWithinMax(q.score, q.max_score))
        return {
          kind: 'invalid',
          reason: `${scoreRangeMessage(q.score as number, q.max_score)} 문항에서 점수를 고친 뒤 확정하세요.`,
        };
      // 저장할 수 없는 계산값(배점을 넘는 구간표 등)이어도 입력한 점수로 확정하는 데는 지장이 없다
      if (ev.problem && !keep) return { kind: 'invalid', reason: ev.problem };
      const ruleInfo = ev.ruleInfo;
      const metric = ev.metric;
      const computed = ev.problem ? null : ev.computed;
      const now = new Date().toISOString();
      // 미바인딩/지표 없음/값 없음 → computed=NULL = '입력값 없음' (0점·만점 아님 — A-3)

      const metricSnapshot = JSON.stringify({
        metricKey: ev.bound ? ruleInfo!.rule.source_metric_key : null,
        label: metric?.label ?? null,
        value: metricValue,
        unit: metric?.unit ?? null,
        capturedAt: now,
      });
      const bands = (ruleInfo?.bands ?? []).map((b) => ({ lower: b.lower, upper: b.upper, score: b.score }));
      const prevState = getState(id);
      db.prepare(
        `INSERT INTO auto_score_state
           (question_id, metric_snapshot_json, band_snapshot_json, computed_score, stale, computed_at)
         VALUES (?, ?, ?, ?, 0, ?)
         ON CONFLICT(question_id) DO UPDATE SET
           metric_snapshot_json = excluded.metric_snapshot_json,
           band_snapshot_json = excluded.band_snapshot_json,
           computed_score = excluded.computed_score,
           stale = 0,
           computed_at = excluded.computed_at`,
      ).run(id, metricSnapshot, JSON.stringify(bands), computed, now);
      const confirmed = prevState?.stale === 1 ? { staleConfirmed: true } : {};
      if (keep) {
        // 입력한 점수로 확정: 지금 지표와 구간표를 본 것으로만 기록한다. 점수와 직접 입력 표시는 그대로
        writeQuestionScore(
          q,
          q.score,
          userId,
          'override_kept',
          { computedScore: computed, metricValue, bands, ...confirmed },
          true,
        );
        return { kind: 'ok', qid: id };
      }
      // 계산값으로 확정 = override 해제
      if (overridden) db.prepare('UPDATE question SET score_overridden = 0 WHERE id = ?').run(id);
      writeQuestionScore(
        getQuestion(id)!,
        computed,
        userId,
        'auto_compute',
        {
          metricValue,
          bands,
          ...confirmed,
          ...(overridden ? { overrideCleared: true } : {}),
        },
        true,
      );
      return { kind: 'ok', qid: id };
    })();
    respond(res, outcome);
  });

  // ---------- POST /api/questions/:id/scoring-override ----------
  // 자동 점수 수기 수정 — 명시적 override, 사유 필수 (A-4)
  router.post('/questions/:id/scoring-override', editor, once, (req, res) => {
    const id = parseQid(req.params.id, res);
    if (id == null) return;
    const parsed = overrideSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const body = parsed.data;
    const userId = req.user!.id;
    const outcome = db.transaction((): Outcome => {
      const q = getQuestion(id);
      if (!q) return { kind: 'not_found' };
      if (q.row_version !== body.rowVersion) {
        rejectStale(q, userId, req.body, 'scoring-override');
        return { kind: 'conflict', qid: id };
      }
      if (q.scoring_mode !== 'auto')
        return { kind: 'invalid', reason: '자동배점 문항만 점수를 직접 고칠 수 있습니다.' };
      if (q.max_score == null && body.score > 0)
        return { kind: 'invalid', reason: '배점이 설정되지 않은 문항에는 점수를 입력할 수 없습니다.' };
      if (!scoreWithinMax(body.score, q.max_score))
        return { kind: 'invalid', reason: `점수는 배점(${q.max_score}) 이하여야 합니다.` };
      if (!isHalfStep(body.score))
        return { kind: 'invalid', reason: '점수는 0.5 간격이어야 합니다.' };
      db.prepare('UPDATE question SET score_overridden = 1 WHERE id = ?').run(id);
      writeQuestionScore(getQuestion(id)!, body.score, userId, 'override', {
        reason: body.reason,
      });
      return { kind: 'ok', qid: id };
    })();
    respond(res, outcome);
  });

  return router;
}
