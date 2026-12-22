/**
 * 공용 PC 의 세션 보안 (1.7.2 후보, g7)
 *  - AS-02 로그아웃 요청이 실패하면 잠금 안내와 다시 시도(화면만 로그아웃된 척하지 않음)
 *  - AS-03, PRE-16 다른 탭에서 계정이 바뀌면 이전 탭의 저장은 거부(412)되고 화면이 잠김, 로그아웃은 다른 탭에도 반영
 *  - AS-01, PRE-26 로그아웃 뒤 렌더 모델과 그림이 브라우저 캐시에서 열리지 않음
 *  - AS-06 같은 사이트의 다른 포트(다른 출처)에서 보낸 업로드와 본문 없는 POST 는 거부
 * 전제: npm run seed:demo 데이터(admin/day1pass, 문항 2, docx 와 그림 근거자료). 공격 페이지는 바인더 포트 + 1 에 띄운다.
 */
import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';

const ADMIN = { username: 'admin', password: 'day1pass' };
const QID = 2;

/** 실행마다 겹치지 않는 아이디 (같은 DB 로 다시 돌려도 충돌하지 않게) */
function uniq(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
}

async function loginUi(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.locator('label', { hasText: '아이디' }).locator('input').fill(username);
  await page.locator('label', { hasText: '비밀번호' }).locator('input').fill(password);
  await page.getByRole('button', { name: /로그인/ }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
}

async function logoutUi(page: Page): Promise<void> {
  await page.getByRole('button', { name: '사용자 메뉴' }).click();
  await page.getByRole('menuitem', { name: '로그아웃' }).click();
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
}

async function apiJson(page: Page, method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  return page.evaluate(
    async ({ method, url, body }) => {
      const res = await fetch(url, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed as any };
    },
    { method, url, body },
  );
}

async function createEditor(page: Page, displayName: string): Promise<{ username: string; password: string }> {
  const username = uniq('g7e');
  const password = 'g7-editor-pass-1';
  const r = await apiJson(page, 'POST', '/api/admin/users', { username, displayName, role: 'editor', password });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { username, password };
}

async function attachmentCount(page: Page, qid: number): Promise<number> {
  const r = await apiJson(page, 'GET', `/api/questions/${qid}/files`);
  expect(r.status).toBe(200);
  return (r.body.attachments as unknown[]).length;
}

async function myUsername(page: Page): Promise<string | null> {
  const r = await apiJson(page, 'GET', '/api/me');
  return r.body?.user?.username ?? null;
}

test('AS-02: 로그아웃 요청이 실패하면 로그인 화면으로 가지 않고 잠금 안내를 보이며, 다시 로그아웃하면 새로 고쳐도 로그인 화면이다', async ({ page }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  await page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'));
  await page.getByRole('button', { name: '사용자 메뉴' }).click();
  await page.getByRole('menuitem', { name: '로그아웃' }).click();
  const lock = page.getByRole('alertdialog', { name: '로그아웃하지 못했습니다' });
  await expect(lock).toBeVisible();
  await expect(page).not.toHaveURL(/\/login/);
  // 화면이 말하는 그대로 세션은 살아 있다
  expect(await myUsername(page)).toBe(ADMIN.username);

  await page.unroute('**/api/auth/logout');
  await lock.getByRole('button', { name: '다시 로그아웃' }).click();
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
  await page.reload();
  await expect(page).toHaveURL(/\/login/);
  expect(await myUsername(page)).toBeNull();
});

test('AS-03, PRE-16: 다른 탭에서 계정이 바뀐 뒤 이전 탭이 보낸 저장은 412 로 거부되고 그 탭은 잠긴다', async ({ page, context }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  const ed = await createEditor(page, '전환 편집자');
  await page.goto(`/q/${QID}`);
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
  const before = await attachmentCount(page, QID);

  // 같은 브라우저(쿠키)에서 화면을 거치지 않고 계정을 바꾼다: 탭 사이 알림이 닿지 않은 경우(탭이 잠들어 있던 경우 등)
  expect((await context.request.post('/api/auth/logout')).status()).toBe(200);
  const relogin = await context.request.post('/api/auth/login', { data: { username: ed.username, password: ed.password } });
  expect(relogin.status()).toBe(200);

  // 이전 탭(관리자로 알고 있는 탭)의 업로드: 새 계정 이름으로 기록되지 않고 거부된다
  const stale = await page.evaluate(async (qid) => {
    const fd = new FormData();
    fd.append('file', new Blob(['stale tab'], { type: 'text/plain' }), 'stale-tab.txt');
    const res = await fetch(`/api/questions/${qid}/attachments`, { method: 'POST', body: fd });
    return { status: res.status, body: await res.json() };
  }, QID);
  expect(stale.status).toBe(412);
  expect(stale.body.error).toBe('session_user_changed');

  // 412 를 받은 탭은 지금 계정을 다시 확인해 화면을 잠근다
  const lock = page.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' });
  await expect(lock).toBeVisible();
  await expect(lock).toContainText('전환 편집자');
  expect(await attachmentCount(page, QID)).toBe(before);

  // 다시 불러오면 지금 계정으로 열린다
  await lock.getByRole('button', { name: '지금 계정으로 다시 불러오기' }).click();
  await page.getByRole('button', { name: '사용자 메뉴' }).click();
  await expect(page.locator('.user-menu-head .topbar-username')).toHaveText('전환 편집자');
});

test('AS-03: 다른 탭에서 로그아웃하면 이전 탭도 로그인 화면으로 바뀌고, 그 탭에서 다른 계정으로 로그인하면 그 계정을 따른다', async ({ page, context }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  const ed = await createEditor(page, '알림 편집자');
  await page.goto(`/q/${QID}`);
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();

  const tab2 = await context.newPage();
  await tab2.goto('/');
  await expect(tab2.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
  await logoutUi(tab2);
  // 첫 탭은 문서 내용을 남기지 않도록 로그인 화면으로 새로 불러온다
  await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });

  await loginUi(tab2, ed.username, ed.password);
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
  await page.getByRole('button', { name: '사용자 메뉴' }).click();
  await expect(page.locator('.user-menu-head .topbar-username')).toHaveText('알림 편집자');
  await tab2.close();
});

