/**
 * 채점 패널(합산, 자동)은 화면의 본문, 저장된 점수와 어긋난 채로 채점이나 검토완료를 받지 않고, 적던 것을 지우지 않는다
 * (v1.7.2, G2-4, G2-6, G2-8).
 * 쓰는 문항: 50.040.010(12, 4점), 60.070.020(2점, fix8-score-helpers.ts).
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { adminApi, box, editor, notice, openQ, resetQuestion, saved, serverQ, title } from './fix3-w3a-edit-helpers';
import { bodyCard, CHANGED, correctable, makeComposite, scoringApi } from './fix8-score-helpers';

const QID = 12;
const NO = '50.040.010';
const panel = (p: Page) => p.locator('.scoring-panel');
const item = (p: Page, label: string) => panel(p).getByLabel(`${label} 점수`);
const total = (p: Page) => panel(p).locator('.criteria-total td').nth(1);
const reviewOff = (p: Page) => p.getByRole('button', { name: '검토완료 표시' });
const reviewOn = (p: Page) => p.getByRole('button', { name: '✓ 검토완료' });

/** 이 주소의 응답(또는 요청)을 풀어 줄 때까지 붙잡는다 */
async function hold(p: Page, url: string, when: 'request' | 'answer', method = 'GET') {
  let release = () => {};
  let arrived = () => {};
  const released = new Promise<void>((r) => (release = r));
  const held = new Promise<void>((r) => (arrived = r));
  await p.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    if (when === 'request') {
      arrived();
      await released;
      return route.continue();
    }
    const response = await route.fetch();
    arrived();
    await released;
    return route.fulfill({ response });
  });
  return { held, release };
}

let api: APIRequestContext;
let A: Awaited<ReturnType<typeof editor>>;
test.beforeEach(async ({ playwright, browser, baseURL }) => {
  api = await adminApi(playwright, baseURL);
  await resetQuestion(api, QID, 'BASE');
  A = await editor(browser, 'w3aA');
});
test.afterEach(async () => {
  await A.ctx.close();
  await resetQuestion(api, QID, null);
  await api.dispose();
});

test('본문을 받은 뒤 문항이 정정되고 채점 정보가 늦게 오면, 새 본문이 보일 때까지 점수를 받지 않는다(G2-4)', async ({ page }) => {
  const p = A.page;
  const q = await correctable(api, page);
  try {
    await makeComposite(api, q.id, [['훈련', 2, null]]);
    const scoring = await hold(p, `**/api/questions/${q.id}/scoring`, 'request');
    await openQ(p, q.id, q.no);
    await scoring.held;
    await q.correct();
    const detail = await hold(p, `**/api/questions/${q.id}`, 'request');
    scoring.release();
    await detail.held;
    await expect(bodyCard(p)).toContainText(q.original);
    await expect(item(p, '훈련')).not.toBeEditable();
    await expect(panel(p)).toContainText('문항 내용이 바뀌어 다시 불러오는 중입니다');
    detail.release();
    await expect(bodyCard(p)).toContainText(CHANGED);
    await expect(panel(p).locator('.error-inline')).toContainText('문항 내용이나 배점이 바뀌어');
    await item(p, '훈련').fill('2');
    await item(p, '훈련').press('Enter');
    await expect(total(p)).toHaveText('2');
  } finally {
    await q.restore();
  }
});

test('점수가 거절된 뒤에도 옛 본문이 보이는 동안은 다시 넣을 수 없다(G2-4)', async ({ page }) => {
  const p = A.page;
  const q = await correctable(api, page);
  try {
    await makeComposite(api, q.id, [['훈련', 2, null]]);
    await openQ(p, q.id, q.no);
    await expect(item(p, '훈련')).toBeEditable();
    await q.correct();
    const detail = await hold(p, `**/api/questions/${q.id}`, 'request');
    await item(p, '훈련').fill('2');
    await item(p, '훈련').press('Enter');
    await detail.held;
    await expect(bodyCard(p)).toContainText(q.original);
    await expect(item(p, '훈련')).not.toBeEditable();
    await expect(panel(p).locator('.error-inline')).toHaveCount(0); // 최신 내용을 불러왔다고 하지 않는다
    detail.release();
    await expect(bodyCard(p)).toContainText(CHANGED);
    await expect(item(p, '훈련')).toBeEditable();
    expect((await serverQ(api, q.id)).score).toBeNull();
  } finally {
    await q.restore();
  }
});

