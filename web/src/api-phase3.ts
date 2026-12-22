/**
 * v1.5 Phase 3a API 계약 — 합산/자동 채점(/scoring)·준비도 진단(/readiness)
 */
import { ApiError, ConflictError, type ApiErrorBody, type SeenScore } from './api';
import { nextSaveOrder } from './saveOrder';

// ── 통합 채점 ────────────────────────────────────────────────────────────────

export type ScoringMode = 'simple' | 'composite' | 'auto';

export interface Criterion {
  id: number;
  parentId: number | null;
  sort: number;
  label: string;
  maxScore: number;
  score: number | null;
}

export interface AutoBand {
  lower: number | null;
  upper: number | null;
  score: number;
}

export interface AutoRuleInfo {
  sourceMetricKey: string | null;
  bands: AutoBand[];
  metric: {
    id: number;
    rowVersion: number;
    metricKey: string;
    label: string;
    value: string | null;
    unit: string | null;
    valueType: 'number' | 'integer' | 'text';
  } | null;
  state: { computedScore: number | null; stale: boolean; computedAt: string | null } | null;
}

export interface ScoringInfo {
  questionId: number;
  /** 문항 내용(본문, 배점, 해당없음 허용, 유형)의 확인값: 다르면 보던 문항이 아니다 */
  questionHash: string;
  /** 채점 내용의 확인값: 문항 화면이 아는 채점(QuestionFull.scoringHash)과 다르면 둘 중 하나가 옛것이다 */
  scoringHash: string;
  mode: ScoringMode;
  score: number | null;
  maxScore: number | null;
  scoreOverridden: boolean;
  /** 직접 입력한 점수의 사유(변경 이력의 마지막 기록). 직접 입력한 점수가 아니면 null */
  overrideReason: string | null;
  rowVersion: number;
  criteria: Criterion[];
  criteriaTotal: { score: number | null; maxScore: number };
  autoRule: AutoRuleInfo | null;
}

export function fetchScoring(questionId: number): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/${questionId}/scoring`);
}

// 채점 변경은 모두 화면이 본 문항 rowVersion 을 함께 보낸다. 그 사이 다른 사람이 바꿨으면 409
// (ConflictError.server = 서버 최신 ScoringInfo, 설계서 §5 동시편집, CS-05).

export function patchScoringMode(
  questionId: number,
  mode: ScoringMode,
  rowVersion: number,
  /** 화면이 본 문항과 점수: 보지 못한 점수를 지우지 않게 서버가 견준다 */
  seen: SeenScore & { questionHash: string },
): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/${questionId}/scoring-mode`, {
    method: 'PATCH',
    jsonBody: { mode, rowVersion, ...seen },
  });
}

export function createCriterion(
  questionId: number,
  input: { label: string; maxScore: number; parentId?: number | null; rowVersion: number },
): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/${questionId}/criteria`, {
    method: 'POST',
    jsonBody: input,
  });
}

export function patchCriterion(
  criterionId: number,
  input: { label?: string; maxScore?: number; score?: number | null; rowVersion: number },
): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/criteria/${criterionId}`, {
    method: 'PATCH',
    jsonBody: input,
  });
}

export function deleteCriterion(criterionId: number, rowVersion: number): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/criteria/${criterionId}`, {
    method: 'DELETE',
    jsonBody: { rowVersion },
  });
}

export function putAutoRule(
  questionId: number,
  input: { sourceMetricKey: string | null; bands: AutoBand[]; rowVersion: number },
): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/${questionId}/auto-rule`, {
    method: 'PUT',
    jsonBody: input,
  });
}

/** 화면이 본 지표(없으면 모두 null). 같은 코드와 숫자의 다른 지표로 바뀐 것도 가려낸다(R2-15) */
export interface SeenMetric {
  expectedMetricId: number | null;
  expectedMetricVersion: number | null;
  expectedMetricUnit: string | null;
  expectedMetricValue: string | null;
}

/**
 * 자동 점수 계산 확정. 화면이 본 지표를, 확인 필요 화면은 미리 본 새 점수까지 expected 로 보낸다:
 * 그 사이 지표나 구간표가 바뀌어 지금 계산이 다르면 확정하지 않고 409 (CS-04).
 * 직접 입력한 점수가 있는 문항은 override 로 고른 것을 보낸다: keep = 그 점수로 확정, replace = 계산값으로 바꿈.
 * 고르지 않으면 서버가 400 으로 거부한다(R2-14).
 */
export function computeAutoScore(
  questionId: number,
  input: SeenMetric & {
    rowVersion: number;
    expectedScore?: number | null;
    override?: 'keep' | 'replace';
  },
): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/${questionId}/auto-rule/compute`, {
    method: 'POST',
    jsonBody: input,
  });
}

export function overrideScore(
  questionId: number,
  input: { score: number; reason: string; rowVersion: number },
): Promise<ScoringInfo> {
  return request<ScoringInfo>(`/api/questions/${questionId}/scoring-override`, {
    method: 'POST',
    jsonBody: input,
  });
}

// ── 준비도 진단 (C-2) ────────────────────────────────────────────────────────

export interface ReadinessCategory {
  id: number;
  code: string;
  name: string;
  questionCount: number;
  noEvidence: number;
  autofilled: number;
  needsRecheck: number;
  metricMissing: number;
}

export interface ReadinessResponse {
  categories: ReadinessCategory[];
  totals: {
    noEvidence: number;
    autofilled: number;
    needsRecheck: number;
    metricMissing: number;
    /** 지침서 개정으로 재연결이 필요한 근거 수 — 대시보드 빨간 카드 (설계서 §4 #2) */
    anchorOpen: number;
    reviewOpen: number;
  };
}

/** cycleId 지정 시 그 연도(주기) 기준 집계. 미지정이면 현재 주기. */
export function fetchReadiness(cycleId?: number): Promise<ReadinessResponse> {
  const qs = cycleId != null ? `?cycle=${cycleId}` : '';
  return request<ReadinessResponse>(`/api/readiness${qs}`);
}

// ── fetch 래퍼 (api.ts 규약과 동일) ──────────────────────────────────────────

interface Opts {
  method?: string;
  jsonBody?: object;
}

async function request<T>(path: string, opts: Opts = {}): Promise<T> {
  const init: RequestInit = { method: opts.method ?? 'GET', credentials: 'same-origin' };
  if (opts.jsonBody !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify({ ...opts.jsonBody, ...nextSaveOrder() }); // 끊긴 연결에서 두 번 간 요청을 서버가 가린다
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, null, '서버에 연결할 수 없습니다. 서버 PC가 켜져 있는지, 네트워크가 연결되어 있는지 확인하세요.');
  }

  let parsed: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (res.ok) return parsed as T;

  const errBody = parsed && typeof parsed === 'object' ? (parsed as ApiErrorBody) : null;

  if (res.status === 401) {
    if (!window.location.pathname.startsWith('/login')) window.location.assign('/login');
    throw new ApiError(401, errBody, '로그인이 필요합니다.');
  }
  if (res.status === 409) {
    throw new ConflictError(errBody, errBody?.server ?? null);
  }
  const d = errBody?.details;
  const firstIssueMsg =
    Array.isArray(d) && typeof (d[0] as { message?: unknown } | undefined)?.message === 'string'
      ? (d[0] as { message: string }).message
      : null;
  const detail = typeof d === 'string' ? d : firstIssueMsg;
  throw new ApiError(res.status, errBody, detail ?? `요청에 실패했습니다. (HTTP ${res.status})`);
}
