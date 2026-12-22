/**
 * 근거 카드의 [연결 해제…]: 화면이 본 문서 버전을 함께 보낸다 (ANC-03)
 *
 * 문항의 근거 연결은 문서의 모든 버전이 함께 쓴다. 카드를 본 뒤 다른 사용자가 새 버전을 올렸으면, 옛 버전의 근거를 보고 누른
 * 해제가 새 버전의 근거를 말없이 풀지 않아야 한다: 풀지 않고 새 버전의 근거를 다시 보인 뒤, 다시 누르면 푼다.
 *
 * 실행 전제: 데모 시드를 올린 서버가 떠 있어야 한다. 만든 자료와 연결은 시드에 없는 이름을 쓴다(연결은 끝에서 지운다).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util';

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Math.random().toString(36).slice(2, 7);
const QNO = '60.060.020';
const YEAR = String(new Date().getFullYear());

async function login(page: Page): Promise<void> {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearCard = page.locator('.year-card.is-current');
  await expect(idField.or(yearCard).first()).toBeVisible({ timeout: 30_000 });
  if (await idField.isVisible()) {
    await idField.fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearCard).toBeVisible({ timeout: 30_000 });
}

async function questionId(page: Page, no: string): Promise<number> {
  const r = (await (await page.request.get(`/api/search?q=${encodeURIComponent(no)}`)).json()) as {
    questions: { id: number; questionNo: string }[];
  };
  const q = r.questions.find((x) => x.questionNo === no);
  expect(q, `시드 문항 ${no}`).toBeTruthy();
  return q!.id;
}

async function uploadPdf(page: Page, line: string, o: { title?: string; label: string; documentId?: number }) {
  const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = {
    file: { name: 'guide.pdf', mimeType: 'application/pdf', buffer: Buffer.from(buildTestPdf([[line]])) },
    versionLabel: o.label,
    year: YEAR,
  };
  if (o.title) multipart.title = o.title;
  if (o.documentId != null) multipart.documentId = String(o.documentId);
  const res = await page.request.post('/api/docs', { multipart });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as { documentId: number; versionId: number };
}

async function anchorOn(page: Page, versionId: number, quote: string, qid: number): Promise<number> {
  const pt = (await (await page.request.get(`/api/docs/versions/${versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const at = pt.pages[0]!.startOffset + pt.pages[0]!.text.indexOf(quote);
  const res = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: versionId,
      questionIds: [qid],
      quoteExact: quote,
      startOffset: at,
      endOffset: at + quote.length,
      pageStart: 1,
      pageEnd: 1,
      rects: [{ page: 1, rects: [[0.1, 0.07, 0.6, 0.1]] }],
      force: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { passageId: number }).passageId;
}

async function linked(page: Page, qid: number, passageId: number): Promise<boolean> {
  const r = (await (await page.request.get(`/api/questions/${qid}/evidence`)).json()) as { items: { passageId?: number }[] };
  return r.items.some((it) => it.passageId === passageId);
}

test('카드를 본 뒤 문서에 새 버전이 올라왔으면 풀지 않고 새 버전의 근거를 보인다. 다시 누르면 푼다', async ({ page }) => {
  await login(page);
  const qid = await questionId(page, QNO);
  const title = `V-unlink ${RUN}`;
  const quote = `Keep the fictional log for two years ${RUN}`;
  const v1 = await uploadPdf(page, quote, { title, label: 'v1' });
  const passageId = await anchorOn(page, v1.versionId, quote, qid);
  try {
    const deletes: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && r.url().includes(`/api/passages/${passageId}/`)) deletes.push(r.url());
    });
    page.on('dialog', (d) => void d.accept());
    await page.goto(`/q/${qid}`);
    const card = page.locator('.evd-card', { hasText: title });
    await expect(card.locator('.evd-source')).toContainText('v1');

    // 다른 사용자: 문구가 바뀐 새 버전을 올린다
    const v2 = await uploadPdf(page, `Keep the fictional log for five years ${RUN}`, { label: 'v2', documentId: v1.documentId });

    await card.getByRole('button', { name: '연결 해제…' }).click();
    const status = page.locator('.evd-root .save-status');
    await expect(status).toContainText('새 버전이 올라와 연결을 해제하지 않았습니다');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toContain(`versionId=${v1.versionId}`);
    expect(await linked(page, qid, passageId)).toBe(true);
    // 카드와 오른쪽 문서가 새 버전으로 바뀌고, 새 버전에서 확인이 필요한 근거임이 보인다
    await expect(card.locator('.evd-source')).toContainText('v2');
    await expect(card).toContainText('확인 필요');
    await expect(card).toHaveClass(/is-active/);
    await expect(page.locator(`a[href*="/api/docs/versions/${v2.versionId}/"]`).first()).toBeVisible();

    await card.getByRole('button', { name: '연결 해제…' }).click();
    await expect(status).toContainText('연결을 해제했습니다');
    expect(deletes.at(-1)).toContain(`versionId=${v2.versionId}`);
    expect(await linked(page, qid, passageId)).toBe(false);
  } finally {
    await removeEvidenceLink(page.request, passageId, qid);
  }
});
