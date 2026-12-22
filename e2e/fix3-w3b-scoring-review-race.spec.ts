/**
 * 확인 필요 화면: 늦은 응답과 다른 사용자의 확정 (1.7.2 수정 묶음, 3차).
 *   R2-29          확정 응답을 기다리는 사이 연도를 바꾸면, 늦게 온 응답이 옛 연도 목록을 되살리지 않는다
 *   V2-SCORING-05  다른 사용자가 먼저 확정한 행: 다시 확정하라고 하지 않고 이미 확정됐다고 알리며, 상단 배지도 함께 준다
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass. 자료를 바꾸지 않는다: 목록과 확정 응답을 가로채 흉내 낸다
 * (연도 2027 은 이 시험의 브라우저에만 있다).
 */
import { test, expect, type Page } from '@playwright/test';

const Y26 = { id: 1, name: '2026년 심사', year: 2026 };
const Y27 = { id: 9027, name: '2027년 심사', year: 2027 };

const stale = (questionId: number, questionNo: string, extra: object = {}) => ({
  questionId,
  questionNo,
  categoryId: 1,
  currentScore: 1,
  scoreOverridden: false,
  overrideReason: null,
  newScore: 3,
  metricKey: 'k',
  metricLabel: '시험 건수',
  metricValue: '9',
  metricId: 1,
  metricVersion: 2,
  metricUnit: null,
  rowVersion: 5,
  pending: 'stale',
  problem: null,
  ...extra,
});
const recheck = (questionId: number, questionNo: string) => ({
  questionId,
  questionNo,
  categoryId: 1,
  categoryCode: '50',
  revisionNote: '문항내용변경',
  scoringMode: 'simple',
  answerChoice: 'yes',
  allowNa: false,
  grading: 'done',
  score: 2,
  maxScore: 2,
  rowVersion: 5,
  blocker: null,
});

interface Fake {
  /** 연도별 목록. 시험이 바꾼다 */
  y26: { autoStale: object[]; recheck: object[] };
  y27: { autoStale: object[]; recheck: object[] };
  /** 목록 요청의 연도 순서 (화면과 상단 배지가 함께 부른다) */
  asked: string[];
  /** 2026 목록 응답을 붙잡아 둘 때 */
  hold26: Promise<void> | null;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function open(page: Page, path = '/review'): Promise<Fake> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
  const fake: Fake = {
    y26: { autoStale: [stale(101, '50.010.010'), stale(102, '50.010.020')], recheck: [recheck(103, '50.010.030'), recheck(104, '50.010.040')] },
    y27: { autoStale: [stale(201, '50.090.010')], recheck: [] },
    asked: [],
    hold26: null,
  };
  const boot = await (await page.request.get('/api/bootstrap')).json();
  await page.route('**/api/bootstrap*', (route) =>
    route.fulfill({
      json: { ...boot, activeCycle: { ...boot.activeCycle, ...Y26 }, cycles: [Y26, Y27].map((c) => ({ ...boot.cycles[0], ...c })) },
    }),
  );
  await page.route('**/api/review/summary*', async (route) => {
    const is27 = new URL(route.request().url()).searchParams.get('year') === '2027';
    fake.asked.push(is27 ? '2027' : '2026');
    if (!is27 && fake.hold26) await fake.hold26;
    const list = is27 ? fake.y27 : fake.y26;
    await route.fulfill({
      json: { cycle: is27 ? Y27 : Y26, total: list.autoStale.length + list.recheck.length, docs: [], ...list },
    });
  });
  await page.goto(path);
  return fake;
}

const chip = (page: Page) => page.locator('.cycle-chip');
const yearSelect = (page: Page) => page.getByRole('combobox', { name: '확인 필요 연도' });
const row = (page: Page, no: string) => page.locator('tr', { has: page.getByRole('button', { name: no }) });
const badge = (page: Page) => page.locator('.nav-badge');
const conflict = { status: 409, json: { error: 'conflict', server: { questionId: 101, rowVersion: 6 } } };
/** 현재 연도의 고르기 이름: 한글 뒤 괄호는 붙여 쓴다(w3c 에서 바뀜, V10-WALKTHROUGH-04) */
const LABEL26 = '2026년 심사(현재)';

test('확인 완료 응답을 기다리는 사이 연도를 바꾸면 늦은 응답이 옛 연도 목록을 되살리지 않는다', async ({ page }) => {
  const fake = await open(page);
  await expect(chip(page)).toContainText('2026');
  const gate = deferred();
  let held = 0;
  await page.route('**/api/questions/103/recheck-resolve', async (route) => {
    held += 1;
    await gate.promise;
    fake.y26.recheck.shift();
    await route.fulfill({ json: { ok: true } });
  });
  await row(page, '50.010.030').getByRole('button', { name: '확인 완료' }).click();
  await expect.poll(() => held).toBe(1);
  await yearSelect(page).selectOption({ label: '2027년 심사' });
  await expect(chip(page)).toContainText('2027');
  const before = fake.asked.length;

  gate.resolve();
  await expect.poll(() => fake.asked.length).toBeGreaterThan(before); // 상단 배지는 다시 센다
  await page.waitForTimeout(300);
  expect(fake.asked.slice(before)).not.toContain('2026');
  await expect(chip(page)).toContainText('2027');
  await expect(row(page, '50.090.010')).toBeVisible();
  await expect(yearSelect(page)).toHaveValue(String(Y27.id));
  await expect(page.locator('.error-inline')).toHaveCount(0);
});

