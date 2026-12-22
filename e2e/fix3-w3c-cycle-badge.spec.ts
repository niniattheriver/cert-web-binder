/**
 * 상단 '확인 필요' 배지가 화면을 옮기지 않아도 바로 맞는가 (w3c: V10-WALKTHROUGH-03).
 * 새 버전 업로드로 확인 필요 근거가 생길 때, 문서 화면에서 [이 위치로 정하기]로 확정했을 때, 확인 필요 근거의 연결을 해제했을 때,
 * 문항 화면에서 떼어 낸 근거자료 창에서 [이 그림으로 확인]을 눌렀을 때.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 이 파일이 만든 문항 연결은 끝에서 지운다.
 */
import { test, expect as baseExpect, type Locator, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { buildDemoPng } from '../seed/image-fixtures.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)
import { login, questionId } from './fix3-w3c-cycle-helpers';

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const TITLE = `V-badge ${RUN}`;
const OLD = [`Training is held twice a year ${RUN}.`, `Records are kept for two years ${RUN}.`];
const NEW = [`Training is held three times a year ${RUN}.`, `Records are kept for five years ${RUN}.`];

const links: { passageId: number; questionId: number }[] = [];

const pdfFile = (lines: string[]) => ({
  name: `${TITLE}.pdf`,
  mimeType: 'application/pdf',
  buffer: Buffer.from(buildTestPdf([lines])),
});

const badge = (page: Page) => page.locator('.topbar-nav').getByRole('link', { name: '확인 필요' }).locator('.nav-badge');

async function reviewTotal(page: Page): Promise<number> {
  return ((await (await page.request.get('/api/review/summary')).json()) as { total: number }).total;
}

/** 글자 조각 안의 sub 를 마우스로 끌어 고른다 */
async function dragSelect(page: Page, piece: Locator, sub: string): Promise<void> {
  await piece.scrollIntoViewIfNeeded();
  const pts = await piece.evaluate((el, s) => {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes(s))!;
    const from = (node.textContent ?? '').indexOf(s);
    const r = document.createRange();
    r.setStart(node, from);
    r.setEnd(node, from + s.length);
    const b = r.getBoundingClientRect();
    return { x0: b.left + 1, x1: b.right - 1, y: b.top + b.height / 2 };
  }, sub);
  await page.mouse.move(pts.x0, pts.y);
  await page.mouse.down();
  await page.mouse.move((pts.x0 + pts.x1) / 2, pts.y, { steps: 6 });
  await page.mouse.move(pts.x1, pts.y, { steps: 6 });
  await page.mouse.up();
}

test.afterAll(async ({ browser }) => {
  if (links.length === 0) return;
  const page = await browser.newPage();
  await login(page);
  for (const l of links) {
    expect([200, 404]).toContain(await removeEvidenceLink(page.request, l.passageId, l.questionId));
  }
  await page.close();
});

