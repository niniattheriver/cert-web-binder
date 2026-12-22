/**
 * 자유형식 문서 편집기의 자동 저장(1.2초)과 로그아웃, 충돌, 새로 고침이 겹칠 때(v1.7.2, 3차 병합).
 * 문항 화면의 저장 줄(saveQueue.ts)과 보관함을 편집기도 쓴다: 로그아웃은 기다리던 저장부터 보내고, 그 저장이 거절돼도 글을 버리지
 * 않는다. 예전에는 마지막 저장이 로그아웃 뒤에 나가 401 을 받고 사라졌다.
 * 전제: 데모 시드(admin / day1pass). 문서는 시험마다 만들고(문항 50.030.010, id 8) 끝에 지운다.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { adminApi, editor, notice, signInUi } from './fix3-w3a-edit-helpers';
import { removeRichDoc } from './richdoc-util';

const QID = 8;

const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function createDoc(api: APIRequestContext, title: string): Promise<number> {
  const r = await api.post('/api/richdocs', { data: { title, contentJson: para('BASE'), contentPlain: 'BASE', questionId: QID } });
  expect(r.status()).toBe(201);
  return ((await r.json()) as { id: number }).id;
}

async function serverDoc(api: APIRequestContext, id: number): Promise<{ contentPlain: string; rowVersion: number }> {
  return (await api.get(`/api/richdocs/${id}`)).json();
}

/** 다른 사용자(관리자)가 먼저 저장한다 */
async function saveAsAdmin(api: APIRequestContext, id: number, text: string): Promise<void> {
  const { rowVersion } = await serverDoc(api, id);
  expect((await api.patch(`/api/richdocs/${id}`, { data: { rowVersion, contentJson: para(text), contentPlain: text } })).status()).toBe(200);
}

const area = (p: Page) => p.locator('.re-editor .ProseMirror');
const banner = (p: Page) => p.locator('.re-conflict');
const status = (p: Page) => p.locator('.re-head .save-status');

async function openDoc(p: Page, id: number, text = 'BASE'): Promise<void> {
  await p.goto(`/rich/${id}?question=${QID}`);
  await expect(area(p)).toContainText(text, { timeout: 15_000 });
  await expect(area(p)).toHaveAttribute('contenteditable', 'true');
}

async function typeAtEnd(p: Page, text: string): Promise<void> {
  await area(p).locator('p').last().click();
  await p.keyboard.press('End');
  await p.keyboard.type(text);
}

async function clickLogout(p: Page): Promise<void> {
  await p.getByRole('button', { name: '사용자 메뉴' }).click();
  await p.getByRole('menuitem', { name: '로그아웃' }).click();
}

const parkedDocs = (p: Page): Promise<unknown[]> =>
  p.evaluate(() => JSON.parse(sessionStorage.getItem('cwb-unsaved-richdocs') ?? '[]') as unknown[]);

test('편집기에 쓰자마자 로그아웃해도 세션을 끝내기 전에 저장되고, 다시 로그인하면 그 글이 있다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const id = await createDoc(api, '로그아웃 직전 글');
  const A = await editor(browser, 'w3aA');
  try {
    await openDoc(A.page, id);
    const calls: string[] = [];
    A.page.on('response', (r) => {
      const path = new URL(r.url()).pathname;
      if (path === `/api/richdocs/${id}` && r.request().method() === 'PATCH') calls.push(`save ${r.status()}`);
      if (path === '/api/auth/logout') calls.push(`logout ${r.status()}`);
    });
    await typeAtEnd(A.page, ' last words');
    await clickLogout(A.page);
    await expect(A.page).toHaveURL(/\/login/, { timeout: 10_000 });
    expect((await serverDoc(api, id)).contentPlain).toBe('BASE last words');
    expect(calls).toEqual(['save 200', 'logout 200']);
    expect(await parkedDocs(A.page)).toEqual([]);

    await signInUi(A.page, 'w3aA');
    await expect(notice(A.page)).toHaveCount(0);
    await openDoc(A.page, id, 'BASE last words');
  } finally {
    await A.ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});

