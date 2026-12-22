/**
 * 점수와 검토완료 저장의 회귀 시험(v1.7.2, R3-01, R3-04, R3-06): 저장하지 못한 점수가 저장된 것처럼 보이거나, 화면을 떠날 때 마지막으로
 * 고른 점수가 사라지지 않는다.
 * 쓰는 문항: 50.040.010(12, 4점). 시험마다 처음과 끝에 점수, 검토완료, 지적을 비운다.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  adminApi,
  apiPatch,
  box,
  editor,
  notice,
  openQ,
  parked,
  radio,
  resetQuestion,
  serverQ,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';
import { savedTimes, saveGate, watchText } from './fix6-w4a-edit-helpers';

const QID = 12;
const NO = '50.040.010';
const OVERTAKEN = '다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.';

const scoreBox = (p: Page) => p.getByRole('spinbutton', { name: '점수' });
const scoreLine = (p: Page) => p.locator('.score-widget .save-status');
const reviewOff = (p: Page) => p.getByRole('button', { name: '검토완료 표시' });
const reviewOn = (p: Page) => p.getByRole('button', { name: '✓ 검토완료' });
/** 예를 고르고 점수를 적는다. 자동 저장은 고르기를 멈춘 뒤 한 번 나간다 */
async function pick(p: Page, score: number): Promise<void> {
  await radio(p, /^예$/).click();
  await scoreBox(p).fill(String(score));
}
const stored = async (api: APIRequestContext) => {
  const q = await serverQ(api, QID);
  return { answerChoice: q.answerChoice, score: q.score, reviewed: q.reviewed };
};

let api: APIRequestContext;
let gate: Awaited<ReturnType<typeof saveGate>>;
let A: Awaited<ReturnType<typeof editor>>;
test.beforeEach(async ({ playwright, browser, baseURL }) => {
  api = await adminApi(playwright, baseURL);
  await resetQuestion(api, QID, 'BASE');
  gate = await saveGate(baseURL);
  A = await editor(browser, 'w3aA', gate.origin);
  await openQ(A.page, QID, NO);
});
test.afterEach(async () => {
  await A.ctx.close();
  await gate.close();
  await resetQuestion(api, QID, null);
  await api.dispose();
});

test('저장하지 못한 점수가 있을 때 검토완료를 누르면 점수와 함께 한 번에 저장된다', async () => {
  const p = A.page;
  gate.plan(() => 'drop');
  await pick(p, 3);
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  gate.plan(() => 'pass');
  const before = gate.saves.length;
  await reviewOff(p).click();
  await expect(reviewOn(p)).toBeVisible();
  await expect(scoreLine(p)).toContainText('저장됨');
  expect(await stored(api)).toEqual({ answerChoice: 'yes', score: 3, reviewed: true });
  expect(gate.saves.slice(before).map((s) => s.body)).toMatchObject([
    { answerChoice: 'yes', score: 3, reviewed: true, baseAnswerChoice: null, baseScore: null, baseReviewed: false },
  ]);
  await expect(scoreBox(p)).toHaveValue('3');
});

test('함께 보낸 저장이 거절되면 점수도 검토완료도 저장된 것으로 보이지 않고, 다른 사람의 점수를 보여 준다', async () => {
  const p = A.page;
  gate.plan(() => 'drop');
  await pick(p, 3);
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  await apiPatch(api, QID, { answerChoice: 'yes', score: 1 });
  gate.plan(() => 'pass');
  await reviewOff(p).click();
  await expect(scoreLine(p)).toHaveText(OVERTAKEN);
  await expect(scoreBox(p)).toHaveValue('1');
  await expect(reviewOff(p)).toBeVisible();
  expect(await stored(api)).toEqual({ answerChoice: 'yes', score: 1, reviewed: false });
});

test('연결이 아직 끊겨 있으면 검토완료를 눌러도 저장하지 못했다고 하고, 화면을 떠나면 둘 다 알림에 남는다', async () => {
  const p = A.page;
  gate.plan(() => 'drop');
  await pick(p, 3);
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  const log = await watchText(p, '.score-widget .save-status');
  await reviewOff(p).click();
  await expect.poll(log).toContain('저장 중…');
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  expect(savedTimes(await log())).toBe(0);
  await expect(reviewOff(p)).toBeVisible();
  await p.keyboard.press('j');
  await expect(notice(p)).toContainText(`「${NO}」 점수를 저장하지 못했습니다`);
  await expect(notice(p)).toContainText('「예 3점」');
  await expect(notice(p)).toContainText(`「${NO}」 검토완료를 저장하지 못했습니다`);
  expect(await stored(api)).toEqual({ answerChoice: null, score: null, reviewed: false });
});

