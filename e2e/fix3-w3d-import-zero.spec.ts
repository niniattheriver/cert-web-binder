/**
 * 가져오기 E2E: 읽어 낸 문항이 하나도 없는 PDF(글자 없는 스캔본)만 가져오면 아무것도 바뀌지 않는다(V4-IMPORT-01, R2-22).
 * 미리보기가 가져올 문항이 없다고 알리고, 실행해도 고른 연도가 새로 생기지 않으며, 완료 화면은 없는 연도로 보내지 않는다.
 * 자료는 바꾸지 않는다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const EMPTY_YEAR = 2035; // 데모 자료와 다른 E2E 가 쓰지 않는 연도

/** 글자가 하나도 없는 한 쪽짜리 PDF(스캔본 대신). xref 위치를 맞춰 만든다 */
function blankPdf(): Buffer {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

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

/** 연도 목록과 현재 연도 */
async function years(page: Page): Promise<{ all: number[]; current: number }> {
  const b = (await (await page.request.get('/api/bootstrap')).json()) as {
    cycles: Array<{ year: number }>;
    activeCycle: { year: number };
  };
  return { all: b.cycles.map((c) => c.year).sort(), current: b.activeCycle.year };
}

test('문항을 하나도 읽지 못한 묶음: 가져올 것이 없다고 알리고, 실행해도 연도가 생기거나 바뀌지 않는다', async ({ page }) => {
  await login(page);
  const before = await years(page);
  expect(before.all).not.toContain(EMPTY_YEAR);

  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-year-row select').selectOption(String(EMPTY_YEAR));
  await page
    .locator('.import-drop input[type=file]')
    .setInputFiles([{ name: '스캔본.pdf', mimeType: 'application/pdf', buffer: blankPdf() }]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.import-nothing')).toContainText('가져올 문항이 없습니다');

  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 완료' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.import-done-nothing')).toContainText('가져온 문항이 없어');
  await expect(page.locator('.import-done-skipped')).toContainText('스캔본.pdf');
  await expect(page.getByRole('link', { name: /년 심사로 이동/ })).toHaveCount(0); // 없는 연도로 보내지 않는다
  expect(await years(page)).toEqual(before);

  await page.getByRole('button', { name: '추가로 가져오기' }).click();
  await expect(page.getByRole('heading', { name: '문항 PDF 가져오기' })).toBeVisible();
});
