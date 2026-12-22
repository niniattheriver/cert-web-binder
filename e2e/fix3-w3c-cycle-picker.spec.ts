/**
 * 문항 고르기(QuestionPicker)의 늦은 결과와 연도 표시 (w3c: R2-25, R2-26, V3-CYCLE-06).
 * - Enter 를 누르고 결과가 오기 전에 닫으면, 뒤늦게 온 결과로 문항을 잇거나 연결 모드를 켜지 않는다.
 * - 연도나 검색어를 바꾼 뒤에는 앞 결과의 줄을 눌러도 이어지지 않는다(같은 번호가 두 연도에 있다).
 * - 첫 검색 전에도 연도 고르기와 아래 줄이 실제로 찾을 연도를 보인다.
 * 서버 데이터를 바꾸지 않는다: 2027 주기와 연결 요청(POST /api/passages/:id/links)은 화면 쪽에서 흉내 낸다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { addFake2027, FAKE_2027, gate, login, questionId } from './fix3-w3c-cycle-helpers';

const Q2027 = 902701;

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
async function openLinkPicker(page: Page, url = '/docs/1'): Promise<Locator> {
  await page.goto(url);
  const badge = page.locator('.pvp-badge').first();
  await expect(badge).toBeVisible({ timeout: 30_000 });
  await badge.click();
  await page.locator('.pvp-popover').getByRole('button', { name: '+ 다른 문항에도 연결' }).click();
  const picker = page.getByRole('dialog', { name: '이 하이라이트에 추가로 연결할 문항' });
  await expect(picker).toBeVisible();
  return picker;
}

const searchBox = (picker: Locator) => picker.getByRole('textbox', { name: '문항 번호 또는 검색어' });
const yearSelect = (picker: Locator) => picker.getByRole('combobox', { name: '문항을 찾을 연도' });

/** 가짜 2027 의 검색 응답: 같은 번호의 2027 문항 하나 */
function answer2027(questionNo: string) {
  return {
    cycle: { id: FAKE_2027.id, name: FAKE_2027.name, year: 2027 },
    number: { kind: 'full', canonical: questionNo },
    fastpath: { questionId: Q2027, questionNo, cycleId: FAKE_2027.id, year: 2027 },
    similar: [],
    questions: [],
    docs: [],
    passages: [],
    pages: [],
  };
}

test('Enter 뒤 결과가 오기 전에 Esc 로 닫으면 늦게 온 결과로 잇지 않는다 (R2-25)', async ({ page }) => {
  await login(page);
  const target = await questionId(page, '60.060.010');
  const linked = await recordLinks(page);
  const hold = gate();
  await page.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== '60060010') return route.fallback();
    const res = await route.fetch();
    await hold.opened;
    await route.fulfill({ response: res });
  });
  const picker = await openLinkPicker(page);
  const asked = page.waitForRequest((r) => r.url().includes('/api/search?q=60060010'));
  await searchBox(picker).fill('60060010');
  await searchBox(picker).press('Enter');
  await asked;
  await searchBox(picker).press('Escape');
  await expect(picker).toBeHidden();
  const late = page.waitForResponse((r) => r.url().includes('/api/search?q=60060010'));
  hold.open();
  await late;
  await page.waitForTimeout(700);
  expect(linked).toEqual([]);

  // 닫지 않았으면 그대로 잇는다 (FIND-01). 연도를 보이기 전의 Enter 로는 잇지 않으므로(R3-14) 연도부터 기다린다
  const again = await openLinkPicker(page);
  await expect(again.locator('.omni-footer')).toContainText('문항은 2026년 심사에서 찾습니다.');
  await searchBox(again).fill('60060010');
  await searchBox(again).press('Enter');
  await expect.poll(() => linked).toEqual([target]);
});

