/**
 * 인쇄 보기의 채점 수, 합계, 점수 글자가 서버의 채점 정의와 같은가 (1.7.2 3차 수정 묶음 w3b-scoring).
 *   V2-SCORING-01, SCO-01  배점을 벗어난 점수는 표지와 목차의 취득, 달성률에서 빠지고 그 사실이 찍힌다
 *   V2-SCORING-02, R2-02   채점 완료 수 = 서버 채점 상태(done)의 수 = 대시보드 답변 수. 배점 없는 문항의 예는 채점 끝,
 *   (SCO-03, V7-OPS-03,    일부만 채점한 합산은 채점 중. 점수 글자는 목록, 결과 요약, 확인 필요, 인쇄가 같다
 *    V10-WALKTHROUGH-01)
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass.
 * 자료를 바꾸는 시험은 하나뿐이고(50.070.030: 합산으로 바꿔 한 항목만 채점) 끝에 되돌린다. 나머지는 응답을 가로채 흉내 낸다.
 */
import { test, expect, type Page } from '@playwright/test';

interface ListQuestion {
  id: number;
  questionNo: string;
  questionType: string | null;
  answerChoice: 'yes' | 'no' | 'na' | null;
  score: number | null;
  maxScore: number | null;
  allowNa: boolean;
  scoringMode: 'simple' | 'composite' | 'auto';
  grading: 'none' | 'partial' | 'done';
}

async function login(page: Page): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
}

async function questionsOf(page: Page, catId: number): Promise<ListQuestion[]> {
  const r = await page.request.get(`/api/categories/${catId}/questions`);
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { questions: ListQuestion[] }).questions;
}

async function openPrint(page: Page, catId: number): Promise<void> {
  await page.goto(`/print/${catId}`);
  await expect(page.locator('article.pr-q').first()).toBeVisible({ timeout: 20_000 });
}

/** 목록 응답을 문항 몇 개로 줄이고, 그 상태를 정해 준다(서버가 그런 문항에 주는 grading 까지). 순서는 문항 번호 순 */
async function fakeList(page: Page, catId: number, rows: Partial<ListQuestion>[]): Promise<ListQuestion[]> {
  const picked = (await questionsOf(page, catId)).slice(0, rows.length).map((q, i) => ({
    ...q,
    answerChoice: null,
    score: null,
    scoringMode: 'simple' as const,
    allowNa: false,
    grading: 'none' as const,
    ...rows[i],
  }));
  await page.route(`**/api/categories/${catId}/questions`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), questions: picked } });
  });
  return picked;
}

const coverValue = (page: Page, label: string) =>
  page.locator('.pr-cover-meta > div', { has: page.locator('dt', { hasText: label }) }).locator('dd');

/** 자동 5점(배점 2), 배점이 없어진 뒤 남은 3점, 정상 3점, 점수 전 2점 문항 */
const OUT_OF_RANGE: Partial<ListQuestion>[] = [
  { answerChoice: 'yes', score: 3, maxScore: 3, grading: 'done' },
  { scoringMode: 'auto', score: 5, maxScore: 2, grading: 'partial' },
  { answerChoice: 'yes', score: 3, maxScore: null, grading: 'partial' },
  { maxScore: 2 },
];

test('인쇄: 배점을 벗어난 점수는 취득과 달성률에서 빠지고, 뺀 문항 수가 표지와 목차에 찍힌다', async ({ page }) => {
  await login(page);
  await fakeList(page, 1, OUT_OF_RANGE);
  await openPrint(page, 1);
  // 취득 3(정상 3점만), 만점 3 + 2 + 2. 예전에는 11 / 7 (157.1%)
  await expect(coverValue(page, '취득 / 만점')).toHaveText('3 / 7 (42.9%)');
  await expect(page.locator('.pr-cover')).toContainText('배점을 벗어난 점수 2문항은 합계에서 제외했습니다');
  await expect(page.locator('.pr-toc-summary')).toContainText('취득 3 / 만점 7 (달성률 42.9%), 배점을 벗어난 점수 2문항 제외');
});

