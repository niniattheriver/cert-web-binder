/**
 * 검색 범위와 검색 입력 (g3: cycle-scope-2, -7, FIND-01, FIND-02): 데모 시드 그대로, 데이터를 바꾸지 않는다.
 * - 옴니박스는 지금 보는 화면의 연도로 찾는다: 문항 화면이면 ?question=, 연도 화면이면 ?year= 를 보낸다.
 * - 검색어를 바꾸고 결과가 오기 전에 Enter 를 눌러도 앞 검색어의 문항으로 가지 않는다(FIND-01).
 * - 한글 조합 중의 Enter 는 이동하지 않는다.
 * - 없는 8자리 번호는 뒷번호가 같은 다른 문항으로 바로 이동하지 않는다(FIND-02).
 * - 문항 고르기(근거 연결)의 줄에 연도가 보인다.
 * - 새해 첫 주에 처음 여는 근거자료 화면의 기본 연도는 달력 연도가 아니라 현재 주기 연도다(cycle-scope-7).
 * 전제: 데모 시드(현재 주기 2026년 심사 하나, 50.010.010/50.010.020, 50.090.010 은 있고 60.090.010 은 없다).
 */
import { test, expect, type Page } from '@playwright/test';

async function login(page: Page) {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearRow = page.locator('.year-card.is-current');
  await expect(idField.or(yearRow).first()).toBeVisible({ timeout: 15_000 });
  if (await idField.count()) {
    await idField.fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearRow).toBeVisible();
}

async function questionId(page: Page, no: string): Promise<number> {
  const r = await page.request.get(`/api/search?q=${encodeURIComponent(no)}`);
  expect(r.ok()).toBeTruthy();
  const body = (await r.json()) as { fastpath: { questionId: number } | null };
  expect(body.fastpath, `${no} 문항`).not.toBeNull();
  return body.fastpath!.questionId;
}

function omnibox(page: Page) {
  return page.getByRole('dialog', { name: '검색' });
}

test('옴니박스: 문항 화면에서는 그 문항의 연도로 찾고, 찾은 연도를 보인다', async ({ page }) => {
  await login(page);
  const q1 = await questionId(page, '50.010.010');
  await page.goto(`/q/${q1}`);
  await expect(page.locator('.qd3-head')).toContainText('50.010.010');

  const searchReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/search');
  await page.keyboard.press('ControlOrMeta+k');
  await omnibox(page).getByRole('textbox').fill('50010020');
  const req = await searchReq;
  expect(new URL(req.url()).searchParams.get('question')).toBe(String(q1));
  const first = omnibox(page).locator('.omni-list [role="option"]').first();
  await expect(first).toContainText('50.010.020', { timeout: 5_000 });
  await expect(first.locator('.year-chip')).toHaveText('2026');
  await expect(omnibox(page).locator('.omni-footer')).toContainText('문항은 2026년 심사에서 찾습니다.');
  await page.keyboard.press('Escape');

  // 연도 화면에서는 ?year=
  await page.goto('/y/2026');
  await expect(page.locator('.cat-card').first()).toBeVisible();
  const yearReq = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/search');
  await page.keyboard.press('ControlOrMeta+k');
  await omnibox(page).getByRole('textbox').fill('개인정보');
  expect(new URL((await yearReq).url()).searchParams.get('year')).toBe('2026');
});