test('확인 필요 배지: 새 버전 업로드, 새 위치 지정, 연결 해제 뒤 바로 새 수를 보인다 (V10-WALKTHROUGH-03)', async ({ page }) => {
  await login(page);
  const qids = [await questionId(page, '60.060.010'), await questionId(page, '60.060.020')];
  // 첫 버전과 근거 둘 (문항마다 하나)
  const up = await page.request.post('/api/docs', { multipart: { file: pdfFile(OLD), title: TITLE, versionLabel: 'v1' } });
  expect(up.status(), await up.text()).toBe(201);
  const v1 = (await up.json()) as { documentId: number; versionId: number };
  const pt = (await (await page.request.get(`/api/docs/versions/${v1.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  for (const [i, quote] of OLD.entries()) {
    const at = pt.pages[0]!.startOffset + pt.pages[0]!.text.indexOf(quote);
    const made = await page.request.post('/api/anchors', {
      data: {
        documentVersionId: v1.versionId,
        questionIds: [qids[i]],
        quoteExact: quote,
        startOffset: at,
        endOffset: at + quote.length,
        pageStart: 1,
        pageEnd: 1,
        rects: [{ page: 1, rects: [[0.1, 0.07, 0.7, 0.1]] }],
      },
    });
    expect(made.status(), await made.text()).toBe(201);
    links.push({ passageId: ((await made.json()) as { passageId: number }).passageId, questionId: qids[i]! });
  }
  const before = await reviewTotal(page);

  // 1) 근거자료 화면에서 바뀐 파일을 올리면 확인 필요 2건이 생긴다
  await page.goto('/docs');
  await expect(page.locator('.doclib-drop')).toBeVisible();
  await expect(badge(page)).toHaveCount(before > 0 ? 1 : 0);
  await page.locator('.doclib-drop input[type="file"]').setInputFiles(pdfFile(NEW));
  await expect(page.locator('.doclib-bulk')).toContainText('업로드 완료');
  await expect(badge(page)).toHaveText(String(before + 2));

  // 2) 문서 화면에서 새 위치를 정하면 하나 준다
  await page.goto(`/docs/${v1.documentId}`);
  const span = page.locator('.textLayer span').filter({ hasText: NEW[0]! }).first();
  await expect(span).toBeVisible({ timeout: 30_000 });
  await expect(badge(page)).toHaveText(String(before + 2));
  const item = page.locator('.docv-rail-list li').filter({ hasText: OLD[0]!.slice(0, 24) });
  await item.getByRole('button', { name: '새 위치 지정' }).click();
  await dragSelect(page, span, NEW[0]!);
  await page.locator('.pvp-relocate-toolbar').getByRole('button', { name: /이 위치로 정하기/ }).click();
  await expect(page.locator('.pvp-toast')).toContainText('근거의 새 위치를 정했습니다');
  await expect(badge(page)).toHaveText(String(before + 1));
  await expect(page).toHaveURL(new RegExp(`/docs/${v1.documentId}$`)); // 화면을 옮기지 않았다

  // 3) 확인 필요인 근거의 연결을 문항에서 해제하면 또 하나 준다
  await page.goto(`/q/${qids[1]}`);
  await expect(badge(page)).toHaveText(String(before + 1));
  page.on('dialog', (d) => void d.accept());
  const card = page.locator('.evd-card').filter({ hasText: OLD[1]!.slice(0, 24) });
  await card.getByRole('button', { name: /연결 해제/ }).click();
  await expect(card).toHaveCount(0);
  if (before > 0) await expect(badge(page)).toHaveText(String(before));
  else await expect(badge(page)).toHaveCount(0);
});

test('떼어 낸 근거자료 창에서 그림 근거를 확인해도 문항 화면의 배지가 준다 (V10-WALKTHROUGH-03)', async ({ page }) => {
  await login(page);
  const qid = await questionId(page, '60.040.020');
  const title = `V-badge 그림 ${RUN}`;
  const png = (revised: boolean) => ({
    name: `${title}.png`,
    mimeType: 'image/png',
    buffer: Buffer.concat([buildDemoPng({ revised }), Buffer.from(RUN)]), // 실행마다 다른 파일
  });
  const up = await page.request.post('/api/docs', { multipart: { file: png(false), title, versionLabel: 'v1' } });
  expect(up.status(), await up.text()).toBe(201);
  const v1 = (await up.json()) as { documentId: number; versionId: number };
  const made = await page.request.post('/api/anchors/image', { data: { documentVersionId: v1.versionId, questionIds: [qid] } });
  expect(made.status(), await made.text()).toBe(201);
  links.push({ passageId: ((await made.json()) as { passageId: number }).passageId, questionId: qid });
  const up2 = await page.request.post('/api/docs', {
    multipart: { file: png(true), documentId: String(v1.documentId), versionLabel: 'v2' },
  });
  expect(up2.status(), await up2.text()).toBe(201);
  const total = await reviewTotal(page);
  expect(total).toBeGreaterThan(0);

  await page.goto(`/q/${qid}`);
  await expect(badge(page)).toHaveText(String(total));
  await page.locator('.evd-card').filter({ hasText: title }).getByRole('button', { name: '상세보기' }).click();
  const popup = page.waitForEvent('popup');
  await page.locator('.qd3-pane-head').getByRole('button', { name: '창 분리' }).click();
  const pane = await popup;
  await pane.locator('.ivp-review').getByRole('button', { name: '이 그림으로 확인' }).click();
  await expect(pane.locator('.pvp-toast')).toContainText('이 그림을 근거로 확인했습니다');
  if (total > 1) await expect(badge(page)).toHaveText(String(total - 1));
  else await expect(badge(page)).toHaveCount(0);
});