test('근거 연결 모드의 문항 고르기도 닫은 뒤에는 연결 모드를 켜지 않는다 (R2-25)', async ({ page }) => {
  await login(page);
  const hold = gate();
  await page.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== '60060010') return route.fallback();
    const res = await route.fetch();
    await hold.opened;
    await route.fulfill({ response: res });
  });
  await page.goto('/docs/1');
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  const picker = page.getByRole('dialog', { name: '근거를 연결할 문항 고르기' });
  const asked = page.waitForRequest((r) => r.url().includes('/api/search?q=60060010'));
  await searchBox(picker).fill('60060010');
  await searchBox(picker).press('Enter');
  await asked;
  // 바깥을 눌러 닫는다
  await page.locator('.qpick-overlay').click({ position: { x: 5, y: 5 } });
  await expect(picker).toBeHidden();
  const late = page.waitForResponse((r) => r.url().includes('/api/search?q=60060010'));
  hold.open();
  await late;
  await page.waitForTimeout(700);
  await expect(page.locator('.pvp-mapbar')).toHaveCount(0);
});

test('연도를 바꾸면 앞 연도의 줄로 잇지 않는다 (R2-26)', async ({ page }) => {
  await login(page);
  await addFake2027(page);
  const linked = await recordLinks(page);
  const hold = gate();
  await page.route('**/api/search?**', async (route) => {
    const u = new URL(route.request().url());
    if (u.searchParams.get('cycle') !== String(FAKE_2027.id)) return route.fallback();
    if (u.searchParams.get('q')) await hold.opened;
    await route.fulfill({ json: answer2027('60.060.010') });
  });
  const picker = await openLinkPicker(page);
  await searchBox(picker).fill('60060010');
  const rows = picker.locator('li.omni-item');
  await expect(rows.first().locator('.year-chip')).toHaveText('2026');
  await yearSelect(picker).selectOption({ label: '2027년 심사' });
  // 2027 결과가 오기 전: 앞 연도의 줄이 남아 있다면 눌러 본다
  if ((await rows.count()) > 0) await rows.first().click();
  await page.waitForTimeout(300);
  expect(linked).toEqual([]);
  await expect(picker).toBeVisible();
  hold.open();
  await expect(rows.first().locator('.year-chip')).toHaveText('2027');
  await rows.first().click();
  await expect.poll(() => linked).toEqual([Q2027]);
});

test('검색어를 바꾸면 앞 검색어의 줄로 잇지 않는다 (R2-26)', async ({ page }) => {
  await login(page);
  const next = await questionId(page, '60.060.020');
  const linked = await recordLinks(page);
  const hold = gate();
  await page.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== '60060020') return route.fallback();
    const res = await route.fetch();
    await hold.opened;
    await route.fulfill({ response: res });
  });
  const picker = await openLinkPicker(page);
  await searchBox(picker).fill('60060010');
  const rows = picker.locator('li.omni-item');
  await expect(rows.first()).toContainText('60.060.010');
  await expect(picker.locator('ul.omni-list')).toHaveAttribute('aria-busy', 'false');
  await searchBox(picker).fill('60060020');
  if ((await rows.count()) > 0) await rows.first().click();
  await page.waitForTimeout(300);
  expect(linked).toEqual([]);
  hold.open();
  await expect(rows.first()).toContainText('60.060.020');
  await rows.first().click();
  await expect.poll(() => linked).toEqual([next]);
});

test('첫 검색 전에도 연도 고르기가 실제로 찾을 연도를 보인다 (V3-CYCLE-06)', async ({ page }) => {
  await login(page);
  const q26 = await questionId(page, '50.010.010');
  // 현재 연도는 2027, 보고 있는 문항은 2026: 문항 고르기는 그 문항의 연도(2026)에서 찾는다
  await addFake2027(page, { current: () => true });
  const picker = await openLinkPicker(page, `/q/${q26}`);
  await expect(yearSelect(picker).locator('option:checked')).toHaveText('2026년 심사', { timeout: 5_000 });
  await expect(picker.locator('.omni-footer')).toContainText('문항은 2026년 심사에서 찾습니다.');
  await expect(searchBox(picker)).toHaveValue('');
});