test('로그아웃하며 보낸 마지막 저장이 다른 사용자의 저장과 부딪쳐도 글을 버리지 않는다: 다시 로그인하면 알리고, 문서를 열면 되살려 고르게 한다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const id = await createDoc(api, '충돌한 채 로그아웃');
  const A = await editor(browser, 'w3aA');
  try {
    await openDoc(A.page, id);
    await saveAsAdmin(api, id, 'OTHER');
    await typeAtEnd(A.page, ' mine');
    await clickLogout(A.page);
    await expect(A.page).toHaveURL(/\/login/, { timeout: 10_000 });
    expect((await serverDoc(api, id)).contentPlain).toBe('OTHER');

    // 같은 탭에서 다른 사람이 로그인하면(마지막에 보던 이 문서로 돌아온다) 그 글도 알림도 보이지 않는다
    await signInUi(A.page, 'w3aB');
    await expect(area(A.page)).toContainText('OTHER', { timeout: 15_000 });
    await expect(area(A.page)).not.toContainText('mine');
    await expect(banner(A.page)).toHaveCount(0);
    await expect(notice(A.page)).toHaveCount(0);
    await clickLogout(A.page);
    await expect(A.page).toHaveURL(/\/login/, { timeout: 10_000 });

    // 쓴 사람이 로그인하면 그 문서에서 글이 되살아나고 충돌 안내가 뜬다
    await signInUi(A.page, 'w3aA');
    await expect(banner(A.page)).toContainText('다른 사용자가 먼저 저장했습니다', { timeout: 15_000 });
    await expect(area(A.page)).toContainText('BASE mine');
    // 고르지 않고 다른 화면으로 가면 알림에 남고, 거기서 문서를 열어도 같다
    await A.page.goto('/c/1');
    await expect(notice(A.page)).toContainText(
      '자유형식 문서 「충돌한 채 로그아웃」의 내용을 저장하지 못했습니다: 다른 사용자가 먼저 저장했습니다.',
    );
    await notice(A.page).getByRole('button', { name: '문서 열기' }).click();
    await expect(banner(A.page)).toContainText('다른 사용자가 먼저 저장했습니다', { timeout: 15_000 });
    await expect(area(A.page)).toContainText('BASE mine');
    await expect(notice(A.page)).toHaveCount(0);
    expect((await serverDoc(api, id)).contentPlain).toBe('OTHER'); // 고르기 전에는 덮지 않는다

    await banner(A.page).getByRole('button', { name: '내 내용으로 덮어쓰기' }).click();
    await expect(status(A.page)).toContainText('저장됨');
    expect((await serverDoc(api, id)).contentPlain).toBe('BASE mine');
    expect(await parkedDocs(A.page)).toEqual([]);
  } finally {
    await A.ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});

