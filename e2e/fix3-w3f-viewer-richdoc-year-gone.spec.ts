/**
 * R2-05: 여러 연도가 함께 쓰던 자유형식 문서에서 화면이 고른 연도의 연결이 그사이 사라졌으면 저장하지 않고 알린다.
 * 데모 시드는 한 연도라, 상세 응답에 다음 연도 문항을 끼워 넣어(이 연도는 서버의 문서에 이어져 있지 않다) 고른 연도가
 * 사라진 상태를 만든다. 편집 화면이 그 연도로 저장하면 서버는 409(reason edit_year_not_linked)이고, 화면은 그 사실을 알리며
 * [내 내용으로 덮어쓰기]를 보이지 않는다. 서버의 문서(2026 근거)는 바뀌지 않는다.
 * 두 연도를 실제로 만들어 하는 시험은 fix3-w3f-viewer-two-years.spec.ts.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { removeRichDoc } from './richdoc-util';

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

interface Created {
  id: number;
  questions: Array<Record<string, unknown>>;
}

async function createDoc(page: Page, title: string, paragraphs: string[] = ['원래 본문']): Promise<Created> {
  const contentJson = { type: 'doc', content: paragraphs.map((t) => para(t).content[0]) };
  const r = await page.request.post('/api/richdocs', {
    data: { title, contentJson, contentPlain: paragraphs.join('\n'), questionId: 8 },
  });
  expect(r.status()).toBe(201);
  return (await r.json()) as Created;
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  const editor = page.locator('.re-editor .ProseMirror[contenteditable="true"]');
  await editor.locator('p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

test('고른 연도가 이 문서에 없으면 저장하지 않고 알리며, 덮어쓰기를 내놓지 않는다 (R2-05)', async ({ page }) => {
  await login(page);
  // 화면을 넘는 긴 문서: 아래쪽을 고치던 중에도 안내가 보여야 한다
  const lines = Array.from({ length: 60 }, (_, i) => `본문 ${i + 1}`);
  const { id, questions } = await createDoc(page, 'R2-05 e2e', lines);
  const real = questions[0]!;
  const year = Number(real.year ?? 2026) + 1;
  const gone = { ...real, questionId: 999_999, cycleId: 999, year, cycleName: '다음 연도' };
  await page.route(`**/api/richdocs/${id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const r = await route.fetch();
    const body = (await r.json()) as Record<string, unknown>;
    await route.fulfill({ response: r, json: { ...body, questions: [real, gone], editCycleId: 999 } });
  });
  try {
    await page.goto(`/rich/${id}`);
    await expect(page.locator('.re-shared-years select')).toHaveValue('999');
    await typeAtEnd(page, ' 다음 연도용 고침');
    const banner = page.locator('.re-banner[role=alert]');
    await expect(banner).toContainText(`${year}년 문항은 이제 이 문서를 근거로 쓰지 않습니다`);
    await expect(banner).toContainText('저장하지 않았습니다');
    await expect(banner).toBeInViewport();
    await expect(banner.getByRole('button', { name: '내 내용으로 덮어쓰기' })).toHaveCount(0);
    // 지금 근거를 보러 가는 길: 그 연도 문항을 새 탭으로 연다(적던 글은 이 탭에 남는다)
    const link = banner.getByRole('link', { name: `${year}년 50.030.010 열기` });
    await expect(link).toHaveAttribute('href', '/q/999999');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(page.locator('.re-editor .ProseMirror')).toContainText('다음 연도용 고침');
    // 이미 사실이 아닌 '함께 씁니다' 띠는 치운다
    await expect(page.locator('.re-shared-years')).toHaveCount(0);

    // 자동 저장은 멈추고 서버의 문서는 그대로다
    await page.keyboard.type(' 더 적음');
    await page.waitForTimeout(1_800);
    await page.unroute(`**/api/richdocs/${id}`);
    const server = (await (await page.request.get(`/api/richdocs/${id}`)).json()) as { contentPlain: string; rowVersion: number };
    expect(server.contentPlain).toBe(lines.join('\n'));
    expect(server.rowVersion).toBe(1);

    // 다른 연도의 문서를 여는 것은 어느 연도 것인지 알고 고른다
    await banner.getByRole('button', { name: `다른 사용자가 저장한 내용 불러오기(${year - 1}년 문항의 문서)` }).click();
    await expect(banner).toHaveCount(0);
    await expect(page.locator('.re-editor .ProseMirror')).not.toContainText('다음 연도용 고침');
  } finally {
    await page.unroute(`**/api/richdocs/${id}`);
    await removeRichDoc(page, id);
  }
});

test('편집 중에 문항 연결이 모두 풀리면 저장은 하되 어느 문항에도 보이지 않는다고 알린다 (R2-05)', async ({ page }) => {
  await login(page);
  const { id } = await createDoc(page, 'R2-05 연결 풀림');
  try {
    await page.goto(`/rich/${id}`);
    await expect(page.locator('.re-linked-item')).toHaveCount(1);
    const un = await page.request.delete(`/api/richdocs/${id}/links/8`); // 다른 사용자가 문항 화면에서 [연결 해제]
    expect(un.ok()).toBeTruthy();
    await typeAtEnd(page, ' 고침');
    const notice = page.locator('.re-notice');
    await expect(notice).toContainText('문항 연결이 모두 풀렸습니다');
    await expect(notice.getByRole('link', { name: /50\.030\.010 열기$/ })).toHaveAttribute('href', '/q/8');
    await expect(page.locator('.save-status')).toContainText('저장됨');
    const server = (await (await page.request.get(`/api/richdocs/${id}`)).json()) as { contentPlain: string };
    expect(server.contentPlain).toBe('원래 본문 고침');
    await notice.getByRole('button', { name: '닫기' }).click();
    await expect(notice).toHaveCount(0);
  } finally {
    await removeRichDoc(page, id);
  }
});
