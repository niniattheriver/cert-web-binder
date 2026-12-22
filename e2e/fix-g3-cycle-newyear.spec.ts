/**
 * 새 연도 문항을 가져온 뒤의 연도 범위 (g3: cycle-scope-2, -4, -5, -6, UI-04). 데이터를 바꾸는 시험이다.
 * 2027 가상 문항 PDF 2부를 가져오고(현재 주기는 2026 그대로), 관리자가 2027 을 현재 연도로 지정했다가 되돌린다.
 * 주기가 둘이 되어 다른 시험이 기대하는 데모 상태(주기 하나)가 바뀌므로 E2E_G3_NEWYEAR=1 일 때만,
 * 새로 시드한 서버에서 따로 돌린다:
 *   rm -rf data && npm run seed:demo, 서버 시작,
 *   E2E_G3_NEWYEAR=1 E2E_BASE_URL=... npx playwright test e2e/fix-g3-cycle-newyear.spec.ts --workers=1
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';

test.skip(process.env.E2E_G3_NEWYEAR !== '1', '데이터를 바꾸는 시험: E2E_G3_NEWYEAR=1 일 때만 새 시드 서버에서 따로 돌린다');
test.describe.configure({ mode: 'serial' });

const PDF_DIR = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027'); // 저장소 루트에서 실행
const PDFS = ['가상문항-50-개인정보보호.pdf', '가상문항-60-정보보안.pdf'];

interface Boot {
  activeCycle: { id: number; name: string; year: number | null } | null;
  cycles: { id: number; name: string; year: number | null }[];
}

async function login(page: Page) {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearRow = page.locator('.year-card.is-current');
  await expect(idField.or(yearRow).first()).toBeVisible({ timeout: 15_000 });
  if (await idField.count()) {
    await idField.fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearRow).toBeVisible();
}

async function boot(page: Page): Promise<Boot> {
  const r = await page.request.get('/api/bootstrap');
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as Boot;
}

/** 2027 문항 PDF 2부 가져오기 (이미 있으면 건너뜀) */
async function import2027(page: Page): Promise<void> {
  if ((await boot(page)).cycles.some((c) => c.year === 2027)) return;
  const form = new FormData();
  for (const name of PDFS) {
    form.append('files', new Blob([fs.readFileSync(path.join(PDF_DIR, name))], { type: 'application/pdf' }), name);
  }
  const dry = await page.request.post('/api/import/question-pdfs', { multipart: form });
  expect(dry.ok(), `드라이런 → ${dry.status()}`).toBeTruthy();
  const { batchId, targetYear } = (await dry.json()) as { batchId: number; targetYear: number };
  expect(targetYear).toBe(2027);
  const commit = await page.request.post(`/api/import/question-pdfs/${batchId}/commit`, { data: { mode: 'overwrite' } });
  expect(commit.ok(), `커밋 → ${commit.status()}`).toBeTruthy();
}

async function questionIdIn(page: Page, no: string, year: number): Promise<number> {
  const r = await page.request.get(`/api/search?q=${encodeURIComponent(no)}&year=${year}`);
  expect(r.ok()).toBeTruthy();
  const body = (await r.json()) as { fastpath: { questionId: number; year?: number | null } | null };
  expect(body.fastpath, `${year}년 ${no}`).not.toBeNull();
  expect(body.fastpath!.year).toBe(year);
  return body.fastpath!.questionId;
}

