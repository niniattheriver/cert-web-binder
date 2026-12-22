/**
 * 결과 요약: 연도를 바꾼 뒤 늦게 온 앞 연도의 답(v1.7.2, 3차 병합). 확인 필요 화면의 R2-29 와 같은 일이다.
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass. 자료를 바꾸지 않는다: 연도 목록과 요약 응답을 가로채 흉내 낸다.
 */
import { test, expect, type Page } from '@playwright/test';

const Y26 = { id: 1, name: '2026년 심사', year: 2026 };
const Y27 = { id: 9027, name: '2027년 심사', year: 2027 };

const item = (id: number, questionNo: string) => ({
  id,
  questionNo,
  body: '시험 문항',
  maxScore: 2,
  answerChoice: 'no',
  score: 0,
  allowNa: false,
  scoringMode: 'simple',
  grading: 'done',
  findingsText: null,
  questionType: null,
  gradeSymbol: null,
  deducted: true,
  hasFindings: false,
  autofilled: false,
});

interface Held {
  /** 2026 요약 요청이 몇 번 왔는가 */
  asked: number;
  /** 붙잡아 둔 2026 요약의 답을 보낸다 */
  answer: (how: 'ok' | 'error') => void;
}

/** 2026 요약의 답은 answer() 를 부를 때까지 붙잡고, 2027 은 바로 답한다 */
async function open(page: Page): Promise<Held> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
  let answer!: Held['answer'];
  const answered = new Promise<'ok' | 'error'>((resolve) => (answer = resolve));
  const held: Held = { asked: 0, answer };
  const boot = await (await page.request.get('/api/bootstrap')).json();
  await page.route('**/api/bootstrap*', (route) =>
    route.fulfill({
      json: { ...boot, activeCycle: { ...boot.activeCycle, ...Y26 }, cycles: [Y26, Y27].map((c) => ({ ...boot.cycles[0], ...c })) },
    }),
  );
  await page.route('**/api/summary*', async (route) => {
    const is27 = new URL(route.request().url()).searchParams.get('year') === '2027';
    if (!is27) {
      held.asked += 1;
      if ((await answered) === 'error') return route.fulfill({ status: 500, json: { error: 'internal' } });
    }
    await route.fulfill({
      json: {
        activeCycle: is27 ? Y27 : Y26,
        totals: { total: 1, deducted: 1, findings: 0, autofilled: 0 },
        categories: [{ id: 1, code: '50', name: '시험 분야', items: [item(is27 ? 201 : 101, is27 ? '50.090.010' : '50.010.010')] }],
      },
    });
  });
  await page.goto('/summary?year=2027');
  return held;
}

const chip = (page: Page) => page.locator('.cycle-chip');

for (const how of ['ok', 'error'] as const) {
  test(`연도를 되돌린 뒤 늦게 온 앞 연도의 ${how === 'ok' ? '답이' : '오류가'} 지금 연도 요약을 바꾸지 않는다`, async ({ page }) => {
    const held = await open(page);
    await expect(chip(page)).toContainText('2027');
    await page.getByRole('combobox', { name: '결과 요약 연도' }).selectOption({ label: '2026년 심사(현재)' });
    await expect.poll(() => held.asked).toBe(1);
    await page.goBack(); // 2026 의 답이 오기 전에 2027 로 되돌아간다
    await expect(chip(page)).toContainText('2027');
    const late = page.waitForResponse((r) => r.url().includes('/api/summary?year=2026'));
    held.answer(how);
    await late;
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/year=2027/);
    await expect(chip(page)).toContainText('2027');
    await expect(page.locator('.summary-table')).toContainText('50.090.010');
    await expect(page.locator('.error-card')).toHaveCount(0);
  });
}
