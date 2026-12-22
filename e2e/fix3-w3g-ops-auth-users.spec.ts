/**
 * 계정 관리 화면 (1.7.2, w3g-ops-auth)
 *  - V10-WALKTHROUGH-02 열람자를 골랐다가 편집자로 되돌리면 화면이 채운 만료일(7일 뒤)도 함께 지운다.
 *    직접 고른 만료일은 그대로 둔다. 목록의 역할 칸도 같다
 *  - U-users-confirm 줄을 잘못 눌러 동료의 비밀번호를 바꾸거나 계정을 끄지 않게, 누구의 계정이고 무엇이 달라지는지 먼저 묻는다
 * 전제: npm run seed:demo 데이터(admin/day1pass). 계정은 실행마다 새 아이디로 만든다.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';

const ADMIN = { username: 'admin', password: 'day1pass' };

/** 실행마다 겹치지 않는 아이디 (같은 DB 로 다시 돌려도 충돌하지 않게) */
function uniq(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
}

async function openUsers(page: Page): Promise<void> {
  await page.goto('/login');
  await page.locator('label', { hasText: '아이디' }).locator('input').fill(ADMIN.username);
  await page.locator('label', { hasText: '비밀번호' }).locator('input').fill(ADMIN.password);
  await page.getByRole('button', { name: /로그인/ }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto('/users');
}

/** 오늘부터 n일 뒤 YYYY-MM-DD (화면을 연 PC 시각 기준) */
function dateAfter(page: Page, days: number): Promise<string> {
  return page.evaluate((n) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    const p = (v: number) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }, days);
}

async function openForm(page: Page, username: string, displayName: string): Promise<{ form: Locator; role: Locator; expiry: Locator }> {
  await page.getByRole('button', { name: '+ 계정 만들기' }).click();
  const form = page.locator('form.user-form');
  await form.locator('label', { hasText: '아이디' }).locator('input').fill(username);
  await form.locator('label', { hasText: '이름' }).locator('input').fill(displayName);
  return {
    form,
    role: form.locator('label', { hasText: '역할' }).locator('select'),
    expiry: form.locator('label', { hasText: '만료일' }).locator('input'),
  };
}

function userRow(page: Page, username: string): Locator {
  return page.locator('table.simple-table tbody tr', { hasText: username });
}

test('V10-WALKTHROUGH-02: 열람자를 골랐다가 편집자로 되돌리면 채워 둔 만료일이 지워지고 만료 없는 편집자가 된다', async ({ page }) => {
  await openUsers(page);
  const username = uniq('w3gu');
  const { form, role, expiry } = await openForm(page, username, '시험 편집 담당');
  await role.selectOption('viewer');
  await expect(expiry).toHaveValue(await dateAfter(page, 7));
  await role.selectOption('editor');
  await expect(expiry).toHaveValue('');
  // 다시 열람자를 고르면 다시 채운다
  await role.selectOption('viewer');
  await expect(expiry).toHaveValue(await dateAfter(page, 7));
  await role.selectOption('editor');
  await form.getByRole('button', { name: '계정 만들기' }).click();
  await expect(page.locator('.issued-pw')).toContainText(username);
  const row = userRow(page, username);
  await expect(row.locator('select')).toHaveValue('editor');
  await expect(row.locator('.user-expiry')).toContainText('없음');
});

test('V10-WALKTHROUGH-02: 관리자가 직접 고른 만료일은 역할을 바꿔도 지우지 않는다', async ({ page }) => {
  await openUsers(page);
  const { role, expiry } = await openForm(page, uniq('w3gk'), '시험 임시 편집자');
  const typed = await dateAfter(page, 30);
  await expiry.fill(typed);
  await role.selectOption('viewer');
  await expect(expiry).toHaveValue(typed);
  await role.selectOption('editor');
  await expect(expiry).toHaveValue(typed);
  // 채워 준 날짜를 고친 것도 직접 고른 날짜다
  await expiry.fill('');
  await role.selectOption('viewer');
  await expect(expiry).toHaveValue(await dateAfter(page, 7));
  const changed = await dateAfter(page, 3);
  await expiry.fill(changed);
  await role.selectOption('editor');
  await expect(expiry).toHaveValue(changed);
});

test('V10-WALKTHROUGH-02: 목록에서 역할을 열람자로 바꿨다가 되돌려도 화면이 함께 정한 만료일은 사라진다', async ({ page }) => {
  await openUsers(page);
  const username = uniq('w3gr');
  const { form } = await openForm(page, username, '시험 되돌리기');
  await form.getByRole('button', { name: '계정 만들기' }).click();
  await expect(page.locator('.issued-pw')).toContainText(username);
  const row = userRow(page, username);
  await expect(row.locator('.user-expiry')).toContainText('없음');
  await row.locator('select').selectOption('viewer');
  await expect(row.locator('.user-expiry')).toContainText(await dateAfter(page, 7));
  await row.locator('select').selectOption('editor');
  await expect(row.locator('select')).toHaveValue('editor');
  await expect(row.locator('.user-expiry')).toContainText('없음');
});

test('U-users-confirm: 비밀번호 재설정과 비활성화는 누구의 계정이고 무엇이 달라지는지 알리고, 확인해야 한다', async ({ page }) => {
  await openUsers(page);
  const username = uniq('w3gc');
  const name = '시험 확인 담당';
  const { form } = await openForm(page, username, name);
  await form.getByRole('button', { name: '계정 만들기' }).click();
  await expect(page.locator('.issued-pw')).toContainText(username);
  const row = userRow(page, username);
  const sent: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() !== 'GET' && path.startsWith('/api/admin/users/')) sent.push(`${r.method()} ${path.replace(/\d+/, 'N')}`);
  });
  const asked: string[] = [];
  let accept = false;
  page.on('dialog', (d) => {
    asked.push(d.message());
    void (accept ? d.accept() : d.dismiss());
  });

  // 취소하면 아무 일도 없다
  await row.getByRole('button', { name: '비밀번호 재설정' }).click();
  await row.getByRole('button', { name: '비활성화' }).click();
  expect(asked).toHaveLength(2);
  for (const text of asked) expect(text).toContain(`${name}(${username})`);
  expect(asked[0]).toContain('로그아웃');
  expect(asked[1]).toContain('로그인할 수 없');
  await expect(row).toContainText('활성');
  expect(sent).toEqual([]);

  accept = true;
  await row.getByRole('button', { name: '비밀번호 재설정' }).click();
  await expect(page.locator('.issued-pw')).toContainText('새 비밀번호');
  await row.getByRole('button', { name: '비활성화' }).click();
  await expect(row.locator('td').nth(3)).toHaveText('비활성');
  expect(asked).toHaveLength(4);
  // 다시 켜는 것은 잃는 것이 없어 묻지 않는다
  await row.getByRole('button', { name: '활성화', exact: true }).click();
  await expect(row.locator('td').nth(3)).toHaveText('활성');
  expect(asked).toHaveLength(4);
  expect(sent).toEqual(['POST /api/admin/users/N/reset-password', 'PATCH /api/admin/users/N', 'PATCH /api/admin/users/N']);

  // 자기 계정: 이 화면의 로그인은 남는다고 알린다
  accept = false;
  await userRow(page, ADMIN.username).first().getByRole('button', { name: '비밀번호 재설정' }).click();
  expect(asked[4]).toContain('이 화면');
});
