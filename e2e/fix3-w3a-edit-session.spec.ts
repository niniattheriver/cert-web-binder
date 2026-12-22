/**
 * 로그아웃, 계정 바뀜이 문항 자동 저장이나 계정 확인과 겹칠 때의 회귀 시험(v1.7.2: V1-EDIT-04, V1-EDIT-05, V1-EDIT-06,
 * R2-03, PRE-16).
 * 쓰는 문항: 50.050.030(18), 50.060.010(19), 50.060.020(20). 시험마다 처음과 끝에 시드 값으로 되돌린다.
 */
import { test, expect, type Page } from '@playwright/test';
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
  signInContext,
  signInUi,
  slowProxy,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';

async function clickLogout(p: Page): Promise<void> {
  await p.getByRole('button', { name: '사용자 메뉴' }).click();
  await p.getByRole('menuitem', { name: '로그아웃' }).click();
}

test('V1-EDIT-06: 점수를 고르고 지적을 쓰자마자 로그아웃해도 세션을 끝내기 전에 저장된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 18; // 50.050.030
  await resetQuestion(api, qid, 'BASE');
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '50.050.030');
    await expect(box(B.page)).toHaveValue('BASE');
    await typeAtEnd(B.page, ' last');
    await radio(B.page, /^아니오$/).click();
    await clickLogout(B.page);
    await expect(B.page).toHaveURL(/\/login/, { timeout: 10_000 });
    expect(await serverQ(api, qid)).toMatchObject({ findingsText: 'BASE last', answerChoice: 'no', score: 0 });
    expect(await parked(B.page)).toEqual([]);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-06: 저장이 오래 걸려도 로그아웃을 오래 막지 않고, 남은 글은 다시 로그인하면 저장된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 18; // 50.050.030
  await resetQuestion(api, qid, 'BASE');
  const slow = await slowProxy(baseURL);
  const B = await editor(browser, 'w3aB', slow.origin);
  try {
    await openQ(B.page, qid, '50.050.030');
    await expect(box(B.page)).toHaveValue('BASE');
    slow.setDelay(60_000); // 이때 보낸 저장은 시험이 끝날 때까지 서버에 닿지 않는다
    await typeAtEnd(B.page, ' slow');
    await clickLogout(B.page);
    await expect(B.page).toHaveURL(/\/login/, { timeout: 8_000 });
    slow.setDelay(0);
    await signInUi(B.page, 'w3aB');
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE slow');
    await expect.poll(async () => parked(B.page)).toEqual([]);
    await expect(notice(B.page)).toHaveCount(0);
    await expect(conflictDialog(B.page)).toHaveCount(0);
  } finally {
    await B.ctx.close();
    await slow.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-06: 연결이 끊겨 저장도 로그아웃도 안 되면, 화면으로 돌아왔을 때 고른 점수를 저장하지 못했다고 알린다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 18; // 50.050.030
  await resetQuestion(api, qid, null);
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '50.050.030');
    await B.ctx.setOffline(true);
    await radio(B.page, /^아니오$/).click();
    await clickLogout(B.page);
    const lock = B.page.getByRole('alertdialog', { name: '로그아웃하지 못했습니다' });
    await expect(lock).toBeVisible({ timeout: 10_000 });
    await B.ctx.setOffline(false);
    await lock.getByRole('button', { name: '닫고 계속 쓰기' }).click();
    await expect(B.page.getByText('앞서 고른 「아니오」을(를) 저장하지 못했습니다')).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).answerChoice).toBeNull();
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-05: 계정이 바뀐 탭에서 고른 점수는 새 계정 이름으로 저장되지 않고, 고른 사람이 다시 로그인하면 저장하지 못했다고 알린다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 19; // 50.060.010
  await resetQuestion(api, qid, null);
  const A = await editor(browser, 'w3aA');
  try {
    await openQ(A.page, qid, '50.060.010');
    await signInContext(A.ctx, 'w3aB'); // 이 탭은 모르는 사이 계정이 바뀐다
    await radio(A.page, /^아니오$/).click();
    const lock = A.page.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' });
    await expect(lock).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).answerChoice).toBeNull();
    // 지금 계정(편집자나)에게는 보이지 않는다
    await lock.getByRole('button', { name: '로그아웃' }).click();
    await expect(A.page).toHaveURL(/\/login/);
    await signInUi(A.page, 'w3aB');
    await A.page.goto('/c/1');
    await expect(A.page.locator('.qrow-body').first()).toBeVisible();
    await expect(notice(A.page)).toHaveCount(0);
    await clickLogout(A.page);
    await expect(A.page).toHaveURL(/\/login/);
    // 고른 사람이 다시 로그인하면 어느 문항의 무엇을 저장하지 못했는지 알린다
    await signInUi(A.page, 'w3aA');
    await expect(notice(A.page)).toContainText('「50.060.010」 점수를 저장하지 못했습니다: 다른 탭에서 로그인 계정이 바뀌었습니다.');
    await expect(notice(A.page)).toContainText('「아니오」');
    await notice(A.page).getByRole('button', { name: '문항 열기' }).click();
    await expect(A.page.getByText('앞서 고른 「아니오」을(를) 저장하지 못했습니다')).toBeVisible();
    await radio(A.page, /^아니오$/).click();
    await expect.poll(async () => (await serverQ(api, qid)).answerChoice, { timeout: 10_000 }).toBe('no');
  } finally {
    await A.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-04: 계정이 바뀌어 잠긴 화면에는 이전 계정의 저장하지 못한 입력 알림이 뜨지 않고, 그 사람이 돌아오면 그대로 있다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 20; // 50.060.020
  await resetQuestion(api, qid, 'BASE');
  const A = await editor(browser, 'w3aA');
  try {
    // 편집자가의 글이 다른 사람의 저장과 부딪쳐 보관된 채 목록 화면에 알림이 떠 있다
    await A.page.goto('/c/1');
    await openQ(A.page, qid, '50.060.020');
    await expect(box(A.page)).toHaveValue('BASE');
    await apiPatch(api, qid, { findingsText: 'OTHER' });
    await typeAtEnd(A.page, ' mine');
    await A.page.goBack();
    await expect(A.page).toHaveURL(/\/c\/1$/);
    await expect(notice(A.page)).toContainText('「50.060.020」 지적/권장사항을 저장하지 못했습니다', { timeout: 10_000 });
    // 같은 브라우저의 계정이 바뀌고 이 탭이 다시 보인다
    await signInContext(A.ctx, 'w3aB');
    await A.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const lock = A.page.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' });
    await expect(lock).toBeVisible({ timeout: 10_000 });
    await expect(notice(A.page)).toHaveCount(0);
    expect(await parked(A.page)).toHaveLength(1);
    // 편집자가로 돌아오면 잠금이 풀리고 알림이 그대로 있다
    await signInContext(A.ctx, 'w3aA');
    await A.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(lock).toHaveCount(0);
    await expect(notice(A.page)).toContainText('「50.060.020」 지적/권장사항을 저장하지 못했습니다');
  } finally {
    await A.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

/**
 * 이 탭이 다음에 보내는 계정 확인(GET /api/me)에 서버는 바로 답하지만, 탭은 놓아줄 때 받는다.
 * 늦게 도착한 답의 쿠키가 다른 탭의 새 세션을 덮지 않게 Set-Cookie 는 뺀다
 */
async function holdNextMe(p: Page) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = () => {};
  const answered = new Promise<void>((resolve) => (asked = resolve));
  let first = true;
  await p.route('**/api/me', async (route) => {
    if (!first) return route.fallback();
    first = false;
    const res = await route.fetch();
    asked();
    await held;
    const headers = { ...res.headers() };
    delete headers['set-cookie'];
    await route.fulfill({ status: res.status(), headers, body: await res.body() });
  });
  return { answered, release };
}

const userMenu = (p: Page) => p.getByRole('button', { name: '사용자 메뉴' });
const switchedLock = (p: Page) => p.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' });

test('R2-03: 계정을 확인하는 사이 다른 탭에서 계정이 바뀌면, 늦게 온 옛 답을 버리고 다시 확인해 화면을 잠근다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const A = await editor(browser, 'w3aA');
  try {
    await A.page.goto('/c/1');
    await expect(userMenu(A.page)).toBeVisible();
    const tab2 = await A.ctx.newPage();
    await tab2.goto('/');
    await expect(userMenu(tab2)).toBeVisible();
    const me = await holdNextMe(A.page);
    await A.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await me.answered;
    // 답이 오는 사이 다른 탭에서 로그아웃하고 다른 계정으로 로그인한다
    await clickLogout(tab2);
    await expect(tab2).toHaveURL(/\/login/);
    await signInUi(tab2, 'w3aB');
    me.release();
    await expect(switchedLock(A.page)).toBeVisible({ timeout: 5_000 });
    await expect(switchedLock(A.page)).toContainText('편집자나');
  } finally {
    await A.ctx.close();
    await api.dispose();
  }
});

