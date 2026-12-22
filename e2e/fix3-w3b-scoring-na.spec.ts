/**
 * 새 문항 PDF 로 고를 수 없게 된 해당없음(R2-16): 문항 상세가 '합계에서 빠집니다'라고 하지 않고 다시 고르라고 안내한다.
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass. 자료를 바꾸지 않는다(문항 응답을 가로채 상태를 흉내 낸다).
 */
import { test, expect, type Page } from '@playwright/test';

async function openWithNa(page: Page, allowNa: boolean, role?: 'viewer'): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
  const list = (await (await page.request.get('/api/categories/1/questions')).json()) as {
    questions: { id: number; questionNo: string }[];
  };
  const id = list.questions.find((q) => q.questionNo === '50.060.040')!.id;
  await page.route(new RegExp(`/api/questions/${id}$`), async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = { ...(await res.json()), answerChoice: 'na', score: null, allowNa, needsRecheck: !allowNa, grading: allowNa ? 'done' : 'partial' };
    return route.fulfill({ response: res, json: body });
  });
  if (role) {
    await page.route('**/api/me', async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { user: Record<string, unknown> };
      await route.fulfill({ response: res, json: { ...body, user: { ...body.user, role } } });
    });
  }
  await page.goto(`/q/${id}`);
}

test('문항 상세: 고를 수 없게 된 해당없음은 다시 고르라고 안내하고, 합계에서 빠진다고 하지 않는다', async ({ page }) => {
  await openWithNa(page, false);
  const widget = page.locator('.score-widget');
  await expect(widget.getByRole('radio', { name: '예' })).toBeVisible();
  await expect(widget.getByRole('radio', { name: '해당없음' })).toHaveCount(0);
  await expect(widget).toContainText("이 문항은 이제 '해당없음'을 고를 수 없습니다. 예나 아니오로 다시 고르세요.");
  await expect(widget).not.toContainText('합계에서 빠집니다');
});

test('문항 상세: 고를 수 있는 해당없음은 그대로 합계에서 빠진다고 알린다', async ({ page }) => {
  await openWithNa(page, true);
  const widget = page.locator('.score-widget');
  await expect(widget.getByRole('radio', { name: '해당없음' })).toBeChecked();
  await expect(widget).toContainText('합계에서 빠집니다');
  await expect(widget).not.toContainText('고를 수 없습니다');
});

test('문항 상세(열람자): 고를 수 없게 된 해당없음을 합계에서 빠짐으로 적지 않는다', async ({ page }) => {
  await openWithNa(page, false, 'viewer');
  const ro = page.locator('.qd3-grade-ro');
  await expect(ro).toContainText('선택: 해당없음');
  await expect(ro).toContainText('이 문항에서는 고를 수 없음');
  await expect(ro).not.toContainText('합계에서 빠짐');
});
