/**
 * 채점 방식 바꾸기가 거절됐을 때의 안내 회귀 시험(v1.7.2: R2-18, V2-SCORING-04, V1-EDIT-05).
 * 쓰는 문항: 60.030.020(39), 60.040.020(42), 60.050.010(45), 60.070.010(51). 시험마다 처음과 끝에 시드 값으로 되돌린다.
 */
import { test, expect, type Page } from '@playwright/test';
import {
  adminApi,
  apiPatch,
  box,
  editor,
  notice,
  openQ,
  parked,
  radio,
  railItem,
  resetQuestion,
  serverQ,
  signInContext,
  signInUi,
  title,
} from './fix3-w3a-edit-helpers';

const modeSelect = (p: Page) => p.getByLabel('채점 방식');
/** 점수 카드에 보이는 오류 */
const scoreError = (p: Page) => p.locator('.qd3-card', { has: modeSelect(p) }).locator('.save-status.is-error');
const modeAnswer = (p: Page, qid: number) =>
  p.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/questions/${qid}/scoring-mode`));

test('R2-18: 채점 방식 바꾸기가 거절되기 전에 다른 문항으로 옮기면, 그 문항의 점수 칸이 아니라 원래 문항 번호를 적은 알림으로 알린다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const [q1, q2] = [39, 42]; // 60.030.020, 60.040.020
  await resetQuestion(api, q1, null);
  await resetQuestion(api, q2, null);
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, q1, '60.030.020');
    await expect(modeSelect(B.page)).toHaveValue('simple');
    await apiPatch(api, q1, { findingsText: '다른 사람' });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await B.page.route(`**/api/questions/${q1}/scoring-mode`, async (route) => {
      const res = await route.fetch();
      await held;
      await route.fulfill({ response: res });
    });
    B.page.on('dialog', (d) => void d.accept());
    await modeSelect(B.page).selectOption('composite');
    await railItem(B.page, '60.040.020').click();
    await expect(title(B.page)).toHaveText('60.040.020');
    const answered = modeAnswer(B.page, q1);
    release();
    expect((await answered).status()).toBe(409);
    await expect(notice(B.page)).toContainText('「60.030.020」 채점 방식을 저장하지 못했습니다: 다른 사용자가 먼저 저장했습니다.');
    await expect(notice(B.page)).toContainText('문항을 열어 「합산(세부항목)」을(를) 다시 골라 주세요.');
    await expect(scoreError(B.page)).toHaveCount(0);
    expect((await serverQ(api, q2)).scoringMode).toBe('simple');
    // 원래 문항을 열면 그 점수 칸에 적고, 다시 고르면 바뀐다
    await notice(B.page).getByRole('button', { name: '문항 열기' }).click();
    await expect(title(B.page)).toHaveText('60.030.020');
    await expect(scoreError(B.page)).toContainText('앞서 고른 「합산(세부항목)」을(를) 저장하지 못했습니다');
    await expect(notice(B.page)).toHaveCount(0);
    await B.page.unroute(`**/api/questions/${q1}/scoring-mode`);
    const again = modeAnswer(B.page, q1);
    await modeSelect(B.page).selectOption('composite');
    expect((await again).status()).toBe(200);
    await expect(modeSelect(B.page)).toHaveValue('composite');
    await expect(scoreError(B.page)).toHaveCount(0);
    expect(await parked(B.page)).toEqual([]);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, q1, null);
    await resetQuestion(api, q2, null);
    await api.dispose();
  }
});

for (const mode of ['composite', 'auto'] as const) {
  test(`V2-SCORING-04: ${mode} 문항에서 채점 방식 바꾸기가 거절되면 고르는 칸 아래에 까닭을 보이고, 다시 고르면 바뀐다`, async ({
    browser,
    playwright,
    baseURL,
  }) => {
    const api = await adminApi(playwright, baseURL);
    const qid = 45; // 60.050.010
    await resetQuestion(api, qid, null);
    const { rowVersion } = await serverQ(api, qid);
    expect((await api.patch(`/api/questions/${qid}/scoring-mode`, { data: { mode, rowVersion } })).status()).toBe(200);
    const B = await editor(browser, 'w3aB');
    try {
      await openQ(B.page, qid, '60.050.010');
      await expect(modeSelect(B.page)).toHaveValue(mode);
      B.page.on('dialog', (d) => void d.accept());
      await apiPatch(api, qid, { findingsText: '다른 사람' });
      const first = modeAnswer(B.page, qid);
      await modeSelect(B.page).selectOption('simple');
      expect((await first).status()).toBe(409);
      await expect(scoreError(B.page)).toBeVisible();
      await expect(scoreError(B.page)).toContainText('채점 방식을 바꾸지 못했습니다: 다른 사용자가 먼저 저장했습니다.');
      await expect(modeSelect(B.page)).toHaveValue(mode);
      await expect(box(B.page)).toHaveValue('다른 사람');
      const second = modeAnswer(B.page, qid);
      await modeSelect(B.page).selectOption('simple');
      expect((await second).status()).toBe(200);
      await expect(modeSelect(B.page)).toHaveValue('simple');
      await expect(scoreError(B.page)).toHaveCount(0);
    } finally {
      await B.ctx.close();
      await resetQuestion(api, qid, null);
      await api.dispose();
    }
  });
}

test('R2-18: 점수를 고르자마자 채점 방식을 바꿔도 내 앞 저장과 부딪치지 않는다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 51; // 60.070.010
  await resetQuestion(api, qid, null);
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '60.070.010');
    B.page.on('dialog', (d) => void d.accept());
    await radio(B.page, /^아니오$/).click();
    const answered = modeAnswer(B.page, qid);
    await modeSelect(B.page).selectOption('composite'); // 점수 저장(0.6초 뒤)이 아직 나가지 않았다
    expect((await answered).status()).toBe(200);
    await expect(modeSelect(B.page)).toHaveValue('composite');
    await B.page.waitForTimeout(1_000);
    await expect(scoreError(B.page)).toHaveCount(0);
    expect(await serverQ(api, qid)).toMatchObject({ scoringMode: 'composite', answerChoice: null });
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('R2-18: 방식을 바꾸려고 보낸 앞 점수가 다른 사람의 채점과 부딪치면, 방식 바꾸기도 보내지 않아 그 채점이 지워지지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 51; // 60.070.010
  await resetQuestion(api, qid, null);
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '60.070.010');
    await apiPatch(api, qid, { answerChoice: 'yes', score: 1 });
    B.page.on('dialog', (d) => void d.accept());
    const modeSent: string[] = [];
    B.page.on('request', (r) => {
      if (r.url().endsWith('/scoring-mode')) modeSent.push(r.url());
    });
    await radio(B.page, /^아니오$/).click();
    await modeSelect(B.page).selectOption('composite');
    await expect(scoreError(B.page)).toContainText('다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.');
    await expect(radio(B.page, /^예$/).locator('input')).toBeChecked();
    await expect(modeSelect(B.page)).toHaveValue('simple');
    expect(await serverQ(api, qid)).toMatchObject({ scoringMode: 'simple', answerChoice: 'yes', score: 1 });
    expect(modeSent).toEqual([]);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('채점 방식을 바꾸기 전에 지운 값을 화면에서 되살릴 수 없다고 알리고, 취소하면 아무것도 바뀌지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 51; // 60.070.010
  await resetQuestion(api, qid, null);
  await apiPatch(api, qid, { answerChoice: 'yes', score: 1 });
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '60.070.010');
    const asked: string[] = [];
    B.page.on('dialog', (d) => {
      asked.push(d.message());
      void d.dismiss();
    });
    await modeSelect(B.page).selectOption('composite');
    await expect.poll(() => asked).toHaveLength(1);
    // 변경 기록을 보여 주는 화면이 없으니 '이력에 남는다'고 안심시키지 않는다
    expect(asked[0]).toContain('지운 값은 화면에서 되살릴 수 없습니다');
    expect(asked[0]).not.toContain('이력');
    await expect(modeSelect(B.page)).toHaveValue('simple');
    expect(await serverQ(api, qid)).toMatchObject({ scoringMode: 'simple', answerChoice: 'yes', score: 1 });
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-05: 계정이 바뀐 탭에서 고른 채점 방식은 바뀌지 않고, 고른 사람이 돌아오면 바꾸지 못했다고 알린다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 45; // 60.050.010
  await resetQuestion(api, qid, null);
  const A = await editor(browser, 'w3aA');
  try {
    await openQ(A.page, qid, '60.050.010');
    A.page.on('dialog', (d) => void d.accept());
    await signInContext(A.ctx, 'w3aB'); // 이 탭은 모르는 사이 계정이 바뀐다
    await modeSelect(A.page).selectOption('composite');
    const lock = A.page.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' });
    await expect(lock).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).scoringMode).toBe('simple');
    await signInContext(A.ctx, 'w3aA');
    await A.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(lock).toHaveCount(0);
    await expect(scoreError(A.page)).toContainText(
      '앞서 고른 「합산(세부항목)」을(를) 저장하지 못했습니다: 다른 탭에서 로그인 계정이 바뀌었습니다.',
    );
    expect(await parked(A.page)).toEqual([]);
  } finally {
    await A.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-05: 로그인이 풀린 채 고른 채점 방식은 다시 로그인하면 어느 문항의 것인지 알린다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 45; // 60.050.010
  await resetQuestion(api, qid, null);
  const A = await editor(browser, 'w3aA');
  try {
    await openQ(A.page, qid, '60.050.010');
    A.page.on('dialog', (d) => void d.accept());
    await A.ctx.request.post('/api/auth/logout');
    await modeSelect(A.page).selectOption('composite');
    await expect(A.page).toHaveURL(/\/login/, { timeout: 10_000 });
    await signInUi(A.page, 'w3aA');
    await expect(notice(A.page)).toContainText('「60.050.010」 채점 방식을 저장하지 못했습니다: 로그인이 풀려 저장하지 못했습니다.');
    await expect(notice(A.page)).toContainText('「합산(세부항목)」');
  } finally {
    await A.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});