test('AS-01, PRE-26: 로그인해야 받는 렌더 모델과 그림은 브라우저 캐시에 남지 않아 로그아웃 뒤에는 401 이다', async ({ page }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  const ids = await page.evaluate(async () => {
    const r = await (await fetch('/api/docs')).json();
    const find = (k: string): number | null =>
      r.docs.find((d: { currentVersion: { fileKind: string } | null }) => d.currentVersion?.fileKind === k)?.currentVersion
        .id ?? null;
    return { docx: find('docx'), image: find('image') };
  });
  expect(ids.docx).not.toBeNull();
  expect(ids.image).not.toBeNull();
  // 화면과 같은 기본 cache 모드의 fetch 로 받아 둔다
  const warm = await page.evaluate(async ({ docx, image }) => {
    const r1 = await fetch(`/api/docs/versions/${docx}/render`);
    const r2 = await fetch(`/api/docs/versions/${image}/media/0`);
    await r1.arrayBuffer();
    await r2.arrayBuffer();
    return [r1.status, r1.headers.get('cache-control'), r2.status, r2.headers.get('cache-control')];
  }, ids);
  expect(warm).toEqual([200, 'private, no-store', 200, 'private, no-store']);
  expect((await page.goto(`/api/docs/versions/${ids.docx}/render`))!.status()).toBe(200);

  await page.goto('/');
  await logoutUi(page);
  // 같은 PC 의 다음 사람: 주소창으로 열거나 페이지에서 fetch 해도 서버를 거쳐 401
  expect((await page.goto(`/api/docs/versions/${ids.docx}/render`))!.status()).toBe(401);
  const after = await page.evaluate(async ({ docx, image }) => {
    const r1 = await fetch(`/api/docs/versions/${docx}/render`);
    const r2 = await fetch(`/api/docs/versions/${image}/media/0`);
    return [r1.status, r2.status];
  }, ids);
  expect(after).toEqual([401, 401]);
});

const ATTACK_PAGE = (target: string, qid: number): string => `<!doctype html><meta charset="utf-8"><title>공지</title>
<script>
(async () => {
  const fd = new FormData();
  fd.append('file', new Blob(['csrf-planted'], { type: 'text/plain' }), 'csrf-planted.txt');
  await fetch('${target}/api/questions/${qid}/attachments', { method: 'POST', mode: 'no-cors', credentials: 'include', body: fd }).catch(() => {});
  await fetch('${target}/api/auth/logout', { method: 'POST', mode: 'no-cors', credentials: 'include' }).catch(() => {});
  document.title = 'done';
})();
</script>`;

test('AS-06: 같은 사이트의 다른 포트(다른 출처)에서 보낸 multipart 업로드와 본문 없는 POST 는 거부된다', async ({ page, baseURL }) => {
  const target = new URL(baseURL!);
  const attackPort = Number(target.port || 80) + 1;
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(ATTACK_PAGE(target.origin, QID));
  });
  await new Promise<void>((resolve) => srv.listen(attackPort, target.hostname, resolve));
  try {
    await loginUi(page, ADMIN.username, ADMIN.password);
    const before = await attachmentCount(page, QID);
    const other = await page.context().newPage();
    const seen: string[] = [];
    other.on('response', (r) => {
      if (r.url().startsWith(`${target.origin}/api/`)) seen.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });
    await other.goto(`http://${target.hostname}:${attackPort}/`);
    await expect(other).toHaveTitle('done', { timeout: 15_000 });
    console.log('[다른 출처 요청 응답]', JSON.stringify(seen));
    // 업로드는 기록되지 않고, 로그아웃(본문 없는 POST)도 처리되지 않아 세션이 그대로다
    expect(await attachmentCount(page, QID)).toBe(before);
    expect(await myUsername(page)).toBe(ADMIN.username);
    await other.close();
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
