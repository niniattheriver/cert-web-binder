/**
 * 첫 실행: 데모 자료 없이 새로 켠 서버에서 한 번만 돌린다.
 * E2E_SETUP=1 E2E_BASE_URL=http://localhost:8301 npx playwright test e2e/setup.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';

test.skip(process.env.E2E_SETUP !== '1', '빈 자료로 켠 서버에서 E2E_SETUP=1 로 따로 돌린다');
test.use({ screenshot: 'off', trace: 'off' });

// 시험 보고서에 비밀번호가 남지 않도록 브라우저 안에서만 만들고 채운다.
async function fillPasswords(page: Page, mismatch = false) {
  const fields = page.locator('input[autocomplete="new-password"]');
  await expect(fields).toHaveCount(2);
  await fields.evaluateAll((inputs, mismatch) => {
    const password = crypto.randomUUID();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    inputs.forEach((input, i) => {
      setValue.call(input, mismatch && i === 1 ? crypto.randomUUID() : password);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }, mismatch);
}

test('첫 실행 때 서버 PC에서 비밀번호를 만들고 다른 PC는 로그인 화면으로 돌아간다', async ({ page, browser, baseURL }) => {
  // 실패 보고서의 화면 설명에도 입력값이 담길 수 있어, 입력 뒤에는 화면 전체를 기록하지 않는다.
  process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '관리자 비밀번호 만들기' })).toBeVisible();
  const practice = page.getByRole('region', { name: '연습용 예시' });
  await expect(practice).toHaveCount(0);
  await expect(page.getByText('admin', { exact: true })).toBeVisible();
  await expect(page.getByLabel('설치 번호')).toHaveCount(0);
  const show = page.getByLabel('비밀번호 보기');
  await show.check();
  await expect(page.locator('input[autocomplete="new-password"][type="text"]')).toHaveCount(2);
  await show.uncheck();
  await expect(page.locator('input[autocomplete="new-password"][type="password"]')).toHaveCount(2);

  const start = page.getByRole('button', { name: '비밀번호 만들고 시작하기' });
  await fillPasswords(page, true);
  await start.click();
  await page.getByRole('alert').filter({ hasText: '비밀번호가 서로 다릅니다' }).waitFor();

  const other = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': '192.0.2.1' } });
  try {
    const remote = await other.newPage();
    await remote.goto('/');
    await expect(remote.getByText(/서버 PC에서 여는 것이 가장 쉽습니다/)).toBeVisible();
    await remote.getByLabel('설치 번호').fill('0'.repeat(8)); // 번호에 쓰지 않는 숫자
    await fillPasswords(remote);
    const submit = remote.getByRole('button', { name: '비밀번호 만들고 시작하기' });
    const denied = remote.waitForResponse('**/api/auth/setup');
    await submit.click();
    expect((await denied).status()).toBe(403);
    await remote.getByRole('alert').filter({ hasText: '설치 번호' }).waitFor();

    await fillPasswords(page);
    await start.click();
    await page.getByRole('button', { name: '사용자 메뉴' }).waitFor();
    await expect(practice.getByRole('link', { name: '연습 문항 열기' })).toBeVisible();
    await expect(practice.getByRole('button', { name: '연습 자료 지우기' })).toBeVisible();
    const me = await (await page.request.get('/api/me')).json();
    expect(me.user?.username).toBe('admin');
    expect(me.settings.needsSetup).toBe(false);

    const conflict = remote.waitForResponse('**/api/auth/setup');
    await submit.click();
    expect((await conflict).status()).toBe(409);
    await remote.getByRole('button', { name: '로그인' }).waitFor();
    await expect(remote.getByLabel('설치 번호')).toHaveCount(0);
  } finally {
    await other.close();
  }
});
