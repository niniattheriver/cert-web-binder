/**
 * v1.5 Phase 1 API 계약 — 결과 요약(/summary)·기관 정보(/org)·검수 큐 집계(/review)
 * fetch 래퍼는 api.ts 규약과 동일: 401 → /login 리다이렉트, 409 → ConflictError.
 */
import {
  ApiError,
  ConflictError,
  type ActiveCycle,
  type AnswerChoice,
  type ApiErrorBody,
  type AppSettings,
  type QuestionListItem,
  type QuestionType,
} from './api';
import { withContextScope, withScope, type CycleScope } from './cycleScope';

// ── 결과 요약 ────────────────────────────────────────────────────────────────

export interface SummaryItem {
  id: number;
  questionNo: string;
  body: string;
  maxScore: number | null;
  answerChoice: AnswerChoice | null;
  score: number | null;
  /** 해당없음 허용, 채점 방식과 상태: 점수 칸 글자(status.ts scoreLabel)가 쓴다 */
  allowNa: boolean;
  scoringMode?: QuestionListItem['scoringMode'];
  grading?: QuestionListItem['grading'];
  leafSumMismatch?: boolean;
  findingsText: string | null;
  questionType: QuestionType | null;
  gradeSymbol: string | null;
  deducted: boolean;
  hasFindings: boolean;
  /** 예→만점 자동 채움 후 미확인 (Phase 2) */
  autofilled: boolean;
}

export interface SummaryCategory {
  id: number;
  code: string;
  name: string;
  items: SummaryItem[];
}

export interface SummaryResponse {
  /** 요약한 주기 (?year=, ?cycle= 로 고른 연도, 없으면 현재 주기) */
  activeCycle: ActiveCycle | null;
  totals: { total: number; deducted: number; findings: number; autofilled: number };
  categories: SummaryCategory[];
}

export function fetchSummary(scope?: CycleScope | null): Promise<SummaryResponse> {
  return request<SummaryResponse>(withScope('/api/summary', scope));
}

// ── 기관 정보 ────────────────────────────────────────────────────────────────

export type MetricValueType = 'number' | 'integer' | 'text';

export interface OrgMetric {
  id: number;
  metricKey: string;
  label: string;
  value: string | null; // NULL = '입력값 없음' (0 아님)
  unit: string | null;
  valueType: MetricValueType;
  rowVersion: number;
  updatedAt: string;
  updatedByName: string | null;
}

export interface OrgResponse {
  settings: AppSettings;
  /** 현재 주기 */
  activeCycle: ActiveCycle | null;
  /** 지표를 보여 주는 주기 (scope 로 고른 연도, 없으면 현재 주기) */
  cycle?: ActiveCycle | null;
  metrics: OrgMetric[];
}

/** 기관 정보와 그 연도의 기관 지표 (scope: 연도, 주기, 문항의 주기) */
export function fetchOrg(scope?: CycleScope | null): Promise<OrgResponse> {
  return request<OrgResponse>(withScope('/api/org', scope));
}

/** 관리자: 기존 주기를 현재 주기로 지정 (change_log 기록) */
export function setActiveCycle(cycleId: number): Promise<{ activeCycle: ActiveCycle; changed: boolean }> {
  return request<{ activeCycle: ActiveCycle; changed: boolean }>('/api/org/active-cycle', {
    method: 'PUT',
    jsonBody: { cycleId },
  });
}

export function patchOrgSettings(input: {
  orgName?: string;
  systemName?: string;
}): Promise<{ settings: AppSettings }> {
  return request<{ settings: AppSettings }>('/api/org/settings', {
    method: 'PATCH',
    jsonBody: input,
  });
}

export interface CreateMetricInput {
  metricKey: string;
  label: string;
  unit?: string | null;
  valueType?: MetricValueType;
  value?: string | null;
}

