/**
 * 가져오기 E2E: 표지는 다른 분야인데 파일 이름만 맞은 파일 (w4c: R3-13).
 * 같은 분야인지 묻고, 답변이나 점수가 있는데 본문이 다른 문항 수를 보이며, 확인하기 전에는 실행할 수 없다.
 * 다른 분야라면 안내대로 파일 이름을 바꿔 올리면 새 분야가 된다. 자료는 바꾸지 않는다: 미리보기만 만든다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL, 2026년에 '정보보안' 분야가 있다), admin/day1pass.
 */
import { test, expect as baseExpect } from '@playwright/test';
import { login } from './fix3-w3c-cycle-helpers';
import { questionPdf } from './fix6-w4c-import-pdf';

const expect = baseExpect.configure({ timeout: 15_000 });

test('표지에 없는 분야를 파일 이름으로 맞춘 파일은 확인해야 실행할 수 있고, 이름을 바꿔 올리면 새 분야가 된다 (R3-13)', async ({ page }) => {
  const buffer = questionPdf(2026, '가상 없는 분야', [
    { no: '60.010.010', body: '정보보안에는 없는 가상 문항인가?', max: 5 },
    { no: '60.010.020', body: '둘째 가상 문항인가?', max: 2.5 },
  ]);
  const upload = async (name: string): Promise<void> => {
    await page.locator('.import-drop input[type=file]').setInputFiles([{ name, mimeType: 'application/pdf', buffer }]);
    await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
    await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  };
  await login(page);
  await page.goto('/import');

  await upload('2026_정보보안.pdf');
  const card = page.locator('.import-conflict');
  const run = page.getByRole('button', { name: '가져오기 실행' });
  await expect(card).toContainText("PDF 표지의 분야명은 '가상 없는 분야'입니다");
  await expect(card).toContainText("파일 이름만 보고 가져올 2026년의 '정보보안' 분야에 맞췄습니다");
  await expect(card).toContainText(/'정보보안' 분야에서 이미 입력한 내용이 있는 문항 중 \d+건은 본문이 이 파일과 다릅니다/);
  await expect(card).not.toContainText('코드(');
  await expect(run).toBeDisabled();
  await card.getByRole('checkbox').check();
  await expect(run).toBeEnabled({ timeout: 60_000 });
  await expect(page.locator('.warn-list', { hasText: '확인한 대로' })).toContainText("2026년 '정보보안' 분야로 가져오고");

  await page.getByRole('button', { name: '처음부터 다시' }).click();
  await upload('문항.pdf');
  await expect(page.locator('.import-summary')).toContainText('새 분야');
  await expect(card).toHaveCount(0);
  await expect(run).toBeEnabled();
  await page.getByRole('button', { name: '처음부터 다시' }).click();
  await expect(page.getByRole('heading', { name: '문항 PDF 가져오기' })).toBeVisible();
});
