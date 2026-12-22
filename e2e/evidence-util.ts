/** 근거 연결 시험이 함께 쓰는 도우미 */
import type { APIRequestContext } from '@playwright/test';

/**
 * 시험이 만든 근거 연결을 문항 화면처럼 지금 버전(versionId)을 보고 푼다(마지막 연결이면 하이라이트도 지운다).
 * 응답 상태를 돌려주고, 이미 풀렸으면 404 로 본다
 */
export async function removeEvidenceLink(req: APIRequestContext, passageId: number, questionId: number): Promise<number> {
  const r = await req.get(`/api/questions/${questionId}/evidence`);
  if (!r.ok()) return r.status();
  const { items } = (await r.json()) as { items: { passageId?: number; versionId?: number | null }[] };
  const it = items.find((x) => x.passageId === passageId);
  if (!it) return 404;
  const url = `/api/passages/${passageId}/links/${questionId}?confirm=1&versionId=${String(it.versionId)}`;
  return (await req.delete(url)).status();
}