test('저장하지 못한 점수는 지적 저장이 성공해도 오류와 함께 남고, 화면을 떠나면 알림에 남는다', async () => {
  const p = A.page;
  gate.plan((b) => ('score' in b ? 'drop' : 'pass'));
  await pick(p, 3);
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  await typeAtEnd(p, ' more');
  await expect.poll(async () => (await serverQ(api, QID)).findingsText, { timeout: 10_000 }).toBe('BASE more');
  await expect(p.locator('.save-status', { hasText: '저장됨' })).toHaveCount(1); // 지적 칸의 것
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  await expect(scoreBox(p)).toHaveValue('3');
  await p.keyboard.press('Escape');
  await box(p).blur();
  await p.keyboard.press('j');
  await expect(notice(p)).toContainText('「예 3점」');
});

for (const [how, leave] of [
  ['새로 고치면', (p: Page) => p.reload()],
  ['다른 화면을 열면', (p: Page) => p.goto('/c/1')],
  ['다음 문항으로 옮기면', (p: Page) => p.keyboard.press('j')],
] as const) {
  test(`점수의 답을 기다리며 검토완료를 누르고 ${how}, 그 점수가 거절될 때 검토완료만 저장되지 않는다`, async () => {
    const p = A.page;
    await apiPatch(api, QID, { answerChoice: 'yes', score: 1 });
    gate.plan((b) => (b.score === 3 && !b.reviewed ? 'hold' : 'pass'));
    await pick(p, 3);
    const score = await gate.next((b) => b.score === 3);
    await reviewOff(p).click();
    gate.plan(() => 'pass');
    await leave(p);
    score.release();
    if (how === '새로 고치면') {
      await expect(scoreLine(p)).toHaveText(OVERTAKEN);
      await expect(scoreBox(p)).toHaveValue('1');
      await expect(reviewOff(p)).toBeVisible();
    } else {
      await expect(notice(p)).toContainText(`「${NO}」 점수를 저장하지 못했습니다: 다른 사용자가 먼저 저장했습니다.`);
      await expect(notice(p)).toContainText(`「${NO}」 검토완료를 저장하지 못했습니다: 다른 사용자가 먼저 저장했습니다.`);
    }
    expect(await stored(api)).toEqual({ answerChoice: 'yes', score: 1, reviewed: false });
  });
}

test('새로 고칠 때 앞 점수의 저장이 늦게 닿아도 마지막에 고른 점수가 남는다', async () => {
  const p = A.page;
  gate.plan((b) => (b.score === 2 ? 'hold' : 'pass'));
  await pick(p, 2);
  const first = await gate.next((b) => b.score === 2);
  await scoreBox(p).fill('4');
  await p.reload();
  const last = await gate.next((b) => b.score === 4);
  await expect.poll(() => last.status).toBe(200);
  first.release();
  await expect.poll(() => first.status).toBe(200);
  expect(await stored(api)).toEqual({ answerChoice: 'yes', score: 4, reviewed: false });
  await expect(scoreBox(p)).toHaveValue('4');
  expect(await parked(p)).toEqual([]);
  await expect(notice(p)).toHaveCount(0);
});

test('앞 점수가 먼저 들어갔지만 그 답을 듣기 전에 새로 고쳐도 마지막에 고른 점수가 저장된다', async () => {
  const p = A.page;
  gate.plan((b) => (b.score === 2 ? 'hold-answer' : 'pass'));
  await pick(p, 2);
  const first = await gate.next((b) => b.score === 2);
  await expect.poll(() => first.status).toBe(200);
  await scoreBox(p).fill('4');
  await p.reload();
  await expect(scoreBox(p)).toHaveValue('4');
  expect(await stored(api)).toEqual({ answerChoice: 'yes', score: 4, reviewed: false });
  expect(await parked(p)).toEqual([]);
});

test('새로 고칠 때 마지막 점수의 저장이 끊기면 새 화면이 다시 보내고, 늦게 닿은 앞 점수가 덮지 않는다', async () => {
  const p = A.page;
  let cut = 0;
  gate.plan((b) => (b.score === 2 ? 'hold' : b.score === 4 && cut++ === 0 ? 'drop' : 'pass'));
  await pick(p, 2);
  const first = await gate.next((b) => b.score === 2);
  await scoreBox(p).fill('4');
  await p.reload();
  await expect.poll(async () => (await stored(api)).score, { timeout: 10_000 }).toBe(4);
  await expect(scoreBox(p)).toHaveValue('4');
  first.release();
  await expect.poll(() => first.status).toBe(200);
  expect(await stored(api)).toEqual({ answerChoice: 'yes', score: 4, reviewed: false });
  await expect.poll(async () => parked(p)).toEqual([]);
});

test('앞 점수의 저장이 끝나도 새로 고른 점수가 저장되기 전에는 저장됨이라고 하지 않는다', async () => {
  const p = A.page;
  gate.plan((b) => (b.score === 2 ? 'hold-answer' : 'pass'));
  await pick(p, 2);
  const first = await gate.next((b) => b.score === 2);
  const log = await watchText(p, '.score-widget .save-status');
  await scoreBox(p).fill('3');
  first.release();
  await expect.poll(async () => (await stored(api)).score, { timeout: 10_000 }).toBe(3);
  await expect(scoreLine(p)).toContainText('저장됨');
  expect(savedTimes(await log())).toBe(1);
  await expect(scoreBox(p)).toHaveValue('3');
});
