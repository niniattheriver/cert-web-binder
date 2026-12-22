/**
 * 채점, 확인 필요 정합 E2E (1.7.2 수정 묶음).
 *   CS-03, CS-09, SCO-03  합산: 배점 합을 넘는 항목 추가는 거부, 일부만 채점하면 목록과 레일에서 진행 중(◐), '미채점' 필터에 남음
 *   CS-04, PRE-14         확인 필요: 미리 본 뒤 지표가 바뀌면 확정하지 않고 새 값을 다시 보여 준다
 *   SCO-04                규칙만 저장한 미채점 문항은 확인 필요에 오르지 않고 문항에서 계산할 수 있다
 *   CS-05                 채점 패널: 지적 저장으로 버전만 오르면 그대로 저장, 다른 사람이 채점을 바꿨으면 최신 내용을 보여 준다
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 * 쓰는 문항: 60.040.030(배점 4), 60.020.040(배점 2.5), 50.040.010(배점 4), 50.020.010(배점 5).
 * 배점은 데모 문항 PDF 를 G4 가 쪽 머리글을 배점으로 읽지 않게 고친 뒤의 값이다(그 전에는 7, 6 으로 잘못 읽혔다).
 * 자료를 바꾸므로 다시 돌리기 전에 시드를 새로 넣는다.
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

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

/** 문항번호로 문항 id 와 분야 id 를 찾는다 (현재 주기) */
async function findQuestion(page: Page, no: string): Promise<{ id: number; categoryId: number }> {
  const boot = await api<{ categories: { id: number; code: string }[] }>(page, 'GET', '/api/bootstrap');
  const cat = boot.categories.find((c) => no.startsWith(`${c.code}.`));
  expect(cat, `분야 ${no}`).toBeTruthy();
  const list = await api<{ questions: { id: number; questionNo: string }[] }>(
    page,
    'GET',
    `/api/categories/${cat!.id}/questions`,
  );
  const q = list.questions.find((x) => x.questionNo === no);
  expect(q, `문항 ${no}`).toBeTruthy();
  return { id: q!.id, categoryId: cat!.id };
}

const rowVersion = async (page: Page, id: number): Promise<number> =>
  (await api<{ rowVersion: number }>(page, 'GET', `/api/questions/${id}/scoring`)).rowVersion;

/** 테스트 전용 기관 지표 (이미 있으면 값만 바꾼다) */
async function ensureMetric(page: Page, key: string, value: number): Promise<{ id: number }> {
  const org = await api<{ metrics: { id: number; metricKey: string; rowVersion: number }[] }>(page, 'GET', '/api/org');
  const found = org.metrics.find((m) => m.metricKey === key);
  if (found) {
    await api(page, 'PATCH', `/api/org/metrics/${found.id}`, { rowVersion: found.rowVersion, value });
    return { id: found.id };
  }
  return api(page, 'POST', '/api/org/metrics', { metricKey: key, label: `시험 지표 ${key}`, valueType: 'number', value });
}

async function setMetric(page: Page, id: number, value: number): Promise<void> {
  const org = await api<{ metrics: { id: number; rowVersion: number }[] }>(page, 'GET', '/api/org');
  const m = org.metrics.find((x) => x.id === id)!;
  await api(page, 'PATCH', `/api/org/metrics/${id}`, { rowVersion: m.rowVersion, value });
}

/** 지표 5 미만과 5 이상 두 구간 */
const bands = (top: number, bottom: number) => [
  { lower: null, upper: 5, score: bottom },
  { lower: 5, upper: null, score: top },
];

