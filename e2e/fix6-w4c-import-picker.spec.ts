/**
 * 문항 고르기와 검색 창: 보이는 연도와 찾는 연도가 같다 (w4c: R3-14).
 * 연도를 정하지 않은 화면(근거자료)에서 창을 연 뒤 다른 곳에서 현재 연도가 바뀌어도, 창에 보인 연도에서 찾는다.
 * 보이던 연도와 다른 연도의 결과로는 Enter 한 번에 고르지 않고 목록과 연도를 다시 보인다: 같은 번호가 두 연도에 있다.
 * 서버 데이터를 바꾸지 않는다: 2027 주기, 바뀐 현재 연도의 검색 응답, 연결 요청은 화면 쪽에서 흉내 낸다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL, 현재 주기는 2026년 하나), admin/day1pass.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { addFake2027, FAKE_2027, gate, login, omnibox, questionId } from './fix3-w3c-cycle-helpers';

const NO = '60.060.010';
const TYPED = '60060010';
const Q2027 = 902701;

const ANSWER_2027 = {
  cycle: { id: FAKE_2027.id, name: FAKE_2027.name, year: 2027 },
  number: { kind: 'full', canonical: NO },
  fastpath: { questionId: Q2027, questionNo: NO, cycleId: FAKE_2027.id, year: 2027 },
  similar: [],
  questions: [],
  docs: [],
  passages: [],
  pages: [],
};

/** 다른 창에서 현재 연도를 2027 로 바꾼 상황. switchYear() 뒤에는 2026(주기 1)을 짚지 않은 검색이 2027 에서 찾는다 */
async function twoYears(page: Page): Promise<{ switchYear: () => void }> {
  let switched = false;
  await addFake2027(page, { current: () => switched });
  await page.route('**/api/search?**', async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    if (!switched || asked.get('cycle') === '1') return route.fallback();
    await route.fulfill({ json: ANSWER_2027 });
  });
  return { switchYear: () => (switched = true) };
}

/** 연결 요청을 서버로 보내지 않고 문항 id 만 적어 둔다 */
async function recordLinks(page: Page): Promise<number[]> {
  const linked: number[] = [];
  await page.route('**/api/passages/*/links', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    linked.push((route.request().postDataJSON() as { questionId: number }).questionId);
    await route.fulfill({ status: 201, json: { ok: true, created: true } });
  });
  return linked;
}

/** 데모 PDF 의 하이라이트 배지 → 팝오버 → [+ 다른 문항에도 연결] */
async function openLinkPicker(page: Page): Promise<Locator> {
  await page.goto('/docs/1');
  const badge = page.locator('.pvp-badge').first();
  await expect(badge).toBeVisible({ timeout: 30_000 });
  await badge.click();
  await page.locator('.pvp-popover').getByRole('button', { name: '+ 다른 문항에도 연결' }).click();
  const picker = page.getByRole('dialog', { name: '이 하이라이트에 추가로 연결할 문항' });
  await expect(picker).toBeVisible();
  return picker;
}

const searchBox = (picker: Locator) => picker.getByRole('textbox', { name: '문항 번호 또는 검색어' });
const shownYear = (picker: Locator) => picker.getByRole('combobox', { name: '문항을 찾을 연도' }).locator('option:checked');

test('문항 고르기: 연도를 보인 뒤에는 현재 연도가 바뀌어도 그 연도에서 찾아 잇는다 (R3-14)', async ({ page }) => {
  await login(page);
  const q26 = await questionId(page, NO);
  const { switchYear } = await twoYears(page);
  const linked = await recordLinks(page);
  const picker = await openLinkPicker(page);
  await expect(shownYear(picker)).toHaveText('2026년 심사(현재)');
  switchYear();
  await searchBox(picker).fill(TYPED);
  await searchBox(picker).press('Enter');
  await expect.poll(() => linked).toEqual([q26]);
});

test('문항 고르기: 보이던 연도와 다른 연도의 결과면 Enter 한 번으로 잇지 않고, 목록과 연도를 다시 보인다 (R3-14)', async ({ page }) => {
  await login(page);
  await addFake2027(page);
  const linked = await recordLinks(page);
  const picker = await openLinkPicker(page);
  await expect(shownYear(picker)).toHaveText('2026년 심사(현재)');
  await page.route('**/api/search?**', (route) => route.fulfill({ json: ANSWER_2027 }));
  await searchBox(picker).fill(TYPED);
  await searchBox(picker).press('Enter');
  await expect(picker.locator('li.omni-item').first().locator('.year-chip')).toHaveText('2027');
  await expect(shownYear(picker)).toHaveText('2027년 심사');
  await page.waitForTimeout(300);
  expect(linked).toEqual([]);
  await searchBox(picker).press('Enter'); // 바뀐 연도를 보고 다시 누른 것
  await expect.poll(() => linked).toEqual([Q2027]);
});

test('문항 고르기: 연도를 보이기 전에 누른 Enter 로는 잇지 않고, 늦게 온 첫 응답이 목록의 연도를 덮지 않는다 (R3-14)', async ({ page }) => {
  await login(page);
  await addFake2027(page);
  const linked = await recordLinks(page);
  const hold = gate();
  await page.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q')) return route.fulfill({ json: ANSWER_2027 });
    const res = await route.fetch(); // 창을 열 때 묻는 주기: 2026 이라고 답했지만 늦게 도착한다
    await hold.opened;
    await route.fulfill({ response: res });
  });
  const picker = await openLinkPicker(page);
  await expect(shownYear(picker)).toHaveText('확인 중…');
  await searchBox(picker).fill(TYPED);
  await searchBox(picker).press('Enter');
  const row = picker.locator('li.omni-item').first();
  await expect(row.locator('.year-chip')).toHaveText('2027');
  const late = page.waitForResponse((r) => r.url().includes('/api/search?q=&') || r.url().endsWith('/api/search?q='));
  hold.open();
  await late;
  await page.waitForTimeout(300);
  await expect(shownYear(picker)).toHaveText('2027년 심사');
  expect(linked).toEqual([]);
  await row.click();
  await expect.poll(() => linked).toEqual([Q2027]);
});

test('검색 창: 결과에 연도를 보인 뒤에는 현재 연도가 바뀌어도 그 연도의 문항으로 간다 (R3-14)', async ({ page }) => {
  await login(page);
  const q26 = await questionId(page, NO);
  const { switchYear } = await twoYears(page);
  /** 연도를 정하지 않은 화면(홈)에서 검색 창을 연다 */
  const open = async (): Promise<Locator> => {
    await page.goto('/');
    await expect(page.locator('.year-card').first()).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('ControlOrMeta+k');
    return omnibox(page);
  };
  const box = await open();
  const input = box.getByRole('textbox');
  await input.fill('50010010');
  await expect(box.locator('.omni-footer')).toContainText('문항은 2026년 심사에서 찾습니다.');
  switchYear();
  await input.fill(TYPED);
  await input.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/q/${q26}$`));

  // 다시 열면 새로 정한다: 그때의 현재 연도에서 찾는다
  const again = await open();
  await again.getByRole('textbox').fill(TYPED);
  await expect(again.locator('.omni-footer')).toContainText('문항은 2027년 심사에서 찾습니다.');
});
