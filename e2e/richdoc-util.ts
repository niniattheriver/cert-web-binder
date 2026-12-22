/** 자유형식 문서 시험이 함께 쓰는 도우미 */
import type { Page } from '@playwright/test';

/** 시험이 만든 자유형식 문서를 편집 화면처럼 지금 상태(rowVersion, 연결 문항, 연도)를 보고 지운다. 이미 지웠으면 그냥 끝낸다 */
export async function removeRichDoc(page: Pick<Page, 'request'>, id: number): Promise<void> {
  const r = await page.request.get(`/api/richdocs/${id}`);
  if (!r.ok()) return;
  const d = (await r.json()) as { rowVersion: number; editCycleId: number | null; questions: { questionId: number }[] };
  const res = await page.request.delete(`/api/richdocs/${id}`, {
    data: { rowVersion: d.rowVersion, questionIds: d.questions.map((q) => q.questionId), cycleId: d.editCycleId },
  });
  if (!res.ok()) throw new Error(`시험 문서 ${id} 를 지우지 못했습니다: HTTP ${res.status()}`);
}
