/**
 * 소수 점수와 비율 표시 E2E: 만점에 못 미친 점수, 달성률, 채점 비율이 만점이나 100% 로 보이지 않는다.
 *   3.99점은 목록, 문항, 결과 요약, 확인 필요, 인쇄에서 모두 3.99 로 보인다(예전에는 4 / 4 로 보이면서 감점으로 셌다).
 *   달성률 99.96% 는 99.9%, 채점 399/400 은 99% 로 보인다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 50.040.030(배점 4, 다른 시험이 쓰지 않음)을 자동배점으로
 * 바꾸고 되돌린다. 비율은 응답을 가로채 흉내 낸다. 다른 시험이 현재 연도를 잠깐 바꿔도 되게 연도(2026)를 적어 부른다.
 */
import { test, expect, type Page } from '@playwright/test';

const NO = '50.040.030';
const CATEGORY = 1; // 데모 시드의 2026년 '50 개인정보 보호'

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

const login = (page: Page) => api(page, 'POST', '/api/auth/login', { username: 'admin', password: 'day1pass' });

const coverValue = (page: Page, label: string) =>
  page.locator('.pr-cover-meta > div', { has: page.locator('dt', { hasText: label }) }).locator('dd');

test('구간 점수 3.99점(배점 4): 목록, 문항, 결과 요약, 확인 필요, 인쇄가 모두 3.99 로 보인다', async ({ page }) => {
  await login(page);
  const { questions } = await api<{ questions: { id: number; questionNo: string; maxScore: number }[] }>(
    page,
    'GET',
    `/api/categories/${CATEGORY}/questions`,
  );
  const q = questions.find((x) => x.questionNo === NO)!;
  expect(q.maxScore).toBe(4);
  const rowVersion = async () => (await api<{ rowVersion: number }>(page, 'GET', `/api/questions/${q.id}/scoring`)).rowVersion;
  /** 지표값과 상관없이 늘 같은 점수가 나오는 구간표 */
  const saveBand = async (score: number) =>
    api(page, 'PUT', `/api/questions/${q.id}/auto-rule`, {
      sourceMetricKey: 'e2e_w4b_decimals',
      bands: [{ lower: null, upper: null, score }],
      rowVersion: await rowVersion(),
    });
  const metric = await api<{ id: number }>(page, 'POST', '/api/org/metrics?year=2026', {
    metricKey: 'e2e_w4b_decimals',
    label: '시험 지표 소수',
    valueType: 'number',
    value: 1,
  });
  try {
    await api(page, 'PATCH', `/api/questions/${q.id}/scoring-mode`, { mode: 'auto', rowVersion: await rowVersion() });
    await saveBand(3.99);
    await api(page, 'POST', `/api/questions/${q.id}/auto-rule/compute`, { rowVersion: await rowVersion() });

    await page.goto(`/c/${CATEGORY}`);
    await expect(page.locator('.qrow-body', { hasText: NO }).locator('.q-score')).toHaveText('3.99 / 4');
    await page.goto(`/q/${q.id}`);
    await expect(page.locator('.auto-status')).toContainText('점수: 3.99 / 4');
    await page.goto('/summary?year=2026');
    const summaryRow = page.locator('tr.row-link', { hasText: NO });
    await expect(summaryRow).toContainText('3.99 / 4');
    await expect(summaryRow).toContainText('감점');
    await page.goto(`/print/${CATEGORY}`);
    await expect(page.locator('.pr-toc-table tr', { hasText: NO }).locator('.pr-toc-score')).toHaveText('3.99 / 4');
    await expect(page.locator('article.pr-q', { hasText: NO }).locator('.pr-grade')).toContainText('점수: 3.99 / 4');

    await saveBand(3.96); // 구간표가 바뀌면 확인 필요에 '현재 점수 → 새 점수'로 보인다
    await page.goto('/review?year=2026');
    await expect(page.locator('tr', { hasText: NO })).toContainText('3.99 → 3.96');
  } finally {
    await api(page, 'PATCH', `/api/questions/${q.id}/scoring-mode`, { mode: 'simple', rowVersion: await rowVersion() });
    const org = await api<{ cycle: { id: number }; metrics: { id: number; rowVersion: number }[] }>(page, 'GET', '/api/org?year=2026');
    await api(page, 'DELETE', `/api/org/metrics/${metric.id}`, {
      rowVersion: org.metrics.find((m) => m.id === metric.id)!.rowVersion,
      cycleId: org.cycle.id,
    });
  }
});

test('인쇄: 만점에 못 미친 달성률은 반올림해도 100% 가 아니고, 만점이면 100% 다', async ({ page }) => {
  await login(page);
  let first = 9.9;
  await page.route('**/api/categories/1/questions', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { questions: object[] };
    const questions = body.questions.slice(0, 25).map((x, i) => ({
      ...x,
      scoringMode: 'auto',
      answerChoice: null,
      score: i === 0 ? first : 10,
      maxScore: 10,
      grading: 'done',
    }));
    await route.fulfill({ response: res, json: { ...body, questions } });
  });
  await page.goto('/print/1');
  await expect(coverValue(page, '취득 / 만점')).toHaveText('249.9 / 250 (99.9%)');
  await expect(page.locator('.pr-toc-summary')).toContainText('취득 249.9 / 만점 250 (달성률 99.9%)');
  first = 10;
  await page.reload();
  await expect(coverValue(page, '취득 / 만점')).toHaveText('250 / 250 (100%)');
});

test('홈과 연도 화면: 채점하지 않은 문항이 하나라도 있으면 100% 가 아니다', async ({ page }) => {
  await login(page);
  await page.route('**/api/bootstrap*', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { cycles: object[]; categories: object[] };
    const counts = { questionCount: 400, answeredCount: 399 };
    await route.fulfill({
      response: res,
      json: {
        ...body,
        cycles: body.cycles.map((c) => ({ ...c, ...counts })),
        categories: body.categories.map((c, i) => ({ ...c, ...counts, ...(i === 0 ? {} : { answeredCount: 400 }) })),
      },
    });
  });
  await page.goto('/');
  const year = page.locator('.year-card.is-current');
  await expect(year).toContainText('채점 399/400 (99%)');
  await expect(year.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '99');
  await page.goto('/y/2026');
  await expect(page.locator('.dash-card').nth(0)).toContainText('채점 399/400 (99%)');
  await expect(page.locator('.dash-card').nth(1)).toContainText('채점 400/400 (100%)');
});