/** 지표 신설: scope 로 고른 연도의 주기에 둔다 (없으면 현재 주기) */
export function createOrgMetric(input: CreateMetricInput, scope?: CycleScope | null): Promise<OrgMetric> {
  return request<OrgMetric>(withScope('/api/org/metrics', scope), { method: 'POST', jsonBody: input });
}

export function patchOrgMetric(
  id: number,
  input: { rowVersion: number; label?: string; unit?: string | null; value?: string | null },
): Promise<OrgMetric> {
  return request<OrgMetric>(`/api/org/metrics/${id}`, { method: 'PATCH', jsonBody: input });
}

/** 지표 삭제: 화면이 본 버전과 연도를 함께 보낸다. 그사이 달라졌으면 409 (server: 지금 행과 그 연도) */
export function deleteOrgMetric(id: number, seen: { rowVersion: number; cycleId: number }): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/org/metrics/${id}`, { method: 'DELETE', jsonBody: seen });
}

// ── 검수 큐 집계 ─────────────────────────────────────────────────────────────

export interface ReviewDocSummary {
  documentId: number;
  code: string | null;
  title: string;
  versionId: number;
  versionLabel: string;
  needsReview: number;
}

/** 자동배점 stale 항목 — 지표/구간 변경 후 미확정 (Phase 3a. newScore null = 입력값 없음) */
export interface ReviewAutoStaleItem {
  questionId: number;
  questionNo: string;
  categoryId: number;
  currentScore: number | null;
  /** currentScore 가 사람이 직접 입력한 점수: 확정할 때 유지할지 계산값으로 바꿀지 고른다(R2-14) */
  scoreOverridden: boolean;
  /** 직접 입력한 사유(변경 이력의 마지막 기록) */
  overrideReason: string | null;
  newScore: number | null;
  metricKey: string | null;
  metricLabel: string | null;
  metricValue: string | null;
  /** 본 지표의 정체(없으면 null): 확정 요청에 그대로 보낸다(R2-15) */
  metricId: number | null;
  metricVersion: number | null;
  metricUnit: string | null;
  /** 목록을 읽은 시점의 문항 버전: 확정 요청에 그대로 보낸다(CS-04) */
  rowVersion: number;
  /** stale: 지표나 구간표가 바뀐 뒤 미확정, uncomputed: 첫 계산 전에 직접 입력한 점수 */
  pending: 'stale' | 'uncomputed';
  /** 확정할 수 없는 사유(배점을 넘는 구간표 등). 있으면 문항에서 고친다 */
  problem: string | null;
}

/** 재확인(needs_recheck) 문항 — 개정·재인입·배점/유형 편차 (Phase 3b) */
export interface ReviewRecheckItem {
  questionId: number;
  questionNo: string;
  categoryId: number;
  categoryCode: string;
  revisionNote: string | null;
  /** 채점 방식, 선택, 해당없음 허용, 상태: 점수 칸 글자(status.ts scoreLabel)가 쓴다 */
  scoringMode?: QuestionListItem['scoringMode'];
  answerChoice: AnswerChoice | null;
  allowNa: boolean;
  grading?: QuestionListItem['grading'];
  leafSumMismatch?: boolean;
  score: number | null;
  maxScore: number | null;
  /** 목록을 읽은 시점의 문항 버전: 해소 요청에 그대로 보낸다(REV-01) */
  rowVersion: number;
  /** 확인 완료 전에 문항에서 고칠 것(배점을 벗어난 점수 등). 없으면 null */
  blocker: string | null;
}

export interface ReviewSummaryResponse {
  /** 재확인, 자동배점 목록의 주기 (scope 로 고른 연도, 없으면 현재 주기). 근거 연결 축은 전역 */
  cycle?: ActiveCycle | null;
  total: number;
  docs: ReviewDocSummary[];
  autoStale: ReviewAutoStaleItem[];
  recheck: ReviewRecheckItem[];
}

/**
 * 재확인 해소: 명시적 사용자 액션 (인입은 켜기만 함). 목록이 준 rowVersion 을 보낸다.
 * 그 뒤 문항이 바뀌었으면 409(ConflictError), 못 본 변경을 덮어 끄지 않는다(REV-01).
 */
export function resolveRecheck(questionId: number, rowVersion: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/questions/${questionId}/recheck-resolve`, {
    method: 'POST',
    jsonBody: { rowVersion },
  });
}

