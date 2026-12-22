/**
 * 가져오기 미리보기의 방식별 건수(G3-8), 문항 고르기의 연도(G3-4), 기관 정보의 입력 중인 설정(G3-2).
 * 문항 자료는 바꾸지 않는다: 미리보기 응답과 실행, 새로 생긴 연도, 연결 요청은 화면 쪽에서 흉내 낸다(서버 쪽 판단은
 * import-recheck.test.ts). 기관 지표는 하나 만들고 지운다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL, 현재 주기는 2026년 하나), admin/day1pass.
 */
import { test, expect, type Page } from '@playwright/test';
import { addFake2027, login } from './fix3-w3c-cycle-helpers';
import { questionPdf } from './fix6-w4c-import-pdf';

const NO = '87.010.010';

test('미리보기: 갱신 수는 고른 방식을 따르고, 여러 항목이 다른 한 문항은 한 건으로 센다 (G3-8)', async ({ page }) => {
  const protectedDiffs = [
    { questionNo: NO, field: 'maxScore', current: 4, parsed: 8 },
    { questionNo: NO, field: 'allowNa', current: false, parsed: true },
    { questionNo: NO, field: 'questionType', current: 'basic', parsed: 'required' },
    { questionNo: NO, field: 'gradeSymbol', current: 'B', parsed: 'R' },
  ];
  await login(page);
  await page.route('**/api/import/question-pdfs', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { files: Array<{ diff: Record<string, unknown> }> };
    Object.assign(body.files[0]!.diff, {
      create: 0,
      update: 0,
      unchanged: 1, // '문항 설명만 새로 반영' 기준: 전에 이미 알린 차이
      protectedDiffs,
      countsByMode: {
        overwrite: { update: 1, unchanged: 0 },
        keep_existing: { update: 0, unchanged: 1 },
        reingest: { update: 0, unchanged: 1 },
      },
      recheckByMode: { overwrite: [NO], keep_existing: [], reingest: [] },
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/import/question-pdfs/*/commit', (route) =>
    route.fulfill({
      json: {
        created: 0, updated: 0, unchanged: 1, categoriesCreated: 0, cycleId: 1,
        protectedDiffs: protectedDiffs.map((d) => ({ ...d, fileName: '가상 건수.pdf' })),
        criteriaApplied: 0, criteriaManual: [], criteriaViolations: [], rechecked: [], autoCandidates: [],
      },
    }),
  );
  await page.goto('/import');
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-drop input[type=file]').setInputFiles([
    { name: '가상 건수.pdf', mimeType: 'application/pdf', buffer: questionPdf(2026, '가상 건수', [{ no: NO, body: '매일 점검하는가?', max: 8 }]) },
  ]);
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  const diff = page.locator('.import-diff');
  const mode = (name: RegExp) => page.getByRole('radio', { name }).check();

  await mode(/지금 그대로 두기/);
  await expect(diff).toContainText('갱신 0, 변동 없음 1');
  await expect(diff).toContainText('문항 1건(항목 4개): 저장된 값을 그대로 둡니다.');
  await mode(/파일 내용으로 전부 바꾸기/);
  await expect(diff).toContainText('갱신 1, 변동 없음 0');
  await expect(diff).toContainText('배점 1건');
  await expect(diff).toContainText('문항 1건(항목 4개): 파일에 적힌 값으로 바꿉니다.');
  await expect(diff).toContainText(`${NO}(배점: 4→8, 해당없음 허용: 불가→가능, 유형: 기본→필요, 유형 기호: B→R)`);
  await mode(/문항 설명만 새로 반영/);
  await expect(diff).toContainText('갱신 0, 변동 없음 1');
  await expect(diff).toContainText("문항 1건(항목 4개): 덮어쓰지 않고 '재확인' 표시를 붙입니다");

  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await expect(page.locator('main')).toContainText('문항 1건(항목 4개)은 덮어쓰지 않았습니다');
});

test('문항 고르기: 목록을 읽은 뒤 생긴 연도에서 찾으면, 고르기에도 그 연도가 보이고 그 연도의 문항에 잇는다 (G3-4)', async ({ page }) => {
  const NEW = { id: 9031, name: '2031년 심사', year: 2031 };
  const Q2031 = 903101;
  await login(page);
  await addFake2027(page); // 목록에는 2026, 2027 뿐이다
  await page.route('**/api/search?**', (route) => {
    const typed = new URL(route.request().url()).searchParams.get('q');
    return route.fulfill({
      json: {
        cycle: NEW,
        number: typed ? { kind: 'full', canonical: '60.060.010' } : null,
        fastpath: typed ? { questionId: Q2031, questionNo: '60.060.010', cycleId: NEW.id, year: 2031 } : null,
        similar: [], questions: [], docs: [], passages: [], pages: [],
      },
    });
  });
  const linked: number[] = [];
  await page.route('**/api/passages/*/links', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    linked.push((route.request().postDataJSON() as { questionId: number }).questionId);
    await route.fulfill({ status: 201, json: { ok: true, created: true } });
  });
  await page.goto('/docs/1');
  await page.locator('.pvp-badge').first().click({ timeout: 30_000 });
  await page.locator('.pvp-popover').getByRole('button', { name: '+ 다른 문항에도 연결' }).click();
  const picker = page.getByRole('dialog', { name: '이 하이라이트에 추가로 연결할 문항' });
  const year = picker.getByRole('combobox', { name: '문항을 찾을 연도' });
  await expect(picker.locator('.omni-footer')).toContainText('2031년 심사');
  await expect(year.locator('option:checked')).toHaveText('2031년 심사');
  await expect(year.locator('option')).toHaveCount(3);
  await picker.getByRole('textbox').fill('60060010');
  await picker.getByRole('textbox').press('Enter');
  await expect.poll(() => linked).toEqual([Q2031]);
});