test('R2-03: 앱이 뜨며 계정을 확인하는 사이 다른 탭에서 계정이 바뀌어도, 늦게 온 옛 답의 계정으로 화면을 열어 두지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const A = await editor(browser, 'w3aA');
  try {
    const tab2 = await A.ctx.newPage();
    await tab2.goto('/');
    await expect(userMenu(tab2)).toBeVisible();
    const me = await holdNextMe(A.page);
    await A.page.goto('/c/1');
    await me.answered;
    await clickLogout(tab2);
    await expect(tab2).toHaveURL(/\/login/);
    await signInUi(tab2, 'w3aB');
    me.release();
    await expect(userMenu(A.page)).toBeVisible();
    await userMenu(A.page).click();
    await expect(A.page.locator('.user-menu-head .topbar-username')).toHaveText('편집자나');
  } finally {
    await A.ctx.close();
    await api.dispose();
  }
});

test('R2-03: 로그인 화면에서 보낸 계정 확인의 답이 로그인한 뒤에 와도 로그인 화면으로 돌려보내지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const A = await editor(browser, 'w3aA');
  try {
    await A.ctx.request.post('/api/auth/logout');
    await A.page.goto('/login');
    await expect(A.page.locator('label', { hasText: '아이디' })).toBeVisible();
    const me = await holdNextMe(A.page);
    await A.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await me.answered; // '로그인하지 않음'
    await signInUi(A.page, 'w3aA');
    const moved: string[] = [];
    A.page.on('framenavigated', (f) => moved.push(new URL(f.url()).pathname));
    me.release();
    await A.page.waitForTimeout(1_000);
    expect(moved).toEqual([]);
    await expect(userMenu(A.page)).toBeVisible();
  } finally {
    await A.ctx.close();
    await api.dispose();
  }
});

