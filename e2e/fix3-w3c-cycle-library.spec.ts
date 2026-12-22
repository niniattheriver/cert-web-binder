/**
 * 근거자료 화면의 빈 연도 (w3c: V3-CYCLE-02, V9-CLOCK2027-02).
 * 현재 연도를 2027 로 바꾸면 근거자료 화면도 2027 로 열린다. 2027 로 올린 자료가 아직 없어도 자료가 모두 없어진 것처럼
 * 보이지 않게, 다른 연도의 자료 수와 그 자료로 가는 버튼을 보인다.
 * 서버 데이터를 바꾸지 않는다: 2027 이 현재 연도인 것과 2027 의 빈 목록은 화면 쪽 응답에서만 흉내 낸다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect, type Page } from '@playwright/test';
import { addFake2027, login } from './fix3-w3c-cycle-helpers';

interface Doc {
  id: number;
  title: string;
  currentVersion: { year: number | null } | null;
}

const yearSelect = (page: Page) => page.getByRole('combobox', { name: '근거자료 연도' });
const empty = (page: Page) => page.locator('.empty-state');

/**
 * 2027 이 현재 연도가 된 뒤 처음 여는 브라우저: 홈을 거쳐 근거자료 화면으로 간다.
 * 2027 로 올린 자료는 없는 것으로 한다(시험을 2027 년에 돌려도 같은 상황이 되게). 돌려주는 값은 화면이 받는 전체 자료
 */
async function openLibraryIn2027(page: Page, edit: (docs: Doc[]) => Doc[] = (d) => d): Promise<Doc[]> {
  await login(page);
  await addFake2027(page, { current: () => true });
  const all = (await (await page.request.get('/api/docs')).json()) as { docs: Doc[] };
  const docs = edit(all.docs.filter((d) => d.currentVersion?.year !== 2027));
  await page.route('**/api/docs?year=2027', (route) => route.fulfill({ json: { docs: [] } }));
  await page.route(
    (u) => u.pathname === '/api/docs' && u.search === '',
    (route) => route.fulfill({ json: { docs } }),
  );
  await page.goto('/');
  await expect(page.locator('.year-card').first()).toBeVisible();
  await page.goto('/docs');
  await expect(yearSelect(page)).toHaveValue('2027');
  return docs;
}

test('현재 연도에 자료가 아직 없으면 다른 연도의 자료 수와 가는 버튼을 보인다 (V3-CYCLE-02, V9-CLOCK2027-02)', async ({ page }) => {
  // 데모 자료는 모두 2026 버전이다: 다른 시험이 더 올린 자료가 있어도 2026 것만 남긴다
  const docs = await openLibraryIn2027(page, (all) => all.filter((d) => d.currentVersion?.year === 2026));
  expect(docs.length).toBeGreaterThan(0);

  await expect(empty(page)).toContainText('2027년에 등록된 자료가 없습니다');
  await expect(empty(page)).toContainText(`2026년에 등록한 자료 ${docs.length}개는 그대로 있습니다.`);
  await expect(empty(page)).toContainText('바뀌지 않은 자료는 다시 올리지 않아도 됩니다');
  await expect(empty(page)).toContainText('위에서 파일을 올리면 2027년 버전으로 등록됩니다');

  await empty(page).getByRole('button', { name: '2026년 자료 보기' }).click();
  await expect(yearSelect(page)).toHaveValue('2026');
  await expect(page.locator('.doclib-count')).toContainText('2026년 자료');

  await yearSelect(page).selectOption('2027');
  await empty(page).getByRole('button', { name: '전체 보기' }).click();
  await expect(yearSelect(page)).toHaveValue('all');
  await expect(page.locator('.doclib-count')).toHaveText(`전체 자료 ${docs.length}개`);
});

test('자료가 여러 연도에 있으면 연도별 수를 함께 알리고 가장 새 연도로 가는 버튼을 둔다 (V3-CYCLE-02)', async ({ page }) => {
  await openLibraryIn2027(page, (all) => {
    const [a, b, c] = all;
    const at = (d: Doc, year: number): Doc => ({ ...d, currentVersion: { ...d.currentVersion!, year } });
    return [at(a!, 2025), at(b!, 2026), at(c!, 2026)];
  });
  await expect(empty(page)).toContainText('다른 연도에 등록한 자료 3개는 그대로 있습니다(2026년 2개, 2025년 1개).');
  await expect(empty(page).getByRole('button')).toHaveText(['2026년 자료 보기', '전체 보기']);
});

test('열람자에게는 올리기 안내 없이 다른 연도의 자료로 가는 길만 보인다 (V9-CLOCK2027-02)', async ({ page }) => {
  await page.route('**/api/me', async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as { user?: Record<string, unknown> | null };
    await route.fulfill({ response: res, json: json.user ? { ...json, user: { ...json.user, role: 'viewer' } } : json });
  });
  await openLibraryIn2027(page);
  await expect(page.locator('.doclib-drop')).toHaveCount(0);
  await expect(empty(page).getByRole('button', { name: '전체 보기' })).toBeVisible();
  await expect(empty(page)).not.toContainText('위에서 파일을 올리면');
});

test('자료가 하나도 없으면 다른 연도 안내를 보이지 않는다', async ({ page }) => {
  await login(page);
  await page.route(
    (u) => u.pathname === '/api/docs',
    (route) => route.fulfill({ json: { docs: [] } }),
  );
  await page.goto('/docs');
  await yearSelect(page).selectOption('2027');
  await expect(empty(page)).toContainText('2027년에 등록된 자료가 없습니다');
  await expect(empty(page)).toContainText('위에서 파일을 올리면 2027년 버전으로 등록됩니다');
  await page.waitForTimeout(500);
  await expect(empty(page).getByRole('button')).toHaveCount(0);
});
