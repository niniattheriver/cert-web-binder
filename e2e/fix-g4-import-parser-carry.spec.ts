/**
 * 물려받기 선택 E2E: 고른 연도(기본값 현재 연도)와 PDF 개정판 연도가 달라도 물려받기를 고를 수 있다.
 * 1단계 체크박스는 문항이 있는 연도가 있으면 보이고, 미리보기 카드에서 물려받을 연도를 보여 주며 켜고 끌 수 있다.
 * 바꾸면 미리보기를 다시 만들고 이전 미리보기는 서버에서 지운다. [처음부터 다시]도 미리보기를 지운다.
 * 자료는 바꾸지 않는다: 미리보기까지만 하고 실행하지 않는다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page, type Request } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const DEMO_2027 = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027');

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

const isDiscard = (r: Request) => r.method() === 'DELETE' && /\/api\/import\/question-pdfs\/\d+$/.test(r.url());

test('물려받기: 기본 연도에서 2027 PDF 를 올려도 고를 수 있고, 미리보기에서 끄고 켜면 다시 계산하며 이전 미리보기를 지운다', async ({
  page,
}) => {
  const pdf = {
    name: '가상문항-60-정보보안.pdf',
    mimeType: 'application/pdf',
    buffer: fs.readFileSync(path.join(DEMO_2027, '가상문항-60-정보보안.pdf')),
  };
  await login(page);
  await page.goto('/import'); // 연도 인자 없이: 고른 연도는 현재 연도(2026)
  await page.waitForSelector('.import-year-row select');
  await expect(page.locator('.import-year-row select')).toHaveValue('2026');
  // 1.7.2 문서 정리(UI-05): 답변 입력칸이 화면에 없어 문구가 '서술 답변과 근거 연결'에서 '근거 연결과 첨부'로 바뀜
  const step1Carry = page.getByRole('checkbox', { name: /지난 연도의 근거 연결과 첨부 물려받기/ });
  await expect(step1Carry).toBeVisible();
  await expect(step1Carry).toBeChecked();

  await page.locator('.import-drop input[type=file]').setInputFiles([pdf]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('main')).toContainText('2027년 심사');
  const card = page.locator('.import-carry');
  // 1.7.2 문서 정리(UI-05): 카드 체크박스 문구도 '근거 연결과 첨부'로 바뀜
  const toggle = card.getByRole('checkbox', { name: /2026년의 근거 연결과 첨부 물려받기/ });
  await expect(toggle).toBeChecked();
  await expect(card).toContainText('지난 연도와 같은 문항');

  // 끄기: 물려받지 않는 미리보기를 다시 만들고, 이전 미리보기는 지운다
  const discard1 = page.waitForRequest(isDiscard);
  await toggle.uncheck();
  await discard1;
  await expect(card.locator('.import-carry-off')).toBeVisible();
  await expect(card).not.toContainText('지난 연도와 같은 문항');
  await expect(toggle).not.toBeChecked();
  await expect(page.locator('.import-summary-meta').first()).not.toContainText('물려받을 문항');

  // 다시 켜기
  const discard2 = page.waitForRequest(isDiscard);
  await toggle.check();
  await discard2;
  await expect(card).toContainText('지난 연도와 같은 문항');
  await expect(toggle).toBeChecked();

  // 처음부터 다시: 실행하지 않은 미리보기를 지운다
  const discard3 = page.waitForRequest(isDiscard);
  await page.getByRole('button', { name: '처음부터 다시' }).click();
  await discard3;
  await expect(page.getByRole('heading', { name: '문항 PDF 가져오기' })).toBeVisible();
});
