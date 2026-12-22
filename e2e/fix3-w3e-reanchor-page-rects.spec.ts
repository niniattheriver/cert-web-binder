/**
 * PDF 근거의 사각형은 고른 글자가 있는 자리에만(R2-08).
 * 쪽을 넘겨 끌면 브라우저는 선택 범위에 통째로 든 요소(다음 쪽의 캔버스, 앞 쪽에 있던 형광펜과 문항 배지)의 상자도 함께
 * 돌려준다. 예전에는 그대로 저장해 2쪽의 글자에 1쪽의 사각형이 섞이고, 2쪽은 쪽 전체가 칠해졌다. 이제 화면은 고른 글자의
 * 사각형만 보내고, 서버는 글자가 없는 쪽의 사각형이 섞인 요청을 거절한다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 이 파일이 만든 문항 연결은 끝에서 지운다.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const Q = { no: '60.060.010', typed: '60060010' };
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

async function enterMapMode(page: Page): Promise<void> {
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  const picker = page.getByRole('dialog', { name: /근거를 연결할 문항 고르기/ });
  await expect(picker).toBeVisible();
  await picker.getByRole('textbox', { name: '문항 번호 또는 검색어' }).fill(Q.typed);
  await expect(picker.locator('[role="option"]').first()).toContainText(Q.no, { timeout: 10_000 });
  await picker.getByRole('textbox', { name: '문항 번호 또는 검색어' }).press('Enter');
  await expect(picker).toBeHidden();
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

interface Sent {
  questionIds: number[];
  quoteExact: string;
  pageStart: number;
  pageEnd: number;
  rects: { page: number; rects: [number, number, number, number][] }[];
}

/** (x0, y0) 에서 (x1, y1) 까지 끌고 Enter 로 연결한다. 보낸 요청을 돌려준다 */
async function dragAndLink(page: Page, x0: number, y0: number, x1: number, y1: number): Promise<Sent> {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 8 });
  await page.mouse.move(x1, y1, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator('.pvp-toolbar').first()).toBeVisible();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/anchors');
  await page.keyboard.press('Enter');
  const res = await created;
  expect(res.status(), await res.text()).toBe(201);
  const sent = res.request().postDataJSON() as Sent;
  createdLinks.push({ passageId: ((await res.json()) as { passageId: number }).passageId, questionId: sent.questionIds[0]! });
  return sent;
}

/** 글자가 text 인 줄의 화면 위치 */
async function lineBox(page: Page, text: string): Promise<{ x0: number; x1: number; y: number }> {
  const span = page.locator('.textLayer span').filter({ hasText: text }).first();
  await expect(span).toBeVisible({ timeout: 30_000 });
  return span.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x0: r.left + 1, x1: r.right - 1, y: r.top + r.height / 2 };
  });
}

/** page 쪽과 그 앞 쪽의 경계가 화면 가운데쯤 오게 굴린다 */
async function showBreakBefore(page: Page, pageNo: number): Promise<void> {
  await page.locator(`.page[data-page-number="${pageNo}"]`).evaluate((el) => {
    let box = el.parentElement;
    while (box && box.scrollHeight <= box.clientHeight + 1) box = box.parentElement;
    box!.scrollTop += el.getBoundingClientRect().top - window.innerHeight * 0.6;
  });
  await page.waitForTimeout(300);
}

/** 모두 한 줄 높이의 사각형인가(쪽 크기로 나눈 값. 12pt 글자의 줄은 쪽 높이의 2% 안쪽) */
const oneLineEach = (s: Sent): boolean => s.rects.every((g) => g.rects.every(([, y0, , y1]) => y1 - y0 < 0.03));

test('쪽을 넘겨 골라도 근거의 사각형은 고른 글자가 있는 자리에만 저장된다', async ({ page }) => {
  await login(page);
  const quote = `Records are kept for three years ${RUN}`;
  /** 글자로 차 있고 아래 여백만 비어 있는 쪽 */
  const fill = (name: string): string[] => Array.from({ length: 29 }, (_, i) => `${name} ${i + 2} ${RUN}`);
  const first = `Cover ${RUN}`;
  const tail = `Tail of the rule ${Q.no} ${RUN}`; // 배지와 같은 번호라도 본문에 있으면 인용에 남긴다
  const up = await page.request.post('/api/docs', {
    multipart: {
      file: {
        name: 'pages.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(buildTestPdf([[first, ...fill('Alpha')], [quote, ...fill('Beta')], [tail, 'End']])),
      },
      title: `V-pages ${RUN}`,
      versionLabel: 'v1',
      year: String(new Date().getFullYear()),
    },
  });
  expect(up.status()).toBe(201);
  const doc = (await up.json()) as { documentId: number; versionId: number };

  await page.goto(`/docs/${doc.documentId}`);
  await lineBox(page, first);
  await enterMapMode(page);
  // 1쪽에 형광펜과 문항 배지가 하나 있다
  const a = await lineBox(page, first);
  expect((await dragAndLink(page, a.x0, a.y, a.x1, a.y)).rects.map((g) => g.page)).toEqual([1]);
  await expect(page.locator('.pvp-toolbar')).toHaveCount(0);
  await expect(page.locator('.page[data-page-number="1"] .pvp-badge')).toContainText(Q.no);

  // 1쪽 마지막 줄의 끝에서 끌기 시작해 2쪽 첫 줄만 골랐다
  await showBreakBefore(page, 2);
  const c = await lineBox(page, `Alpha 30 ${RUN}`);
  const b = await lineBox(page, quote);
  const sloppy = await dragAndLink(page, c.x1, c.y, b.x1, b.y);
  expect(sloppy.quoteExact).toBe(quote);
  expect([sloppy.pageStart, sloppy.pageEnd]).toEqual([2, 2]);
  expect(sloppy.rects.map((g) => [g.page, g.rects.length])).toEqual([[2, 1]]);
  expect(oneLineEach(sloppy), JSON.stringify(sloppy.rects)).toBe(true);
  await expect(page.locator('.pvp-toolbar')).toHaveCount(0);
  await expect(page.locator('.page[data-page-number="2"] .pvp-badge')).toContainText(Q.no);

  // 2쪽 마지막 줄에서 3쪽 첫 줄까지 이어진 인용: 두 쪽에 줄마다 하나씩, 2쪽의 사각형은 맨 위의 형광펜이 아니라 마지막 줄이다
  await showBreakBefore(page, 3);
  const d = await lineBox(page, `Beta 30 ${RUN}`);
  const e = await lineBox(page, tail);
  const across = await dragAndLink(page, d.x0, d.y, e.x1, e.y);
  expect(across.quoteExact).toBe(`Beta 30 ${RUN}\n${tail}`);
  expect([across.pageStart, across.pageEnd]).toEqual([2, 3]);
  expect(across.rects.map((g) => [g.page, g.rects.length])).toEqual([[2, 1], [3, 1]]);
  expect(oneLineEach(across), JSON.stringify(across.rects)).toBe(true);
  expect(across.rects[0]!.rects[0]![1]).toBeGreaterThan(0.7);
});