test('PRE-16: 로그아웃하지 못해 잠긴 화면에도 저장하지 못한 입력 알림을 띄우지 않고, 닫고 계속 쓰면 다시 보인다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 20; // 50.060.020
  await resetQuestion(api, qid, 'BASE');
  const A = await editor(browser, 'w3aA');
  try {
    await A.page.goto('/c/1');
    await openQ(A.page, qid, '50.060.020');
    await expect(box(A.page)).toHaveValue('BASE');
    await apiPatch(api, qid, { findingsText: 'OTHER' });
    await typeAtEnd(A.page, ' mine');
    await A.page.goBack();
    await expect(notice(A.page)).toContainText('「50.060.020」', { timeout: 10_000 });
    // 자리를 뜨려고 로그아웃했지만 서버에 닿지 않는다: 다음 사람이 앞사람의 글을 버릴 수 있으면 안 된다
    await A.page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'));
    await clickLogout(A.page);
    const lock = A.page.getByRole('alertdialog', { name: '로그아웃하지 못했습니다' });
    await expect(lock).toBeVisible({ timeout: 10_000 });
    await expect(notice(A.page)).toHaveCount(0);
    expect(await parked(A.page)).toHaveLength(1);
    await lock.getByRole('button', { name: '닫고 계속 쓰기' }).click();
    await expect(notice(A.page)).toContainText('「50.060.020」');
    // 다시 로그아웃하면 끝나고, 다음에 로그인한 화면이 잠긴 채 남지 않는다
    await A.page.unroute('**/api/auth/logout');
    await clickLogout(A.page);
    await expect(A.page).toHaveURL(/\/login/, { timeout: 10_000 });
    await signInUi(A.page, 'w3aA');
    await expect(notice(A.page)).toContainText('「50.060.020」');
  } finally {
    await A.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});
