/**
 * 검수 큐 라우트 (v1.5 Phase 1·3a·3b — 설계서 §4 #15 통합 검수 큐)
 * - GET /api/review/summary → 확인 필요 항목 전역 집계:
 *     · 문서별 needs_review/unresolved 앵커 건수 (Phase 1 — 재앵커)
 *     · 자동배점 stale 문항 — "현재점→새점" diff (Phase 3a)
 *     · needs_recheck 문항 — 개정/재인입/배점·유형 편차 (Phase 3b — 재인입 축)
 *   상단 네비 미처리 배지 = 세 축의 합. viewer 열람 가능. 유형 필터는 웹이 담당.
 * - POST /api/questions/:id/recheck-resolve → 재확인 해소 (editor, change_log —
 *   전용 엔드포인트: 일반 PATCH 는 simple 채점 검증을 태워 재확인 대상(배점 초과 등)이 400에 막힘)
 *   목록이 준 rowVersion 을 함께 보낸다: 그 뒤 문항이 바뀌었으면 409(못 본 변경을 덮어 끄지 않음, REV-01).
 *   점수가 배점을 벗어났거나 해당없음을 고를 수 없게 된 채로는 끌 수 없다(SCO-01, SCO-02).
 */
import type Database from 'better-sqlite3';
import { Router } from 'express';
import { z } from 'zod';
import { logChange } from '../db/change-log.js';
import { resolveCycleScope } from '../db/cycles.js';
import { evaluateAutoScore, overrideReasonOf } from '../domain/auto-score.js';
import { autoPendingSql, gradingStateSql, leafSumMismatchSql, type GradingState } from '../domain/completion.js';
import { recheckBlocker } from '../domain/scoring.js';
import { requireAuth, requireEditor } from '../middleware/auth.js';
import { openReviewAnchorsSql } from './readiness.js';

interface ReviewDocRow {
  document_id: number;
  code: string | null;
  title: string;
  version_id: number;
  version_label: string;
  needs_review: number;
}

interface StaleRow {
  question_id: number;
  question_no: string;
  category_id: number;
  current_score: number | null;
  score_overridden: number;
  max_score: number | null;
  row_version: number;
  has_state: number;
}

interface RecheckRow {
  question_id: number;
  question_no: string;
  category_id: number;
  category_code: string;
  revision_note: string | null;
  score: number | null;
  max_score: number | null;
  row_version: number;
  scoring_mode: 'simple' | 'composite' | 'auto';
  answer_choice: 'yes' | 'no' | 'na' | null;
  allow_na: number;
  needs_recheck: number;
  /** 아래 둘은 목록 조회에서만 싣는다 */
  grading?: GradingState;
  leaf_sum_mismatch?: number;
}

/** 버전을 보내지 않는 요청(업데이트하기 전부터 열려 있던 화면)의 안내. 화면이 이 문장을 그대로 보인다 */
const resolveSchema = z.object({
  rowVersion: z
    .number({ error: '이 화면은 업데이트하기 전에 열린 것이라 저장하지 않았습니다. 화면을 새로 고친 뒤 다시 하세요.' })
    .int()
    .min(1),
});

const blockerOf = (r: RecheckRow): string | null =>
  recheckBlocker({
    scoringMode: r.scoring_mode,
    answerChoice: r.answer_choice,
    score: r.score,
    maxScore: r.max_score,
    allowNa: r.allow_na === 1,
  });

