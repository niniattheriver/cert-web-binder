/**
 * 가져오기 E2E: 화면에 보이는 물려받기 선택은 서버가 만든 미리보기의 선택과 언제나 같다(R2-27).
 * 올리는 동안에는 1단계 물려받기 선택을 바꿀 수 없고(이미 보낸 요청은 바뀌지 않으므로), 미리보기 카드는
 * 서버가 알려 준 값을 보인다.
 * 자료는 바꾸지 않는다: 미리보기까지만 하고 실행하지 않는다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const NAME = '가상문항-60-정보보안.pdf';
const PREVIEW_URL = '**/api/import/question-pdfs';

async function openImport(page: Page): Promise<void> {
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
}

// 1.7.2 문서 정리(UI-05): 답변 입력칸이 화면에 없어 문구가 '서술 답변과 근거 연결'에서 '근거 연결과 첨부'로 바뀜
const step1 = (page: Page) => page.getByRole('checkbox', { name: /지난 연도의 근거 연결과 첨부 물려받기/ });
const onCard = (page: Page) =>
  page.locator('.import-carry').getByRole('checkbox', { name: /2026년의 근거 연결과 첨부 물려받기/ });

for (const carry of [true, false]) {
  test(`올리는 동안 물려받기 선택이 잠기고, 미리보기는 올릴 때 고른 대로 보인다(${carry ? '물려받음' : '물려받지 않음'})`, async ({
    page,
  }) => {
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route(PREVIEW_URL, async (route) => {
      await held;
      await route.continue();
    });
    await openImport(page);
    if (!carry) await step1(page).uncheck();
    const answered = page.waitForResponse((r) => r.url().endsWith('/api/import/question-pdfs'), { timeout: 60_000 });
    await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
    await expect(page.getByRole('button', { name: '업로드 중…' })).toBeVisible();
    await expect(step1(page)).toBeDisabled();
    await expect(step1(page)).toBeChecked({ checked: carry });

    release();
    expect(((await (await answered).json()) as { carry: boolean }).carry).toBe(carry);
    await expect(onCard(page)).toBeChecked({ checked: carry });
    await expect(page.locator('.import-carry-off')).toHaveCount(carry ? 0 : 1);
    await page.getByRole('button', { name: '처음부터 다시' }).click();
    await expect(step1(page)).toBeEnabled();
  });
}

test('미리보기 카드의 물려받기 표시는 서버가 만든 미리보기의 값을 따른다', async ({ page }) => {
  await page.route(PREVIEW_URL, async (route) => {
    const res = await route.fetch();
    await route.fulfill({
      response: res,
      json: { ...((await res.json()) as Record<string, unknown>), carry: false, carrySourceCycleId: null },
    });
  });
  await openImport(page);
  await expect(step1(page)).toBeChecked();
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.locator('.import-carry-off')).toBeVisible({ timeout: 60_000 });
  await expect(onCard(page)).not.toBeChecked();
  await page.getByRole('button', { name: '처음부터 다시' }).click();
});