test('구간표를 저장하는 동안에는 고칠 수 없고, 응답이 온 뒤 고친 것은 저장해야 계산할 수 있다(G2-6)', async () => {
  const p = A.page;
  await scoringApi(api, QID, 'PATCH', `${QID}/scoring-mode`, { mode: 'auto' });
  await openQ(p, QID, NO);
  const band = panel(p).locator('.band-score').first();
  const saveRule = panel(p).getByRole('button', { name: '규칙 저장' });
  const answer = await hold(p, `**/api/questions/${QID}/auto-rule`, 'answer', 'PUT');
  await band.fill('1');
  await saveRule.click();
  await answer.held;
  await expect(band).toBeDisabled();
  answer.release();
  await band.fill('3');
  await expect(saveRule).toBeEnabled();
  // 지적 저장으로 문항을 다시 받거나, 점수를 직접 입력해도 고치던 구간표는 남는다
  await box(p).fill('A 편집');
  await box(p).blur();
  await expect(saved(p)).toBeVisible();
  await panel(p).getByRole('button', { name: '점수 직접 입력…' }).click();
  await panel(p).getByLabel('직접 입력할 점수').fill('2');
  await panel(p).getByLabel('점수를 직접 입력하는 사유').fill('시험');
  await panel(p).getByRole('button', { name: '확정', exact: true }).click();
  await expect(panel(p).locator('.auto-status')).toContainText('2 / 4');
  await expect(band).toHaveValue('3');
  await expect(saveRule).toBeEnabled();
});

test('저장하지 못한 항목의 점수와 까닭은 다른 항목을 저장해도 남고, 그동안 검토완료를 켜지 않는다(G2-6)', async () => {
  const p = A.page;
  const [a] = await makeComposite(api, QID, [['가', 2, null], ['나', 2, null]]);
  await openQ(p, QID, NO);
  await p.route(`**/api/questions/criteria/${a}`, (r) => r.abort('internetdisconnected'));
  const put = async (label: string) => {
    await item(p, label).fill('2');
    await item(p, label).press('Enter');
  };
  await put('가');
  const failed = panel(p).locator('.error-inline', { hasText: '「가」 점수를 저장하지 못했습니다' });
  await expect(failed).toBeVisible();
  await put('나');
  await expect(total(p)).toHaveText('2');
  await expect(item(p, '가')).toHaveValue('2');
  await expect(failed).toBeVisible();
  await reviewOff(p).click();
  await expect(p.locator('.score-status-row')).toContainText('저장하지 못한 점수가 있습니다');
  expect(await serverQ(api, QID)).toMatchObject({ score: 2, reviewed: false });
  // 다시 저장하면 안내가 사라지고 검토완료를 켤 수 있다
  await p.unroute(`**/api/questions/criteria/${a}`);
  await item(p, '가').press('Enter');
  await expect(total(p)).toHaveText('4');
  await expect(failed).toHaveCount(0);
  await reviewOff(p).click();
  await expect(reviewOn(p)).toBeVisible();
  await expect(p.locator('.score-status-row')).toHaveCount(0);
  expect(await serverQ(api, QID)).toMatchObject({ score: 4, reviewed: true });
});

