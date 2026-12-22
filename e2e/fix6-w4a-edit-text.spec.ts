/**
 * 지적/권장사항 저장의 회귀 시험(v1.7.2, R3-02, R3-03, R3-06): 저장이 줄에서 기다리거나 뒤바뀌어 닿아도 다른 사람의 글을 말없이 지우거나
 * 지운 글을 되살리지 않는다.
 * 쓰는 문항: 50.040.020(13, 3점), 옮겨 가는 문항 50.040.030(14). 시험마다 처음과 끝에 점수, 검토완료, 지적을 비운다.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  adminApi,
  apiPatch,
  box,
  conflictDialog,
  editor,
  notice,
  openQ,
  parked,
  radio,
  resetQuestion,
  serverQ,
  title,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';
import { savedTimes, saveGate, watchText } from './fix6-w4a-edit-helpers';

const QID = 13;
const NO = '50.040.020';
const NEXT_NO = '50.040.030';

const findingsCard = (p: Page) => p.locator('.qd3-card', { has: p.getByRole('heading', { name: '지적/권장사항' }) });
const findingsLine = (p: Page) => findingsCard(p).locator('.save-status');
const openFindings = (p: Page) => p.getByRole('button', { name: '+ 지적/권장사항 추가' }).click();
const findings = async (api: APIRequestContext) => (await serverQ(api, QID)).findingsText;

let api: APIRequestContext;
let gate: Awaited<ReturnType<typeof saveGate>>;
let A: Awaited<ReturnType<typeof editor>>;
async function open(findingsText: string | null): Promise<Page> {
  await resetQuestion(api, QID, findingsText);
  await openQ(A.page, QID, NO);
  return A.page;
}
test.beforeEach(async ({ playwright, browser, baseURL }) => {
  api = await adminApi(playwright, baseURL);
  gate = await saveGate(baseURL);
  A = await editor(browser, 'w3aA', gate.origin);
});
test.afterEach(async () => {
  await A.ctx.close();
  await gate.close();
  await resetQuestion(api, QID, null);
  await api.dispose();
});

for (const undone of [true, false]) {
  test(`점수가 거절되는 사이 저장 줄에서 기다리던 글은 다른 사람의 새 글을 지우지 않는다(${undone ? '썼다가 되돌린 글' : '쓴 글'})`, async () => {
    const p = await open(null);
    await apiPatch(api, QID, { findingsText: 'B의 글' });
    gate.plan((b) => ('answerChoice' in b ? 'hold-answer' : 'pass'));
    await radio(p, /^아니오$/).click();
    const score = await gate.next((b) => 'answerChoice' in b);
    await expect.poll(() => score.status).toBe(409);
    await openFindings(p);
    await box(p).focus();
    await p.keyboard.type('잠깐', { delay: 15 });
    if (undone) for (let i = 0; i < 2; i++) await p.keyboard.press('Backspace');
    await box(p).blur(); // 저장이 줄에 올라 점수의 답을 기다린다
    score.release();
    if (undone) {
      // 저장할 것이 없다: 보내지 않고 다른 사람의 글을 보여 준다
      await expect(box(p)).toHaveValue('B의 글');
      await p.waitForTimeout(500);
      expect(gate.saves.filter((s) => 'findingsText' in s.body)).toEqual([]);
    } else {
      await expect(conflictDialog(p)).toContainText('B의 글');
    }
    expect(await findings(api)).toBe('B의 글');
  });
}

test('충돌 창에서 최신 내용을 불러오면, 줄에서 기다리던 앞 글의 저장이 그 글을 덮지 않는다', async () => {
  const p = await open('BASE');
  await apiPatch(api, QID, { findingsText: 'B의 글' });
  gate.plan((b) => (b.findingsText === 'BASE 하나' || 'answerChoice' in b ? 'hold-answer' : 'pass'));
  await typeAtEnd(p, ' 하나');
  const first = await gate.next((b) => b.findingsText === 'BASE 하나');
  await radio(p, /^아니오$/).click();
  await p.waitForTimeout(800); // 점수 저장이 줄에 오른다
  await typeAtEnd(p, ' 둘');
  await box(p).blur(); // 이어 쓴 글도 줄에 오른다
  first.release();
  await expect(conflictDialog(p)).toBeVisible();
  const score = await gate.next((b) => 'answerChoice' in b);
  await conflictDialog(p).getByRole('button', { name: '최신 내용 불러오기' }).click();
  await expect(box(p)).toHaveValue('B의 글');
  score.release();
  await p.waitForTimeout(1_000);
  expect(await findings(api)).toBe('B의 글');
  await expect(box(p)).toHaveValue('B의 글');
});

test('썼다가 되돌린 뒤 새로 고치면, 늦게 닿은 중간 글이 되살아나지 않는다', async () => {
  const p = await open('BASE');
  gate.plan((b) => (b.findingsText === 'BASE 중간' ? 'hold' : 'pass'));
  await typeAtEnd(p, ' 중간');
  const middle = await gate.next((b) => b.findingsText === 'BASE 중간');
  await box(p).fill('BASE');
  await p.reload();
  await expect.poll(() => gate.saves.find((s) => s.body.findingsText === 'BASE')?.status).toBe(200);
  middle.release();
  await expect.poll(() => middle.status).toBe(200);
  expect(await findings(api)).toBe('BASE');
  await expect(box(p)).toHaveValue('BASE');
  expect(await parked(p)).toEqual([]);
});

test('되돌린 글의 저장이 끊겨도 새 화면이 다시 보내, 늦게 닿은 중간 글이 되살아나지 않는다', async () => {
  const p = await open('BASE');
  let cut = 0;
  gate.plan((b) => (b.findingsText === 'BASE 중간' ? 'hold' : b.findingsText === 'BASE' && cut++ === 0 ? 'drop' : 'pass'));
  await typeAtEnd(p, ' 중간');
  const middle = await gate.next((b) => b.findingsText === 'BASE 중간');
  await box(p).fill('BASE');
  await p.reload();
  await expect.poll(() => gate.saves.filter((s) => s.body.findingsText === 'BASE' && s.status === 200).length).toBe(1);
  middle.release();
  await expect.poll(() => middle.status).toBe(200);
  expect(await findings(api)).toBe('BASE');
  await expect(box(p)).toHaveValue('BASE');
  await expect.poll(async () => parked(p)).toEqual([]);
});

test('앞 글의 저장이 끝나도 이어 쓴 글이 저장되기 전에는 저장됨이라고 하지 않는다', async () => {
  const p = await open('BASE');
  gate.plan((b) => (b.findingsText === 'BASE 하나' ? 'hold-answer' : 'pass'));
  await typeAtEnd(p, ' 하나');
  const first = await gate.next((b) => b.findingsText === 'BASE 하나');
  await expect(findingsLine(p)).toHaveText('저장 중…');
  const log = await watchText(p, '.qd3-card:has(textarea.qd3-textarea) .save-status');
  await typeAtEnd(p, ' 둘');
  first.release();
  await expect.poll(() => findings(api), { timeout: 10_000 }).toBe('BASE 하나 둘');
  await expect(findingsLine(p)).toContainText('저장됨');
  expect(savedTimes(await log())).toBe(1);
});

test('문항을 옮겼다 돌아왔을 때 옛 내용이 늦게 와도, 그사이 저장된 글을 보여 준다', async () => {
  const p = await open('BASE');
  await typeAtEnd(p, ' 이어 쓴 글');
  gate.plan((b) => (b.findingsText === 'BASE 이어 쓴 글' ? 'hold' : 'pass'));
  await box(p).blur();
  const save = await gate.next((b) => b.findingsText === 'BASE 이어 쓴 글');
  await p.keyboard.press('j');
  await expect(title(p)).toHaveText(NEXT_NO);
  // 돌아온 화면이 받는 문항은 저장 전의 것이고, 그 답이 저장의 답보다 늦게 온다
  let old = () => {};
  const arrived = new Promise<void>((resolve) => (old = resolve));
  await p.route(`**/api/questions/${QID}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    save.release();
    await expect.poll(() => save.status).toBe(200);
    await p.waitForTimeout(300);
    await route.fulfill({ response: res });
    old();
  });
  await p.keyboard.press('k');
  await arrived;
  await expect(title(p)).toHaveText(NO);
  await p.waitForTimeout(500);
  expect(await findings(api)).toBe('BASE 이어 쓴 글');
  await expect(box(p)).toHaveValue('BASE 이어 쓴 글');
  await expect(notice(p)).toHaveCount(0);
});
