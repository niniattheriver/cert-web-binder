/**
 * 문항 상세 화면의 보조 API
 * - resolvePassageTarget: 옴니박스 발췌 히트(passageId) → /docs/:id?hl= 딥링크 좌표 해석
 * - patchQuestionEvidenceItems: richdoc 항목(richDocId)까지 보낼 수 있는 근거 PATCH
 */
import {
  ApiError,
  fetchPassageTarget,
  type EvidenceResponse,
} from './api';

// ── 옴니박스 발췌 → 문서 뷰어 딥링크 해석 ───────────────────────────────────

export interface PassageTarget {
  documentId: number;
  versionId: number | null;
  anchorId: number | null;
}

/**
 * 발췌 번호 한 번의 조회(GET /api/passages/:id/target)로 그 발췌의 문서, 버전, 앵커를 정한다 (ANC-10).
 * 예전에는 모든 문서의 현재 판본 앵커를 차례로 훑고, 못 찾으면 제목이 같은 첫 문서를 열어 사라진 결과가 다른 파일을 열었다.
 * 발췌나 문서가 그사이 지워졌으면 다시 검색하라는 글을 담은 오류를 던진다(다른 문서로 대신 열지 않는다).
 * docTitle 은 예전 호출과 맞추려고 남긴 인자이고 쓰지 않는다
 */
export async function resolvePassageTarget(
  passageId: number,
  _docTitle?: string,
): Promise<PassageTarget | null> {
  try {
    const t = await fetchPassageTarget(passageId);
    return { documentId: t.documentId, versionId: t.versionId, anchorId: t.anchorId };
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      const details = typeof e.body?.details === 'string' ? e.body.details.trim() : '';
      throw new Error(details || '이 하이라이트는 그사이 지워졌거나 바뀌었습니다. 검색을 다시 해 주세요.');
    }
    throw e;
  }
}

// ── 근거 순서/메모 PATCH (richdoc 포함 전체 항목 전송) ──────────────────────

export interface EvidencePatchItemFull {
  type: 'passage' | 'richdoc';
  passageId?: number;
  richDocId?: number;
  /** 없으면 지금 순번을 그대로 둔다(메모만 고칠 때). 겹치는 순번이 생기면 서버가 409 */
  sort?: number;
  /** 키가 있으면 갱신(null=비움), 없으면 기존 값 유지 — 서버 계약 */
  note?: string | null;
}

export async function patchQuestionEvidenceItems(
  questionId: number | string,
  items: EvidencePatchItemFull[],
): Promise<EvidenceResponse> {
  const res = await fetch(`/api/questions/${questionId}/evidence`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (res.ok) return parsed as EvidenceResponse;
  const body = parsed && typeof parsed === 'object' ? (parsed as { error: string }) : null;
  if (res.status === 401 && !window.location.pathname.startsWith('/login')) {
    window.location.assign('/login');
  }
  throw new ApiError(
    res.status,
    body,
    typeof (body as { details?: unknown } | null)?.details === 'string'
      ? String((body as { details?: unknown }).details)
      : `근거 목록 저장에 실패했습니다. (HTTP ${res.status})`,
  );
}
