/**
 * 가져오기 E2E: 코드는 같은데 이름이 표지와 다른 분야는 두 이름을 보이고 같은 분야인지 묻는다.
 * 확인하기 전에는 [가져오기 실행]을 누를 수 없고, 확인하면 미리보기가 준 확인 값(key)을 함께 보내 미리보기를 다시 만든다.
 * 데모 자료에는 그런 분야가 없어 서버의 미리보기 응답에 충돌만 덧붙인다(서버 쪽 판단은 import-safety.test.ts,
 * import.routes.test.ts 가 본다). 자료는 바꾸지 않는다: 실행하지 않는다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const DEMO_2027 = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027');
type Win = Window & { __confirm: string[][] };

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

test('이름이 다른 분야: 두 분야의 이름을 보이고, 같은 분야라고 확인해야 실행할 수 있다', async ({ page }) => {
  // 미리보기 요청에 실린 confirm 값을 적어 둔다
  await page.addInitScript(() => {
    const w = window as unknown as Win;
    w.__confirm = [];
    const orig = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (init?.body instanceof FormData) w.__confirm.push(init.body.getAll('confirm').map(String));
      return orig(input, init);
    };
  });
  await page.route('**/api/import/question-pdfs', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { files: Array<Record<string, unknown>> };
    const sent = await page.evaluate(() => (window as unknown as Win).__confirm.at(-1) ?? []);
    body.files[0]!.nameConflict = {
      key: 'key-abc', // R3-11: 확인은 분야코드가 아니라 이 값으로 한다
      cover: '가상 A',
      code: '가상_A',
      target: { year: 2027, name: '가상 B', changed: 4 },
      carry: { year: 2026, name: '가상 C', matched: 7, withAnswer: 3, withEvidence: 2 },
      confirmed: sent.includes('key-abc'),
    };
    await route.fulfill({ response: res, json: body });
  });

  await login(page);
  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-drop input[type=file]').setInputFiles([
    {
      name: '가상문항-60-정보보안.pdf',
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(DEMO_2027, '가상문항-60-정보보안.pdf')),
    },
  ]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });

  const card = page.locator('.import-conflict');
  await expect(card).toContainText("PDF 표지의 분야명은 '가상 A'입니다");
  await expect(card).toContainText("가져올 2027년에는 이름이 같은 분야가 없고, 코드(가상_A)만 같은 '가상 B' 분야가 있습니다");
  await expect(card).toContainText("'가상 B' 분야에서 이미 입력한 내용이 있는 문항 중 4건은 본문이 이 파일과 다릅니다"); // R3-13
  await expect(card).toContainText("물려받을 2026년의 같은 코드(가상_A) 분야는 이름이 '가상 C'입니다");
  await expect(card).toContainText('번호가 같은 문항 7건 중 답변 3건, 근거 연결 2건');
  const run = page.getByRole('button', { name: '가져오기 실행' });
  await expect(run).toBeDisabled();
  await expect(page.locator('.import-must-confirm')).toBeVisible();

  const same = card.getByRole('checkbox', { name: /이름만 다르고 같은 분야가 맞습니다/ });
  await expect(same).not.toBeChecked();
  await same.check();
  await expect(run).toBeEnabled({ timeout: 60_000 });
  await expect(same).toBeChecked();
  await expect(page.locator('.import-must-confirm')).toHaveCount(0);

  await same.uncheck();
  await expect(run).toBeDisabled({ timeout: 60_000 });
  await expect(page.locator('.import-must-confirm')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as Win).__confirm)).toEqual([[], ['key-abc'], []]);

  await page.getByRole('button', { name: '처음부터 다시' }).click();
  await expect(page.getByRole('heading', { name: '문항 PDF 가져오기' })).toBeVisible();
});
