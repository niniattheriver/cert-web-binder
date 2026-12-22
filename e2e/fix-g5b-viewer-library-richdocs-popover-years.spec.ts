/**
 * 뷰어 팝오버의 '이 근거를 인용한 문항' E2E (UI-01, ANC-03).
 * - 이월된 같은 번호의 문항이 함께 걸려 있으면 줄마다 연도를 보이고, [연결 해제…]는 연도를 넣은 확인을 받은 뒤에만
 *   그 문항(그 연도)의 연결을 푼다. 취소하면 아무 요청도 보내지 않는다.
 * - 이전 버전(보기만 가능)을 열면 팝오버에 [연결 해제…], [+ 다른 문항에도 연결]이 없다.
 * 서버 쪽 규칙(연도 필드, 이전 버전 409, 확인 필요 근거 409)은 server/src/routes/anchors-years.integration.test.ts 가 본다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 이 파일이 만든 문항 연결은 끝에서 지운다.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const THIS_YEAR = new Date().getFullYear();
const QNO = '60.060.020';

const createdLinks: { passageId: number; questionId: number }[] = [];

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

async function questionId(page: Page, no: string): Promise<number> {
  const r = (await (await page.request.get(`/api/search?q=${encodeURIComponent(no)}`)).json()) as {
    questions: { id: number; questionNo: string }[];
  };
  const q = r.questions.find((x) => x.questionNo === no);
  expect(q, `시드 문항 ${no}`).toBeTruthy();
  return q!.id;
}

async function uploadPdf(page: Page, lines: string[], o: { title?: string; label: string; documentId?: number }) {
  const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = {
    file: { name: 'guide.pdf', mimeType: 'application/pdf', buffer: Buffer.from(buildTestPdf([lines])) },
    versionLabel: o.label,
    year: String(THIS_YEAR),
  };
  if (o.title) multipart.title = o.title;
  if (o.documentId != null) multipart.documentId = String(o.documentId);
  const res = await page.request.post('/api/docs', { multipart });
  expect(res.status()).toBe(201);
  return (await res.json()) as { documentId: number; versionId: number };
}

/** 1쪽 글자에서 인용을 찾아 근거를 만든다 (서버가 쪽 글자와 대조하므로 오프셋은 정본 기준) */
async function anchorOn(page: Page, versionId: number, quote: string, qid: number): Promise<{ passageId: number; anchorId: number }> {
  const pt = (await (await page.request.get(`/api/docs/versions/${versionId}/page-text`)).json()) as {
    pages: { pageNo: number; startOffset: number; text: string }[];
  };
  const p1 = pt.pages[0]!;
  const idx = p1.text.indexOf(quote);
  expect(idx, '인용이 쪽 글자에 있다').toBeGreaterThanOrEqual(0);
  const start = p1.startOffset + idx;
  const res = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: versionId,
      questionIds: [qid],
      quoteExact: quote,
      startOffset: start,
      endOffset: start + quote.length,
      pageStart: 1,
      pageEnd: 1,
      rects: [{ page: 1, rects: [[0.1, 0.07, 0.6, 0.1]] }],
      force: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = (await res.json()) as { passageId: number; anchorId: number };
  createdLinks.push({ passageId: body.passageId, questionId: qid });
  return body;
}

test.afterAll(async ({ browser }) => {
  if (createdLinks.length === 0) return;
  const page = await browser.newPage();
  await login(page);
  for (const l of createdLinks) {
    expect([200, 404]).toContain(await removeEvidenceLink(page.request, l.passageId, l.questionId));
  }
  await page.close();
});