test('기관 정보: 지표 삭제나 값 저장이 거절되어 목록을 새로 읽어도 고치던 기관명이 남는다 (G3-2)', async ({ page }) => {
  await login(page);
  const api = async <T,>(method: string, path: string, data?: unknown): Promise<T> => {
    const res = await page.request.fetch(path, { method, data });
    expect(res.status(), await res.text()).toBeLessThan(300);
    return (await res.json()) as T;
  };
  interface Org { cycle: { id: number }; metrics: Array<{ id: number; value: string | null; rowVersion: number }> }
  const { id } = await api<{ id: number }>('POST', '/api/org/metrics', { metricKey: 'fix8_metric', label: '시험 fix8', valueType: 'number', value: 10 });
  const now = async () => (await api<Org>('GET', '/api/org')).metrics.find((m) => m.id === id)!;
  const byOther = async (value: number) => api('PATCH', `/api/org/metrics/${id}`, { rowVersion: (await now()).rowVersion, value });
  try {
    await page.goto('/org');
    const row = page.locator('.simple-table tbody tr', { hasText: '시험 fix8' });
    const name = page.getByLabel('기관명', { exact: true });
    const typed = '가상기관 진단검사의학과';
    await expect(row).toBeVisible();
    await name.fill(typed);

    await byOther(20);
    page.on('dialog', (d) => void d.accept());
    await row.getByRole('button', { name: '삭제' }).click();
    await expect(row.getByRole('textbox')).toHaveValue('20');
    await expect(name).toHaveValue(typed);
    await expect(page.getByRole('button', { name: '설정 저장' })).toBeEnabled();

    await byOther(30);
    await row.getByRole('textbox').fill('25');
    await row.getByRole('textbox').press('Enter');
    await expect(row.getByRole('textbox')).toHaveValue('30');
    await expect(name).toHaveValue(typed);
  } finally {
    const org = await api<Org>('GET', '/api/org');
    await api('DELETE', `/api/org/metrics/${id}`, { rowVersion: (await now()).rowVersion, cycleId: org.cycle.id });
  }
});
