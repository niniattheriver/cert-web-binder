/**
 * 자유형식 문서 삭제와 연도 사이 공유 E2E (ANC-07, PRE-23, cycle-scope-3).
 * - 이전 화면에서 삭제: 그사이 다른 사용자가 제목을 바꾸고 다른 문항에도 이었으면 지우지 않고 알린다. 최신 내용을 불러온 뒤의
 *   삭제 확인에는 최신 제목과 연결 문항이 나온다.
 * - 두 연도 문항이 함께 쓰는 문서: 편집 화면이 함께 쓰는 연도를 알리고, 고를 연도를 저장 요청에 싣는다(연도 분리는
 *   server/src/routes/richdocs-cycles.integration.test.ts 가 본다. 데모 시드는 한 연도라 상세 응답을 바꿔 흉내 낸다).
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 만든 문서는 끝에서 지운다(소프트 삭제).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { removeRichDoc } from './richdoc-util'; // 삭제에는 화면이 본 값이 모두 있어야 한다(ANC-07)

const expect = baseExpect.configure({ timeout: 15_000 });

async function login(page: Page): Promise<void> {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearCard = page.locator('.year-card.is-current');
  await expect(idField.or(yearCard).first()).toBeVisible({ timeout: 30_000 });
  if (await idField.isVisible()) {
    await idField.fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearCard).toBeVisible({ timeout: 30_000 });
}

const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

test('이전 화면에서 삭제: 그사이 바뀐 제목과 연결을 지우지 않고, 최신 내용을 확인한 뒤 다시 묻는다', async ({ page }) => {
  await login(page);
  const created = await page.request.post('/api/richdocs', {
    data: { title: 'V-e2e 이전 제목', contentJson: para('삭제 시험'), contentPlain: '삭제 시험', questionId: 8 },
  });
  expect(created.status()).toBe(201);
  const id = ((await created.json()) as { id: number }).id;
  const q9 = (await (await page.request.get('/api/questions/9')).json()) as { questionNo?: string; question_no?: string };
  const q9No = String(q9.questionNo ?? q9.question_no ?? '');
  try {
    await page.goto(`/rich/${id}`);
    await expect(page.locator('.re-title-input')).toHaveValue('V-e2e 이전 제목');

    // 다른 사용자: 제목을 바꾸고 다른 문항에도 잇는다
    expect((await page.request.patch(`/api/richdocs/${id}`, { data: { rowVersion: 1, title: 'V-e2e 바뀐 제목' } })).status()).toBe(200);
    expect((await page.request.post(`/api/richdocs/${id}/links`, { data: { questionId: 9 } })).status()).toBe(201);

    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.accept();
    });
    await page.locator('.re-del-btn').click();
    await expect(page.locator('.save-status.is-error')).toContainText('삭제하지 않았습니다');
    expect(dialogs[0]).toContain('V-e2e 이전 제목');
    // 아무것도 지워지지 않았다
    const still = await page.request.get(`/api/richdocs/${id}`);
    expect(still.status()).toBe(200);
    expect(((await still.json()) as { questions: unknown[] }).questions).toHaveLength(2);

    // 최신 내용을 불러오면 삭제 확인에 최신 제목과 두 문항이 나온다
    await page.getByRole('button', { name: '다른 사용자가 저장한 내용 불러오기' }).click();
    await expect(page.locator('.re-title-input')).toHaveValue('V-e2e 바뀐 제목');
    await expect(page.locator('.re-linked-item')).toHaveCount(2);
    await page.locator('.re-del-btn').click();
    await expect(page).toHaveURL(/\/q\/\d+/);
    expect(dialogs[1]).toContain('V-e2e 바뀐 제목');
    expect(dialogs[1]).toContain('연결된 문항 2개');
    expect(dialogs[1]).toContain('50.030.010');
    if (q9No) expect(dialogs[1]).toContain(q9No);
    expect((await page.request.get(`/api/richdocs/${id}`)).status()).toBe(404);
  } finally {
    await removeRichDoc(page, id);
  }
});

test('두 연도 문항이 함께 쓰는 문서: 편집 화면이 연도를 알리고, 고른 연도를 저장 요청에 싣는다', async ({ page }) => {
  await login(page);
  const created = await page.request.post('/api/richdocs', {
    data: { title: 'V-e2e 함께 쓰는 문서', contentJson: para('함께 쓰는 본문'), contentPlain: '함께 쓰는 본문', questionId: 8 },
  });
  expect(created.status()).toBe(201);
  const doc = (await created.json()) as { id: number; questions: Array<Record<string, unknown>> };
  const id = doc.id;
  const real = doc.questions[0];
  // 상세 응답에 다음 연도로 이월된 같은 번호의 문항을 하나 더 끼워 넣는다
  const nextYear = { ...real, questionId: 999_999, cycleId: 999, year: Number(real.year ?? 2026) + 1, cycleName: '다음 연도' };
  await page.route(`**/api/richdocs/${id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const r = await route.fetch();
    const body = (await r.json()) as Record<string, unknown>;
    await route.fulfill({ response: r, json: { ...body, questions: [real, nextYear], editCycleId: 999 } });
  });
  const patches: Array<Record<string, unknown>> = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && req.url().endsWith(`/api/richdocs/${id}`)) patches.push(req.postDataJSON() as Record<string, unknown>);
  });
  try {
    await page.goto(`/rich/${id}`);
    const banner = page.locator('.re-shared-years');
    await expect(banner).toContainText(`${String(real.year)}년`);
    await expect(banner).toContainText(`${String(nextYear.year)}년`);
    const select = banner.locator('select');
    await expect(select).toHaveValue('999');
    // 연결 목록의 문항 번호마다 연도가 붙는다
    await expect(page.locator('.re-linked-item .re-linked-year')).toHaveText([`${String(real.year)}년`, `${String(nextYear.year)}년`]);

    // 고칠 연도를 앞 연도로 바꾸고 고친다: 저장 요청에 그 연도가 실린다
    await select.selectOption(String(real.cycleId));
    const editor = page.locator('.re-editor .ProseMirror');
    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 고침');
    await expect(page.locator('.save-status')).toContainText('저장됨', { timeout: 10_000 });
    expect(patches.at(-1)?.cycleId).toBe(real.cycleId);
  } finally {
    await page.unroute(`**/api/richdocs/${id}`);
    await removeRichDoc(page, id);
  }
});