test('옴니박스: 검색어를 바꾸고 바로 Enter 를 누르면 바꾼 검색어의 문항으로 간다 (FIND-01)', async ({ page }) => {
  await login(page);
  const q2 = await questionId(page, '50.010.020');
  await page.keyboard.press('ControlOrMeta+k');
  const input = omnibox(page).getByRole('textbox');
  await input.fill('50010010');
  await expect(omnibox(page).locator('.omni-list [role="option"]').first()).toContainText('50.010.010', { timeout: 5_000 });
  // 300ms 디바운스가 끝나기 전에 Enter: 앞 결과(50.010.010)가 아직 보이는 상태
  await input.fill('50010020');
  await input.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/q/${q2}$`));
  await expect(page.locator('.qd3-head')).toContainText('50.010.020');
});

test('옴니박스: 한글 조합 중의 Enter 는 이동하지 않는다', async ({ page }) => {
  await login(page);
  await page.keyboard.press('ControlOrMeta+k');
  const input = omnibox(page).getByRole('textbox');
  await input.fill('개인정보');
  await expect(omnibox(page).locator('.omni-list [role="option"]').first()).toBeVisible({ timeout: 5_000 });
  const before = page.url();
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await page.waitForTimeout(500);
  expect(page.url()).toBe(before);
  await expect(omnibox(page)).toBeVisible();
  // 조합이 끝난 뒤의 Enter 는 그대로 연다
  await input.press('Enter');
  await expect(omnibox(page)).toBeHidden();
  expect(page.url()).not.toBe(before);
});

test('옴니박스: 없는 8자리 번호는 뒷번호가 같은 문항으로 바로 이동하지 않고 후보로만 보인다 (FIND-02)', async ({ page }) => {
  await login(page);
  await page.keyboard.press('ControlOrMeta+k');
  const input = omnibox(page).getByRole('textbox');
  await input.fill('60.090.010'); // 데모에 없는 번호. 뒷번호 090.010 은 50.090.010 하나
  const option = omnibox(page).locator('.omni-list [role="option"]', { hasText: '50.090.010' });
  await expect(option).toBeVisible({ timeout: 5_000 });
  await expect(omnibox(page).locator('.omni-fastpath-badge')).toHaveCount(0);
  await expect(omnibox(page).locator('.omni-group-head', { hasText: '뒷번호가 같은 문항' })).toBeVisible();
  await expect(omnibox(page)).toContainText('60.090.010 문항이 2026년 심사에 없습니다.');
  await expect(omnibox(page).locator('[role="option"][aria-selected="true"]')).toHaveCount(0);
  const before = page.url();
  await input.press('Enter');
  await page.waitForTimeout(500);
  expect(page.url()).toBe(before);
  await expect(omnibox(page)).toBeVisible();
  // 영숫자 없이도: 구분자 없는 8자리 정확한 번호는 그대로 바로 이동
  await input.fill('50090010');
  await expect(omnibox(page).locator('.omni-fastpath-badge')).toBeVisible({ timeout: 5_000 });
});

test('문항 고르기(근거 연결): 줄마다 연도가 보이고 Enter 는 지금 검색어의 결과에만 반응한다', async ({ page }) => {
  await login(page);
  const { docs } = (await (await page.request.get('/api/docs')).json()) as { docs: { id: number; title: string }[] };
  const pdfDoc = docs.find((d) => d.title === '가상기관 개인정보 처리지침');
  expect(pdfDoc, '데모 PDF 근거자료').toBeTruthy();
  await page.goto(`/docs/${pdfDoc!.id}`);
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  const picker = page.getByRole('dialog', { name: /근거를 연결할 문항 고르기/ });
  await expect(picker).toBeVisible();
  const input = picker.getByRole('textbox', { name: '문항 번호 또는 검색어' });
  await input.fill('50010010');
  const first = picker.locator('[role="option"]').first();
  await expect(first).toContainText('50.010.010', { timeout: 10_000 });
  await expect(first.locator('.year-chip')).toHaveText('2026');
  await expect(picker.locator('.omni-footer')).toContainText('문항은 2026년 심사에서 찾습니다.');
  // 바꾸고 바로 Enter: 바꾼 번호로 정한다
  await input.fill('50010020');
  await input.press('Enter');
  await expect(picker).toBeHidden();
  await expect(page.locator('.pvp-mapbar')).toContainText('「50.010.020」');
  await page.keyboard.press('Escape'); // 연결 모드 끝 (아무것도 저장하지 않았다)
});

test('새해 첫 주에 처음 여는 근거자료 화면은 현재 주기 연도(2026)의 자료를 보인다 (cycle-scope-7)', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2027-01-05T09:00:00+09:00'));
  await login(page); // 홈이 현재 주기 연도를 알려 준다
  await page.goto('/docs');
  await expect(page.getByRole('combobox', { name: '근거자료 연도' })).toHaveValue('2026');
  await expect(page.locator('body')).toContainText('가상기관 개인정보 처리지침');
});
