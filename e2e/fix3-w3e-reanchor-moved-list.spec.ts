/**
 * 새 버전을 올린 결과에 자동으로 옮긴 근거의 목록이 나온다(U-auto-moved-list).
 * 끌어다 놓기와 [내 PC에서 선택]으로 올린 결과에는 근거를 몇 건 옮겼는지도 나오지 않았고, [새 버전 업로드] 결과에는 건수만
 * 나왔다. 이제 어느 근거가 어디로 갔는지 보고, 누르면 새 버전의 그 자리가 열린다. 확인이 필요한 근거는 건수와 가는 길을 보인다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 이 파일이 만든 문항 연결은 끝에서 지운다.
 * 근거자료 문서는 지우는 기능이 없어 남는다(제목에 실행 표지).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const QNO = '60.060.010';
const TITLE = `V-moved ${RUN}`;
const KEPT = 'Keep the fictional samples at four degrees until the next working day.';
const CHANGED = 'Discard the fictional samples after seven days in the cold room.';
const createdLinks: { passageId: number; questionId: number }[] = [];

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

test.afterAll(async ({ browser }) => {
  if (createdLinks.length === 0) return;
  const page = await browser.newPage();
  await login(page);
  for (const l of createdLinks) {
    expect([200, 404]).toContain(await removeEvidenceLink(page.request, l.passageId, l.questionId));
  }
  await page.close();
});

test('새 버전을 올리면 자동으로 옮긴 근거가 어디로 갔는지 목록으로 나오고, 누르면 그 자리가 열린다', async ({ page }) => {
  await login(page);
  const pdf = (pages: string[][]) => ({ name: `${TITLE}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from(buildTestPdf(pages)) });
  const first = await page.request.post('/api/docs/auto', { multipart: { file: pdf([['Fictional storage guideline, first edition.', KEPT, CHANGED]]) } });
  expect(first.status()).toBe(201);
  const v1 = (await first.json()) as { documentId: number; versionId: number };
  const found = (await (await page.request.get(`/api/search?q=${QNO}`)).json()) as { questions: { id: number; questionNo: string }[] };
  const questionId = found.questions.find((q) => q.questionNo === QNO)!.id;
  const { pages } = (await (await page.request.get(`/api/docs/versions/${v1.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  for (const [i, quote] of [KEPT, CHANGED].entries()) {
    const start = pages[0]!.startOffset + pages[0]!.text.indexOf(quote);
    const y = 0.1 + i * 0.026;
    const made = await page.request.post('/api/anchors', {
      data: {
        documentVersionId: v1.versionId,
        questionIds: [questionId],
        quoteExact: quote,
        startOffset: start,
        endOffset: start + quote.length,
        pageStart: 1,
        pageEnd: 1,
        rects: [{ page: 1, rects: [[0.11, y, 0.7, y + 0.015]] }],
        force: true,
      },
    });
    expect(made.status(), await made.text()).toBe(201);
    createdLinks.push({ passageId: ((await made.json()) as { passageId: number }).passageId, questionId });
  }

  // [내 PC에서 선택]으로 같은 이름의 새 파일: 첫 근거는 2쪽으로 옮겨지고, 둘째는 문장이 바뀌어 확인 필요가 된다
  await page.goto('/docs');
  await page.locator('.doclib-drop input[type=file]').setInputFiles(
    pdf([['Fictional storage guideline, second edition.'], ['Chapter 2', KEPT, 'Discard the fictional samples after ten days in the cold room.']]),
  );
  await expect(page.locator('.doclib-bulk')).toContainText('새 버전 1', { timeout: 60_000 });
  const moved = page.locator('.doclib-moved');
  await expect(moved).toContainText(`'${TITLE}'에서 자동으로 옮긴 근거 1건`);
  await expect(moved).toContainText('확인이 필요한 근거 1건');
  await expect(moved.getByRole('link', { name: '확인 필요' })).toHaveAttribute('href', '/review');
  await moved.getByText('자동으로 옮긴 근거 1건').click();
  const item = moved.locator('li');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText(KEPT);
  await expect(item).toContainText(`문항 ${QNO}`);
  await item.getByRole('link', { name: 'p.2' }).click();
  await expect(page).toHaveURL(new RegExp(`/docs/${v1.documentId}\\?v=\\d+&hl=\\d+$`));
  await expect(page.locator('.textLayer span').filter({ hasText: KEPT }).first()).toBeInViewport({ timeout: 30_000 });

  // [새 버전 업로드] 폼의 결과에도 같은 목록이 나오고, 다시 올리기 시작하면 앞 결과는 비운다
  await page.goto('/docs');
  const row = page
    .locator('tr.doclib-row')
    .filter({ has: page.locator('.doclib-row-title').getByText(TITLE, { exact: true }) })
    .first();
  await row.getByRole('button', { name: '새 버전 업로드' }).click();
  const form = page.locator('form.doclib-upload');
  await form.getByLabel('버전 이름').fill('third');
  await form.locator('input[type=file]').first().setInputFiles(pdf([['Fictional storage guideline, third edition.', KEPT]]));
  await form.getByRole('button', { name: '업로드', exact: true }).click();
  await expect(page.locator('.doclib-notice')).toContainText('근거 위치 옮김: 자동 1건');
  await moved.getByText('자동으로 옮긴 근거 1건').click();
  await expect(moved.locator('li').getByRole('link')).toHaveText('p.1');
  await row.getByRole('button', { name: '새 버전 업로드' }).click();
  await expect(moved).toHaveCount(0);
});
