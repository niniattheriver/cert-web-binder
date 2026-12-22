/**
 * V6-VIEWER-01: 자유형식 편집기는 그 화면을 연 문항의 연도를 고친다. 저장으로 문서가 연도별로 나뉘면 어느 연도에 고치기 전
 * 내용이 사본으로 남았는지 링크와 함께 알린다. 이 화면을 연 문항이 문서를 더는 쓰지 않으면 고르기 전에는 고치지 않는다.
 * 데모 시드는 한 연도라, 상세 응답에 다음 연도 문항을 끼워 넣고(서버 기본 연도도 그 연도로) 저장 응답에 나뉜 결과를 넣는다.
 * 두 연도를 실제로 만들어 하는 시험은 fix3-w3f-viewer-two-years.spec.ts.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { removeRichDoc } from './richdoc-util';

const expect = baseExpect.configure({ timeout: 15_000 });
const QID = 8; // 50.030.010
const TITLE = 'V6 연도 고르기';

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

interface Doc {
  id: number;
  questions: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

async function createDoc(page: Page): Promise<Doc> {
  const r = await page.request.post('/api/richdocs', {
    data: {
      title: TITLE,
      contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '원래 본문' }] }] },
      contentPlain: '원래 본문',
      questionId: QID,
    },
  });
  expect(r.status()).toBe(201);
  return (await r.json()) as Doc;
}

const editor = (page: Page) => page.locator('.re-editor .ProseMirror');

test('문항에서 연 문서는 그 문항의 연도를 고치고, 나뉜 저장은 사본이 남은 연도와 링크를 알린다', async ({ page }) => {
  await login(page);
  const { id, questions } = await createDoc(page);
  const real = questions[0]!;
  const nextYear = Number(real.year ?? 2026) + 1;
  const next = { ...real, questionId: 999_999, cycleId: 999, year: nextYear, cycleName: '다음 연도' };
  const sent: Array<Record<string, unknown>> = [];
  await page.route(`**/api/richdocs/${id}`, async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      const r = await route.fetch();
      const body = (await r.json()) as Doc;
      // 서버 기본 연도가 다음 연도여도 화면은 연 문항의 연도를 고른다
      await route.fulfill({ response: r, json: { ...body, questions: [real, next], editCycleId: 999 } });
    } else if (method === 'PATCH') {
      sent.push(route.request().postDataJSON() as Record<string, unknown>);
      const r = await route.fetch();
      expect(r.status()).toBe(200);
      const body = (await r.json()) as Doc;
      const split = sent.length === 1 ? { copyId: 777_777, questions: [next] } : null;
      await route.fulfill({ response: r, json: { ...body, split } });
    } else {
      await route.continue();
    }
  });
  try {
    await page.goto(`/q/${QID}`);
    await page.locator('.evd-card-rich', { hasText: TITLE }).getByRole('button', { name: '열기/편집' }).click();
    await expect(page).toHaveURL(new RegExp(`/rich/${id}\\?question=${QID}$`));
    await expect(page.getByRole('combobox', { name: '고칠 연도' })).toHaveValue(String(real.cycleId));

    await editor(page).locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 오타 수정');
    const notice = page.locator('.re-notice[role=status]');
    await expect(notice).toContainText(`고친 내용은 ${nextYear - 1}년 문항에만 적용했습니다`);
    await expect(notice).toContainText(`${nextYear}년 문항의 근거에는 고치기 전 내용이 사본으로 남았습니다`);
    const link = notice.getByRole('link', { name: `${nextYear}년 사본 열기` });
    await expect(link).toHaveAttribute('href', '/rich/777777?question=999999');
    await expect(link).toHaveAttribute('target', '_blank');
    expect(sent[0]!.cycleId).toBe(real.cycleId);

    // 이어서 저장해도 안내는 닫을 때까지 남는다
    await page.keyboard.type(' 또 고침');
    await expect.poll(() => sent.length).toBe(2);
    await expect(notice).toBeVisible();
    await notice.getByRole('button', { name: '닫기' }).click();
    await expect(notice).toHaveCount(0);
  } finally {
    await page.unroute(`**/api/richdocs/${id}`);
    await removeRichDoc(page, id);
  }
});

test('이 화면을 연 문항이 문서를 더는 쓰지 않으면, 이 문서를 고치겠다고 고를 때까지 읽기 전용이다', async ({ page }) => {
  await login(page);
  const { id } = await createDoc(page);
  let saves = 0;
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/richdocs/${id}`) saves++;
  });
  try {
    await page.goto(`/rich/${id}?question=9`); // 문항 9 는 이 문서를 쓰지 않는다
    const banner = page.locator('.re-origin-gone[role=alert]');
    await expect(banner).toContainText('이 화면을 연 문항은 이제 이 문서를 근거로 쓰지 않습니다');
    await expect(banner.getByRole('link', { name: '문항 다시 열기' })).toHaveAttribute('href', '/q/9');
    await expect(editor(page)).toContainText('원래 본문');
    await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
    await expect(page.locator('.re-title-input')).toBeDisabled();
    await expect(page.locator('.re-del-btn')).toBeDisabled();
    await expect(page.locator('.save-status')).toHaveText('읽기 전용');

    await banner.getByRole('button', { name: '이 문서 고치기(2026년 문항의 문서)' }).click();
    await expect(banner).toHaveCount(0);
    await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
    // 읽기 전용으로 두거나 푼 것만으로는 저장하지 않는다(자동 저장 간격 1.2초보다 오래 기다려 본다)
    await page.waitForTimeout(1_800);
    expect(saves).toBe(0);
    await editor(page).locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 고침');
    await expect(page.locator('.save-status')).toContainText('저장됨');
    const saved = (await (await page.request.get(`/api/richdocs/${id}`)).json()) as { contentPlain: string };
    expect(saved.contentPlain).toBe('원래 본문 고침');
  } finally {
    await removeRichDoc(page, id);
  }
});
