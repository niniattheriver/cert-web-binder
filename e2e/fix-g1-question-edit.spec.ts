/**
 * 문항 화면 자동 저장과 동시 편집 회귀 시험(v1.7.2: CS-01, PRE-11, CS-02, EDIT-01, EDIT-02, CS-06, CS-07, CS-08, PRE-21).
 * 전제: 데모 시드(admin / day1pass). 편집자 g1edA, g1edB 를 API 로 만든다(있으면 그대로 쓴다).
 * 쓰는 문항: 60.010.010(31), 60.010.020(32), 60.010.030(33), 60.020.020(35), 60.020.030(36), 60.020.040(37), 60.040.030(43),
 * 60.040.040(44), 60.050.020(46), 60.050.030(47), 60.060.030(50), 60.070.030(53). 다른 시험이 쓰지 않는 문항이고,
 * 시험마다 처음과 끝에 지적사항, 점수, 검토완료를 시드 값(모두 비움)으로 되돌린다.
 */
import {
  test,
  expect,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
  type PlaywrightWorkerArgs,
} from '@playwright/test';

const PW = 'g1-edit-pass-1';

async function adminApi(playwright: PlaywrightWorkerArgs['playwright'], baseURL: string | undefined) {
  const api = await playwright.request.newContext({ baseURL });
  expect((await api.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } })).status()).toBe(200);
  for (const [username, displayName] of [
    ['g1edA', '편집자A'],
    ['g1edB', '편집자B'],
  ] as const) {
    const r = await api.post('/api/admin/users', { data: { username, displayName, role: 'editor', password: PW } });
    expect([201, 409]).toContain(r.status());
  }
  return api;
}

async function editor(browser: Browser, username: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext();
  const login = await ctx.request.post('/api/auth/login', { data: { username, password: PW } });
  expect(login.status()).toBe(200);
  return { ctx, page: await ctx.newPage() };
}

/** 채점 변경 요청에 싣는 문항의 지금 판(G2, CS-05: 채점 변경은 rowVersion 이 있어야 받는다) */
async function scoringVersion(api: APIRequestContext, qid: number): Promise<number> {
  return ((await (await api.get(`/api/questions/${qid}/scoring`)).json()) as { rowVersion: number }).rowVersion;
}

/** 지적사항을 findings 로, 점수, 검토완료는 비운다(단순 채점) */
async function resetQuestion(api: APIRequestContext, qid: number, findings: string | null) {
  const q = await (await api.get(`/api/questions/${qid}`)).json();
  if (q.scoringMode !== 'simple') {
    expect(
      (await api.patch(`/api/questions/${qid}/scoring-mode`, { data: { mode: 'simple', rowVersion: q.rowVersion } })).status(),
    ).toBe(200);
  }
  const cur = await (await api.get(`/api/questions/${qid}`)).json();
  const r = await api.patch(`/api/questions/${qid}`, {
    data: { rowVersion: cur.rowVersion, answerChoice: null, findingsText: findings, reviewed: false },
  });
  expect(r.status()).toBe(200);
}

async function serverQ(api: APIRequestContext, qid: number) {
  return (await api.get(`/api/questions/${qid}`)).json();
}

const box = (p: Page) => p.locator('textarea.qd3-textarea');
const conflictDialog = (p: Page) => p.getByRole('dialog', { name: '저장 충돌' });
const notice = (p: Page) => p.getByRole('alert', { name: '저장하지 못한 입력' });
const railItem = (p: Page, no: string) =>
  p.locator('.qd3-rail-item', { has: p.locator('.qd3-rail-no', { hasText: no }) }).first();

/** 칸 끝에 글을 이어 친다(blur 없음). 알림이 칸을 가려도 되게 클릭 대신 포커스를 쓴다 */
async function typeAtEnd(p: Page, text: string) {
  await box(p).focus();
  await p.keyboard.press('End');
  await p.keyboard.type(text, { delay: 25 });
}

