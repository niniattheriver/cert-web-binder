/**
 * 문항 첨부 삭제와 근거자료 메뉴의 사본 E2E (PRE-25, IMPDOC-02).
 * 첨부한 파일은 근거자료 메뉴에도 올라가고 첨부를 지워도 그 사본은 남는다(설계서 2026-10-14). 지우기 전 확인창이
 * 그 사실과 사본 이름을 알리고, 지운 뒤에는 남은 사본으로 가는 링크를 보인다. 예전 확인창은 '(기록은 보존됩니다)'뿐이었다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 근거자료 문서는 지우는 기능이 없어 남는다(이름에 실행 표지).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
/** 다른 시험이 쓰지 않는 문항 */
const Q = { no: '50.020.030', typed: '50020030' };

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

async function openQuestion(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+k');
  const omni = page.getByRole('dialog', { name: '검색' });
  await expect(omni).toBeVisible();
  await omni.getByRole('textbox').fill(Q.typed);
  await expect(omni.locator('[role="option"]').first()).toContainText(Q.no, { timeout: 5_000 });
  await omni.getByRole('textbox').press('Enter');
  await expect(page).toHaveURL(/\/q\/\d+/);
  await expect(page.locator('.qd3-head')).toContainText(Q.no);
}

test('첨부 삭제: 확인창이 근거자료 메뉴의 사본이 남는다고 알리고, 지운 뒤 그 사본으로 가는 링크를 보인다', async ({ page }) => {
  const tag = `${Date.now()}`;
  const name = `첨부 사본 시험 ${tag}.txt`;
  const title = name.replace(/\.txt$/, '');
  await login(page);
  await openQuestion(page);

  await page.locator('.evd-map-btn').click();
  const picker = page.getByRole('dialog', { name: '연결할 근거자료 선택' });
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    picker.getByRole('button', { name: '내 PC에서 선택' }).click(),
  ]);
  await chooser.setFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from(`가상 시험 메모 ${tag}`, 'utf8') }]);
  await expect(page.locator('.attach-note')).toContainText(/근거자료 메뉴\(\d{4}년\)에도 올렸습니다: 1건\./, { timeout: 30_000 });
  const docs = (
    (await (await page.request.get('/api/docs')).json()) as { docs: { id: number; title: string; currentVersion: { id: number } }[] }
  ).docs;
  const doc = docs.find((d) => d.title === title);
  expect(doc, `근거자료 목록에 '${title}'`).toBeTruthy();

  let message = '';
  page.once('dialog', (d) => {
    message = d.message();
    void d.accept();
  });
  const row = page.locator('.attach-row', { hasText: name });
  await row.getByRole('button', { name: '삭제' }).click();
  await expect(row).toHaveCount(0);
  expect(message).toContain(`첨부 '${name}'`);
  expect(message).toContain('근거자료 메뉴');
  expect(message).toContain(`'${title}'`);
  expect(message).toContain('그대로 남습니다');

  const left = page.locator('.attach-left-copy');
  await expect(left).toContainText('근거자료 메뉴의 사본은 남아 있습니다');
  // 링크는 그 파일을 담은 버전까지 가리킨다(V6-VIEWER-03). 현재 버전이면 이전 버전 표시를 붙이지 않는다
  await expect(left.getByRole('link', { name: title })).toHaveAttribute('href', `/docs/${doc!.id}?v=${doc!.currentVersion.id}`);
  await expect(left).not.toContainText('이전 버전');
});
