/**
 * 화면 글의 표기 (w3c: V10-WALKTHROUGH-04, -05).
 * 한글 뒤의 여는 괄호는 붙이고, 조사는 '을(를)'처럼 겹쳐 쓰지 않으며, 영문 낱말의 조사는 붙인다(PDF에서).
 * 서버 데이터를 바꾸지 않는다: 확인 필요 목록과 2027 주기는 화면 쪽 응답에서만 흉내 낸다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect } from '@playwright/test';
import { addFake2027, FAKE_2027, login, omnibox, questionId } from './fix3-w3c-cycle-helpers';

test('연도 고르기와 확인 필요의 제목: 한글 뒤 괄호를 붙여 쓴다 (V10-WALKTHROUGH-04)', async ({ page }) => {
  await login(page);
  await addFake2027(page);
  const qid = await questionId(page, '50.010.010');
  await page.route('**/api/review/summary', async (route) => {
    const res = await route.fetch();
    const base = (await res.json()) as Record<string, unknown>;
    await route.fulfill({
      response: res,
      json: {
        ...base,
        total: 3,
        docs: [{ documentId: 1, code: null, title: '가상 지침', versionId: 1, versionLabel: 'v1', needsReview: 1 }],
        autoStale: [
          {
            questionId: qid,
            questionNo: '50.010.010',
            categoryId: 1,
            currentScore: null,
            newScore: 1,
            metricKey: 'annual_test_count',
            metricLabel: '검사 건수',
            metricValue: '10',
            rowVersion: 1,
            pending: 'stale',
            problem: null,
          },
        ],
        recheck: [
          {
            questionId: qid,
            questionNo: '50.010.010',
            categoryId: 1,
            categoryCode: '50',
            revisionNote: null,
            score: null,
            maxScore: 1,
            rowVersion: 1,
            blocker: null,
          },
        ],
      },
    });
  });
  await page.goto('/review');
  const heads = page.locator('.summary-cat-head');
  await expect(heads.filter({ hasText: '재확인 필요' })).toHaveText('재확인 필요(1)');
  await expect(heads.filter({ hasText: '자동배점 확정 필요' })).toHaveText('자동배점 확정 필요(1)');
  await expect(heads.filter({ hasText: '근거자료 연결 확인 필요' })).toHaveText('근거자료 연결 확인 필요(1)');
  for (const [path, label] of [
    ['/review', '확인 필요 연도'],
    ['/summary', '결과 요약 연도'],
    ['/org', '기관 지표 연도'],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole('combobox', { name: label }).locator('option')).toHaveText(['2027년 심사', '2026년 심사(현재)']);
  }
  // 문항 고르기의 연도와, 문서 화면의 버전 고르기, 연결된 근거 수
  const versions = page.getByRole('combobox', { name: '버전 선택' }).locator('option').filter({ hasText: '현재' });
  let year: number | null = null; // 연도가 없는 버전은 이름(v1) 바로 뒤라 한 칸 띄운다
  await page.route('**/api/docs/1', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { versions: { versionLabel: string; year: number | null }[] };
    for (const v of body.versions) Object.assign(v, { versionLabel: 'v1', year });
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/docs/1');
  await expect(versions).toHaveText('v1 (현재)');
  year = 2026;
  await page.reload();
  await expect(versions).toHaveText('v1, 2026년(현재)');
  await expect(page.locator('.docv-rail-head')).toHaveText(/^연결된 근거\(\d+\)$/);
  await expect(page.locator('.docv-source-btn')).toHaveAttribute('title', /PDF에서|관리자만 할 수 있고/);
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  await expect(page.getByRole('combobox', { name: '문항을 찾을 연도' }).locator('option')).toHaveText(['2027년 심사', '2026년 심사(현재)']);
  await expect(omnibox(page)).toHaveCount(0);
});

test('현재 연도 지정을 묻는 글: 연도에 맞는 조사를 쓴다 (V10-WALKTHROUGH-05)', async ({ page }) => {
  await login(page);
  await addFake2027(page);
  await page.route(`**/api/bootstrap?cycle=${FAKE_2027.id}`, async (route) => {
    const base = (await (await page.request.get('/api/bootstrap')).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...base, categories: [] } });
  });
  await page.goto('/y/2027');
  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await page.getByRole('button', { name: '이 연도를 현재 연도로 지정' }).click();
  expect(asked).toContain('2027년 심사를 현재 연도로 지정할까요?');
});
