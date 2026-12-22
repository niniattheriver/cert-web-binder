/**
 * 확인 필요 화면과 채점 패널의 자동배점 확정 (1.7.2 수정 묶음, 3차).
 *   R2-14  직접 입력한 점수(첫 계산 전 포함)는 점수와 사유가 보이고, 사용자가 고르기 전에는 계산값으로 바뀌지 않는다
 *   R2-15  화면을 연 뒤 같은 코드, 같은 숫자의 다른 지표로 바뀌었으면 확정하지 않고 바뀐 지표를 다시 보여 준다
 *   U-review-reason  재확인 사유와 확인 완료를 막은 까닭은 잘리지 않고 다 보인다
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 * 다른 시험이 쓰지 않는 문항만 고치고 끝나면 되돌린다: 50.080.010(배점 3), 50.080.020(배점 1.5), 50.080.040(배점 2.5),
 * 50.070.010(배점 4), 50.070.020(배점 3).
 */
import { test, expect, type Page } from '@playwright/test';

async function login(page: Page): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
}

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

interface Scoring {
  score: number | null;
  scoreOverridden: boolean;
  rowVersion: number;
  autoRule: { state: { stale: boolean; computedAt: string } | null } | null;
}
const scoring = (page: Page, id: number): Promise<Scoring> => api<Scoring>(page, 'GET', `/api/questions/${id}/scoring`);
const rv = async (page: Page, id: number): Promise<number> => (await scoring(page, id)).rowVersion;

async function questionId(page: Page, no: string): Promise<number> {
  const list = await api<{ questions: { id: number; questionNo: string }[] }>(page, 'GET', '/api/categories/1/questions');
  return list.questions.find((q) => q.questionNo === no)!.id;
}

interface Metric {
  id: number;
  metricKey: string;
  rowVersion: number;
}
const metrics = async (page: Page): Promise<Metric[]> => (await api<{ metrics: Metric[] }>(page, 'GET', '/api/org')).metrics;

/** 기관 정보 화면처럼 목록에서 본 버전과 연도로 지운다(R3-10) */
async function deleteMetrics(page: Page, match: (m: Metric) => boolean): Promise<void> {
  const org = await api<{ cycle: { id: number }; metrics: Metric[] }>(page, 'GET', '/api/org');
  for (const m of org.metrics.filter(match))
    await api(page, 'DELETE', `/api/org/metrics/${m.id}`, { rowVersion: m.rowVersion, cycleId: org.cycle.id });
}

async function patchMetric(page: Page, id: number, input: Record<string, unknown>): Promise<void> {
  const m = (await metrics(page)).find((x) => x.id === id)!;
  await api(page, 'PATCH', `/api/org/metrics/${id}`, { rowVersion: m.rowVersion, ...input });
}