export function createReviewRouter(db: Database.Database): Router {
  const router = Router();
  const auth = requireAuth(db);
  const editor = requireEditor(db);

  router.get('/review/summary', auth, (req, res) => {
    // 범위 주기: ?cycle=, ?year=, ?question=, ?category=, 기본 현재 주기 (cycle-scope-4). 앵커 축은 전역 그대로
    const scope = resolveCycleScope(db, req.query, { fallback: req.query.fallback === '1' });
    if (!scope.ok) {
      res.status(400).json({ error: 'validation', details: scope.error });
      return;
    }
    const cycle = scope.cycle;
    const docs = db
      .prepare(
        `SELECT d.id AS document_id, d.code, d.title,
                dv.id AS version_id, dv.version_label,
                COUNT(pa.id) AS needs_review
         ${openReviewAnchorsSql}
         GROUP BY d.id
         ORDER BY needs_review DESC, d.title`,
      )
      .all() as ReviewDocRow[];
    const anchorTotal = docs.reduce((sum, r) => sum + r.needs_review, 0);

    // 자동배점 확인 대기: stale 스냅샷과 지표를 연결하고 첫 계산 전에 점수를 직접 입력한 문항.
    // '새 점수'는 확정(compute)과 같은 함수로, 문항이 속한 주기의 지표로 미리 계산한다(CS-04).
    // 확정 요청은 여기서 준 rowVersion, newScore, 지표(id, 버전, 단위, 값)를 그대로 보내고, 그 사이 바뀌었으면 409.
    // 범위 주기의 문항만 (cycle-scope-4). 지표는 evaluateAutoScore 가 문항이 속한 주기의 것을 쓴다
    const staleRows = cycle
      ? (db
          .prepare(
            `SELECT q.id AS question_id, q.question_no, q.category_id, q.score AS current_score,
                    q.score_overridden, q.max_score, q.row_version,
                    EXISTS (SELECT 1 FROM auto_score_state s WHERE s.question_id = q.id) AS has_state
             FROM question q
             JOIN category c ON c.id = q.category_id AND c.deleted_at IS NULL AND c.cycle_id = ?
             WHERE q.deleted_at IS NULL AND ${autoPendingSql('q')}
             ORDER BY q.question_no`,
          )
          .all(cycle.id) as StaleRow[])
      : [];
    const autoStale = staleRows.map((r) => {
      const ev = evaluateAutoScore(db, r.question_id, r.max_score);
      return {
        questionId: r.question_id,
        questionNo: r.question_no,
        categoryId: r.category_id,
        currentScore: r.current_score,
        // 직접 입력한 점수와 그 사유: 첫 계산 전이어도 보여 주고, 확정할 때 유지할지 바꿀지 고르게 한다(R2-14)
        scoreOverridden: r.score_overridden === 1,
        overrideReason: r.score_overridden === 1 ? overrideReasonOf(db, r.question_id) : null,
        newScore: ev.computed, // null = 입력값 없음(계산 불가): 0점이나 만점이 아님
        metricKey: ev.ruleInfo?.rule.source_metric_key ?? null,
        metricLabel: ev.metric?.label ?? null,
        metricValue: ev.metric?.value ?? null,
        // 본 지표의 정체: 확정 요청이 그대로 보내고, 그 사이 다른 지표로 바뀌었으면 409 (R2-15)
        metricId: ev.metric?.id ?? null,
        metricVersion: ev.metric?.row_version ?? null,
        metricUnit: ev.metric?.unit ?? null,
        rowVersion: r.row_version,
        // stale: 지표나 구간표가 바뀐 뒤 미확정, uncomputed: 첫 계산 전에 직접 입력한 점수
        pending: r.has_state === 1 ? ('stale' as const) : ('uncomputed' as const),
        problem: ev.problem, // 확정할 수 없는 사유(배점 초과 구간표 등). 있으면 문항에서 고친다
      };
    });

    // 재확인(needs_recheck) 문항 — 개정·재인입·배점/유형 편차 (Phase 3b)
    const recheck = cycle
      ? (db
          .prepare(
            `SELECT q.id AS question_id, q.question_no, q.category_id,
                    c.code AS category_code, q.revision_note, q.score, q.max_score,
                    q.row_version, q.scoring_mode, q.answer_choice, q.allow_na, q.needs_recheck,
                    ${gradingStateSql('q')} AS grading, ${leafSumMismatchSql('q')} AS leaf_sum_mismatch
             FROM question q
             JOIN category c ON c.id = q.category_id AND c.deleted_at IS NULL
             WHERE q.needs_recheck = 1 AND q.deleted_at IS NULL AND c.cycle_id = ?
             ORDER BY c.sort, c.code, q.question_no`,
          )
          .all(cycle.id) as RecheckRow[])
      : [];

    res.json({
      cycle: cycle ? { id: cycle.id, name: cycle.name, year: cycle.year } : null,
      total: anchorTotal + autoStale.length + recheck.length,
      docs: docs.map((r) => ({
        documentId: r.document_id,
        code: r.code,
        title: r.title,
        versionId: r.version_id,
        versionLabel: r.version_label,
        needsReview: r.needs_review,
      })),
      autoStale,
      recheck: recheck.map((r) => ({
        questionId: r.question_id,
        questionNo: r.question_no,
        categoryId: r.category_id,
        categoryCode: r.category_code,
        revisionNote: r.revision_note,
        scoringMode: r.scoring_mode,
        answerChoice: r.answer_choice,
        allowNa: r.allow_na === 1,
        grading: r.grading,
        leafSumMismatch: r.leaf_sum_mismatch === 1,
        score: r.score,
        maxScore: r.max_score,
        rowVersion: r.row_version,
        blocker: blockerOf(r), // 확인 완료 전에 문항에서 고칠 것(배점을 벗어난 점수 등). 없으면 null
      })),
    });
  });

  // ---------- POST /api/questions/:id/recheck-resolve ----------
  // 재확인 해소는 명시적 사용자 액션만 (인입 경로는 켜기만 하고 절대 끄지 않음 — 조용한 자동화 금지)
  router.post('/questions/:id/recheck-resolve', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = resolveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const userId = req.user!.id;
    type Outcome =
      | { kind: 'not_found' }
      | { kind: 'conflict'; server: Record<string, unknown> }
      | { kind: 'invalid'; reason: string }
      | { kind: 'ok' };
    const outcome = db.transaction((): Outcome => {
      const row = db
        .prepare(
          `SELECT q.id AS question_id, q.question_no, q.category_id, '' AS category_code,
                  q.revision_note, q.score, q.max_score, q.row_version, q.scoring_mode,
                  q.answer_choice, q.allow_na, q.needs_recheck
           FROM question q WHERE q.id = ? AND q.deleted_at IS NULL`,
        )
        .get(id) as RecheckRow | undefined;
      if (!row) return { kind: 'not_found' };
      // 목록을 본 뒤 문항이 바뀌었으면(점수, 배점, 지적 등) 그 변경을 보지 않고 끄지 않는다(REV-01)
      if (row.row_version !== parsed.data.rowVersion) {
        logChange(db, {
          actorId: userId,
          entity: 'question',
          entityId: id,
          action: 'conflict_lost',
          before: { rowVersion: row.row_version, note: '서버 최신본 유지' },
          after: { submitted: req.body as unknown, route: 'recheck-resolve', note: '409로 거부된 재확인 해소' },
        });
        return {
          kind: 'conflict',
          server: {
            questionId: row.question_id,
            rowVersion: row.row_version,
            needsRecheck: row.needs_recheck === 1,
            score: row.score,
            maxScore: row.max_score,
          },
        };
      }
      if (row.needs_recheck === 0) return { kind: 'ok' }; // 멱등
      const blocker = blockerOf(row);
      if (blocker) return { kind: 'invalid', reason: blocker };
      db.prepare(
        `UPDATE question SET needs_recheck = 0, row_version = row_version + 1,
                             updated_at = ?, updated_by = ? WHERE id = ?`,
      ).run(new Date().toISOString(), userId, id);
      logChange(db, {
        actorId: userId,
        entity: 'question',
        entityId: id,
        action: 'recheck_resolve',
        before: { needsRecheck: 1, rowVersion: row.row_version },
        after: { needsRecheck: 0, rowVersion: row.row_version + 1 },
      });
      return { kind: 'ok' };
    })();
    if (outcome.kind === 'not_found') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (outcome.kind === 'conflict') {
      res.status(409).json({ error: 'conflict', server: outcome.server });
      return;
    }
    if (outcome.kind === 'invalid') {
      res.status(400).json({ error: 'validation', details: outcome.reason });
      return;
    }
    res.json({ ok: true });
  });

  return router;
}