test('인쇄: 만점이 0이면(모두 해당없음) 달성률은 0%가 아니라 엑셀처럼 없음이다', async ({ page }) => {
  await login(page);
  await fakeList(page, 1, [{ answerChoice: 'na', maxScore: 3, allowNa: true, grading: 'done' }]);
  await openPrint(page, 1);
  await expect(coverValue(page, '취득 / 만점')).toHaveText('0 / 0 (달성률 없음)');
  await expect(page.locator('.pr-toc-summary')).toContainText('취득 0 / 만점 0 (달성률 없음)');
});

test('인쇄: 배점을 벗어난 점수가 없으면 제외 안내를 찍지 않는다', async ({ page }) => {
  await login(page);
  await fakeList(page, 1, [OUT_OF_RANGE[0]!, OUT_OF_RANGE[3]!]);
  await openPrint(page, 1);
  await expect(coverValue(page, '취득 / 만점')).toHaveText('3 / 5 (60%)');
  await expect(page.locator('.pr-paper')).not.toContainText('배점을 벗어난');
});

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

const block = (page: Page, no: string) =>
  page.locator('article.pr-q', { has: page.locator('.pr-q-num', { hasText: no }) });
const tocScore = (page: Page, no: string) =>
  page.locator('.pr-toc-table tr', { hasText: no }).locator('.pr-toc-score');

test('인쇄: 채점 완료 수는 서버 채점 상태의 수, 대시보드 답변 수와 같다(일부만 채점한 합산은 채점 중)', async ({ page }) => {
  await login(page);
  const no = '50.070.030'; // 배점 2, 다른 시험이 쓰지 않는 문항
  const q = (await questionsOf(page, 1)).find((x) => x.questionNo === no)!;
  expect(q).toMatchObject({ scoringMode: 'simple', score: null, maxScore: 2 });
  const rv = async () => (await api<{ rowVersion: number }>(page, 'GET', `/api/questions/${q.id}`)).rowVersion;
  try {
    await api(page, 'PATCH', `/api/questions/${q.id}/scoring-mode`, { mode: 'composite', rowVersion: await rv() });
    await api(page, 'POST', `/api/questions/${q.id}/criteria`, { label: '계획', maxScore: 1, rowVersion: await rv() });
    const made = await api<{ criteria: { id: number; label: string }[] }>(page, 'POST', `/api/questions/${q.id}/criteria`, {
      label: '시행',
      maxScore: 1,
      rowVersion: await rv(),
    });
    const plan = made.criteria.find((c) => c.label === '계획')!.id;
    await api(page, 'PATCH', `/api/questions/criteria/${plan}`, { score: 1, rowVersion: await rv() });
    await api(page, 'PATCH', `/api/questions/${q.id}`, { findingsText: '시험 지적', rowVersion: await rv() });

    const rows = await questionsOf(page, 1);
    expect(rows.find((x) => x.id === q.id)!.grading).toBe('partial');
    const done = rows.filter((x) => x.grading === 'done').length;
    const boot = await api<{ categories: { id: number; answeredCount: number }[] }>(page, 'GET', '/api/bootstrap');
    expect(boot.categories.find((c) => c.id === 1)!.answeredCount).toBe(done);

    await openPrint(page, 1);
    await expect(coverValue(page, '채점 완료')).toHaveText(`${done} / ${rows.length}`);
    await expect(page.locator('.pr-toc-summary')).toContainText(`채점 ${done}문항`);
    await expect(block(page, no).locator('.pr-grade')).toContainText('점수: 1 / 2 (채점 중)');
    await expect(tocScore(page, no)).toHaveText('1 / 2 (채점 중)');
    // 결과 요약도 같은 글자 (분야 목록은 화면에 보이는 행만 그리므로 아래 시험에서 몇 행으로 줄여 본다)
    await page.goto('/summary');
    await expect(page.locator('.summary-table tr', { hasText: no }).locator('td').nth(2)).toHaveText('1 / 2 (채점 중)');
  } finally {
    // 세부항목은 방식을 바꿔도 남으므로 먼저 지운다(다시 돌려도 같은 준비가 되게)
    const { criteria } = await api<{ criteria: { id: number }[] }>(page, 'GET', `/api/questions/${q.id}/scoring`);
    for (const c of criteria) await api(page, 'DELETE', `/api/questions/criteria/${c.id}`, { rowVersion: await rv() });
    await api(page, 'PATCH', `/api/questions/${q.id}/scoring-mode`, { mode: 'simple', rowVersion: await rv() });
    await api(page, 'PATCH', `/api/questions/${q.id}`, { findingsText: null, rowVersion: await rv() });
  }
});