async function makeAuto(page: Page, id: number, metricKey: string, top: number, compute: boolean, bottom = 1): Promise<void> {
  await api(page, 'PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'auto', rowVersion: await rowVersion(page, id) });
  await api(page, 'PUT', `/api/questions/${id}/auto-rule`, {
    sourceMetricKey: metricKey,
    bands: bands(top, bottom),
    rowVersion: await rowVersion(page, id),
  });
  if (compute)
    await api(page, 'POST', `/api/questions/${id}/auto-rule/compute`, { rowVersion: await rowVersion(page, id) });
}

test('합산: 배점 합을 넘는 항목 추가는 거부, 일부만 채점하면 진행 중(◐)으로 남는다', async ({ page }) => {
  await login(page);
  const no = '60.040.030';
  const { id, categoryId } = await findQuestion(page, no);
  expect((await api<{ maxScore: number }>(page, 'GET', `/api/questions/${id}`)).maxScore).toBe(4);
  // 근거가 있어야 예전 정의(점수 있음 = 채점됨)에서는 ●(완료)로 보였다
  await api(page, 'POST', `/api/questions/${id}/links`, { url: 'https://example.org/e2e-g2', label: '시험 근거' });

  await page.goto(`/q/${id}`);
  const modeSelect = page.locator('.scoring-mode-select');
  await expect(modeSelect).toHaveValue('simple');
  page.once('dialog', (d) => void d.accept());
  await modeSelect.selectOption('composite');
  const panel = page.locator('.scoring-panel');
  await expect(panel).toContainText('세부 평가항목이 없습니다');

  const add = async (label: string, max: string) => {
    await panel.getByLabel('항목명').fill(label);
    await panel.getByLabel('항목 배점').fill(max);
    await panel.getByRole('button', { name: '+ 항목 추가' }).click();
  };
  await add('계획', '2');
  await expect(panel.getByLabel('계획 점수')).toBeVisible();
  await add('시행', '2');
  await expect(panel.getByLabel('시행 점수')).toBeVisible();
  // 배점 합 2 + 2 = 4 = 문항 배점. 하나 더 넣으면 넘는다
  await add('추가', '1');
  await expect(panel.locator('.error-inline')).toContainText('세부항목 배점 합(5)이 문항 배점(4)을 넘습니다');
  await expect(panel.getByLabel('추가 점수')).toHaveCount(0);

  // 한 항목만 채점: 부분합 2, 채점 중
  await panel.getByLabel('계획 점수').fill('2');
  await panel.getByLabel('계획 점수').press('Enter');
  await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('2');
  const railRow = page.locator('.qd3-rail-item', { has: page.locator('.qd3-rail-no', { hasText: no }) });
  await expect(railRow.locator('.status-glyph')).toHaveClass(/st-partial/);

  // 분야 목록: 미채점 필터에 남고 상태는 진행 중
  await page.goto(`/c/${categoryId}`);
  await page.locator('.chip', { hasText: '미채점' }).click();
  const listRow = page.locator('.qrow-body', { has: page.locator('.q-no', { hasText: no }) });
  await expect(listRow).toBeVisible();
  await expect(listRow.locator('.status-glyph')).toHaveClass(/st-partial/);

  // 나머지 항목까지 채점하면 완료(●)
  await page.goto(`/q/${id}`);
  await panel.getByLabel('시행 점수').fill('1');
  await panel.getByLabel('시행 점수').press('Enter');
  await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('3');
  await expect(railRow.locator('.status-glyph')).toHaveClass(/st-full/);
});

test('확인 필요: 미리 본 뒤 지표가 바뀌면 확정하지 않고 새 값을 다시 보여 준다', async ({ page }) => {
  await login(page);
  const no = '60.020.040';
  const { id } = await findQuestion(page, no);
  expect((await api<{ maxScore: number }>(page, 'GET', `/api/questions/${id}`)).maxScore).toBe(2.5);
  const metric = await ensureMetric(page, 'e2e_g2_rate', 1);
  await makeAuto(page, id, 'e2e_g2_rate', 2, true); // 구간 점수는 배점(2.5) 안이어야 저장된다
  await setMetric(page, metric.id, 7); // 1점 구간 → 2점 구간: 확인 대기

  await page.goto('/review');
  const row = page.locator('tr', { has: page.getByRole('button', { name: no }) });
  await expect(row).toContainText('1 → 2');
  await expect(row).toContainText('= 7');

  // 화면을 본 뒤 다른 사람이 지표를 2로 고친다(1점 구간)
  await setMetric(page, metric.id, 2);
  await row.getByRole('button', { name: '다시 계산해 확정' }).click();
  await expect(page.locator('.error-inline').first()).toContainText('지표나 점수가 그 사이 바뀌었습니다');
  await expect(row).toContainText('1 → 1');
  await expect(row).toContainText('= 2');
  const score = (await api<{ score: number | null }>(page, 'GET', `/api/questions/${id}/scoring`)).score;
  expect(score).toBe(1); // 본 적 없는 값으로 확정되지 않았다

  // 새로 본 값으로는 확정된다
  await row.getByRole('button', { name: '다시 계산해 확정' }).click();
  await expect(page.getByRole('button', { name: no })).toHaveCount(0);
});

test('확인 필요: 규칙만 저장한 미채점 문항은 목록과 건수에서 빠지고 문항에서 계산할 수 있다', async ({ page }) => {
  await login(page);
  const no = '50.040.010';
  const { id } = await findQuestion(page, no);
  const { total } = await api<{ total: number }>(page, 'GET', '/api/review/summary');
  await ensureMetric(page, 'e2e_g2_uncomputed', 1);
  // 빈 점수와 계산으로 얻은 0점을 구별한다.
  await makeAuto(page, id, 'e2e_g2_uncomputed', 4, false, 0);
  expect((await api<{ score: number | null }>(page, 'GET', `/api/questions/${id}/scoring`)).score).toBeNull();

  await page.goto('/review');
  await expect(page.locator('.head-note')).toHaveText(`미처리 ${total}건`);
  await expect(page.getByRole('button', { name: no })).toHaveCount(0);
  await page.goto(`/q/${id}`);
  const panel = page.locator('.scoring-panel');
  await expect(panel.locator('.auto-status strong')).toHaveText('미계산');
  await panel.getByRole('button', { name: '계산', exact: true }).click();
  await expect(panel.locator('.auto-status strong')).toHaveText('0');
  expect((await api<{ score: number | null }>(page, 'GET', `/api/questions/${id}/scoring`)).score).toBe(0);
});

test('채점 패널: 버전만 오른 저장은 그대로 반영, 다른 사람이 채점을 바꿨으면 최신 내용을 보여 준다', async ({ page }) => {
  await login(page);
  const no = '50.020.010';
  const { id } = await findQuestion(page, no);
  await api(page, 'PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'composite', rowVersion: await rowVersion(page, id) });
  await api(page, 'POST', `/api/questions/${id}/criteria`, { label: '문서', maxScore: 2, rowVersion: await rowVersion(page, id) });
  const created = await api<{ criteria: { id: number; label: string }[] }>(page, 'POST', `/api/questions/${id}/criteria`, {
    label: '기록',
    maxScore: 3,
    rowVersion: await rowVersion(page, id),
  });
  const recordId = created.criteria.find((c) => c.label === '기록')!.id;

  await page.goto(`/q/${id}`);
  const panel = page.locator('.scoring-panel');
  await expect(panel.getByLabel('문서 점수')).toBeVisible();

  // 같은 문항의 지적사항 저장(다른 탭)으로 버전만 오른다: 채점 내용은 그대로라 패널 입력은 그대로 저장된다
  const cur = await api<{ rowVersion: number }>(page, 'GET', `/api/questions/${id}`);
  await api(page, 'PATCH', `/api/questions/${id}`, { rowVersion: cur.rowVersion, findingsText: '시험 지적' });
  await panel.getByLabel('문서 점수').fill('2');
  await panel.getByLabel('문서 점수').press('Enter');
  await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('2');
  await expect(panel.locator('.error-inline')).toHaveCount(0);

  // 다른 사람이 '기록' 점수를 3으로 매긴다 → 옛 화면의 '문서' 변경은 거부되고 최신 내용이 보인다
  await api(page, 'PATCH', `/api/questions/criteria/${recordId}`, { score: 3, rowVersion: await rowVersion(page, id) });
  await panel.getByLabel('문서 점수').fill('1');
  await panel.getByLabel('문서 점수').press('Enter');
  await expect(panel.locator('.error-inline')).toContainText('다른 사용자가 먼저 채점이나 지표를 바꿔');
  await expect(panel.getByLabel('기록 점수')).toHaveValue('3');
  await expect(panel.getByLabel('문서 점수')).toHaveValue('2');
  await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('5');
});
