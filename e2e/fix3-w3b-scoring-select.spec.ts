/**
 * 입력 칸(.field) 안의 고르기 상자가 세로로 잘리지 않는다 (V10-WALKTHROUGH-06).
 * 32px 높이에 위아래 여백 9px 가 겹쳐 글자 아래가 잘렸다: 채점 패널의 기관 지표, 기관 정보의 지표 추가 '형'.
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass. 자료를 바꾸지 않는다(문항 응답을 가로채 자동배점으로 보인다).
 */
import { test, expect, type Locator, type Page } from '@playwright/test';

async function login(page: Page): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
}

/** 글자가 들어가는 안쪽 높이와 글자 크기 */
const textBox = (select: Locator): Promise<{ inner: number; font: number; height: number }> =>
  select.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      inner: el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
      font: parseFloat(cs.fontSize),
      height: el.getBoundingClientRect().height,
    };
  });

async function expectNotCut(select: Locator): Promise<void> {
  await expect(select).toBeVisible();
  const box = await textBox(select);
  expect(box.inner, `안쪽 높이 ${box.inner}px, 글자 ${box.font}px`).toBeGreaterThanOrEqual(box.font * 1.25);
}

test('채점 패널: 기관 지표 고르기의 글자가 잘리지 않는다', async ({ page }) => {
  await login(page);
  const list = (await (await page.request.get('/api/categories/1/questions')).json()) as { questions: { id: number }[] };
  const id = list.questions[0]!.id;
  await page.route(new RegExp(`/api/questions/${id}$`), async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    return route.fulfill({
      response: res,
      json: { ...(await res.json()), scoringMode: 'auto', answerChoice: null, score: null, grading: 'none' },
    });
  });
  await page.route(`**/api/questions/${id}/scoring`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), mode: 'auto', score: null } });
  });
  await page.goto(`/q/${id}`);
  await expectNotCut(page.locator('.auto-metric-field select'));
});

test("기관 정보: 지표 추가의 '형' 고르기도 잘리지 않고 옆 입력 칸과 높이가 같다", async ({ page }) => {
  await login(page);
  await page.goto('/org');
  await page.getByRole('button', { name: '+ 지표 추가' }).click();
  const form = page.locator('.org-add-form');
  await expectNotCut(form.locator('.field select'));
  const input = await textBox(form.locator('.field input').first());
  expect((await textBox(form.locator('.field select'))).height).toBe(input.height);
});
