/**
 * 3차 병합에서 맞춘 화면 글(v1.7.2): 물려받은 문항, 진행 중 표시, 한글 뒤에 붙여 쓰는 괄호.
 * 서버 자료를 바꾸지 않는다: 데모 시드에 없는 상태는 화면 쪽 응답에서만 흉내 낸다. 전제: 데모 시드, admin/day1pass.
 */
import { test, expect } from '@playwright/test';
import { login, questionId } from './fix3-w3c-cycle-helpers';

test('물려받은 문항의 도움말: 문항 화면에 없는 답변 대신 근거 연결과 첨부라고 한다', async ({ page }) => {
  await login(page);
  const id = await questionId(page, '50.010.010');
  await page.route(`**/api/questions/${id}`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), carriedFromId: 987_654, carriedFromYear: 2025 } });
  });
  await page.goto(`/q/${id}`);
  await expect(page.getByRole('button', { name: '← 2025년 문항 보기' })).toHaveAttribute(
    'title',
    '지난 연도에서 근거 연결과 첨부를 물려받은 문항입니다. 지난 연도 문항을 열어 비교할 수 있습니다.',
  );
});

// 배점을 벗어난 점수나 고를 수 없게 된 해당없음도 진행 중이라 '채점과 근거 중 한쪽만'은 맞지 않았다(w3b)
test('목록의 진행 중 표시: 채점이나 근거가 덜 됐다고 한다', async ({ page }) => {
  await login(page);
  await page.goto('/c/1');
  await expect(page.locator('.qrow-body').first()).toBeVisible();
  const partial = page.getByRole('img', { name: '진행 중(채점이나 근거가 덜 됨)' });
  await expect(partial.first()).toBeVisible();
  await expect(page.locator('[title*="한쪽만"], [aria-label*="한쪽만"]')).toHaveCount(0);
});

test('한글 뒤 괄호는 붙이고 영문이나 숫자 뒤는 한 칸 띄운다: 관리자 점검, 채점 카드의 지표, 확인 필요, 사용자 메뉴', async ({ page }) => {
  await login(page);
  const id = await questionId(page, '50.010.010');
  const me = (await (await page.request.get('/api/me')).json()) as { user: { displayName: string } };
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toHaveAttribute(
    'title',
    /[가-힣]$/.test(me.user.displayName) ? `${me.user.displayName}(관리자)` : `${me.user.displayName} (관리자)`,
  );

  await page.goto('/admin');
  await expect(page.locator('p', { hasText: '마지막 점검:' })).toHaveText(/마지막 점검: (전 항목 통과|이상 있음)\(\d{4}/);

  // 이 문항을 자동배점으로, 지표 둘(이름이 한글로 끝나는 것과 영문으로 끝나는 것)을 넣은 것처럼 보인다
  const metric = (n: number, label: string, value: string | null) => ({
    id: n,
    metricKey: `key_${n}`,
    label,
    value,
    valueType: 'number',
    unit: '건',
    rowVersion: 1,
  });
  await page.route('**/api/org?*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({
      response: res,
      json: { ...(await res.json()), metrics: [metric(1, '검사 건수', '1200'), metric(2, '건수 TAT', null)] },
    });
  });
  await page.route(`**/api/questions/${id}`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), scoringMode: 'auto' } });
  });
  await page.route(`**/api/questions/${id}/scoring`, (route) =>
    route.fulfill({
      json: {
        questionId: id,
        mode: 'auto',
        score: null,
        maxScore: 2,
        scoreOverridden: false,
        overrideReason: null,
        rowVersion: 1,
        criteria: [],
        criteriaTotal: { score: null, maxScore: 0 },
        autoRule: null,
      },
    }),
  );
  await page.goto(`/q/${id}`);
  const options = page.locator('label', { hasText: '기관 지표(기관 정보 메뉴에서 관리)' }).locator('option');
  await expect(options).toHaveText(['(선택 안 함)', '검사 건수(key_1) = 1200건', '건수 TAT (key_2), 미입력']);

  await page.route('**/api/review/summary*', (route) =>
    route.fulfill({
      json: {
        cycle: { id: 1, name: '2026년 심사', year: 2026 },
        total: 1,
        docs: [],
        recheck: [],
        autoStale: [
          {
            questionId: id,
            questionNo: '50.010.010',
            categoryId: 1,
            currentScore: 1,
            scoreOverridden: false,
            overrideReason: null,
            newScore: null,
            metricKey: 'key_1',
            metricLabel: '검사 건수',
            metricValue: null,
            metricId: 1,
            metricVersion: 1,
            metricUnit: '건',
            rowVersion: 1,
            pending: 'stale',
            problem: null,
          },
        ],
      },
    }),
  );
  await page.goto('/review');
  await expect(page.locator('tr', { hasText: '50.010.010' }).locator('td.dim').first()).toHaveText('검사 건수(미입력)');
});
