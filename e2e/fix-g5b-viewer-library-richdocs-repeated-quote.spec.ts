/**
 * 같은 쪽에 반복되는 PDF 문구 E2E (ANC-09).
 * 'Label A = 123', 'Label B = 123' 두 줄에서 둘째 줄의 '123' 을 끌어 연결하면 근거가 둘째 줄을 가리켜야 한다.
 * 예전에는 선택의 세로 위치를 쪽 글자 수에 곱해 가장 가까운 후보를 골라 첫 줄의 '123' 이 저장됐다.
 * 화면 글자층에서 몇 번째 문구인지로 정하고, 정할 수 없으면 다시 고르라고 안내한다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 이 파일이 만든 문항 연결은 끝에서 지운다.
 */
import { test, expect as baseExpect, type Locator, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const THIS_YEAR = new Date().getFullYear();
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
  await expect(page.locator('.pvp-mapbar')).toContainText(`「${Q.no}」`);
}

/** 글자 조각 안의 sub 를 마우스로 끌어 고른다 (e2e/office.spec.ts 와 같은 방법) */
async function dragSelect(page: Page, piece: Locator, sub: string): Promise<void> {
  await piece.scrollIntoViewIfNeeded();
  const pts = await piece.evaluate((el, s) => {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes(s));
    if (!node) throw new Error(`글자 노드에서 '${s}' 를 찾지 못했다`);
    const from = (node.textContent ?? '').lastIndexOf(s);
    const to = from + s.length;
    const r = document.createRange();
    r.setStart(node, from);
    r.setEnd(node, from + 1);
    const a = r.getClientRects()[0] ?? r.getBoundingClientRect();
    r.setStart(node, to - 1);
    r.setEnd(node, to);
    const rs = r.getClientRects();
    const b = rs[rs.length - 1] ?? r.getBoundingClientRect();
    return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2 };
  }, sub);
  await page.mouse.move(pts.x0, pts.y0);
  await page.mouse.down();
  await page.mouse.move((pts.x0 + pts.x1) / 2, (pts.y0 + pts.y1) / 2, { steps: 6 });
  await page.mouse.move(pts.x1, pts.y1, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain(sub);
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

test('같은 쪽의 둘째 줄 문구를 고르면 근거가 둘째 줄을 가리킨다', async ({ page }) => {
  await login(page);
  const lineB = `Label B ${RUN} = 123`;
  const up = await page.request.post('/api/docs', {
    multipart: {
      file: {
        name: 'labels.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(buildTestPdf([[`Label A ${RUN} = 123`, lineB]])),
      },
      title: `V-repeat ${RUN}`,
      versionLabel: 'v1',
      year: String(THIS_YEAR),
    },
  });
  expect(up.status()).toBe(201);
  const doc = (await up.json()) as { documentId: number; versionId: number };
  const pt = (await (await page.request.get(`/api/docs/versions/${doc.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const text = pt.pages[0]!.text;
  const second = pt.pages[0]!.startOffset + text.lastIndexOf('123');
  expect(text.indexOf('123')).toBeLessThan(text.lastIndexOf('123'));

  await page.goto(`/docs/${doc.documentId}`);
  const span = page.locator('.textLayer span').filter({ hasText: lineB }).first();
  await expect(span).toBeVisible({ timeout: 30_000 });
  await enterMapMode(page);
  await dragSelect(page, span, '123');
  await expect(page.locator('.pvp-toolbar').first()).toBeVisible();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/anchors');
  await page.keyboard.press('Enter');
  const res = await created;
  const sent = res.request().postDataJSON() as { startOffset: number; endOffset: number; quoteExact: string };
  const body = (await res.json()) as { passageId?: number; anchorId?: number };
  if (body.passageId) {
    const qid = (sent as unknown as { questionIds: number[] }).questionIds[0]!;
    createdLinks.push({ passageId: body.passageId, questionId: qid });
  }
  expect(sent.quoteExact).toBe('123');
  expect(sent.startOffset, '둘째 줄의 123 을 가리킨다').toBe(second);
  expect(sent.endOffset).toBe(second + 3);
});
