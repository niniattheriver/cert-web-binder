/**
 * 글자 없는(스캔) 문항 PDF 가져오기 E2E.
 * 문항을 한 건도 읽지 못한 파일은 미리보기에서 '가져오지 않음'으로 보이고, 같은 분야 이름이 붙어 있어도
 * 정상 파일의 미리보기를 막지 않는다. 그 파일만 가져오기를 실행하면 완료 화면이 건너뛴 파일과 이유를 보인다.
 * 자료는 바꾸지 않는다: 정상 파일과 함께 올린 묶음은 미리보기까지만, 실행하는 묶음은 빈 파일 하나뿐이다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const DEMO_2027 = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027');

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

test('문항을 읽지 못한 PDF: 미리보기는 가져오지 않는다고 알리고 정상 파일을 막지 않으며, 완료 화면은 건너뛴 파일을 보인다', async ({
  page,
}) => {
  const blank = { name: '정보보안.pdf', mimeType: 'application/pdf', buffer: blankPdf() };
  const valid = {
    name: '2027_정보보안_정본.pdf',
    mimeType: 'application/pdf',
    buffer: fs.readFileSync(path.join(DEMO_2027, '가상문항-60-정보보안.pdf')),
  };
  await login(page);
  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-year-row select').selectOption('2026');

  // 1. 이름이 분야(정보보안)와 같은 빈 파일 + 같은 분야의 정상 파일: 분야 중복으로 거부하지 않는다(미리보기까지만)
  await page.locator('.import-drop input[type=file]').setInputFiles([blank, valid]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('main')).toContainText('2027년 심사, 파일 2개, 문항 25개');
  const metas = page.locator('.import-summary-meta');
  await expect(metas.nth(0)).toContainText('문항을 읽지 못해 가져오지 않음');
  await expect(metas.nth(1)).toContainText('분야 60');
  await expect(page.locator('.import-year-note')).toContainText('2027년');
  await expect(page.locator('details.import-file').nth(0)).toContainText('이 파일은 가져오지 않습니다');
  await expect(page.locator('details.import-file').nth(0)).not.toContainText('새 분야');
  await page.getByRole('button', { name: '처음부터 다시' }).click();

  // 2. 빈 파일 하나만 가져오기 실행: 완료 화면이 건너뛴 파일과 이유를 보인다
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-drop input[type=file]').setInputFiles([blank]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 완료' })).toBeVisible({ timeout: 60_000 });
  const skipped = page.locator('.import-done-skipped');
  await expect(skipped).toContainText('가져오지 않은 항목 1건');
  await expect(skipped).toContainText('정보보안.pdf: 읽어 낸 문항이 없어 파일을 건너뜀');
});
