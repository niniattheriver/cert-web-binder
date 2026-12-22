/**
 * 연도(주기) 고르기와 주기가 없는 연도 (w3c: V3-CYCLE-04, -05, -07).
 * - 없는 연도를 가리키는 주소(지난 북마크)에서도 사유와 있는 연도로 가는 길이 보인다.
 * - 그런 화면에서도 검색 창은 현재 연도에서 찾고, 그 사실을 알린다. 확인 필요 배지는 다른 연도의 옛 값을 두지 않는다.
 * - 연도 고르기는 고른 연도를 연다: 다른 곳에서 현재 연도가 바뀐 뒤에도 '(현재)' 표시와 여는 연도가 맞다.
 * 서버 데이터를 바꾸지 않는다: 두 번째 연도(2027)와 바뀐 현재 연도는 화면 쪽 응답에서만 흉내 낸다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect, type Page } from '@playwright/test';
import { addFake2027, FAKE_2027, login, omnibox } from './fix3-w3c-cycle-helpers';

const chip = (page: Page) => page.locator('.cycle-chip');
const errorCard = (page: Page) => page.locator('.error-card');

test('없는 연도, 주기의 주소: 사유와 있는 연도로 가는 길을 보이고, 누르면 그 연도가 열린다 (V3-CYCLE-07)', async ({ page }) => {
  await login(page);
  for (const [path, reason] of [
    ['/summary?year=2025', '2025년 주기가 없습니다.'],
    ['/review?year=2025', '2025년 주기가 없습니다.'],
    ['/org?year=2025', '2025년 주기가 없습니다.'],
    ['/summary?cycle=99', '잘못된 주기입니다.'],
  ] as const) {
    await page.goto(path);
    await expect(errorCard(page), path).toContainText(reason);
    await expect(errorCard(page), path).not.toContainText('HTTP 400');
    await errorCard(page).getByRole('link', { name: '2026년 심사(현재)' }).click();
    await expect(chip(page), path).toHaveText('주기: 2026년 심사');
    await expect(page, path).toHaveURL(new RegExp(`${path.split('?')[0]}\\?year=2026$`));
  }
});

test('주기가 둘이면 있는 연도를 모두 보인다. 연도가 맞는 다른 오류에는 연도 링크를 보이지 않는다 (V3-CYCLE-07)', async ({ page }) => {
  await login(page);
  await addFake2027(page);
  await page.goto('/summary?year=2025');
  await expect(errorCard(page).getByRole('link')).toHaveText([/2027년 심사/, /2026년 심사\(현재\)/], { useInnerText: true });
  // 있는 연도인데 서버 오류가 난 경우: 사유와 [다시 시도]만
  await page.route('**/api/summary?year=2026', (route) => route.fulfill({ status: 500, json: { error: 'internal' } }));
  await page.goto('/summary?year=2026');
  await expect(errorCard(page).getByRole('button', { name: '다시 시도' })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(errorCard(page).getByRole('link')).toHaveCount(0);
});

test('주기가 없는 연도의 화면에서도 검색 창이 현재 연도에서 찾고 그 사실을 알린다 (V3-CYCLE-04)', async ({ page }) => {
  await login(page);
  for (const [path, year] of [
    ['/y/2028', 2028],
    ['/import?year=2028', 2028],
    ['/summary?year=2031', 2031],
  ] as const) {
    await page.goto(path);
    await page.locator('.topbar').waitFor();
    await page.keyboard.press('ControlOrMeta+k');
    const box = omnibox(page);
    await box.getByRole('textbox').fill('50010010');
    await expect(box.locator('.omni-fastpath-badge'), path).toBeVisible();
    await expect(box.locator('.omni-footer'), path).toContainText(
      `${year}년 문항이 없어 현재 연도인 2026년 심사에서 찾습니다.`,
    );
    await page.keyboard.press('Enter');
    await expect(page, path).toHaveURL(/\/q\/\d+$/);
  }
  // 주기가 있는 화면의 안내는 그대로
  await page.goto('/y/2026');
  await page.locator('.topbar').waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await omnibox(page).getByRole('textbox').fill('50010010');
  await expect(omnibox(page).locator('.omni-footer')).toContainText('문항은 2026년 심사에서 찾습니다.');
});