test('이월된 같은 번호 문항: 팝오버가 연도를 보이고, 연결 해제는 연도를 넣어 확인한 뒤 그 연도만 푼다', async ({ page }) => {
  await login(page);
  const qid = await questionId(page, QNO);
  const quote = `Restore test result ${RUN}`;
  const doc = await uploadPdf(page, [quote, 'Second line of the fictional guideline.'], { title: `V-pop ${RUN} 연도`, label: 'v1' });
  const anchor = await anchorOn(page, doc.versionId, quote, qid);

  // 이월된 다음 해 문항(같은 번호)이 같은 근거에 걸린 상태를 응답에 더해 보인다
  let realYear = 0;
  const FAKE_ID = 990000 + (Date.now() % 9000);
  await page.route(`**/api/docs/versions/${doc.versionId}/anchors`, async (route) => {
    const r = await route.fetch();
    const body = (await r.json()) as { anchors: { anchorId: number; questions: Record<string, unknown>[] }[] };
    for (const a of body.anchors) {
      if (a.anchorId !== anchor.anchorId) continue;
      const own = a.questions[0]!;
      realYear = Number(own.year);
      a.questions.push({ ...own, id: FAKE_ID, cycleId: 99999, year: realYear + 1, cycleName: `${realYear + 1}년 심사` });
    }
    await route.fulfill({ response: r, json: body });
  });
  const deletes: string[] = [];
  await page.route('**/api/passages/*/links/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deletes.push(route.request().url());
    await route.fulfill({ status: 200, json: { ok: true, passageDeleted: false } });
  });

  await page.goto(`/docs/${doc.documentId}`);
  const badge = page.locator('.pvp-badge').first();
  await expect(badge).toBeVisible({ timeout: 30_000 });
  await badge.click();
  const pop = page.locator('.pvp-popover');
  const rows = pop.locator('.pvp-pop-q');
  await expect(rows).toHaveCount(2);
  expect(realYear).toBeGreaterThan(2000);
  // 최신 연도가 먼저, 줄마다 연도
  await expect(rows.nth(0).locator('.pvp-pop-year')).toHaveText(`${realYear + 1}년`);
  await expect(rows.nth(1).locator('.pvp-pop-year')).toHaveText(`${realYear}년`);

  // 취소하면 아무것도 풀지 않는다
  const messages: string[] = [];
  page.once('dialog', (d) => {
    messages.push(d.message());
    void d.dismiss();
  });
  await rows.nth(0).getByRole('button', { name: '연결 해제…' }).click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toContain(`「${QNO}」(${realYear + 1}년)`);
  expect(messages[0]).toContain(`같은 번호의 ${realYear}년 문항 연결은 그대로 남습니다`);
  await page.waitForTimeout(300);
  expect(deletes).toEqual([]);

  // 확인하면 고른 연도의 문항만 푼다(화면이 본 버전도 함께 보낸다)
  page.once('dialog', (d) => void d.accept());
  await rows.nth(0).getByRole('button', { name: '연결 해제…' }).click();
  await expect.poll(() => deletes.length).toBe(1);
  expect(deletes[0]).toContain(`/api/passages/${anchor.passageId}/links/${FAKE_ID}`);
  expect(deletes[0]).toContain(`versionId=${doc.versionId}`);
  await expect(page.locator('.pvp-toast')).toContainText(`(${realYear + 1}년) 연결을 해제했습니다`);
  // 해제 뒤 다시 받는 근거 목록 요청이 끝나기 전에 시험이 끝나도 가로채기 처리가 실패로 남지 않게 한다
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('이전 버전(보기만 가능)의 팝오버에는 연결을 바꾸는 단추가 없다', async ({ page }) => {
  await login(page);
  const qid = await questionId(page, QNO);
  const quote = `Annual training twice ${RUN}`;
  const v1 = await uploadPdf(page, [quote, 'Version one body.'], { title: `V-pop ${RUN} 이전 버전`, label: 'v1' });
  await anchorOn(page, v1.versionId, quote, qid);
  // 같은 문장이 그대로인 새 버전: 근거가 자동으로 옮겨져 두 버전 모두 하이라이트가 있다
  const v2 = await uploadPdf(page, [quote, 'Version two body, revised.'], { label: 'v2', documentId: v1.documentId });

  await page.goto(`/docs/${v1.documentId}?v=${v1.versionId}`);
  await expect(page.locator('.badge', { hasText: '이전 버전(보기만 가능)' })).toBeVisible();
  await page.locator('.pvp-badge').first().click();
  const pop = page.locator('.pvp-popover');
  await expect(pop.locator('.pvp-pop-q')).toHaveCount(1);
  await expect(pop.locator('.pvp-pop-readonly')).toBeVisible();
  await expect(pop.getByRole('button', { name: '연결 해제…' })).toHaveCount(0);
  await expect(pop.getByRole('button', { name: '+ 다른 문항에도 연결' })).toHaveCount(0);

  // 현재 버전에서는 그대로 바꿀 수 있다
  await page.goto(`/docs/${v1.documentId}?v=${v2.versionId}`);
  await expect(page.locator('.badge', { hasText: '이전 버전(보기만 가능)' })).toHaveCount(0);
  await page.locator('.pvp-badge').first().click();
  await expect(page.locator('.pvp-popover').getByRole('button', { name: '연결 해제…' })).toHaveCount(1);
  await expect(page.locator('.pvp-popover').getByRole('button', { name: '+ 다른 문항에도 연결' })).toHaveCount(1);
});
