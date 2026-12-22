/**
 * 자유양식 근거문서(rich_doc) API 클라이언트 (설계서 §2, §4 #8)
 * api.ts 와 나눈 파일이다. 오류 타입만 api.ts 에서 재사용.
 * - 409: ConflictError(server=서버 최신본) — 자동저장 충돌 처리에 사용.
 * - 이미지는 내용주소 첨부 업로드(POST /api/attachments) → {sha256,url}. base64 금지.
 */
import { ApiError, ConflictError, type ApiErrorBody } from './api';
import { nextSaveOrder } from './saveOrder';

// ── 타입 ──────────────────────────────────────────────────────────────────────

export interface RichDocLinkedQuestion {
  questionId: number;
  questionNo: string;
  categoryId: number;
  categoryCode: string;
  sort: number;
  note: string | null;
  /** 문항이 속한 주기(연도). 이월 뒤에는 같은 번호의 문항이 연도마다 있다 */
  cycleId: number;
  year: number | null;
  cycleName: string;
}

/** 연결 문항의 연도 표시: '2027년' (연도가 없는 주기는 주기 이름) */
export function linkedYearLabel(q: Pick<RichDocLinkedQuestion, 'year' | 'cycleName'>): string {
  return q.year != null ? `${q.year}년` : q.cycleName;
}

export interface RichDocFull {
  id: number;
  title: string;
  /** ProseMirror JSON 원본 문자열(TEXT) — 편집기 로드 시 JSON.parse */
  contentJson: string;
  contentPlain: string | null;
  rowVersion: number;
  updatedAt: string;
  updatedByName: string | null;
  questions: RichDocLinkedQuestion[];
  /** 여러 연도 문항이 함께 쓰는 문서를 고치거나 지울 때 기본으로 적용할 연도(주기 id): 현재 연도, 없으면 연결된 가장 최근 연도 */
  editCycleId: number | null;
}

/** 저장으로 다른 연도의 연결을 옮긴 사본(고치기 전 내용)과 그 사본을 쓰는 문항 */
export interface RichDocSplit {
  copyId: number;
  questions: RichDocLinkedQuestion[];
}

export interface RichDocListItem {
  id: number;
  title: string;
  updatedAt: string;
  updatedByName: string | null;
  plainPreview: string;
  questionCount: number;
}

export interface RichDocListResponse {
  docs: RichDocListItem[];
}

export interface AttachmentInfo {
  sha256: string;
  mime: string;
  size: number;
  url: string;
}

export interface CreateRichDocInput {
  title: string;
  /** ProseMirror JSON 객체 또는 문자열 — 서버가 정규화 */
  contentJson?: unknown;
  contentPlain?: string | null;
  questionId?: number;
}

export interface UpdateRichDocInput {
  rowVersion: number;
  title?: string;
  contentJson?: unknown;
  contentPlain?: string | null;
  /** 여러 연도가 함께 쓰는 문서에서 고친 내용을 받을 연도. 다른 연도 연결은 고치기 전 내용의 사본으로 남는다 */
  cycleId?: number | null;
}

/** 삭제할 때 화면이 본 상태(모두 필수): 그사이 바뀌었으면 서버가 409(ConflictError, server=최신본)로 거절한다 */
export interface DeleteRichDocExpect {
  rowVersion: number;
  questionIds: number[];
  /** 지울 연도. 어느 문항에도 이어지지 않은 문서는 null */
  cycleId: number | null;
}

// ── fetch 래퍼 (api.ts 규약과 동일: 401 리다이렉트·409 ConflictError) ──────────

interface Opts {
  method?: string;
  jsonBody?: unknown;
  formBody?: FormData;
  /** true 면 탭을 닫거나 새로 고쳐도 요청을 끝까지 보낸다. 본문이 크면(60KB 이상) 일반 요청으로 보낸다(api.ts 와 같다) */
  keepalive?: boolean;
}

async function request<T>(path: string, opts: Opts = {}): Promise<T> {
  const init: RequestInit = { method: opts.method ?? 'GET', credentials: 'same-origin' };
  if (opts.jsonBody !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.jsonBody);
    if (opts.keepalive && new TextEncoder().encode(init.body).length < 60_000) init.keepalive = true;
  } else if (opts.formBody) {
    init.body = opts.formBody; // multipart 경계는 브라우저가 설정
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
  const detail = typeof errBody?.details === 'string' ? errBody.details : null;
  throw new ApiError(res.status, errBody, detail ?? `요청에 실패했습니다. (HTTP ${res.status})`);
}

// ── 엔드포인트 ───────────────────────────────────────────────────────────────

export function listRichDocs(): Promise<RichDocListResponse> {
  return request<RichDocListResponse>('/api/richdocs');
}

export function fetchRichDoc(id: number | string): Promise<RichDocFull> {
  return request<RichDocFull>(`/api/richdocs/${id}`);
}

export function createRichDoc(input: CreateRichDocInput): Promise<RichDocFull> {
  return request<RichDocFull>('/api/richdocs', { method: 'POST', jsonBody: input });
}

export function updateRichDoc(
  id: number | string,
  input: UpdateRichDocInput,
): Promise<RichDocFull & { split?: RichDocSplit | null }> {
  return request<RichDocFull & { split?: RichDocSplit | null }>(`/api/richdocs/${id}`, {
    method: 'PATCH',
    jsonBody: { ...input, ...nextSaveOrder() },
    keepalive: true,
  });
}

export function deleteRichDoc(
  id: number | string,
  expect: DeleteRichDocExpect,
): Promise<{ ok: true; keptCopyId?: number | null }> {
  return request<{ ok: true; keptCopyId?: number | null }>(`/api/richdocs/${id}`, {
    method: 'DELETE',
    jsonBody: expect,
  });
}

export function linkRichDoc(id: number | string, questionId: number): Promise<{ ok?: boolean }> {
  return request<{ ok?: boolean }>(`/api/richdocs/${id}/links`, {
    method: 'POST',
    jsonBody: { questionId },
  });
}

export function unlinkRichDoc(
  id: number | string,
  questionId: number,
): Promise<{ ok?: boolean }> {
  return request<{ ok?: boolean }>(`/api/richdocs/${id}/links/${questionId}`, { method: 'DELETE' });
}

export function uploadAttachment(file: File): Promise<AttachmentInfo> {
  const fd = new FormData();
  fd.append('file', file, file.name);
  return request<AttachmentInfo>('/api/attachments', { method: 'POST', formBody: fd });
}