async function saveFindings(p: Page, text: string) {
  await box(p).fill(text);
  await box(p).blur();
  await expect(p.locator('.save-status', { hasText: '저장됨' }).first()).toBeVisible({ timeout: 10_000 });
}

test('CS-01/PRE-11: 점수 409 뒤 손대지 않은 지적 칸은 최신 글로 바뀌고, 손댄 칸은 비교 창 없이 덮어쓰지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 31; // 60.010.010
  await resetQuestion(api, qid, 'BASE');
  const A = await editor(browser, 'g1edA');
  const B = await editor(browser, 'g1edB');
  try {
    await A.page.goto(`/q/${qid}`);
    await B.page.goto(`/q/${qid}`);
    await expect(box(B.page)).toHaveValue('BASE');

    // 1) 손대지 않은 칸: A 저장 → B 의 점수 409 → B 의 칸이 A 의 글로 바뀐다 → 이어 쓴 글이 A 의 글을 지우지 않는다
    await saveFindings(A.page, 'A saved');
    await B.page.locator('label.score-radio', { hasText: /^예$/ }).click();
    await expect(B.page.getByText('다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.')).toBeVisible({ timeout: 10_000 });
    await expect(box(B.page)).toHaveValue('A saved');
    await typeAtEnd(B.page, ' + B');
    await box(B.page).blur();
    await expect(B.page.locator('.save-status', { hasText: '저장됨' }).first()).toBeVisible({ timeout: 10_000 });
    await expect(conflictDialog(B.page)).toHaveCount(0);
    expect((await serverQ(api, qid)).findingsText).toBe('A saved + B');

    // 2) 손댄 칸: B 가 지적을 쓰는 사이 점수 409 로 판만 최신이 된다 → 지적 저장은 서버가 기준값으로 막아 비교 창이 뜬다
    await A.page.reload();
    await expect(box(A.page)).toHaveValue('A saved + B');
    await saveFindings(A.page, 'A2');
    let releaseScore!: () => void;
    const scoreHeld = new Promise<void>((r) => (releaseScore = r));
    await B.page.route(new RegExp(`/api/questions/${qid}$`), async (route) => {
      const body = route.request().postData() ?? '';
      if (route.request().method() === 'PATCH' && body.includes('answerChoice')) await scoreHeld;
      await route.continue();
    });
    const scoreResp = B.page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && (r.request().postData() ?? '').includes('answerChoice'),
    );
    await B.page.locator('label.score-radio', { hasText: /^아니오$/ }).click();
    await typeAtEnd(B.page, ' + B2');
    releaseScore();
    expect((await scoreResp).status()).toBe(409);
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.locator('.conflict-title')).toContainText('60.010.010');
    expect((await serverQ(api, qid)).findingsText).toBe('A2');
    await dlg.getByRole('button', { name: '최신 내용 불러오기(권장)' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(box(B.page)).toHaveValue('A2');
    await B.page.waitForTimeout(2_000); // 버린 저장이 늦게 나가 불러온 글을 덮지 않는다
    expect((await serverQ(api, qid)).findingsText).toBe('A2');
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('CS-01 검토완료 경로: 검토완료 409 뒤 이어 쓴 지적이 다른 편집자의 글을 지우지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 44; // 60.040.040
  await resetQuestion(api, qid, 'BASE44');
  const A = await editor(browser, 'g1edA');
  const B = await editor(browser, 'g1edB');
  try {
    await A.page.goto(`/q/${qid}`);
    await B.page.goto(`/q/${qid}`);
    await expect(box(B.page)).toHaveValue('BASE44');
    await saveFindings(A.page, 'A44');
    await B.page.getByRole('button', { name: '검토완료 표시' }).click();
    await expect(B.page.getByText('다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.')).toBeVisible({ timeout: 10_000 });
    await expect(box(B.page)).toHaveValue('A44');
    await typeAtEnd(B.page, ' + B');
    await box(B.page).blur();
    await expect(B.page.locator('.save-status', { hasText: '저장됨' }).first()).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).findingsText).toBe('A44 + B');
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('CS-01 합산 채점 경로: 세부항목 점수를 바꾼 뒤 이어 쓴 지적이 다른 편집자의 글을 지우지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 32; // 60.010.020 (배점 2)
  await resetQuestion(api, qid, 'BASE32');
  expect(
    (
      await api.patch(`/api/questions/${qid}/scoring-mode`, {
        data: { mode: 'composite', rowVersion: await scoringVersion(api, qid) },
      })
    ).status(),
  ).toBe(200);
  let sc = await (await api.get(`/api/questions/${qid}/scoring`)).json();
  if (sc.criteria.length === 0) {
    expect(
      (
        await api.post(`/api/questions/${qid}/criteria`, {
          data: { label: '세부1', maxScore: 2, rowVersion: await scoringVersion(api, qid) },
        })
      ).status(),
    ).toBe(201);
    sc = await (await api.get(`/api/questions/${qid}/scoring`)).json();
  }
  const cid = sc.criteria[0].id as number;
  expect(
    (await api.patch(`/api/questions/criteria/${cid}`, { data: { score: null, rowVersion: await scoringVersion(api, qid) } })).status(),
  ).toBe(200);
  const A = await editor(browser, 'g1edA');
  const B = await editor(browser, 'g1edB');
  try {
    await A.page.goto(`/q/${qid}`);
    await B.page.goto(`/q/${qid}`);
    await expect(box(B.page)).toHaveValue('BASE32');
    await saveFindings(A.page, 'A32');
    // B 가 세부항목 점수를 넣는다 → 채점 패널이 판을 올리고 문항 화면이 서버본을 다시 받는다
    const refreshed = B.page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/questions/${qid}`,
    );
    const crit = B.page.locator('input.criteria-score').first();
    await crit.fill('1');
    await crit.press('Enter');
    await refreshed;
    await expect(box(B.page)).toHaveValue('A32');
    await typeAtEnd(B.page, ' + B');
    await box(B.page).blur();
    await expect(B.page.locator('.save-status', { hasText: '저장됨' }).first()).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).findingsText).toBe('A32 + B');
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await api.delete(`/api/questions/criteria/${cid}`, { data: { rowVersion: await scoringVersion(api, qid) } });
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('CS-02/EDIT-02: 문항을 옮긴 뒤 거절된 이전 문항의 저장은 새 문항 화면에 비교 창을 띄우지 않고 알림으로 남는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const q1 = 47; // 60.050.030
  const q2 = 46; // 60.050.020
  await resetQuestion(api, q1, 'Q1 BASE');
  await resetQuestion(api, q2, 'Q2 ORIGINAL');
  const A = await editor(browser, 'g1edA');
  const B = await editor(browser, 'g1edB');
  try {
    await B.page.goto(`/q/${q2}`);
    await expect(box(B.page)).toHaveValue('Q2 ORIGINAL');
    await railItem(B.page, '60.050.030').click();
    await expect(B.page.locator('h1.q-title')).toHaveText('60.050.030');
    await expect(box(B.page)).toHaveValue('Q1 BASE');
    await A.page.goto(`/q/${q1}`);
    await saveFindings(A.page, 'Q1 by A');

    // B: Q1 에 쓰고 바로 브라우저 [뒤로] → Q2
    await typeAtEnd(B.page, ' by B');
    await B.page.goBack();
    await expect(B.page.locator('h1.q-title')).toHaveText('60.050.020', { timeout: 10_000 });
    await expect(notice(B.page)).toContainText('60.050.030', { timeout: 10_000 });
    await expect(notice(B.page)).toContainText('지적/권장사항을 저장하지 못했습니다');
    await expect(conflictDialog(B.page)).toHaveCount(0);
    await expect(box(B.page)).toHaveValue('Q2 ORIGINAL');

    // Q2 에서 쓴 글은 Q2 에만 저장된다
    await typeAtEnd(B.page, ' + edit');
    await box(B.page).blur();
    await expect(B.page.locator('.save-status', { hasText: '저장됨' }).first()).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, q2)).findingsText).toBe('Q2 ORIGINAL + edit');
    expect((await serverQ(api, q1)).findingsText).toBe('Q1 by A');

    // 알림의 [문항 열기] → Q1 에서 그 문항의 비교 창 → 덮어쓰기
    await notice(B.page).getByRole('button', { name: '문항 열기' }).click();
    await expect(B.page).toHaveURL(new RegExp(`/q/${q1}$`));
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.locator('.conflict-title')).toContainText('60.050.030');
    await expect(dlg).toContainText('Q1 BASE by B');
    await expect(dlg).toContainText('Q1 by A');
    await dlg.getByRole('button', { name: '내 내용으로 덮어쓰기' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(B.page.locator('.save-status', { hasText: '내 내용으로 저장됨' })).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, q1)).findingsText).toBe('Q1 BASE by B');
    expect((await serverQ(api, q2)).findingsText).toBe('Q2 ORIGINAL + edit');
    await expect(notice(B.page)).toHaveCount(0);
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await resetQuestion(api, q1, null);
    await resetQuestion(api, q2, null);
    await api.dispose();
  }
});

test('EDIT-01: 문항을 옮기는 중(새 문항을 받기 전) 이전 화면에서 누른 점수는 어느 문항에도 저장되지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const q1 = 33; // 60.010.030
  const q2 = 35; // 60.020.020
  await resetQuestion(api, q1, null);
  await resetQuestion(api, q2, null);
  const B = await editor(browser, 'g1edB');
  try {
    await B.page.goto(`/q/${q1}`);
    await expect(B.page.locator('h1.q-title')).toHaveText('60.010.030');
    const patched: string[] = [];
    B.page.on('request', (r) => {
      if (r.method() === 'PATCH' && /\/api\/questions\/\d+$/.test(new URL(r.url()).pathname)) patched.push(r.url());
    });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await B.page.route(new RegExp(`/api/questions/${q2}(\\?.*)?$`), async (route) => {
      if (route.request().method() === 'GET') await held;
      await route.continue();
    });
    const detailAsked = B.page.waitForRequest(
      (r) => r.method() === 'GET' && new URL(r.url()).pathname === `/api/questions/${q2}`,
    );
    await railItem(B.page, '60.020.020').click();
    await detailAsked;
    // 아직 이전 문항(60.010.030)이 보이는 사이에 [예]를 누른다
    await expect(B.page.locator('h1.q-title')).toHaveText('60.010.030');
    await B.page.locator('label.score-radio', { hasText: /^예$/ }).click({ force: true });
    release();
    await expect(B.page.locator('h1.q-title')).toHaveText('60.020.020', { timeout: 10_000 });
    await B.page.waitForTimeout(1_500);
    expect(patched).toEqual([]);
    expect((await serverQ(api, q1)).answerChoice).toBeNull();
    expect((await serverQ(api, q2)).answerChoice).toBeNull();
  } finally {
    await B.ctx.close();
    await resetQuestion(api, q1, null);
    await resetQuestion(api, q2, null);
    await api.dispose();
  }
});

test('CS-06: 비교 창이 뜨면 포커스가 창으로 가서 이어 친 글자가 창 뒤 칸에 들어가지 않고, j 도 문항을 옮기지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 36; // 60.020.030
  await resetQuestion(api, qid, 'BASE6');
  const A = await editor(browser, 'g1edA');
  const B = await editor(browser, 'g1edB');
  try {
    await A.page.goto(`/q/${qid}`);
    await B.page.goto(`/q/${qid}`);
    await expect(box(B.page)).toHaveValue('BASE6');
    await saveFindings(A.page, 'A6');

    await typeAtEnd(B.page, 'B6'); // 멈추면 1.5초 뒤 자동 저장 → 409 → 비교 창
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    // 계속 치는 글자와 j 단축키
    await B.page.keyboard.type(' more', { delay: 25 });
    await B.page.keyboard.press('j');
    await B.page.waitForTimeout(500);
    await expect(box(B.page)).toHaveValue('BASE6B6');
    await expect(B.page).toHaveURL(new RegExp(`/q/${qid}$`));
    await expect(dlg).toBeVisible();
    expect(await B.page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
    await expect(dlg.locator('.conflict-title')).toContainText('60.020.030');

    await dlg.getByRole('button', { name: '내 내용으로 덮어쓰기' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(B.page.locator('.save-status', { hasText: '내 내용으로 저장됨' })).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).findingsText).toBe(await box(B.page).inputValue());
    expect((await serverQ(api, qid)).findingsText).toBe('BASE6B6');
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('CS-07: 쓰고 바로 [뒤로] 목록으로 나가 거절된 초안은 알림으로 남고, 문항을 다시 열면 비교해 저장할 수 있다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 37; // 60.020.040
  await resetQuestion(api, qid, 'BASE7');
  const A = await editor(browser, 'g1edA');
  const B = await editor(browser, 'g1edB');
  try {
    await A.page.goto(`/q/${qid}`);
    await B.page.goto('/c/2');
    await B.page.locator('.qrow.qrow-body', { has: B.page.locator('.q-no', { hasText: '60.020.040' }) }).first().click();
    await expect(B.page).toHaveURL(new RegExp(`/q/${qid}$`));
    await expect(box(B.page)).toHaveValue('BASE7');
    await saveFindings(A.page, 'A7');

    await typeAtEnd(B.page, ' B7 중요');
    await B.page.goBack();
    await expect(B.page).toHaveURL(/\/c\/2$/);
    await expect(notice(B.page)).toContainText('60.020.040', { timeout: 10_000 });
    await expect(notice(B.page)).toContainText('다른 사용자가 먼저 저장했습니다.');
    expect((await serverQ(api, qid)).findingsText).toBe('A7');

    await notice(B.page).getByRole('button', { name: '문항 열기' }).click();
    await expect(B.page).toHaveURL(new RegExp(`/q/${qid}$`));
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.locator('.conflict-title')).toContainText('60.020.040');
    await dlg.getByRole('button', { name: '내 내용으로 덮어쓰기' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(B.page.locator('.save-status', { hasText: '내 내용으로 저장됨' })).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, qid)).findingsText).toBe('BASE7 B7 중요');
    await expect(notice(B.page)).toHaveCount(0);
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('쓰고 바로 새로 고쳐도 기다리던 자동 저장이 사라지지 않는다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 43; // 60.040.030
  await resetQuestion(api, qid, 'BASE43');
  const B = await editor(browser, 'g1edB');
  try {
    await B.page.goto(`/q/${qid}`);
    await expect(box(B.page)).toHaveValue('BASE43');
    await typeAtEnd(B.page, ' reload');
    await B.page.reload();
    await expect(box(B.page)).toHaveValue('BASE43 reload', { timeout: 10_000 });
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE43 reload');
    await expect(conflictDialog(B.page)).toHaveCount(0);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('로그인이 풀려 저장하지 못한 지적은 다시 로그인한 뒤 알림에서 열어 이어서 저장한다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 53; // 60.070.030
  await resetQuestion(api, qid, 'BASE53');
  const B = await editor(browser, 'g1edB');
  try {
    await B.page.goto(`/q/${qid}`);
    await expect(box(B.page)).toHaveValue('BASE53');
    // 화면이 열리며 보내는 요청이 다 끝난 뒤에 끊는다: 남은 요청이 먼저 401 을 받으면 쓰기도 전에 로그인 화면으로 넘어간다
    await B.page.waitForLoadState('networkidle');
    // 세션 만료를 흉내: 서버 쪽 세션을 끝낸다(쿠키만 지우면 진행 중이던 응답의 갱신 쿠키로 되살아날 수 있다)
    expect((await B.ctx.request.post('/api/auth/logout')).status()).toBe(200);
    await typeAtEnd(B.page, ' auth');
    await box(B.page).blur();
    await expect(B.page).toHaveURL(/\/login/, { timeout: 10_000 });
    await B.page.locator('label', { hasText: '아이디' }).locator('input').fill('g1edB');
    await B.page.locator('label', { hasText: '비밀번호' }).locator('input').fill(PW);
    await B.page.getByRole('button', { name: /로그인/ }).click();
    await expect(notice(B.page)).toContainText('60.070.030', { timeout: 10_000 });
    await expect(notice(B.page)).toContainText('로그인이 풀려');
    expect((await serverQ(api, qid)).findingsText).toBe('BASE53');
    await notice(B.page).getByRole('button', { name: '문항 열기' }).click();
    await expect(B.page).toHaveURL(new RegExp(`/q/${qid}$`));
    await expect(box(B.page)).toHaveValue('BASE53 auth', { timeout: 10_000 });
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('BASE53 auth');
    await expect(conflictDialog(B.page)).toHaveCount(0);
    await expect(notice(B.page)).toHaveCount(0);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('CS-08/PRE-21: 근거 메모를 저장해도 다른 편집자가 바꾼 근거 순서가 되돌아가지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 50; // 60.060.030 (근거 없음): 데모의 발췌 3, 4 를 잠시 연결한다
  const linked: { pid: number; versionId: number }[] = [];
  const B = await editor(browser, 'g1edB');
  try {
    for (const pid of [3, 4]) {
      // 연결을 잇고 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)
      const { versionId } = (await (await api.get(`/api/passages/${pid}/target`)).json()) as { versionId: number };
      const r = await api.post(`/api/passages/${pid}/links`, { data: { questionId: qid, versionId } });
      expect(r.status()).toBe(201);
      linked.push({ pid, versionId });
    }
    const order = async () =>
      ((await (await api.get(`/api/questions/${qid}/evidence`)).json()).items as { passageId?: number }[]).map(
        (it) => it.passageId,
      );
    expect(await order()).toEqual([3, 4]);

    await B.page.goto(`/q/${qid}`);
    const note = B.page.locator('.evd-note-input').first();
    await expect(note).toBeVisible({ timeout: 10_000 });

    // 다른 편집자가 순서를 바꾼다(B 화면은 옛 순서)
    const re = await api.patch(`/api/questions/${qid}/evidence`, {
      data: {
        items: [
          { type: 'passage', passageId: 4, sort: 1 },
          { type: 'passage', passageId: 3, sort: 2 },
        ],
      },
    });
    expect(re.status()).toBe(200);
    expect(await order()).toEqual([4, 3]);

    // B 가 옛 화면의 첫 카드(발췌 3)에 메모를 쓴다
    const sent = B.page.waitForRequest(
      (r) => r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/questions/${qid}/evidence`,
    );
    await note.fill('g1 메모');
    await note.blur();
    const body = (await sent).postDataJSON() as { items: Record<string, unknown>[] };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).not.toHaveProperty('sort');
    await expect(B.page.getByText(/메모 저장됨/)).toBeVisible({ timeout: 10_000 });
    expect(await order()).toEqual([4, 3]);
    const items = (await (await api.get(`/api/questions/${qid}/evidence`)).json()).items as {
      passageId?: number;
      note?: string | null;
    }[];
    expect(items.find((it) => it.passageId === 3)?.note).toBe('g1 메모');
  } finally {
    await B.ctx.close();
    for (const { pid, versionId } of linked) {
      expect((await api.delete(`/api/passages/${pid}/links/${qid}?versionId=${versionId}`)).status()).toBe(200);
    }
    await api.dispose();
  }
});
