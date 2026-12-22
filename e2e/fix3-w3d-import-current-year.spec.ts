/**
 * 가져오기 E2E: 들인 연도가 현재 연도가 아니면 완료 화면이 지금 현재 연도를 알리고, 관리자는 그 자리에서 바꾼다
 * (U-import-current-year). 편집자에게는 관리자에게 요청하라고 안내한다. 들인 연도가 현재 연도면 아무것도 보이지 않는다.
 * 자료는 바꾸지 않는다: 실행과 현재 연도 지정은 서버에 보내지 않고 화면에 답을 흉내 낸다(서버 쪽은 기존 서버 테스트가 본다).
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });
const NAME = '가상문항-60-정보보안.pdf';
const IMPORTED_CYCLE = 987_654; // 흉내 낸 2027년 심사의 번호(서버에는 없다)

interface Boot {
  activeCycle: { id: number; year: number };
}

/** 로그인하고 문항 PDF 를 가져와 완료 화면까지 간다. cycleId: 실행 답에 넣을, 들인 연도의 번호. more: 실행 답에 더할 값 */
async function importDone(page: Page, cycleId: (current: number) => number, more: object = {}): Promise<Boot['activeCycle']> {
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
  const { activeCycle } = (await (await page.request.get('/api/bootstrap')).json()) as Boot;
  await page.route('**/api/import/question-pdfs/*/commit', (route) =>
    route.fulfill({
      json: {
        created: 3,
        updated: 0,
        unchanged: 0,
        categoriesCreated: 1,
        cycleId: cycleId(activeCycle.id),
        protectedDiffs: [],
        criteriaApplied: 0,
        criteriaManual: [],
        criteriaViolations: [],
        autoCandidates: [],
        ...more,
      },
    }),
  );
  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-drop input[type=file]').setInputFiles([
    {
      name: NAME,
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(process.cwd(), 'seed', 'demo-pdfs', '2027', NAME)),
    },
  ]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 완료' })).toBeVisible();
  return activeCycle;
}

test('관리자: 현재 연도가 다르다고 알리고, 그 자리에서 들인 연도를 현재 연도로 지정한다', async ({ page }) => {
  const sent: unknown[] = [];
  let refuse = true;
  await page.route('**/api/org/active-cycle', (route) => {
    sent.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: 500, json: { error: 'internal' } });
    return route.fulfill({
      json: { activeCycle: { id: IMPORTED_CYCLE, name: '2027년 가상 심사', status: 'active', year: 2027 }, changed: true },
    });
  });
  const current = await importDone(page, () => IMPORTED_CYCLE);
  const note = page.locator('.import-done-year');
  await expect(note).toContainText(`현재 연도는 ${current.year}년입니다`);
  const button = note.getByRole('button', { name: '이 연도를 현재 연도로 지정' });

  // 확인 창에서 취소하면 아무것도 보내지 않는다
  page.once('dialog', (d) => void d.dismiss());
  await button.click();
  expect(sent).toEqual([]);

  // 바꾸지 못하면 이유를 보이고 다시 누를 수 있다
  const asked: string[] = [];
  page.on('dialog', (d) => {
    asked.push(d.message());
    void d.accept();
  });
  await button.click();
  await expect(note.locator('.error-inline')).toBeVisible();
  await expect(button).toBeEnabled();

  refuse = false;
  await button.click();
  await expect(note).toContainText('2027년을 현재 연도로 지정했습니다');
  await expect(button).toHaveCount(0);
  expect(asked[0]).toContain('2027년을 현재 연도로 지정할까요?');
  expect(sent).toEqual([{ cycleId: IMPORTED_CYCLE }, { cycleId: IMPORTED_CYCLE }]);

  // 이어서 가져올 때의 기본 연도도 새 현재 연도다
  await page.getByRole('button', { name: '추가로 가져오기' }).click();
  await expect(page.locator('.import-year-row select')).toHaveValue('2027');
});

test('편집자: 단추 대신 관리자에게 요청하라고 안내한다', async ({ page }) => {
  await page.route('**/api/me', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { user?: Record<string, unknown> };
    await route.fulfill({ response: res, json: body.user ? { ...body, user: { ...body.user, role: 'editor' } } : body });
  });
  const current = await importDone(page, () => IMPORTED_CYCLE);
  const note = page.locator('.import-done-year');
  await expect(note).toContainText(`현재 연도는 ${current.year}년입니다`);
  await expect(note).toContainText('관리자에게 요청하세요');
  await expect(note.getByRole('button')).toHaveCount(0);
});

test('들인 연도가 현재 연도면 안내를 보이지 않는다', async ({ page }) => {
  await importDone(page, (current) => current);
  await expect(page.getByRole('link', { name: /심사로 이동/ })).toBeVisible();
  await expect(page.locator('.import-done-year')).toHaveCount(0);
});

// 첫 설치: 달력 연도로 만든 빈 연도가 현재인 채 다른 개정판을 들이면 서버가 들인 연도를 현재로 정하고 지표도 옮긴다(V3-CYCLE-01)
test('가져오기가 현재 연도를 옮겼으면 그 사실만 한 문장으로 알리고, 상단 배지도 다시 센다', async ({ page }) => {
  const from = { id: 1, name: '2026년 심사', status: 'active', year: 2026 };
  let badge = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/commit')) badge = 0; // 실행한 뒤의 요청만 센다
    if (r.url().includes('/api/review/summary')) badge += 1;
  });
  await importDone(page, () => IMPORTED_CYCLE, { currentMoved: { from, metrics: 3 } });
  const note = page.locator('.import-done-year');
  await expect(note).toHaveCount(1);
  await expect(note).toHaveText('문항이 없던 2026년 대신 2027년을 현재 연도로 정했고, 먼저 넣은 기관 지표 3개도 2027년으로 옮겼습니다.');
  await expect(note.getByRole('button')).toHaveCount(0);
  await expect.poll(() => badge).toBeGreaterThan(0);
});

test('옮긴 지표가 없으면 현재 연도만 알린다', async ({ page }) => {
  const from = { id: 1, name: '2026년 심사', status: 'active', year: 2026 };
  await importDone(page, () => IMPORTED_CYCLE, { currentMoved: { from, metrics: 0 } });
  await expect(page.locator('.import-done-year')).toHaveText('문항이 없던 2026년 대신 2027년을 현재 연도로 정했습니다.');
});