export function fetchReviewSummary(scope?: CycleScope | null): Promise<ReviewSummaryResponse> {
  return request<ReviewSummaryResponse>(withScope('/api/review/summary', scope));
}

/** 상단 배지의 확인 필요 수: 보는 화면의 연도에 주기가 없으면 현재 주기의 수 */
export function fetchReviewBadge(scope?: CycleScope | null): Promise<ReviewSummaryResponse> {
  return request<ReviewSummaryResponse>(withContextScope('/api/review/summary', scope));
}

// ── 근거 추천 (v1.5 Phase 5 — C-1) ──────────────────────────────────────────

export interface EvidenceSuggestHit {
  documentId: number;
  versionId: number;
  docTitle: string;
  pageNo: number;
  snippet: string;
  /** 동시에 일치한 검색 키워드 수 (높을수록 상위) */
  matched: number;
  /** 판본 원본 형식과 쪽 이름표 */
  fileKind?: import('./api').FileKind;
  pageLabel?: string | null;
}

export interface EvidenceSuggestResponse {
  keywords: string[];
  hits: EvidenceSuggestHit[];
}

export function suggestEvidence(questionId: number): Promise<EvidenceSuggestResponse> {
  return request<EvidenceSuggestResponse>(`/api/questions/${questionId}/evidence-suggest`);
}

// ── 사용자 계정 관리 (v1.5 — admin 전용) ────────────────────────────────────

export type UserRole = 'admin' | 'editor' | 'viewer';

export interface ManagedUser {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  active: boolean;
  expiresAt: string | null;
  isSelf: boolean;
}

export function fetchUsers(): Promise<{ users: ManagedUser[] }> {
  return request<{ users: ManagedUser[] }>('/api/admin/users');
}

export function createUser(input: {
  username: string;
  displayName: string;
  role: UserRole;
  password?: string;
  expiresAt?: string;
}): Promise<{ user: ManagedUser; password: string; generated: boolean }> {
  return request('/api/admin/users', { method: 'POST', jsonBody: input });
}

export function patchUser(
  id: number,
  input: { displayName?: string; role?: UserRole; active?: boolean; expiresAt?: string | null },
): Promise<{ user: ManagedUser }> {
  return request(`/api/admin/users/${id}`, { method: 'PATCH', jsonBody: input });
}

export function resetUserPassword(
  id: number,
  password?: string,
): Promise<{ password: string; generated: boolean }> {
  return request(`/api/admin/users/${id}/reset-password`, {
    method: 'POST',
    jsonBody: password ? { password } : {},
  });
}

export function changeMyPassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean }> {
  return request('/api/auth/change-password', {
    method: 'POST',
    jsonBody: { currentPassword, newPassword },
  });
}

// ── fetch 래퍼 (api.ts 규약과 동일) ──────────────────────────────────────────

interface Opts {
  method?: string;
  jsonBody?: unknown;
}

async function request<T>(path: string, opts: Opts = {}): Promise<T> {
  const init: RequestInit = { method: opts.method ?? 'GET', credentials: 'same-origin' };
  if (opts.jsonBody !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.jsonBody);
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
  // details: 서버 자작 문자열 또는 zod issues 배열 — 배열이면 첫 issue의 한국어 message를 사용
  const d = errBody?.details;
  const firstIssueMsg =
    Array.isArray(d) && typeof (d[0] as { message?: unknown } | undefined)?.message === 'string'
      ? (d[0] as { message: string }).message
      : null;
  const detail = typeof d === 'string' ? d : firstIssueMsg;
  throw new ApiError(res.status, errBody, detail ?? `요청에 실패했습니다. (HTTP ${res.status})`);
}
