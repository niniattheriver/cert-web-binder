/**
 * 기관 정보의 연도 바꾸기와 지표 추가, 삭제 (w3c: R2-28).
 * - 지표를 추가하는 중에 연도를 바꾸면 늦게 온 응답을 새 연도의 목록에 섞지 않고, 어느 연도에 넣었는지 알린다.
 * - 삭제 확인은 어느 연도의 지표인지 말하고, 화면에 보이는 그 연도의 지표만 지운다.
 * - 앞 연도의 늦은 목록 응답이 지금 연도의 화면을 덮지 않는다.
 * 서버 데이터를 바꾸지 않는다: 2027 주기의 응답과 지표 추가, 삭제 응답은 화면 쪽에서 흉내 낸다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect, type Page } from '@playwright/test';
import { addFake2027, FAKE_2027, gate, login } from './fix3-w3c-cycle-helpers';

const YEAR_SELECT = '기관 지표 연도';

function metric(id: number, metricKey: string, label: string) {
  return {
    id,
    metricKey,
    label,
    value: '10',
    unit: '건',
    valueType: 'number',
    rowVersion: 1,
    updatedAt: '2026-12-01T00:00:00.000Z',
    updatedByName: '관리자',
  };
}

/** /api/org?year=2027 은 가짜 2027 의 지표 하나를, 나머지는 서버의 2026 을 보인다 */
async function mockOrg(page: Page): Promise<void> {
  await addFake2027(page);
  await page.route('**/api/org?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('year') !== '2027') return route.fallback();
    const base = (await (await page.request.get('/api/org')).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...base, cycle: FAKE_2027, metrics: [metric(902799, 'bed_count', '2027 병상 수')] } });
  });
}

const chip = (page: Page) => page.locator('.cycle-chip');
const yearSelect = (page: Page) => page.getByRole('combobox', { name: YEAR_SELECT });

test('지표를 추가하는 중에 연도를 바꾸면 새 연도 목록에 섞지 않고 넣은 연도를 알린다. 삭제는 보이는 연도의 지표만 (R2-28)', async ({ page }) => {
  await login(page);
  await mockOrg(page);
  const hold = gate();
  const added: string[] = [];
  await page.route('**/api/org/metrics?**', async (route) => {
    added.push(new URL(route.request().url()).search);
    await hold.opened;
    await route.fulfill({ status: 201, json: metric(902601, 'annual_test_count', '2026 검사 건수') });
  });
  const deleted: string[] = [];
  await page.route('**/api/org/metrics/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    deleted.push(new URL(route.request().url()).pathname);
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/org');
  await expect(chip(page)).toHaveText('주기: 2026년 심사');
  await page.getByRole('button', { name: '+ 지표 추가' }).click();
  await page.locator('.org-add-form label', { hasText: '표시명' }).locator('input').fill('2026 검사 건수');
  await page.locator('.org-add-form label', { hasText: '영문 코드' }).locator('input').fill('annual_test_count');
  await page.locator('.org-add-form').getByRole('button', { name: '추가', exact: true }).click();
  await expect.poll(() => added.length).toBe(1);
  // 응답이 오기 전에 2027 로 바꾼다
  await yearSelect(page).selectOption({ label: '2027년 심사' });
  await expect(chip(page)).toHaveText('주기: 2027년 심사');
  await expect(page.locator('.simple-table')).toContainText('2027 병상 수');
  hold.open();
  await expect(page.locator('.notice-inline')).toContainText('2026년 심사');
  await expect(page.locator('.notice-inline')).toContainText('2026 검사 건수');
  await expect(page.locator('.simple-table')).not.toContainText('2026 검사 건수');
  await expect(page.locator('.org-add-form')).toHaveCount(0);

  // 삭제 확인에 연도가 나오고, 2027 의 지표만 지운다
  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.accept();
  });
  await page.locator('.simple-table tbody tr').getByRole('button', { name: '삭제' }).click();
  await expect.poll(() => deleted).toEqual(['/api/org/metrics/902799']);
  expect(asked).toContain('2027년 심사');
  expect(asked).toContain('2027 병상 수');
  expect(asked).not.toContain('을(를)');
});

test('연도를 바꾸지 않았으면 추가한 지표가 목록에 보인다 (R2-28)', async ({ page }) => {
  await login(page);
  await mockOrg(page);
  await page.route('**/api/org/metrics?**', (route) =>
    route.fulfill({ status: 201, json: metric(902702, 'annual_test_count', '2027 검사 건수') }),
  );
  await page.goto('/org?year=2027');
  await expect(chip(page)).toHaveText('주기: 2027년 심사');
  await page.getByRole('button', { name: '+ 지표 추가' }).click();
  await page.locator('.org-add-form label', { hasText: '표시명' }).locator('input').fill('2027 검사 건수');
  await page.locator('.org-add-form label', { hasText: '영문 코드' }).locator('input').fill('annual_test_count');
  const post = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/api/org/metrics'));
  await page.locator('.org-add-form').getByRole('button', { name: '추가', exact: true }).click();
  expect(new URL((await post).url()).searchParams.get('cycle')).toBe(String(FAKE_2027.id));
  await expect(page.locator('.simple-table tbody tr')).toHaveCount(2);
  await expect(page.locator('.simple-table')).toContainText('2027 검사 건수');
  await expect(page.locator('.org-add-form')).toHaveCount(0);
});

test('앞 연도의 늦은 응답이 지금 연도의 기관 지표를 덮지 않는다 (R2-28)', async ({ page }) => {
  await login(page);
  await mockOrg(page);
  await page.goto('/org?year=2027');
  await expect(chip(page)).toHaveText('주기: 2027년 심사');
  // 2026 을 고르고(응답을 붙잡음) 결과가 오기 전에 뒤로 가 2027 로 돌아온다
  const hold = gate();
  const isOrg2026 = (u: string) => {
    const url = new URL(u);
    return url.pathname === '/api/org' && url.searchParams.get('year') !== '2027';
  };
  await page.route(
    (u) => isOrg2026(u.href),
    async (route) => {
      const res = await route.fetch();
      await hold.opened;
      await route.fulfill({ response: res });
    },
  );
  const { cycle } = (await (await page.request.get('/api/org')).json()) as { cycle: { id: number } };
  const asked = page.waitForRequest((r) => isOrg2026(r.url()));
  await yearSelect(page).selectOption(String(cycle.id));
  await asked;
  await page.goBack();
  await expect(chip(page)).toHaveText('주기: 2027년 심사');
  const late = page.waitForResponse((r) => isOrg2026(r.url()));
  hold.open();
  await late;
  await page.waitForTimeout(500);
  await expect(chip(page)).toHaveText('주기: 2027년 심사');
  await expect(page.locator('.simple-table')).toContainText('2027 병상 수');
});
