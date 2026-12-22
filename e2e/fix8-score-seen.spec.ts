/**
 * 점수와 검토완료는 사용자가 본 그 문항, 그 점수에 대한 것만 저장된다(v1.7.2, G2-2, G2-3, G2-5, G2-7, G2-11, G3-3).
 * 저장 앞단(saveGate)으로 응답만 끊거나 붙잡아, 그 틈에 다른 사람이나 정정본이 바꾼 것을 화면이 어떻게 다루는지 본다.
 * 쓰는 문항: 50.040.010(12, 4점), 60.070.020(2점, fix8-score-helpers.ts).
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { adminApi, apiPatch, box, editor, notice, openQ, parked, radio, resetQuestion, serverQ, title } from './fix3-w3a-edit-helpers';
import { saveGate } from './fix6-w4a-edit-helpers';
import { bodyCard, CHANGED, correctable } from './fix8-score-helpers';

const QID = 12;
const NO = '50.040.010';
const OVERTAKEN = '다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.';

const scoreBox = (p: Page) => p.getByRole('spinbutton', { name: '점수' });
const scoreLine = (p: Page) => p.locator('.score-widget .save-status');
const reviewOff = (p: Page) => p.getByRole('button', { name: '검토완료 표시' });
async function pick(p: Page, score: number): Promise<void> {
  await radio(p, /^예$/).click();
  await scoreBox(p).fill(String(score));
}

let api: APIRequestContext;
let gate: Awaited<ReturnType<typeof saveGate>>;
let A: Awaited<ReturnType<typeof editor>>;
test.beforeEach(async ({ playwright, browser, baseURL }) => {
  api = await adminApi(playwright, baseURL);
  await resetQuestion(api, QID, 'BASE');
  gate = await saveGate(baseURL);
  A = await editor(browser, 'w3aA', gate.origin);
});
test.afterEach(async () => {
  await A.ctx.close();
  await gate.close();
  await resetQuestion(api, QID, null);
  await api.dispose();
});

test('점수의 응답이 끊긴 뒤 다른 사람이 점수를 바꿨으면, 옛 점수를 보고 누른 검토완료는 켜지지 않는다(G2-2)', async () => {
  const p = A.page;
  await openQ(p, QID, NO);
  gate.plan(() => 'drop-answer');
  await pick(p, 3);
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  await apiPatch(api, QID, { answerChoice: 'yes', score: 1 });
  gate.plan(() => 'pass');
  await reviewOff(p).click();
  await expect(scoreLine(p)).toHaveText(OVERTAKEN);
  await expect(scoreBox(p)).toHaveValue('1');
  await expect(reviewOff(p)).toBeVisible();
  expect(await serverQ(api, QID)).toMatchObject({ score: 1, reviewed: false });
});

for (const [what, act] of [
  ['검토완료를 누르면', (p: Page) => reviewOff(p).click()],
  ['다시 고르면', (p: Page) => radio(p, /^아니오$/).click()],
] as const) {
  test(`저장이 끊긴 점수가 있는 화면에서 정정된 문항에 ${what}: 저장하지 않고 바뀐 본문을 보인다(G2-3, G3-3)`, async ({ page }) => {
    const p = A.page;
    const q = await correctable(api, page);
    try {
      await openQ(p, q.id, q.no);
      gate.plan(() => 'drop');
      await radio(p, /^예$/).click();
      await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
      await q.correct();
      await expect(bodyCard(p)).toContainText(q.original);
      gate.plan(() => 'pass');
      await act(p);
      await expect(scoreLine(p)).toContainText('문항 내용이나 배점이 바뀌어 저장하지 않았습니다');
      await expect(bodyCard(p)).toContainText(CHANGED);
      expect(await serverQ(api, q.id)).toMatchObject({ answerChoice: null, score: null, reviewed: false });
      // 바뀐 문항을 보고 다시 고르면 저장된다
      await radio(p, /^아니오$/).click();
      await expect(scoreLine(p)).toContainText('저장됨');
      expect(await serverQ(api, q.id)).toMatchObject({ answerChoice: 'no', score: 0 });
    } finally {
      await q.restore();
    }
  });
}

/** 예를 고르고 끊긴 채 떠난 사이 문항이 정정된 뒤 다시 연다: 새 본문에 옛 점수가 되살아나고, 다시 보낸 저장도 끊긴다 */
async function reopenCorrected(p: Page, q: Awaited<ReturnType<typeof correctable>>): Promise<void> {
  await openQ(p, q.id, q.no);
  gate.plan(() => 'drop');
  await radio(p, /^예$/).click();
  await p.goto('about:blank'); // 다른 화면이 대신 다시 보내지 않게 앱 밖으로 나간다
  await q.correct();
  await openQ(p, q.id, q.no);
  await expect(bodyCard(p)).toContainText(CHANGED);
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  await expect(scoreBox(p)).toHaveValue('2');
}