test('저장이 오래 걸려도 로그아웃을 오래 막지 않고, 다시 로그인하면 남은 글이 스스로 저장된다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const id = await createDoc(api, '느린 저장');
  const A = await editor(browser, 'w3aA');
  try {
    await openDoc(A.page, id);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await A.page.route(`**/api/richdocs/${id}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await held; // 이때 보낸 저장은 서버에 닿지 않는다
      await route.abort().catch(() => {});
    });
    await typeAtEnd(A.page, ' slow');
    await clickLogout(A.page);
    await expect(A.page).toHaveURL(/\/login/, { timeout: 8_000 });
    release();
    await A.page.unroute(`**/api/richdocs/${id}`);
    expect((await serverDoc(api, id)).contentPlain).toBe('BASE');

    // 로그아웃한 화면은 마지막에 보던 문서로 돌아간다. 빈 화면을 거쳐 새로 연 로그인 화면은 연도 화면으로 간다: 문서를 열지 않아도 다시 보낸다
    await A.page.goto('about:blank');
    await A.page.goto('/login');
    await signInUi(A.page, 'w3aA');
    await expect(A.page.locator('.year-card').first()).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await serverDoc(api, id)).contentPlain, { timeout: 10_000 }).toBe('BASE slow');
    await expect.poll(async () => parkedDocs(A.page)).toEqual([]);
    await expect(notice(A.page)).toHaveCount(0);
  } finally {
    await A.ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});

test('충돌을 정하지 않고 편집기를 떠나면 알림에 남고, 버리기로 지운다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const id = await createDoc(api, '충돌한 채 떠남');
  const A = await editor(browser, 'w3aA');
  try {
    await A.page.goto('/c/1');
    await expect(A.page.locator('.qrow-body').first()).toBeVisible();
    await openDoc(A.page, id);
    await saveAsAdmin(api, id, 'OTHER');
    await typeAtEnd(A.page, ' mine');
    await expect(banner(A.page)).toBeVisible({ timeout: 10_000 });
    await expect(notice(A.page)).toHaveCount(0); // 그 문서를 보고 있는 동안은 편집기의 안내로 충분하다
    await A.page.getByRole('button', { name: '← 돌아가기' }).click();
    await expect(A.page).toHaveURL(/\/c\/1$/);
    await expect(notice(A.page)).toContainText('「충돌한 채 떠남」');
    A.page.once('dialog', (d) => void d.accept());
    await notice(A.page).getByRole('button', { name: '버리기' }).click();
    await expect(notice(A.page)).toHaveCount(0);
    expect(await parkedDocs(A.page)).toEqual([]);
    expect((await serverDoc(api, id)).contentPlain).toBe('OTHER');
  } finally {
    await A.ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});

test('쓰자마자 새로 고쳐도 글이 남고, 내 저장을 남의 저장으로 여기지 않는다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const id = await createDoc(api, '새로 고침');
  const A = await editor(browser, 'w3aA');
  try {
    await openDoc(A.page, id);
    // 서버가 고쳐 담는 것(제목의 끝 빈칸, 받지 않는 주소의 링크)도 남의 저장으로 여기지 않는다
    await A.page.getByRole('textbox', { name: '문서 제목' }).fill('새로 고침 ');
    await area(A.page).evaluate((el) => {
      const { editor: ed } = el as unknown as { editor: { commands: { insertContentAt: (pos: number, c: unknown) => void } } };
      ed.commands.insertContentAt(5, {
        type: 'text',
        text: ' reload',
        marks: [{ type: 'link', attrs: { href: 'ftp://files.example/a' } }],
      });
    });
    await A.page.reload();
    await expect(area(A.page)).toContainText('BASE reload', { timeout: 15_000 });
    await expect.poll(async () => (await serverDoc(api, id)).contentPlain, { timeout: 10_000 }).toBe('BASE reload');
    await expect(banner(A.page)).toHaveCount(0);
    await expect.poll(async () => parkedDocs(A.page)).toEqual([]);
    // 이어 쓴 글도 충돌 없이 저장된다
    await typeAtEnd(A.page, ' more');
    await expect.poll(async () => (await serverDoc(api, id)).contentPlain, { timeout: 10_000 }).toBe('BASE reload more');
    await expect(banner(A.page)).toHaveCount(0);
  } finally {
    await A.ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});

test('저장의 답이 늦는 사이 이어 써도 앞 저장과 충돌하지 않는다: 하나씩 차례로 보낸다', async ({ browser, playwright, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const id = await createDoc(api, '늦은 답');
  const A = await editor(browser, 'w3aA');
  try {
    await openDoc(A.page, id);
    const answers: number[] = [];
    let first = true;
    await A.page.route(`**/api/richdocs/${id}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      const slow = first;
      first = false;
      const res = await route.fetch();
      if (slow) await new Promise((r) => setTimeout(r, 3_000));
      answers.push(res.status());
      await route.fulfill({ response: res });
    });
    const sent = A.page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith(`/api/richdocs/${id}`));
    await typeAtEnd(A.page, ' one');
    await sent;
    await A.page.keyboard.type(' two'); // 첫 저장의 답(3초)이 오기 전에 자동 저장이 또 걸린다
    await expect.poll(async () => (await serverDoc(api, id)).contentPlain, { timeout: 15_000 }).toBe('BASE one two');
    await expect(status(A.page)).toContainText('저장됨');
    expect(answers).toEqual([200, 200]);
    await expect(banner(A.page)).toHaveCount(0);
  } finally {
    await A.ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});