test('2027 을 가져와도 현재 연도는 2026 그대로이고, 2027 문항 화면의 Ctrl+K 는 2027 문항을 연다 (cycle-scope-2)', async ({ page }) => {
  await login(page);
  await import2027(page);
  const b = await boot(page);
  expect(b.activeCycle?.year).toBe(2026);
  expect(b.cycles.map((c) => c.year).sort()).toEqual([2026, 2027]);

  const q2027 = await questionIdIn(page, '50.010.010', 2027);
  const q2026 = await questionIdIn(page, '50.010.010', 2026);
  expect(q2027).not.toBe(q2026);

  await page.goto(`/q/${q2027}`);
  await expect(page.locator('.qd3-head')).toContainText('50.010.010');
  await page.keyboard.press('ControlOrMeta+k');
  const omni = page.getByRole('dialog', { name: '검색' });
  await omni.getByRole('textbox').fill('50010010');
  const first = omni.locator('.omni-list [role="option"]').first();
  await expect(first).toContainText('50.010.010', { timeout: 5_000 });
  await expect(first.locator('.year-chip')).toHaveText('2027');
  await expect(omni.locator('.omni-footer')).toContainText('문항은 2027년 심사에서 찾습니다.');
  await omni.getByRole('textbox').press('Enter');
  await expect(page).toHaveURL(new RegExp(`/q/${q2027}$`));

  // 2027 에만 있는 번호도 2027 연도 화면에서 찾힌다
  await page.goto('/y/2027');
  await expect(page.locator('.cat-card').first()).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await omni.getByRole('textbox').fill('50.090.020');
  await expect(omni.locator('.omni-list [role="option"]').first()).toContainText('50.090.020', { timeout: 5_000 });
});

test('결과 요약, 기관 정보, 확인 필요가 ?year= 와 연도 고르기를 따른다 (cycle-scope-4, -5, -6)', async ({ page }) => {
  await login(page);
  await page.goto('/summary?year=2027');
  await expect(page.locator('.page-head .cycle-chip')).toContainText('2027년 심사');
  const pick = page.getByRole('combobox', { name: '결과 요약 연도' });
  await pick.selectOption({ label: '2026년 심사(현재)' }); // 한글 뒤 괄호는 붙여 쓴다 (V10-WALKTHROUGH-04)
  // 현재 연도를 골라도 주소에 연도를 적는다: 그사이 현재 연도가 바뀌어도 고른 연도가 열린다 (V3-CYCLE-05)
  await expect(page).toHaveURL(/\/summary\?year=2026$/);
  await expect(page.locator('.page-head .cycle-chip')).toContainText('2026년 심사');

  await page.goto('/org?year=2027');
  await expect(page.locator('.page-head .cycle-chip')).toContainText('2027년 심사');
  await expect(page.getByRole('combobox', { name: '기관 지표 연도' })).toBeVisible();

  await page.goto('/review?year=2027');
  await expect(page.locator('.page-head .cycle-chip')).toContainText('2027년 심사');
  // 2027 연도 화면에서는 상단 메뉴의 확인 필요가 그 연도 목록으로 간다
  await page.goto('/y/2027');
  await expect(page.locator('.cat-card').first()).toBeVisible();
  await expect(page.getByRole('link', { name: /^확인 필요/ })).toHaveAttribute('href', '/review?year=2027');
});

test('관리자가 2027 을 현재 연도로 지정하고 다시 2026 으로 되돌린다 (UI-04)', async ({ page }) => {
  await login(page);
  await page.goto('/y/2027');
  const note = page.locator('.dash-year-note');
  await expect(note).toContainText('현재 연도는 2026년 심사입니다.');
  await expect(note.getByRole('link', { name: '이 연도 결과 요약' })).toHaveAttribute('href', '/summary?year=2027');
  page.once('dialog', (d) => void d.accept());
  await note.getByRole('button', { name: '이 연도를 현재 연도로 지정' }).click();
  await expect(note).toBeHidden();
  expect((await boot(page)).activeCycle?.year).toBe(2027);

  // 되돌리기 (다른 화면의 기본 연도도 2026 으로)
  await page.goto('/y/2026');
  await expect(note).toContainText('현재 연도는 2027년 심사입니다.');
  page.once('dialog', (d) => void d.accept());
  await note.getByRole('button', { name: '이 연도를 현재 연도로 지정' }).click();
  await expect(note).toBeHidden();
  expect((await boot(page)).activeCycle?.year).toBe(2026);
});