/** 핵심 필수처럼 배점이 없는 문항의 예(채점 끝), 배점을 벗어난 점수 둘, 일부만 채점한 합산, 아니오, 선택 전 */
const LABELS: { row: Partial<ListQuestion>; label: string }[] = [
  { row: { questionType: 'core', answerChoice: 'yes', score: null, maxScore: null, grading: 'done' }, label: '배점 없음' },
  { row: { scoringMode: 'auto', score: 5, maxScore: 2, grading: 'partial' }, label: '5 / 2 (배점 초과)' },
  { row: { answerChoice: 'yes', score: 3, maxScore: null, grading: 'partial' }, label: '3 (배점 없음)' },
  { row: { scoringMode: 'composite', score: 1, maxScore: 2, grading: 'partial' }, label: '1 / 2 (채점 중)' },
  { row: { answerChoice: 'no', score: 0, maxScore: 3, grading: 'done' }, label: '0 / 3' },
  { row: { maxScore: 3 }, label: '미채점 / 3' },
];

test('인쇄, 분야 목록: 배점 없는 핵심 문항의 예는 채점 완료이고, 배점을 벗어난 점수는 그렇다고 찍는다', async ({ page }) => {
  await login(page);
  const rows = await fakeList(page, 1, LABELS.map((x) => x.row));
  await openPrint(page, 1);
  await expect(coverValue(page, '채점 완료')).toHaveText('2 / 6');
  await expect(page.locator('.pr-toc-summary')).toContainText('채점 2문항');
  for (const [i, { label }] of LABELS.entries()) {
    const no = rows[i]!.questionNo;
    await expect(tocScore(page, no)).toHaveText(label);
    await expect(block(page, no).locator('.pr-grade span', { hasText: '점수:' })).toHaveText(`점수: ${label}`);
  }
  // 문항 머리의 배점: '배점 없음점' 이 아니라 '배점 없음'
  await expect(block(page, rows[0]!.questionNo).locator('.pr-q-score')).toHaveText('배점 없음');
  await expect(block(page, rows[4]!.questionNo).locator('.pr-q-score')).toHaveText('배점 3점');

  await page.goto('/c/1');
  for (const [i, { label }] of LABELS.entries())
    await expect(page.locator('.qrow-body', { hasText: rows[i]!.questionNo }).locator('.q-score')).toHaveText(label);
});

test('확인 필요: 재확인 문항의 점수 칸도 같은 글자다(해당없음과 배점 없는 예를 미채점으로 적지 않는다)', async ({ page }) => {
  await login(page);
  const real = (await questionsOf(page, 1)).slice(0, 3);
  const base = { categoryId: 1, categoryCode: '50', revisionNote: null, rowVersion: 1, blocker: null, scoringMode: 'simple' };
  const items = [
    { ...base, answerChoice: 'yes', score: null, maxScore: null, allowNa: false, grading: 'done' },
    { ...base, answerChoice: 'na', score: null, maxScore: 3, allowNa: true, grading: 'done' },
    { ...base, answerChoice: 'yes', score: 5, maxScore: 2, allowNa: false, grading: 'partial' },
  ].map((x, i) => ({ ...x, questionId: real[i]!.id, questionNo: real[i]!.questionNo }));
  await page.route('**/api/review/summary*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), total: items.length, recheck: items } });
  });
  await page.goto('/review');
  const score = (i: number) => page.locator('tr', { has: page.getByRole('button', { name: items[i]!.questionNo }) }).locator('td').nth(2);
  await expect(score(0)).toHaveText('배점 없음');
  await expect(score(1)).toHaveText('해당없음 / 3');
  await expect(score(2)).toHaveText('5 / 2 (배점 초과)');
});
