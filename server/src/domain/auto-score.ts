/**
 * 자동배점 계산 (설계서 §2 채점 정합 auto, A-3). 확정(POST auto-rule/compute)과 확인 필요 화면의
 * '현재 점수 → 새 점수' 미리보기가 같은 함수를 써서, 책임자가 본 값과 확정되는 값이 어긋나지 않게 한다(CS-04).
 * - 지표는 문항이 속한 주기에서 찾는다: 2027 문항은 2027 지표를 본다(현재 주기 아님).
 * - 지표 미입력(value NULL), 미바인딩은 '입력값 없음'(computed NULL): 0점, 만점이 아니라 계산 불가.
 * - 계산값이 문항 배점을 넘거나 배점이 없으면 저장할 수 없다(SCO-01: 배점이 줄어든 뒤 옛 구간표로 다시 계산).
 */
import type Database from 'better-sqlite3';
import { scoreWithinMax } from './scoring.js';

export interface AutoRuleRow {
  id: number;
  question_id: number;
  source_metric_key: string | null;
}

export interface BandRow {
  id: number;
  auto_rule_id: number;
  lower: number | null;
  upper: number | null;
  score: number;
  sort: number;
}

export interface MetricRow {
  id: number;
  metric_key: string;
  label: string;
  value: string | null;
  unit: string | null;
  value_type: 'number' | 'integer' | 'text';
  row_version: number;
}

export function getAutoRule(
  db: Database.Database,
  questionId: number,
): { rule: AutoRuleRow; bands: BandRow[] } | null {
  const rule = db
    .prepare('SELECT id, question_id, source_metric_key FROM auto_rule WHERE question_id = ?')
    .get(questionId) as AutoRuleRow | undefined;
  if (!rule) return null;
  const bands = db
    .prepare('SELECT * FROM auto_rule_band WHERE auto_rule_id = ? ORDER BY sort, id')
    .all(rule.id) as BandRow[];
  return { rule, bands };
}

/** 문항이 속한 주기의 지표 (soft delete 제외) */
export function getQuestionMetric(
  db: Database.Database,
  key: string,
  questionId: number,
): MetricRow | undefined {
  const scope = db
    .prepare(
      `SELECT c.cycle_id AS cycleId FROM question q
       JOIN category c ON c.id = q.category_id WHERE q.id = ?`,
    )
    .get(questionId) as { cycleId: number } | undefined;
  if (!scope) return undefined;
  return db
    .prepare(
      `SELECT id, metric_key, label, value, unit, value_type, row_version FROM org_metric
       WHERE cycle_id = ? AND metric_key = ? AND deleted_at IS NULL`,
    )
    .get(scope.cycleId, key) as MetricRow | undefined;
}

/**
 * 직접 입력한 점수(question.score_overridden = 1)의 사유. 따로 저장하는 칸이 없고 변경 이력에만 있다.
 * 표시는 계산이나 채점 방식 변경이 지우므로, 켜져 있으면 마지막 직접 입력 기록이 곧 지금 점수의 사유다.
 */
export function overrideReasonOf(db: Database.Database, questionId: number): string | null {
  const row = db
    .prepare(
      `SELECT json_extract(after_json, '$.reason') AS reason FROM change_log
       WHERE entity = 'question' AND entity_id = ? AND action = 'update'
         AND json_extract(after_json, '$.via') = 'override'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(questionId) as { reason: string | null } | undefined;
  return row?.reason ?? null;
}

/** [lower, upper) 반개구간에서 값이 속한 구간의 점수 (전 구간 커버 전제) */
export function bandScoreFor(
  bands: { lower: number | null; upper: number | null; score: number }[],
  v: number,
): number | null {
  for (const b of bands) {
    const geLower = b.lower === null || v >= b.lower;
    const ltUpper = b.upper === null || v < b.upper;
    if (geLower && ltUpper) return b.score;
  }
  return null;
}

export interface AutoEvaluation {
  ruleInfo: { rule: AutoRuleRow; bands: BandRow[] } | null;
  /** 지표 키가 연결돼 있음 */
  bound: boolean;
  metric: MetricRow | undefined;
  /** 지금 지표와 구간표로 낸 점수. NULL = 입력값 없음 */
  computed: number | null;
  /** 계산하거나 저장할 수 없는 사유(확정 요청의 400 메시지, 미리보기 안내). 없으면 null */
  problem: string | null;
}

/** 지금 지표값, 구간표, 문항 배점으로 자동 점수를 낸다(쓰기 없음) */
export function evaluateAutoScore(
  db: Database.Database,
  questionId: number,
  maxScore: number | null,
): AutoEvaluation {
  const ruleInfo = getAutoRule(db, questionId);
  const key = ruleInfo?.rule.source_metric_key ?? null;
  const bound = key != null;
  const metric = key != null ? getQuestionMetric(db, key, questionId) : undefined;
  const base = { ruleInfo, bound, metric };
  if (!ruleInfo || !metric || metric.value == null) return { ...base, computed: null, problem: null };
  if (ruleInfo.bands.length === 0) return { ...base, computed: null, problem: '구간표가 비어 있습니다.' };
  const v = Number(metric.value);
  if (!Number.isFinite(v)) return { ...base, computed: null, problem: '지표 값이 숫자가 아닙니다.' };
  const computed = bandScoreFor(ruleInfo.bands, v);
  if (computed == null)
    return {
      ...base,
      computed: null,
      problem: '지금 지표 값이 들어갈 구간이 구간표에 없습니다. 구간표를 다시 저장하세요.',
    };
  if (!scoreWithinMax(computed, maxScore))
    return {
      ...base,
      computed,
      problem:
        maxScore == null
          ? '배점이 없는 문항이라 자동 점수를 저장할 수 없습니다.'
          : `구간 점수(${computed})가 문항 배점(${maxScore})을 넘습니다. 구간표를 배점 안으로 고쳐 저장한 뒤 다시 계산하세요.`,
    };
  return { ...base, computed, problem: null };
}