/** 앱 안 이동(새로 읽지 않음): 화면에 이런 링크는 없지만 뒤로 가기, 앞으로 가기로 생긴다 */
async function navigateInApp(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    window.history.pushState(null, '', to);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  }, path);
}

test('확인 필요 배지: 주기가 없는 연도로 옮기면 앞 연도의 수를 남기지 않고, 요청이 실패하면 지운다 (V3-CYCLE-04)', async ({ page }) => {
  await login(page);
  const real = (await (await page.request.get('/api/review/summary')).json()) as { total: number };
  // 화면에만 있는 2027: 확인 필요 41건
  let fail = false;
  await page.route('**/api/review/summary?**', async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: 'internal' } });
    if (new URL(route.request().url()).searchParams.get('year') !== '2027') return route.fallback();
    await route.fulfill({ json: { cycle: FAKE_2027, total: 41, docs: [], autoStale: [], recheck: [] } });
  });
  const menu = page.locator('.topbar-nav').getByRole('link', { name: '확인 필요' });
  await page.goto('/y/2027');
  await expect(menu.locator('.nav-badge')).toHaveText('41');
  await expect(menu.locator('.nav-badge')).toHaveAttribute('title', '2027년 심사 미처리 41건');

  await navigateInApp(page, '/y/2028');
  await expect(page.getByRole('heading', { name: '2028년 심사 준비' })).toBeVisible();
  await expect(menu).not.toHaveAttribute('href', /year=2027/);
  await expect(menu.locator('.nav-badge')).toHaveCount(real.total > 0 ? 1 : 0);
  if (real.total > 0) {
    await expect(menu.locator('.nav-badge')).toHaveAttribute('title', `2026년 심사 미처리 ${real.total}건`);
  }

  await navigateInApp(page, '/y/2027');
  await expect(menu.locator('.nav-badge')).toHaveText('41');
  fail = true;
  await navigateInApp(page, '/y/2026');
  await expect(page.getByRole('heading', { name: '2026년 심사 준비' })).toBeVisible();
  await expect(menu.locator('.nav-badge')).toHaveCount(0);
  await expect(menu).not.toHaveAttribute('href', /year=2027/);
});

test('다른 곳에서 현재 연도가 바뀐 뒤에도 연도 고르기는 고른 연도를 열고, 실제 현재 연도에 (현재)를 붙인다 (V3-CYCLE-05)', async ({ page }) => {
  await login(page);
  let now2027 = false; // 관리자가 다른 PC 에서 2027 을 현재로 지정했는가
  await addFake2027(page, { current: () => now2027 });
  await page.route(
    (u) => u.pathname === '/api/summary',
    async (route) => {
      const year = new URL(route.request().url()).searchParams.get('year') ?? (now2027 ? '2027' : '2026');
      if (year !== '2027') return route.fallback();
      await route.fulfill({
        json: { activeCycle: FAKE_2027, totals: { total: 0, deducted: 0, findings: 0, autofilled: 0 }, categories: [] },
      });
    },
  );
  await page.goto('/summary?year=2027');
  await expect(chip(page)).toHaveText('주기: 2027년 심사');
  const pick = page.getByRole('combobox', { name: '결과 요약 연도' });
  await expect(pick.locator('option')).toHaveText(['2027년 심사', '2026년 심사(현재)']);

  // 이 탭은 아직 2026 을 현재로 안다: 그래도 고른 2026 이 열리고, 표시가 실제 현재 연도를 따라간다
  now2027 = true;
  const optionId = await pick.locator('option', { hasText: '2026년 심사' }).getAttribute('value');
  await pick.selectOption(optionId!);
  await expect(chip(page)).toHaveText('주기: 2026년 심사');
  await expect(page).toHaveURL(/\/summary\?year=2026$/);
  await expect(pick.locator('option')).toHaveText(['2027년 심사(현재)', '2026년 심사']);
  await expect(pick).toHaveValue(optionId!);

  // 고르지 않아도 다른 창에 다녀오면(창 focus) 표시를 다시 읽는다
  now2027 = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(pick.locator('option')).toHaveText(['2027년 심사', '2026년 심사(현재)']);
});
