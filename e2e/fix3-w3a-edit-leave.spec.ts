/**
 * 저장이 끝나기 전에 문항 화면, 탭, 세션을 떠날 때의 회귀 시험(v1.7.2: V1-EDIT-02).
 * 느린 서버는 문항 저장만 늦게 넘기는 프록시(slowProxy)로 흉내 낸다.
 * 쓰는 문항: 50.080.020(27), 50.080.030(28), 50.080.040(29), 50.090.010(30), 50.080.010(26), 50.070.030(25).
 * 시험마다 처음과 끝에 시드 값으로 되돌린다.
 */
import { test, expect, type Page } from '@playwright/test';
import {
  adminApi,
  apiPatch,
  box,
  conflictDialog,
  editor,
  isSave,
  notice,
  openQ,
  parked,
  radio,
  railItem,
  resetQuestion,
  saved,
  serverQ,
  slowProxy,
  title,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';

/** 글을 쓰고 칸을 벗어나 저장을 보낸다. 그 요청이 나간 것까지만 기다린다(답은 늦게 온다) */
async function typeAndSend(p: Page, qid: number, text: string): Promise<void> {
  const sent = p.waitForRequest((r) => isSave(r.method(), r.url(), qid, r.postData(), text));
  await typeAtEnd(p, text);
  await box(p).blur();
  await sent;
}

test('V1-EDIT-02: 저장이 가는 중에 더 쓰고 새로 고치면, 이어 쓴 글까지 되살려 저장하고 내 앞 저장과의 거짓 충돌 창을 띄우지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 27; // 50.080.020
  await resetQuestion(api, qid, 'BASE');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, qid, '50.080.020');
    await expect(box(B.page)).toHaveValue('BASE');
    slow.setDelay(1_500);
    await typeAndSend(B.page, qid, ' one');
    await typeAtEnd(B.page, ' two');
    await B.page.reload();
    await expect(box(B.page)).toHaveValue('BASE one two', { timeout: 10_000 });
    await expect(saved(B.page)).toBeVisible({ timeout: 10_000 });
    await expect(conflictDialog(B.page)).toHaveCount(0);
    expect((await serverQ(api, qid)).findingsText).toBe('BASE one two');
    // 옛 화면이 보낸 앞 저장까지 모두 서버에 닿은 뒤에도 그대로다
    await expect.poll(() => slow.saves.every((s) => s.status != null), { timeout: 10_000 }).toBe(true);
    expect((await serverQ(api, qid)).findingsText).toBe('BASE one two');
    // 이어서 고쳐도 충돌이 아니다
    slow.setDelay(0);
    await typeAtEnd(B.page, ' three');
    await box(B.page).blur();
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE one two three');
    await expect(conflictDialog(B.page)).toHaveCount(0);
    expect(await parked(B.page)).toEqual([]);
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 저장이 가는 중에 더 쓰고 탭을 닫아도 이어 쓴 글과 고른 점수가 저장된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 28; // 50.080.030
  await resetQuestion(api, qid, 'BASE');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, qid, '50.080.030');
    await expect(box(B.page)).toHaveValue('BASE');
    slow.setDelay(1_500);
    await typeAndSend(B.page, qid, ' one');
    await radio(B.page, /^아니오$/).click();
    await typeAtEnd(B.page, ' two');
    await B.page.close({ runBeforeUnload: true });
    await expect
      .poll(async () => serverQ(api, qid), { timeout: 10_000 })
      .toMatchObject({ findingsText: 'BASE one two', answerChoice: 'no', score: 0 });
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 고른 점수를 보내는 중에 다른 점수로 고치고 탭을 닫아도 마지막에 고른 점수가 저장된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 28; // 50.080.030
  await resetQuestion(api, qid, null);
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, qid, '50.080.030');
    slow.setDelay(1_500);
    const sent = B.page.waitForRequest((r) => isSave(r.method(), r.url(), qid, r.postData()));
    await radio(B.page, /^예$/).click();
    await sent;
    await radio(B.page, /^아니오$/).click();
    await B.page.close({ runBeforeUnload: true });
    await expect
      .poll(async () => serverQ(api, qid), { timeout: 10_000 })
      .toMatchObject({ answerChoice: 'no', score: 0 });
    expect(slow.saves.map((s) => s.status)).toEqual([200, 200]);
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 옮겨 온 앞 문항의 저장이 줄에 남은 채 탭을 닫아도 앞 문항의 마지막 글이 저장된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const q1 = 29; // 50.080.040
  const q2 = 30; // 50.090.010
  await resetQuestion(api, q1, 'Q1');
  await resetQuestion(api, q2, 'Q2');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, q1, '50.080.040');
    await expect(box(B.page)).toHaveValue('Q1');
    slow.setDelay(1_500);
    await typeAndSend(B.page, q1, ' one');
    await typeAtEnd(B.page, ' two');
    await railItem(B.page, '50.090.010').click();
    await expect(title(B.page)).toHaveText('50.090.010');
    await expect(notice(B.page)).toHaveCount(0); // 아직 보내는 중인 저장은 '저장하지 못했다'고 하지 않는다
    await typeAtEnd(B.page, ' edit');
    await B.page.close({ runBeforeUnload: true });
    await expect.poll(async () => (await serverQ(api, q1)).findingsText, { timeout: 10_000 }).toBe('Q1 one two');
    await expect.poll(async () => (await serverQ(api, q2)).findingsText, { timeout: 10_000 }).toBe('Q2 edit');
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, q1, null);
    await resetQuestion(api, q2, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 저장이 가는 중에 다른 화면으로 나가면(전체 이동) 남은 글은 스스로 저장되고, 저장하지 못했다는 알림도 충돌 창도 뜨지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 26; // 50.080.010
  await resetQuestion(api, qid, 'BASE');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await B.page.goto('/c/1');
    await openQ(B.page, qid, '50.080.010');
    await expect(box(B.page)).toHaveValue('BASE');
    slow.setDelay(1_500);
    await typeAndSend(B.page, qid, ' one');
    await typeAtEnd(B.page, ' two');
    await B.page.goBack();
    await expect(B.page).toHaveURL(/\/c\/1$/);
    await expect(B.page.locator('.qrow-body').first()).toBeVisible();
    await expect(notice(B.page)).toHaveCount(0);
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE one two');
    await expect.poll(async () => parked(B.page), { timeout: 10_000 }).toEqual([]);
    await expect(notice(B.page)).toHaveCount(0);
    slow.setDelay(0);
    await openQ(B.page, qid, '50.080.010');
    await expect(box(B.page)).toHaveValue('BASE one two');
    await expect(conflictDialog(B.page)).toHaveCount(0);
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 떠나며 보낸 글이 들어간 뒤 다른 사람이 지웠으면, 탭을 되살려도 그 글을 되살리지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 25; // 50.070.030
  await resetQuestion(api, qid, 'BASE');
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '50.070.030');
    await expect(box(B.page)).toHaveValue('BASE');
    await typeAtEnd(B.page, ' left');
    // 앱이 아닌 주소로 나간다: 이 탭의 보관함은 남고, 되살리는 화면은 뜨지 않는다
    await B.page.goto('/favicon.svg');
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE left');
    expect(await parked(B.page)).toHaveLength(1);
    await apiPatch(api, qid, { findingsText: 'BASE' });
    await openQ(B.page, qid, '50.070.030');
    await expect.poll(() => parked(B.page), { timeout: 10_000 }).toEqual([]); // 다시 보낸 저장의 답을 받았다
    await expect(box(B.page)).toHaveValue('BASE');
    await expect(saved(B.page)).toHaveCount(0); // 화면의 글은 다른 사람의 것이라 내 글이 저장됐다고 하지 않는다
    await expect(conflictDialog(B.page)).toHaveCount(0);
    expect((await serverQ(api, qid)).findingsText).toBe('BASE');
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 보관한 글을 되살릴 화면이 다 뜨기 전에 다른 화면으로 옮겨도 그 글은 저장된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 25; // 50.070.030
  await resetQuestion(api, qid, 'BASE');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, qid, '50.070.030');
    await expect(box(B.page)).toHaveValue('BASE');
    slow.setDelay(60_000); // 이때 보낸 저장은 시험이 끝날 때까지 서버에 닿지 않는다
    await typeAtEnd(B.page, ' left');
    await B.page.goto('/favicon.svg');
    expect(await parked(B.page)).toHaveLength(1);
    slow.setDelay(0);
    // 그 문항을 다시 열지만 문항을 받기 전에 목록으로 옮긴다
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await B.page.route(`**/api/questions/${qid}`, async (route) => {
      if (route.request().method() === 'GET') await held;
      await route.continue().catch(() => {});
    });
    await B.page.goto(`/q/${qid}`);
    await B.page.locator('a[href="/"]').first().click();
    await expect(B.page).not.toHaveURL(/\/q\//);
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE left');
    await expect.poll(async () => parked(B.page)).toEqual([]);
    await expect(notice(B.page)).toHaveCount(0);
    release();
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-02: 떠나려다 돌아온 화면(뒤로 가기 캐시)은 남은 저장을 이어 가고, 그 뒤 고친 글도 거짓 충돌 없이 저장한다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 25; // 50.070.030
  await resetQuestion(api, qid, 'BASE');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, qid, '50.070.030');
    await expect(box(B.page)).toHaveValue('BASE');
    slow.setDelay(800);
    await typeAndSend(B.page, qid, ' one');
    await typeAtEnd(B.page, ' two');
    // 시험용 Chrome 은 뒤로 가기 캐시를 쓰지 않으므로 이벤트만 보낸다: 남은 저장이 그 자리에서 나간다
    await B.page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    expect(slow.saves.map((s) => s.body.findingsText)).toEqual(['BASE one', 'BASE one two']);
    await typeAtEnd(B.page, ' three');
    await box(B.page).blur();
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE one two three');
    await expect(saved(B.page)).toBeVisible({ timeout: 10_000 });
    await expect(conflictDialog(B.page)).toHaveCount(0);
    expect(slow.saves.every((s) => s.status === 200)).toBe(true);
    await expect.poll(async () => parked(B.page)).toEqual([]);
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});
