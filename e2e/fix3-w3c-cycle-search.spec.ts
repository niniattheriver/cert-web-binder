/**
 * 검색 창(Ctrl+K)과 문항 고르기의 번호 해석 (w3c: R2-24, V3-CYCLE-03): 데모 시드 그대로, 데이터를 바꾸지 않는다.
 * - 같은 완전 번호가 두 분야에 있으면 '없는 문항'이 아니라 두 후보를 보이고 분야를 보고 고르게 한다.
 * - 날짜('2026. 1. 1.')는 번호가 아니다. 번호라도 맞는 문항과 후보가 없으면 Enter 로 첫 본문, 문서 결과를 연다.
 * 서버 규칙은 server/src/routes/search.integration.test.ts, search.cycle-scope.test.ts 가 본다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect, type Page } from '@playwright/test';
import { login, omnibox, questionId } from './fix3-w3c-cycle-helpers';

/** 데모에는 겹치는 번호가 없다: 서버가 두 분야의 같은 번호를 후보로 준 응답을 흉내 낸다 */
async function duplicateNumberSearch(page: Page, first: number, second: number): Promise<void> {
  const row = (id: number, categoryCode: string, snippet: string) => ({
    id,
    questionNo: '50.010.010',
    categoryId: id,
    categoryCode,
    snippet,
    cycleId: 1,
    year: 2026,
  });
  await page.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== '50010010') return route.fallback();
    await route.fulfill({
      json: {
        cycle: { id: 1, name: '2026년 심사', year: 2026 },
        number: { kind: 'full', canonical: '50.010.010' },
        fastpath: null,
        similar: [row(first, '50', '첫 분야의 문항'), row(second, '60', '둘째 분야의 문항')],
        questions: [],
        docs: [],
        passages: [],
        pages: [],
      },
    });
  });
}

const DUPLICATE_NOTICE = '50.010.010 문항이 2026년 심사의 여러 분야에 있습니다. 분야를 확인하고 고르세요.';

test('옴니박스: 같은 완전 번호가 여러 분야에 있으면 분야를 보고 고르게 한다 (R2-24)', async ({ page }) => {
  await login(page);
  const [first, second] = [await questionId(page, '50.010.010'), await questionId(page, '60.060.010')];
  await duplicateNumberSearch(page, first, second);
  await page.keyboard.press('ControlOrMeta+k');
  const box = omnibox(page);
  await box.getByRole('textbox').fill('50010010');
  await expect(box).toContainText(DUPLICATE_NOTICE, { timeout: 5_000 });
  await expect(box).not.toContainText('없습니다');
  await expect(box.locator('.omni-group-head')).toHaveText(['번호가 같은 문항']);
  await expect(box.locator('[role="option"]')).toHaveCount(2);
  await expect(box.locator('[role="option"]').nth(1)).toContainText('[60]');
  // 어느 분야인지 정할 수 없으니 미리 고르지 않는다: Enter 로는 이동하지 않는다
  await expect(box.locator('[role="option"][aria-selected="true"]')).toHaveCount(0);
  await box.getByRole('textbox').press('Enter');
  await expect(box).toBeVisible();
  await box.locator('[role="option"]').nth(1).click();
  await expect(page).toHaveURL(new RegExp(`/q/${second}$`));
});

test('문항 고르기: 같은 완전 번호가 여러 분야에 있으면 뒷번호 후보가 아니라 같은 번호로 보인다 (R2-24)', async ({ page }) => {
  await login(page);
  const [first, second] = [await questionId(page, '50.010.010'), await questionId(page, '60.060.010')];
  await duplicateNumberSearch(page, first, second);
  await page.goto('/docs/1');
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  const picker = page.getByRole('dialog', { name: '근거를 연결할 문항 고르기' });
  await picker.getByRole('textbox', { name: '문항 번호 또는 검색어' }).fill('50010010');
  await expect(picker).toContainText(DUPLICATE_NOTICE, { timeout: 10_000 });
  await expect(picker.locator('[role="option"]')).toHaveCount(2);
  await expect(picker.locator('[role="option"]').first()).toContainText('[50]');
  await expect(picker).not.toContainText('뒷번호 같음');
  await expect(picker.locator('[role="option"][aria-selected="true"]')).toHaveCount(0);
});

test('옴니박스: 날짜를 찾으면 첫 본문 결과가 골라져 있고 Enter 로 연다 (V3-CYCLE-03)', async ({ page }) => {
  await login(page);
  await page.keyboard.press('ControlOrMeta+k');
  const box = omnibox(page);
  const input = box.getByRole('textbox');
  await input.fill('2026. 1. 1.');
  const selected = box.locator('[role="option"][aria-selected="true"]');
  await expect(selected).toHaveCount(1, { timeout: 5_000 });
  await expect(selected).toContainText('2026. 1. 1.');
  await expect(box).not.toContainText('문항이 2026년 심사에 없습니다');
  await input.press('Enter');
  await expect(page).toHaveURL(/\/docs\/\d+\?v=\d+&page=1&q=2026/);

  // 구분자 없는 8자리 날짜: 그 번호의 문항이 없으므로 '없는 문항' 안내를 하지 않는다
  await page.keyboard.press('ControlOrMeta+k');
  await omnibox(page).getByRole('textbox').fill('20260101');
  await expect(omnibox(page)).toContainText('검색 결과가 없습니다.', { timeout: 5_000 });
  await expect(omnibox(page)).not.toContainText('20.260.101');
});

test('옴니박스: 없는 번호라도 후보가 없으면 본문 결과를 고르고, 그 번호가 적힌 다른 문항은 고르지 않는다 (V3-CYCLE-03, FIND-02)', async ({ page }) => {
  await login(page);
  const other = await questionId(page, '50.010.010');
  await page.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== '70.010.090') return route.fallback();
    await route.fulfill({
      json: {
        cycle: { id: 1, name: '2026년 심사', year: 2026 },
        number: { kind: 'full', canonical: '70.010.090' },
        fastpath: null,
        similar: [],
        questions: [
          { id: other, questionNo: '50.010.010', categoryId: 1, categoryCode: '50', snippet: '70.010.090 문항 참조', cycleId: 1, year: 2026 },
        ],
        docs: [],
        passages: [],
        pages: [
          { documentId: 1, versionId: 1, docTitle: '가상 지침', pageNo: 1, year: 2026, fileKind: 'pdf', pageLabel: null, snippet: '70.010.090 관련 절차' },
        ],
      },
    });
  });
  await page.keyboard.press('ControlOrMeta+k');
  const box = omnibox(page);
  await box.getByRole('textbox').fill('70.010.090');
  await expect(box).toContainText('70.010.090 문항이 2026년 심사에 없습니다.', { timeout: 5_000 });
  const selected = box.locator('[role="option"][aria-selected="true"]');
  await expect(selected).toHaveCount(1);
  await expect(selected).toContainText('70.010.090 관련 절차');
  await box.getByRole('textbox').press('Enter');
  await expect(page).toHaveURL(/\/docs\/1\?v=1&page=1/);
});