test('다른 사람이 바꾼 합산 점수를 지적 저장으로 받으면 패널도 새 점수를 보이고, 옛 점수로는 검토완료가 켜지지 않는다(G2-8)', async () => {
  const p = A.page;
  const [c] = await makeComposite(api, QID, [['검사', 3, 3], ['기록', 1, null]]);
  await openQ(p, QID, NO);
  await expect(item(p, '검사')).toHaveValue('3');
  await item(p, '기록').fill('0.5'); // 아직 보내지 않은 입력
  await scoringApi(api, QID, 'PATCH', `criteria/${c}`, { score: 1 });
  const scoring = await hold(p, `**/api/questions/${QID}/scoring`, 'request');
  await p.evaluate(() => {
    // 칸을 떠나지 않고 지적만 저장되게 한다(항목 점수 칸의 포커스를 둔 채)
    const t = document.querySelector<HTMLTextAreaElement>('textarea.qd3-textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(t, 'A 편집');
    t.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(saved(p)).toBeVisible({ timeout: 10_000 });
  await scoring.held;
  await expect(item(p, '검사')).toHaveValue('3');
  scoring.release();
  await expect(item(p, '검사')).toHaveValue('1');
  await expect(total(p)).toHaveText('1');
  await expect(panel(p)).toContainText('다른 사용자가 바꾼 채점을 불러왔습니다');
  await expect(item(p, '기록')).toHaveValue('0.5'); // 적던 것은 그대로다
  await item(p, '기록').press('Enter');
  await expect(total(p)).toHaveText('1.5');
  await reviewOff(p).click();
  await expect(reviewOn(p)).toBeVisible();
  expect(await serverQ(api, QID)).toMatchObject({ score: 1.5, reviewed: true });
});

test('패널이 새 점수를 불러오기 전에 누른 검토완료와 채점 방식 바꾸기는 거절된다(G2-8)', async () => {
  const p = A.page;
  const [c] = await makeComposite(api, QID, [['검사', 4, 4]]);
  await openQ(p, QID, NO);
  await expect(item(p, '검사')).toHaveValue('4');
  const scoring = await hold(p, `**/api/questions/${QID}/scoring`, 'request');
  await scoringApi(api, QID, 'PATCH', `criteria/${c}`, { score: 1 });
  await box(p).fill('A 편집');
  await box(p).blur();
  await scoring.held;
  await expect(item(p, '검사')).toHaveValue('4');
  await reviewOff(p).click();
  await expect(p.locator('.score-status-row')).toContainText('다른 사용자가 먼저 저장해서');
  p.on('dialog', (d) => void d.accept());
  await p.locator('.scoring-mode-select').selectOption('simple');
  await expect(p.locator('.score-status-row')).toContainText('채점 방식을 바꾸지 못했습니다');
  expect(await serverQ(api, QID)).toMatchObject({ scoringMode: 'composite', score: 1, reviewed: false });
  scoring.release();
  await expect(item(p, '검사')).toHaveValue('1');
});

test('항목 점수를 적고 바로 검토완료를 눌러도, 그 점수가 저장된 뒤에 켜진다', async () => {
  const p = A.page;
  await makeComposite(api, QID, [['검사', 4, null]]);
  await openQ(p, QID, NO);
  await item(p, '검사').fill('3');
  await reviewOff(p).click();
  await expect(reviewOn(p)).toBeVisible();
  await expect(total(p)).toHaveText('3');
  await expect(p.locator('.score-status-row')).toHaveCount(0);
  expect(await serverQ(api, QID)).toMatchObject({ score: 3, reviewed: true });
});

test('느린 서버에서 항목 점수를 적고 검토완료를 누른 뒤 곧바로 다음 문항으로 가도 검토완료가 저장된다', async () => {
  const p = A.page;
  const [id] = await makeComposite(api, QID, [['정비', 4, null]]);
  await openQ(p, QID, NO);
  const save = await hold(p, `**/api/questions/criteria/${id}`, 'answer', 'PATCH');
  await item(p, '정비').fill('4');
  await reviewOff(p).click(); // 칸을 떠나며 점수가 먼저 간다
  await save.held;
  await p.keyboard.press('j');
  await expect(p).not.toHaveURL(new RegExp(`/q/${QID}$`));
  await expect(title(p)).toHaveText(/^(?!50\.040\.010)\d{2}\.\d{3}\.\d{3}/); // 다음 문항이 다 뜬 뒤
  save.release();
  await expect.poll(async () => (await serverQ(api, QID)).reviewed).toBeTruthy();
  expect((await serverQ(api, QID)).score).toBe(4);
  await expect(notice(p)).toHaveCount(0);
});

test('앞 항목의 점수를 저장하는 사이 Tab 으로 옮겨 간 칸에 이어서 점수를 적을 수 있다', async () => {
  const p = A.page;
  const [id] = await makeComposite(api, QID, [['가', 2, null], ['나', 2, null]]);
  await openQ(p, QID, NO);
  const save = await hold(p, `**/api/questions/criteria/${id}`, 'answer', 'PATCH');
  await item(p, '가').fill('1');
  await p.keyboard.press('Tab'); // 떠난 칸이 저장된다. 다음은 그 줄의 [삭제]
  await p.keyboard.press('Tab');
  await save.held;
  save.release();
  await expect(total(p)).toHaveText('1');
  await expect(item(p, '나')).toBeFocused();
  await p.keyboard.type('2');
  await p.keyboard.press('Enter');
  await expect(total(p)).toHaveText('3');
});

test('적는 사이 다른 사람이 바꾼 항목은 덮지 않는다', async () => {
  const p = A.page;
  const [c] = await makeComposite(api, QID, [['검사', 4, 4]]);
  await openQ(p, QID, NO);
  await item(p, '검사').fill('2');
  await scoringApi(api, QID, 'PATCH', `criteria/${c}`, { score: 1 });
  await p.locator('textarea.qd3-textarea').evaluate((t: HTMLTextAreaElement) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(t, 'A 편집');
    t.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(total(p)).toHaveText('1', { timeout: 10_000 });
  await expect(item(p, '검사')).toHaveValue('2');
  await item(p, '검사').press('Enter');
  await expect(panel(p)).toContainText('다른 사용자가 먼저 채점이나 지표를 바꿔');
  await expect(item(p, '검사')).toHaveValue('1');
  expect((await serverQ(api, QID)).score).toBe(1);
});