/** 지표를 만들고 규칙만 저장한 자동배점 문항(5 미만 1점, 5 이상 top 점). 되돌리는 함수를 돌려준다 */
async function autoQuestion(
  page: Page,
  no: string,
  key: string,
  value: number | null,
  top: number,
): Promise<{ id: number; metricId: number; restore: () => Promise<void> }> {
  const id = await questionId(page, no);
  const dropMetric = () => deleteMetrics(page, (m) => m.metricKey === key);
  await dropMetric(); // 앞선 실행이 중간에 멈춰 남긴 지표
  const metric = await api<Metric>(page, 'POST', '/api/org/metrics', {
    metricKey: key,
    label: '시험 건수',
    valueType: 'number',
    value,
  });
  await api(page, 'PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'auto', rowVersion: await rv(page, id) });
  await api(page, 'PUT', `/api/questions/${id}/auto-rule`, {
    sourceMetricKey: key,
    bands: [
      { lower: null, upper: 5, score: 1 },
      { lower: 5, upper: null, score: top },
    ],
    rowVersion: await rv(page, id),
  });
  const restore = async () => {
    await api(page, 'PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'simple', rowVersion: await rv(page, id) });
    await dropMetric();
  };
  return { id, metricId: metric.id, restore };
}

const enterScore = async (page: Page, id: number, score: number, reason: string): Promise<void> => {
  await api(page, 'POST', `/api/questions/${id}/scoring-override`, { score, reason, rowVersion: await rv(page, id) });
};

const reviewRow = (page: Page, no: string) => page.locator('tr', { has: page.getByRole('button', { name: no }) });

/** 채점 패널의 계산 단추. 예전 계산이 남은 문항이면(시드를 다시 넣지 않고 또 돌릴 때) '다시 계산해 확정'이다 */
const computeButton = (page: Page) => page.locator('.scoring-panel').getByRole('button', { name: /^(계산|다시 계산해 확정)$/ });

/** 다음 확인 창의 글자를 받고 답한다 */
function answerDialog(page: Page, accept: boolean): Promise<string> {
  return new Promise((resolve) => {
    page.once('dialog', (d) => {
      resolve(d.message());
      void (accept ? d.accept() : d.dismiss());
    });
  });
}

test('확인 필요: 첫 계산 전에 직접 입력한 점수와 사유가 보이고, 고른 대로만 확정된다', async ({ page }) => {
  await login(page);
  const no = '50.080.010';
  const { id, metricId, restore } = await autoQuestion(page, no, 'w3b_manual', 8, 3);
  try {
    await enterScore(page, id, 2, '현장 확인으로 수기 판단');
    await page.goto('/review');
    const row = reviewRow(page, no);
    await expect(row).toContainText('시험 건수 = 8');
    await expect(row).toContainText('직접 입력 2 → 3');
    await expect(row).toContainText('직접 입력 사유: 현장 확인으로 수기 판단');
    await expect(row).not.toContainText('계산 전');

    // 계산값으로 바꾸는 것은 무엇이 바뀌는지 보고 확인해야 한다. 취소하면 그대로다
    let dialog = answerDialog(page, false);
    await row.getByRole('button', { name: '계산값으로 확정' }).click();
    expect(await dialog).toContain('직접 입력한 점수 2점을 계산값 3점으로 바꿉니다');
    await expect(row).toContainText('직접 입력 2 → 3');
    expect(await scoring(page, id)).toMatchObject({ score: 2, scoreOverridden: true });

    // 입력한 점수로 확정하면 점수는 그대로이고 목록에서 빠진다
    await row.getByRole('button', { name: '입력한 점수로 확정' }).click();
    await expect(row).toHaveCount(0);
    expect(await scoring(page, id)).toMatchObject({ score: 2, scoreOverridden: true, autoRule: { state: { stale: false } } });

    // 지표가 바뀌면 다시 묻는다. 이번에는 계산값으로 바꾼다
    await patchMetric(page, metricId, { value: 1 });
    await page.reload();
    await expect(row).toContainText('직접 입력 2 → 1');
    await expect(row).toContainText('직접 입력 사유: 현장 확인으로 수기 판단');
    dialog = answerDialog(page, true);
    await row.getByRole('button', { name: '계산값으로 확정' }).click();
    expect(await dialog).toContain('직접 입력한 점수 2점을 계산값 1점으로 바꿉니다');
    await expect(row).toHaveCount(0);
    expect(await scoring(page, id)).toMatchObject({ score: 1, scoreOverridden: false });
  } finally {
    await restore();
  }
});

test('확인 필요: 지표가 비어 있으면 계산값으로 확정하면 미채점이 된다고 먼저 알린다', async ({ page }) => {
  await login(page);
  const no = '50.080.020';
  const { id, restore } = await autoQuestion(page, no, 'w3b_manual_empty', null, 1.5);
  try {
    await enterScore(page, id, 1, '지표 미입력이라 수기');
    await page.goto('/review');
    const row = reviewRow(page, no);
    await expect(row).toContainText('직접 입력 1 → 지표 미입력');
    const dialog = answerDialog(page, false);
    await row.getByRole('button', { name: '계산값으로 확정' }).click();
    expect(await dialog).toContain('직접 입력한 점수 1점을 지우고 미채점으로 되돌립니다');
    expect(await scoring(page, id)).toMatchObject({ score: 1, scoreOverridden: true });
  } finally {
    await restore();
  }
});

test('채점 패널: 직접 입력한 점수의 사유를 보이고, 계산은 확인을 받은 뒤에만 그 점수를 바꾼다', async ({ page }) => {
  await login(page);
  const no = '50.080.040';
  const { id, metricId, restore } = await autoQuestion(page, no, 'w3b_manual_panel', 8, 2.5);
  try {
    await enterScore(page, id, 1.5, '서류로 확인');
    await page.goto(`/q/${id}`);
    const panel = page.locator('.scoring-panel');
    await expect(panel.locator('.auto-status')).toContainText('1.5');
    await expect(panel).toContainText('직접 입력 사유: 서류로 확인');

    let dialog = answerDialog(page, false);
    await computeButton(page).click();
    expect(await dialog).toContain('직접 입력한 점수 1.5점');
    expect(await scoring(page, id)).toMatchObject({ score: 1.5, scoreOverridden: true });

    await panel.getByRole('button', { name: '입력한 점수로 확정' }).click();
    await expect(panel.getByRole('button', { name: '입력한 점수로 확정' })).toHaveCount(0);
    expect(await scoring(page, id)).toMatchObject({ score: 1.5, scoreOverridden: true, autoRule: { state: { stale: false } } });

    await patchMetric(page, metricId, { value: 9 });
    await page.reload();
    await expect(panel.locator('.auto-status')).toContainText('재계산 필요');
    dialog = answerDialog(page, true);
    await panel.getByRole('button', { name: '다시 계산해 확정' }).click();
    await dialog;
    await expect(panel.locator('.auto-status strong')).toHaveText('2.5');
    await expect(panel).not.toContainText('직접 입력 사유');
    expect(await scoring(page, id)).toMatchObject({ score: 2.5, scoreOverridden: false });
  } finally {
    await restore();
  }
});

/** 지표를 지우고 같은 코드, 같은 숫자로 다른 지표를 만든다(기관 정보 화면에서 하는 것과 같은 요청) */
async function replaceMetric(page: Page, metricId: number, key: string, value: number): Promise<number> {
  await deleteMetrics(page, (m) => m.id === metricId);
  const m = await api<Metric>(page, 'POST', '/api/org/metrics', {
    metricKey: key,
    label: '시험 시간',
    unit: '분',
    valueType: 'number',
    value,
  });
  return m.id;
}

test('확인 필요: 연 뒤에 같은 코드의 다른 지표로 바뀌었으면 숫자가 같아도 확정하지 않는다', async ({ page }) => {
  await login(page);
  const no = '50.070.010';
  const key = 'w3b_identity';
  const { id, metricId, restore } = await autoQuestion(page, no, key, 8, 4);
  try {
    await api(page, 'POST', `/api/questions/${id}/auto-rule/compute`, { rowVersion: await rv(page, id) });
    await patchMetric(page, metricId, { value: 9 });
    const before = await scoring(page, id);
    await page.goto('/review');
    const row = reviewRow(page, no);
    await expect(row).toContainText('시험 건수 = 9');

    await replaceMetric(page, metricId, key, 9);
    await row.getByRole('button', { name: '다시 계산해 확정' }).click();
    await expect(page.locator('.error-inline').first()).toContainText('지표나 점수가 그 사이 바뀌었습니다');
    await expect(row).toContainText('시험 시간 = 9분');
    expect(await scoring(page, id)).toMatchObject({ rowVersion: before.rowVersion, autoRule: { state: { stale: true, computedAt: before.autoRule!.state!.computedAt } } });

    await row.getByRole('button', { name: '다시 계산해 확정' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await restore();
  }
});

test('채점 패널: 연 뒤에 같은 코드의 다른 지표로 바뀌었으면 숫자가 같아도 계산하지 않고 새 지표를 보여 준다', async ({ page }) => {
  await login(page);
  const no = '50.070.020';
  const key = 'w3b_identity_panel';
  const { id, metricId, restore } = await autoQuestion(page, no, key, 9, 3);
  try {
    await page.goto(`/q/${id}`);
    const panel = page.locator('.scoring-panel');
    await expect(panel.locator('.auto-metric-line').first()).toContainText('시험 건수 = 9');
    const before = await scoring(page, id);
    await replaceMetric(page, metricId, key, 9);
    await computeButton(page).click();
    await expect(panel.locator('.error-inline')).toContainText('최신 내용을 불러왔습니다');
    await expect(panel.locator('.auto-metric-line').first()).toContainText('시험 시간 = 9분');
    expect(await scoring(page, id)).toMatchObject({ score: before.score, rowVersion: before.rowVersion });
    await computeButton(page).click();
    await expect(panel.locator('.auto-status strong')).toHaveText('3');
  } finally {
    await restore();
  }
});

test('재확인 사유 칸: 긴 개정 사유와 막힌 까닭이 잘리거나 겹치지 않고 다 보인다', async ({ page }) => {
  await login(page);
  const row = { categoryId: 1, categoryCode: '50', scoringMode: 'simple', answerChoice: 'yes', allowNa: false, rowVersion: 2 };
  const longNote = '문항내용변경, 확인방법변경, 배점변경, 해당없음유무변경, 문구를 바꾸고 하위 항목을 하나로 합쳤으며 확인할 자료의 기간을 최근 한 해로 줄임';
  const blocker = '점수(5)가 문항 배점(2)을 넘습니다. 문항에서 점수를 고친 뒤 확인 완료하세요.';
  const summary = await api<{ total: number }>(page, 'GET', '/api/review/summary');
  await page.route('**/api/review/summary*', (route) =>
    route.fulfill({
      json: {
        ...summary,
        total: 2,
        docs: [],
        autoStale: [],
        recheck: [
          { ...row, questionId: 1, questionNo: '50.010.010', revisionNote: longNote, grading: 'partial', score: 5, maxScore: 2, blocker },
          { ...row, questionId: 2, questionNo: '50.010.020', revisionNote: longNote, grading: 'done', score: 2, maxScore: 2, blocker: null },
        ],
      },
    }),
  );
  for (const width of [1024, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/review');
    const cells = page.locator('.summary-section tbody td:nth-child(2)');
    await expect(cells).toHaveCount(2);
    for (const cell of await cells.all()) {
      const box = await cell.evaluate((td) => {
        const text = document.createRange();
        text.selectNodeContents(td.firstChild!);
        return {
          clipped: td.scrollWidth - td.clientWidth,
          textBottom: text.getBoundingClientRect().bottom,
          blockerTop: td.querySelector('.recheck-blocker')?.getBoundingClientRect().top ?? null,
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(box.clipped, `${width}px: 칸 밖으로 잘린 너비`).toBeLessThanOrEqual(0);
      if (box.blockerTop != null) expect(box.blockerTop, `${width}px: 까닭 상자는 사유 글자 아래`).toBeGreaterThanOrEqual(box.textBottom);
      expect(box.page, `${width}px: 가로 넘침`).toBeLessThanOrEqual(0);
    }
    // 사유가 넓어져도 점수 글자는 한 줄이다('배점 초 / 과'처럼 낱말 가운데서 꺾이지 않게)
    const score = page.locator('.summary-section tbody td:nth-child(3)').first();
    await expect(score).toHaveText('5 / 2 (배점 초과)');
    const lines = await score.evaluate((td) => {
      const r = document.createRange();
      r.selectNodeContents(td);
      return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size;
    });
    expect(lines, `${width}px: 점수 글자의 줄 수`).toBe(1);
    await expect(cells.first()).toContainText(longNote);
    await expect(cells.first()).toContainText(blocker);
    // 표 자체도 옆으로 넘기지 않고 단추까지 보인다
    const wrap = page.locator('.summary-section .simple-table-wrap').first();
    expect(await wrap.evaluate((el) => el.scrollWidth - el.clientWidth), `${width}px: 표 가로 넘침`).toBeLessThanOrEqual(0);
  }
});
