/**
 * 첨부 삭제 안내의 근거자료 링크: 지운 첨부와 같은 파일을 담은 그 버전을 연다 (V6-VIEWER-03)
 *
 * 첨부하면 근거자료 메뉴에도 올라가고, 첨부를 지워도 그 사본은 남는다. 그 자료를 그 뒤 개정했으면 같은 파일은 이전 버전에만
 * 있는데, 안내의 링크가 문서만 가리켜 내용이 다른 현재 버전이 열렸다.
 *
 * 실행 전제: 데모 시드를 올린 서버가 떠 있어야 한다. 근거자료 문서는 지우는 기능이 없어 남는다(이름에 실행 표지).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Math.random().toString(36).slice(2, 7);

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

test('개정한 자료의 첨부를 지우면 이전 버전임을 알리고, 링크는 같은 파일을 담은 그 버전을 연다', async ({ page }) => {
  await login(page);
  const found = (await (await page.request.get('/api/search?q=50.020.030')).json()) as {
    questions: { id: number; questionNo: string }[];
  };
  const qid = found.questions.find((q) => q.questionNo === '50.020.030')!.id;
  const title = `V6 첨부 버전 ${RUN}`;
  const first = Buffer.from(buildTestPdf([[`First edition text ${RUN}`]]));
  const up = async (buffer: Buffer, extra: Record<string, string>) => {
    const res = await page.request.post('/api/docs', {
      multipart: { file: { name: 'memo.pdf', mimeType: 'application/pdf', buffer }, year: String(new Date().getFullYear()), ...extra },
    });
    expect(res.status(), await res.text()).toBe(201);
    return (await res.json()) as { documentId: number; versionId: number };
  };
  // 첨부한 파일이 근거자료 메뉴에 있고, 그 뒤 그 자료를 다른 파일로 개정했다
  const v1 = await up(first, { title, versionLabel: '초판' });
  const name = `첨부 ${RUN}.pdf`;
  const attached = await page.request.post(`/api/questions/${qid}/attachments`, {
    multipart: { file: { name, mimeType: 'application/pdf', buffer: first } },
  });
  expect(attached.status()).toBe(201);
  await up(Buffer.from(buildTestPdf([[`Second edition text ${RUN}`]])), { documentId: String(v1.documentId), versionLabel: '개정판' });

  await page.goto(`/q/${qid}`);
  let message = '';
  page.once('dialog', (d) => {
    message = d.message();
    void d.accept();
  });
  const row = page.locator('.attach-row', { hasText: name });
  await row.getByRole('button', { name: '삭제' }).click();
  await expect(row).toHaveCount(0);
  expect(message).toContain(`'${title}'(이전 버전 초판)`);

  const left = page.locator('.attach-left-copy');
  await expect(left).toContainText('(이전 버전 초판)');
  const link = left.getByRole('link', { name: title });
  await expect(link).toHaveAttribute('href', `/docs/${v1.documentId}?v=${v1.versionId}`);
  // 링크를 따라가면 지운 첨부와 같은 내용이 열린다
  const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  await expect(tab.locator('.textLayer').first()).toContainText(`First edition text ${RUN}`, { timeout: 30_000 });
  await tab.close();
});
