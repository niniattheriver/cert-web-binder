/**
 * 계정 관리 화면과 비밀번호 변경 창 (1.7.2 후보, g7)
 *  - UI-07 비밀번호 변경 창: 열면 현재 비밀번호 칸에 초점, Esc 로 닫힘
 *  - UI-08 편집자가 /users, /admin 을 열면 안내만 보이고 관리자 API 를 부르지 않음
 *  - ROLE-02 열람자(심사위원 임시 계정)는 만료일 필수, 기본 7일 뒤
 *  - 비보안 연결(http://IP)에서도 초기 비밀번호 [복사]가 되고 결과를 알려 줌
 * 전제: npm run seed:demo 데이터(admin/day1pass). 계정은 실행마다 새 아이디로 만든다.
 */
import { test, expect, type Page } from '@playwright/test';

const ADMIN = { username: 'admin', password: 'day1pass' };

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

test('UI-07: 비밀번호 변경 창은 열자마자 현재 비밀번호 칸에 초점이 가고 Esc 로 닫힌다', async ({ page }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  await page.getByRole('button', { name: '사용자 메뉴' }).click();
  await page.getByRole('menuitem', { name: '비밀번호 변경' }).click();
  const dlg = page.getByRole('dialog', { name: '비밀번호 변경' });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByLabel('현재 비밀번호')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
});

test('UI-08: 편집자가 /users, /admin 을 열면 안내만 보이고 관리자 API 를 부르지 않는다', async ({ page }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  const username = uniq('g7e');
  const password = 'g7-editor-pass-1';
  const created = await apiJson(page, 'POST', '/api/admin/users', { username, displayName: '시험 편집자', role: 'editor', password });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await page.context().clearCookies();
  await loginUi(page, username, password);

  const adminCalls: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/admin/')) adminCalls.push(`${req.method()} ${req.url()}`);
  });
  await page.goto('/users');
  await expect(page.getByText('이 화면은 관리자만 볼 수 있습니다.')).toBeVisible();
  await page.goto('/admin');
  await expect(page.getByText('관리자 전용 화면입니다.')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(adminCalls).toEqual([]);
});

test('ROLE-02: 열람자를 고르면 만료일(필수)이 7일 뒤로 채워지고, 만료일 없는 열람자는 서버도 거부한다', async ({ page }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  await page.goto('/users');
  await page.getByRole('button', { name: '+ 계정 만들기' }).click();
  const form = page.locator('form.user-form');
  const username = uniq('g7v');
  await form.locator('label', { hasText: '아이디' }).locator('input').fill(username);
  await form.locator('label', { hasText: '이름' }).locator('input').fill('시험 심사위원');
  await form.locator('label', { hasText: '역할' }).locator('select').selectOption('viewer');
  const expected = await page.evaluate(() => {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    const p = (v: number) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  });
  await expect(form.locator('label', { hasText: '만료일(필수)' }).locator('input')).toHaveValue(expected);
  await form.getByRole('button', { name: '계정 만들기' }).click();
  await expect(page.locator('.issued-pw')).toContainText(username);
  const row = page.locator('table.simple-table tbody tr', { hasText: username });
  await expect(row.locator('select')).toHaveValue('viewer');
  // 열람자는 만료일을 없앨 수 없다
  await expect(row.getByRole('button', { name: '해제' })).toHaveCount(0);

  const noExpiry = await apiJson(page, 'POST', '/api/admin/users', {
    username: uniq('g7x'),
    displayName: '만료 없는 열람자',
    role: 'viewer',
  });
  expect(noExpiry.status).toBe(400);
  expect(noExpiry.body.error).toBe('viewer_expiry_required');
});

test('비보안 연결(http://IP)처럼 navigator.clipboard 가 없어도 초기 비밀번호 [복사]가 되고 결과를 알려 준다', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, get: () => false });
    Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => undefined });
    const orig = Document.prototype.execCommand;
    Document.prototype.execCommand = function (this: Document, cmd: string, ui?: boolean, value?: string): boolean {
      if (cmd === 'copy') {
        const el = document.activeElement;
        (window as unknown as { __copied?: string }).__copied =
          el instanceof HTMLTextAreaElement ? el.value.slice(el.selectionStart, el.selectionEnd) : '';
      }
      return orig.call(this, cmd, ui, value);
    };
  });
  await loginUi(page, ADMIN.username, ADMIN.password);
  await page.goto('/users');
  await page.getByRole('button', { name: '+ 계정 만들기' }).click();
  const form = page.locator('form.user-form');
  const username = uniq('g7c');
  await form.locator('label', { hasText: '아이디' }).locator('input').fill(username);
  await form.locator('label', { hasText: '이름' }).locator('input').fill('복사 시험');
  await form.getByRole('button', { name: '계정 만들기' }).click();
  const issued = page.locator('.issued-pw');
  await expect(issued).toContainText(username);
  const password = (await issued.locator('code').innerText()).trim();
  expect(password.length).toBeGreaterThanOrEqual(8);
  await issued.getByRole('button', { name: '복사' }).click();
  await expect(issued.getByRole('status')).toHaveText('복사했습니다.');
  expect(await page.evaluate(() => (window as unknown as { __copied?: string }).__copied)).toBe(password);
});
