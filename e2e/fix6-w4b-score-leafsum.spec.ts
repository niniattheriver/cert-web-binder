/**
 * 세부항목 배점의 합이 문항 배점과 다른 합산 문항 E2E: 다 만점이어도 채점 끝도 감점도 아니고, 까닭이 목록과 문항에 보인다.
 * 채점 수와 감점 수, 엑셀은 서버 시험이 본다(scoring-outputs.integration.test.ts R3-12).
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 50.040.040(배점 3, 다른 시험이 쓰지 않음)을 합산으로
 * 바꾸고 되돌린다. 다른 시험이 현재 연도를 잠깐 바꿔도 되게 연도(2026)를 적어 부른다.
 */
import { test, expect, type Page } from '@playwright/test';

const NO = '50.040.040';
const CATEGORY = 1; // 데모 시드의 2026년 '50 개인정보 보호'

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

test('합산: 세부항목 배점의 합이 모자라면 다 만점이어도 채점 중이고, 모자란 항목을 더해 채점하면 끝난다', async ({ page }) => {
  await api(page, 'POST', '/api/auth/login', { username: 'admin', password: 'day1pass' });
  const { questions } = await api<{ questions: { id: number; questionNo: string; maxScore: number }[] }>(
    page,
    'GET',
    `/api/categories/${CATEGORY}/questions`,
  );
  const q = questions.find((x) => x.questionNo === NO)!;
  expect(q.maxScore).toBe(3);
  const scoring = () =>
    api<{ rowVersion: number; criteria: { id: number }[] }>(page, 'GET', `/api/questions/${q.id}/scoring`);
  const change = async <T,>(method: string, path: string, data: object): Promise<T> =>
    api<T>(page, method, `/api/questions/${path}`, { ...data, rowVersion: (await scoring()).rowVersion });
  // 근거와 지적을 두어, 상태 표시가 채점만으로 갈리고 결과 요약에도 나오게 한다
  const link = await api<{ id: number }>(page, 'POST', `/api/questions/${q.id}/links`, { url: 'https://example.org/e2e-w4b', label: '시험 근거' });
  try {
    await change('PATCH', `${q.id}/scoring-mode`, { mode: 'composite' });
    await change('PATCH', `${q.id}`, { findingsText: '시험 지적' });
    for (const label of ['계획', '시행']) {
      const { criteria } = await change<{ criteria: { id: number }[] }>('POST', `${q.id}/criteria`, { label, maxScore: 1 });
      await change('PATCH', `criteria/${criteria.at(-1)!.id}`, { score: 1 });
    }

    // 2점(1 + 1) / 배점 3: 예전에는 채점 끝에 감점이었다
    const listRow = page.locator('.qrow-body', { hasText: NO });
    await page.goto(`/c/${CATEGORY}`);
    await page.locator('.chip', { hasText: '미채점' }).click();
    await expect(listRow.locator('.q-score')).toHaveText('2 / 3 (배점 불일치)');
    await expect(listRow.locator('.status-glyph')).toHaveClass(/st-partial/);
    await page.goto('/summary?year=2026');
    const summaryRow = page.locator('tr.row-link', { hasText: NO });
    await expect(summaryRow).toContainText('2 / 3 (배점 불일치)');
    await expect(summaryRow).not.toContainText('감점');
    await page.goto(`/print/${CATEGORY}`);
    await expect(page.locator('.pr-toc-table tr', { hasText: NO }).locator('.pr-toc-score')).toHaveText('2 / 3 (배점 불일치)');
    await expect(page.locator('article.pr-q', { hasText: NO }).locator('.pr-grade')).toContainText('점수: 2 / 3 (배점 불일치)');

    // 문항 화면이 까닭을 적고, 여기서 모자란 항목을 더해 끝낼 수 있다
    await page.goto(`/q/${q.id}`);
    const panel = page.locator('.scoring-panel');
    const railGlyph = page.locator('.qd3-rail-item', { hasText: NO }).locator('.status-glyph');
    await expect(panel.locator('.scoring-warn')).toContainText('세부항목 배점의 합(2)이 문항 배점(3)과 다릅니다');
    await expect(railGlyph).toHaveClass(/st-partial/);
    await panel.getByLabel('항목명').fill('기록');
    await panel.getByLabel('항목 배점').fill('1');
    await panel.getByRole('button', { name: '+ 항목 추가' }).click();
    await expect(panel.locator('.scoring-warn')).toHaveCount(0);
    await panel.getByLabel('기록 점수').fill('1');
    await panel.getByLabel('기록 점수').press('Enter');
    await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('3');
    await expect(railGlyph).toHaveClass(/st-full/);
    await page.goto(`/c/${CATEGORY}`);
    await expect(listRow.locator('.q-score')).toHaveText('3 / 3');
  } finally {
    for (const c of (await scoring()).criteria) await change('DELETE', `criteria/${c.id}`, {});
    await change('PATCH', `${q.id}/scoring-mode`, { mode: 'simple' });
    await change('PATCH', `${q.id}`, { findingsText: null });
    await api(page, 'DELETE', `/api/questions/links/${link.id}`);
  }
});