test('다시 열어 되살린 옛 문항의 점수는, 정정된 문항의 검토완료와 함께 저장되지 않는다(G2-3)', async ({ page }) => {
  const p = A.page;
  const q = await correctable(api, page);
  try {
    await reopenCorrected(p, q);
    gate.plan(() => 'pass');
    await reviewOff(p).click();
    await expect(scoreLine(p)).toContainText('문항 내용이나 배점이 바뀌어 저장하지 않았습니다');
    await expect(scoreBox(p)).toHaveValue('');
    expect(await serverQ(api, q.id)).toMatchObject({ answerChoice: null, score: null, reviewed: false });
    // 바뀐 문항을 보고 다시 고르면 검토완료까지 저장된다
    await radio(p, /^아니오$/).click();
    await reviewOff(p).click();
    await expect(scoreLine(p)).toContainText('저장됨');
    expect(await serverQ(api, q.id)).toMatchObject({ answerChoice: 'no', score: 0, reviewed: true });
  } finally {
    await q.restore();
  }
});

test('검토완료가 줄에서 기다리는 사이 떠나도, 옛 문항의 점수를 정정된 문항에 다시 보내지 않고 알린다(G2-3)', async ({ page }) => {
  const p = A.page;
  const q = await correctable(api, page);
  try {
    await reopenCorrected(p, q);
    gate.plan((b) => ('findingsText' in b ? 'hold' : 'pass'));
    await p.getByRole('button', { name: /지적.*추가/ }).click();
    await box(p).fill('지적 글');
    await box(p).blur();
    const text = await gate.next((b) => 'findingsText' in b);
    await reviewOff(p).click();
    gate.plan(() => 'pass');
    await p.goto('/docs');
    text.release();
    await expect(notice(p)).toContainText('점수를 저장하지 못했습니다');
    await expect(notice(p)).toContainText('검토완료를 저장하지 못했습니다');
    expect(await serverQ(api, q.id)).toMatchObject({ answerChoice: null, score: null, reviewed: false });
  } finally {
    await q.restore();
  }
});

test('다른 사람이 확정한 같은 점수를, 끊겼던 자동 입력 만점이 미확정으로 되돌리지 않는다(G2-5)', async () => {
  const p = A.page;
  await openQ(p, QID, NO);
  gate.plan(() => 'drop');
  await radio(p, /^예$/).click();
  await expect(scoreLine(p)).toContainText('서버에 연결할 수 없습니다');
  await apiPatch(api, QID, { answerChoice: 'yes', score: 4, scoreAutofilled: false });
  gate.plan(() => 'pass');
  await reviewOff(p).click();
  await expect(scoreLine(p)).toContainText('저장됨');
  await expect(p.locator('.score-autofill-badge')).toHaveCount(0);
  expect(await serverQ(api, QID)).toMatchObject({ score: 4, scoreAutofilled: false, reviewed: true });
});

test('줄에서 기다리던 지적을 원래대로 되돌리고 다음 문항으로 옮기면, 중간 글은 보내지 않는다(G2-7)', async () => {
  const p = A.page;
  await openQ(p, QID, NO);
  gate.plan((b) => (b.score === 2 ? 'hold-answer' : 'pass'));
  await pick(p, 2);
  const score = await gate.next((b) => b.score === 2);
  await expect.poll(() => score.status).toBe(200);
  for (const text of ['NEW', 'BASE']) {
    await box(p).fill(text);
    await box(p).blur();
  }
  await p.keyboard.press('j');
  await expect(title(p)).not.toHaveText(NO);
  score.release();
  await expect.poll(() => parked(p)).toEqual([]);
  await p.reload();
  await openQ(p, QID, NO);
  await expect(box(p)).toHaveValue('BASE');
  expect(gate.saves.filter((s) => 'findingsText' in s.body)).toEqual([]);
  expect((await serverQ(api, QID)).findingsText).toBe('BASE');
});

test('브라우저가 스스로 다시 보낸 같은 저장은 한 번만 쓰인다: 다른 사람이 되돌린 글을 덮지 않고, 화면에 알린다(G2-11)', async () => {
  const p = A.page;
  await openQ(p, QID, NO);
  let times = 0;
  gate.plan((b) => (b.findingsText !== '변경' ? 'pass' : times++ === 0 ? 'drop-answer' : 'hold'));
  await box(p).fill('변경');
  await box(p).blur();
  await expect.poll(() => times).toBe(2);
  await expect.poll(async () => (await serverQ(api, QID)).findingsText).toBe('변경');
  await apiPatch(api, QID, { findingsText: 'BASE' });
  expect(gate.saves[1]!.body).toEqual(gate.saves[0]!.body);
  gate.saves[1]!.release();
  await expect(box(p)).toHaveValue('BASE');
  await expect(p.locator('.save-status', { hasText: '저장한 뒤 다른 사용자가 고쳐서' })).toBeVisible();
  expect((await serverQ(api, QID)).findingsText).toBe('BASE');
});

test('두 번 간 점수 저장을 다른 사람의 저장으로 여기지 않고, 그사이 고른 점수를 이어서 저장한다(G2-11)', async () => {
  const p = A.page;
  await openQ(p, QID, NO);
  let times = 0;
  gate.plan((b) => (b.score !== 2 ? 'pass' : times++ === 0 ? 'drop-answer' : 'hold'));
  await pick(p, 2);
  await expect.poll(() => times).toBe(2);
  await scoreBox(p).fill('4');
  await p.waitForTimeout(800); // 고르기를 멈춘 뒤 저장이 줄에 들어간다
  gate.saves[1]!.release();
  await expect.poll(async () => (await serverQ(api, QID)).score, { timeout: 10_000 }).toBe(4);
  await expect(scoreLine(p)).toContainText('저장됨');
  await expect(scoreBox(p)).toHaveValue('4');
});
