/**
 * 가져오기 E2E: [가져오기 실행]을 누른 뒤 화면을 떠나는 것은 취소가 아니다(R2-23).
 * 실행 중에는 미리보기 취소를 보내지 않고, 실행이 실패해 남은 미리보기는 떠날 때 지운다.
 * 자료는 바꾸지 않는다: 실행 요청은 서버에 보내지 않고 화면에 답을 흉내 낸다(서버 쪽은 import-safety.test.ts 가 본다).
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page, type Request } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const NAME = '가상문항-60-정보보안.pdf';
const isDiscard = (r: Request) => r.method() === 'DELETE' && /\/api\/import\/question-pdfs\/\d+$/.test(r.url());

/** 로그인하고 2027 데모 문항 PDF 로 미리보기를 만든다. 배치 번호를 돌려준다 */
async function preview(page: Page): Promise<number> {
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
  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-drop input[type=file]').setInputFiles([
    {
      name: NAME,
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(process.cwd(), 'seed', 'demo-pdfs', '2027', NAME)),
    },
  ]);
  const answered = page.waitForResponse((r) => r.url().endsWith('/api/import/question-pdfs'), { timeout: 60_000 });
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  const { batchId } = (await (await answered).json()) as { batchId: number };
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible();
  return batchId;
}

test('실행 중에 다른 화면으로 가도 미리보기 취소를 보내지 않는다', async ({ page }) => {
  const discards: string[] = [];
  page.on('request', (r) => {
    if (isDiscard(r)) discards.push(r.url());
  });
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/import/question-pdfs/*/commit', async (route) => {
    await held;
    await route.abort().catch(() => {});
  });
  const batchId = await preview(page);
  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.getByRole('button', { name: '가져오는 중…' })).toBeVisible();
  await page.getByRole('link', { name: '근거자료', exact: true }).first().click();
  await expect(page).toHaveURL(/\/docs$/);
  await expect(page.locator('h1').first()).toBeVisible();
  expect(discards).toEqual([]);
  release();
  // 뒷정리: 이 검사가 만든 미리보기를 지운다
  expect((await page.request.delete(`/api/import/question-pdfs/${batchId}`)).status()).toBe(200);
});

test('실행이 실패하면 이유를 보이고, 남은 미리보기는 화면을 떠날 때 지운다', async ({ page }) => {
  const details = '저장 공간이 부족해 가져오지 못했습니다(시험).';
  await page.route('**/api/import/question-pdfs/*/commit', (route) =>
    route.fulfill({ status: 507, json: { error: 'storage_full', details } }),
  );
  await preview(page);
  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.getByRole('alert')).toContainText(details);
  await expect(page.getByRole('button', { name: '가져오기 실행' })).toBeEnabled();
  const discard = page.waitForRequest(isDiscard);
  await page.getByRole('link', { name: '근거자료', exact: true }).first().click();
  await discard;
});
