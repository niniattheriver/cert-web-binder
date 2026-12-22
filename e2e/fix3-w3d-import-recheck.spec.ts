/**
 * 가져오기 E2E: 재확인 표시를 새로 붙이는 문항만 '재확인'으로 알린다(R2-20, V4-IMPORT-03).
 * 미리보기는 고른 실행 방식에서 표시가 붙을 문항 번호를 보이고, 저장된 세부항목이 PDF 와 달라 그대로 두는 문항을
 * '직접 전환 필요'와 나눠 센다. 완료 화면은 새로 붙인 문항과 그 연도의 확인 필요로 가는 링크를 보인다.
 * 자료는 바꾸지 않는다: 실행 요청은 서버에 보내지 않고 화면에 답을 흉내 낸다(서버 쪽 판단은 import-safety.test.ts).
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const NAME = '가상문항-60-정보보안.pdf';
const [A, B, C] = ['60.010.010', '60.010.020', '60.010.030'];

async function openImport(page: Page): Promise<void> {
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
  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-drop input[type=file]').setInputFiles([
    {
      name: NAME,
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(process.cwd(), 'seed', 'demo-pdfs', '2027', NAME)),
    },
  ]);
}

test('미리보기와 완료 화면: 재확인 표시가 새로 붙는 문항만 알리고, 그 연도의 확인 필요로 보낸다', async ({ page }) => {
  const none = { eligible: 0, manual: [], violations: [] };
  const violation = { questionNo: A, reason: '배점이 0.5점 단위가 아님: "가상 항목"(0.25)' };
  await page.route('**/api/import/question-pdfs', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { files: Array<{ diff: Record<string, unknown> }> };
    Object.assign(body.files[0]!.diff, {
      protectedDiffs: [
        { questionNo: A, field: 'maxScore', current: 4, parsed: 5 },
        { questionNo: C, field: 'maxScore', current: 2, parsed: 3 }, // 지난번에 이미 알린 차이
      ],
      criteriaByMode: { overwrite: { ...none, manual: [B, C] }, keep_existing: none, reingest: { ...none, manual: [B, C], violations: [violation] } },
      criteriaDifferByMode: { overwrite: [C], keep_existing: [], reingest: [C] },
      recheckByMode: { overwrite: [B], keep_existing: [], reingest: [A, B] },
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/import/question-pdfs/*/commit', (route) =>
    route.fulfill({
      json: {
        created: 0,
        updated: 2,
        unchanged: 23,
        categoriesCreated: 0,
        cycleId: 2,
        protectedDiffs: [
          { fileName: NAME, questionNo: A, field: 'maxScore', current: 4, parsed: 5 },
          { fileName: NAME, questionNo: C, field: 'maxScore', current: 2, parsed: 3 },
        ],
        criteriaApplied: 0,
        criteriaManual: [B, C].map((questionNo) => ({ fileName: NAME, questionNo })),
        criteriaDiffer: [{ fileName: NAME, questionNo: C }],
        criteriaViolations: [{ fileName: NAME, ...violation }],
        rechecked: [A, B].map((questionNo) => ({ fileName: NAME, questionNo })),
        autoCandidates: [],
      },
    }),
  );

  await openImport(page);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  const recheck = page.locator('.import-recheck');
  const criteria = page.locator('.import-criteria');

  // 기본값 '지금 그대로 두기'는 이미 있는 문항을 건드리지 않는다
  await expect(recheck).toHaveCount(0);
  await expect(criteria).toHaveCount(0);
  await page.getByRole('radio', { name: /문항 설명만 새로 반영/ }).check();
  await expect(recheck).toContainText(`2건: ${A}, ${B}`);
  // 넣지 않은 표는 까닭도 보인다: 합계뿐 아니라 배점 단위가 맞지 않아도 넣지 않는다(R3-16)
  await expect(criteria).toContainText(
    `직접 전환 필요 1, 저장된 세부항목과 달라 그대로 둠 1, 배점이 맞지 않아 넣지 않음 1: ${A}(${violation.reason})`,
  );
  await page.getByRole('radio', { name: /파일 내용으로 전부 바꾸기/ }).check();
  await expect(recheck).toContainText(`1건: ${B}`);
  await expect(criteria).toContainText(/배점이 맞지 않아 넣지 않음 0$/);

  await page.getByRole('radio', { name: /문항 설명만 새로 반영/ }).check();
  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 완료' })).toBeVisible();
  const main = page.locator('main');
  await expect(main).toContainText('배점이나 유형이 저장된 값과 다른 문항 2건은 덮어쓰지 않았습니다');
  await expect(main).toContainText(
    `직접 전환 필요 1건, 저장된 세부항목과 달라 그대로 둠 1건, 배점이 맞지 않아 넣지 않음 1건: ${A}(${violation.reason})`,
  );
  await expect(page.locator('.import-done-recheck')).toContainText(`'재확인' 표시를 새로 붙인 문항 2건: ${A}, ${B}`);
  await expect(page.getByRole('link', { name: '2027년 확인 필요 보기' })).toHaveAttribute('href', '/review?year=2027');
});