test('연도를 바꾼 뒤 온 확정 실패는 어느 연도 문항인지 적고, 지금 목록은 그대로 둔다', async ({ page }) => {
  const fake = await open(page);
  const gate = deferred();
  let held = 0;
  await page.route('**/api/questions/101/auto-rule/compute', async (route) => {
    held += 1;
    await gate.promise;
    await route.fulfill(conflict);
  });
  await row(page, '50.010.010').getByRole('button', { name: '다시 계산해 확정' }).click();
  await expect.poll(() => held).toBe(1);
  await yearSelect(page).selectOption({ label: '2027년 심사' });
  await expect(chip(page)).toContainText('2027');
  const before = fake.asked.length;
  gate.resolve();
  await expect(page.locator('.error-inline').first()).toContainText('2026년 심사 50.010.010');
  await expect(page.locator('.error-inline').first()).toContainText('확정하지 못했습니다');
  await page.waitForTimeout(300);
  expect(fake.asked.slice(before)).not.toContain('2026');
  await expect(chip(page)).toContainText('2027');
  await expect(row(page, '50.090.010')).toBeVisible();

  // 다른 연도로 옮기면 그 안내는 사라진다
  await yearSelect(page).selectOption({ label: LABEL26 });
  await expect(chip(page)).toContainText('2026');
  await expect(page.locator('.error-inline')).toHaveCount(0);
});

test('늦게 온 옛 연도 목록 응답이 지금 연도 목록을 덮지 않는다', async ({ page }) => {
  const fake = await open(page, '/review?year=2027');
  await expect(chip(page)).toContainText('2027');
  const gate = deferred();
  fake.hold26 = gate.promise;
  const before = fake.asked.length;
  await yearSelect(page).selectOption({ label: LABEL26 });
  await expect.poll(() => fake.asked.slice(before)).toContain('2026');
  await page.goBack(); // 2026 응답이 오기 전에 2027 로 되돌아간다
  await expect(chip(page)).toContainText('2027');
  gate.resolve();
  await page.waitForTimeout(400);
  await expect(chip(page)).toContainText('2027');
  await expect(row(page, '50.090.010')).toBeVisible();
});

test('다른 사용자가 먼저 확정한 자동배점 행: 이미 확정됐다고 알리고 배지도 준다', async ({ page }) => {
  const fake = await open(page);
  await expect(badge(page)).toHaveText('4');
  await page.route('**/api/questions/101/auto-rule/compute', async (route) => {
    fake.y26.autoStale.shift(); // 그 사이 다른 사용자가 확정했다
    await route.fulfill(conflict);
  });
  await row(page, '50.010.010').getByRole('button', { name: '다시 계산해 확정' }).click();
  await expect(row(page, '50.010.010')).toHaveCount(0);
  const message = page.locator('.error-inline').first();
  await expect(message).toContainText('50.010.010: 다른 사용자가 이미 확정했거나');
  await expect(message).not.toContainText('다시 확정하세요');
  await expect(badge(page)).toHaveText('3');
});

test('행이 남아 있으면(지표나 점수만 바뀜) 새 값을 보고 다시 확정하라고 하고 배지도 다시 센다', async ({ page }) => {
  const fake = await open(page);
  await expect(badge(page)).toHaveText('4');
  await page.route('**/api/questions/101/auto-rule/compute', async (route) => {
    fake.y26.autoStale[0] = stale(101, '50.010.010', { metricValue: '4', newScore: 1, rowVersion: 6 });
    fake.y26.autoStale.push(stale(105, '50.010.050')); // 같은 지표를 쓰는 다른 문항도 올라왔다
    await route.fulfill(conflict);
  });
  await row(page, '50.010.010').getByRole('button', { name: '다시 계산해 확정' }).click();
  await expect(page.locator('.error-inline').first()).toContainText('지표나 점수가 그 사이 바뀌었습니다');
  await expect(row(page, '50.010.010')).toContainText('= 4');
  await expect(badge(page)).toHaveText('5');
});

test('다른 사용자가 먼저 확인 완료한 재확인 행도 이미 끝났다고 알린다', async ({ page }) => {
  const fake = await open(page);
  await page.route('**/api/questions/103/recheck-resolve', async (route) => {
    fake.y26.recheck.shift();
    await route.fulfill(conflict);
  });
  await row(page, '50.010.030').getByRole('button', { name: '확인 완료' }).click();
  await expect(row(page, '50.010.030')).toHaveCount(0);
  await expect(page.locator('.error-inline').first()).toContainText('50.010.030: 다른 사용자가 이미 확인 완료해');
  await expect(badge(page)).toHaveText('3');
});
