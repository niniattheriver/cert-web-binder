/**
 * PDF 에서 끌어 고른 글자를 저장된 글자와 맞추기, 맞추지 못했을 때의 이유 (V6-VIEWER-02)
 *
 * 화면 글자층은 PDF 의 글자를 그대로 두고(µ U+00B5, 묶음 글자 ﬁ U+FB01), 서버가 저장한 쪽 글자는 pdf.js 가 바꾼 표기
 * (μ U+03BC, fi)다. 검사 지침서에 흔한 '25 µL' 를 고르면 연결되지 않고, 글자가 멀쩡한 쪽인데도 스캔한 쪽일 수 있다고 했다.
 *
 * 실행 전제: 데모 시드를 올린 서버가 떠 있어야 한다. 만든 자료와 연결은 시드에 없는 이름을 쓴다(연결은 끝에서 지운다).
 */
import { test, expect as baseExpect, type Locator, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util';

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Math.random().toString(36).slice(2, 7);
const Q = { no: '60.060.020', typed: '60060020' };
const MICRO = '\u00b5'; // 마이크로 기호 (Word 자동 고침, Alt+0181, Option+M)
const MU = '\u03bc'; // 그리스 문자 뮤
const FI = '\ufb01'; // 묶음 글자 fi

const createdLinks: { passageId: number; questionId: number }[] = [];

/** 시험 PDF 는 ASCII 로만 쓴다: '~' 는 마이크로 기호, '^' 는 묶음 글자 fi 로 그려지게 글꼴 인코딩을 바꾸고 xref 를 다시 쓴다 */
function pdfOf(pages: string[][]): Buffer {
  const encoding = '<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [1 /fi] >>';
  const src = Buffer.from(buildTestPdf(pages)).toString('latin1');
  const body = src
    .slice(0, src.lastIndexOf('xref\n0 '))
    .replace('/BaseFont /Helvetica >>', `/BaseFont /Helvetica /Encoding ${encoding} >>`)
    .replaceAll('~', '\u00b5')
    .replaceAll('^', '\u0001');
  const offsets = [...body.matchAll(/^\d+ 0 obj$/gm)].map((m) => String(m.index).padStart(10, '0'));
  const size = offsets.length + 1;
  const xref = `xref\n0 ${size}\n0000000000 65535 f \n${offsets.map((o) => `${o} 00000 n \n`).join('')}`;
  const tail = `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`;
  return Buffer.from(body + xref + tail, 'latin1');
}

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

async function upload(page: Page, pages: string[][], title: string): Promise<{ documentId: number; versionId: number }> {
  const res = await page.request.post('/api/docs', {
    multipart: {
      file: { name: 'sop.pdf', mimeType: 'application/pdf', buffer: pdfOf(pages) },
      title,
      versionLabel: 'v1',
      year: String(new Date().getFullYear()),
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as { documentId: number; versionId: number };
}

async function openInMapMode(page: Page, documentId: number): Promise<void> {
  await page.goto(`/docs/${documentId}`);
  await expect(page.locator('.textLayer span').first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  const picker = page.getByRole('dialog', { name: /근거를 연결할 문항 고르기/ });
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
    if (!node) throw new Error(`글자 노드에서 '${s}' 를 찾지 못했다: ${el.textContent ?? ''}`);
    const from = (node.textContent ?? '').indexOf(s);
    const r = document.createRange();
    r.setStart(node, from);
    r.setEnd(node, from + 1);
    const a = r.getBoundingClientRect();
    r.setStart(node, from + s.length - 1);
    r.setEnd(node, from + s.length);
    const b = r.getBoundingClientRect();
    return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2 };
  }, sub);
  await page.mouse.move(pts.x0, pts.y0);
  await page.mouse.down();
  await page.mouse.move((pts.x0 + pts.x1) / 2, (pts.y0 + pts.y1) / 2, { steps: 6 });
  await page.mouse.move(pts.x1, pts.y1, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain(sub);
}

const line = (page: Page, text: string): Locator => page.locator('.textLayer span', { hasText: text });
const connect = (page: Page): Promise<void> => page.locator('.pvp-toolbar').getByRole('button', { name: /연결 ✓/ }).click();

interface AnchorRow {
  anchorId: number;
  passageId: number;
  quote: string;
  startOffset?: number;
}
async function anchorsOf(page: Page, versionId: number): Promise<AnchorRow[]> {
  return ((await (await page.request.get(`/api/docs/versions/${versionId}/anchors`)).json()) as { anchors: AnchorRow[] }).anchors;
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

test('마이크로 기호와 묶음 글자가 든 문구도 끌어 고른 자리에 연결된다', async ({ page }) => {
  await login(page);
  const doc = await upload(
    page,
    [[`Use the ^lter tip ${RUN}`, `Add 10 ~L of buffer ${RUN}`, `Mix well ${RUN}`, `Add 10 ~L of buffer ${RUN}`]],
    `V-micro ${RUN}`,
  );
  // 서버가 저장한 글자는 그리스 문자 뮤와 풀어 쓴 fi 다 (이 저장 글자와 오프셋은 바꾸지 않는다)
  const pt = (await (await page.request.get(`/api/docs/versions/${doc.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const text = pt.pages[0]!.text;
  expect(text).toContain(`10 ${MU}L`);
  expect(text).toContain('filter tip');

  const posts: { quoteExact: string; startOffset: number; questionIds: number[] }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/anchors')) posts.push(r.postDataJSON() as (typeof posts)[number]);
  });
  await openInMapMode(page, doc.documentId);
  const toast = page.locator('.pvp-toast');
  // 화면 글자층은 PDF 의 글자 그대로다
  await expect(line(page, `10 ${MICRO}L`)).toHaveCount(2);

  await dragSelect(page, line(page, `${FI}lter`), `the ${FI}lter tip`);
  await connect(page);
  await expect(toast).toContainText('연결했습니다');
  expect(posts[0]).toMatchObject({ quoteExact: 'the filter tip', startOffset: text.indexOf('the filter tip') });

  // 같은 문구가 두 번 있으면 고른 줄(둘째)로: 앞에 묶음 글자가 있어도 순번을 맞게 센다
  await dragSelect(page, line(page, `10 ${MICRO}L`).nth(1), `10 ${MICRO}L of`);
  await connect(page);
  await expect.poll(() => posts.length).toBe(2);
  await expect(toast).toContainText('연결했습니다');
  expect(posts[1]).toMatchObject({ quoteExact: `10 ${MU}L of`, startOffset: text.lastIndexOf(`10 ${MU}L of`) });

  const rows = await anchorsOf(page, doc.versionId);
  expect(rows.map((r) => r.quote).sort()).toEqual([`10 ${MU}L of`, 'the filter tip'].sort());
  for (const r of rows) createdLinks.push({ passageId: r.passageId, questionId: posts[0]!.questionIds[0]! });
});

test('쪽 옆 배지의 문항 번호는 문서의 글자로 세지 않는다: 번호가 되풀이되는 쪽에서도 고른 줄에 연결된다', async ({ page }) => {
  await login(page);
  const doc = await upload(page, [[`See ${Q.no} first`, `Label line ${RUN}`, `See ${Q.no} again`]], `V-badge ${RUN}`);
  const pt = (await (await page.request.get(`/api/docs/versions/${doc.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const posts: { startOffset: number; questionIds: number[] }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/anchors')) posts.push(r.postDataJSON() as (typeof posts)[number]);
  });
  await openInMapMode(page, doc.documentId);
  const toast = page.locator('.pvp-toast');
  await dragSelect(page, line(page, 'Label line'), `Label line ${RUN}`);
  await connect(page);
  await expect(toast).toContainText('연결했습니다');
  await expect(page.locator('.textLayer .pvp-badge')).toContainText(Q.no); // 배지는 글자층 안에 그려진다

  await dragSelect(page, line(page, 'again'), Q.no);
  await connect(page);
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]!.startOffset).toBe(pt.pages[0]!.text.lastIndexOf(Q.no));
  await expect(page.locator('.textLayer .pvp-badge')).toHaveCount(2);
  for (const r of await anchorsOf(page, doc.versionId)) {
    createdLinks.push({ passageId: r.passageId, questionId: posts[0]!.questionIds[0]! });
  }
});

test('고른 문구를 찾지 못하면 그 이유를 말한다: 스캔한 쪽 이야기는 글자 정보가 없는 쪽에서만 한다', async ({ page }) => {
  await login(page);
  const doc = await upload(page, [[`Store at 4 degrees ${RUN}`]], `V-miss ${RUN}`);
  // 서버의 쪽 글자를 바꿔 주어, 화면에 보이는 글자와 맞지 않는 세 경우를 만든다
  let edit = (t: string): string => t;
  await page.route(`**/api/docs/versions/${doc.versionId}/page-text`, async (route) => {
    const r = await route.fetch();
    const body = (await r.json()) as { pages: { text: string }[] };
    for (const p of body.pages) p.text = edit(p.text);
    await route.fulfill({ response: r, json: body });
  });
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/anchors')) posts.push(r.url());
  });
  const missToast = async (): Promise<string> => {
    await openInMapMode(page, doc.documentId);
    await dragSelect(page, line(page, 'Store at'), 'Store at 4 degrees');
    await connect(page);
    const toast = page.locator('.pvp-toast');
    await expect(toast).toBeVisible();
    // 긴 이유도 잘리지 않고 다 보인다
    expect(await toast.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    return (await toast.textContent()) ?? '';
  };

  // 낱말 사이의 빈칸만 골랐다 (좁아서 마우스 대신 선택을 만들고 손을 뗀 것처럼 알린다)
  await openInMapMode(page, doc.documentId);
  await line(page, 'Store at').evaluate((el) => {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE)!;
    const at = (node.textContent ?? '').indexOf(' ');
    window.getSelection()!.setBaseAndExtent(node, at, node, at + 1);
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
  });
  await connect(page);
  await expect(page.locator('.pvp-toast')).toContainText('빈칸만 골랐습니다');

  edit = (t) => t.replaceAll('4', '');
  const chars = await missToast();
  expect(chars).toContain('「4」');
  expect(chars).toContain('빼고 다시 선택');
  expect(chars).not.toContain('스캔');

  edit = (t) => t.replace('Store at 4 degrees', 'degrees 4 at Store');
  const order = await missToast();
  expect(order).toContain('이어지지 않아');
  expect(order).toContain('나누어 다시 선택');
  expect(order).not.toContain('스캔');

  edit = () => '';
  expect(await missToast()).toContain('글자 정보가 없');
  expect(posts).toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('글자 정보가 없는 쪽에서 끌면 왜 고를 수 없는지 알린다. 글자가 있는 쪽의 빈 곳에서는 알리지 않는다', async ({ page }) => {
  await login(page);
  const doc = await upload(page, [[`Text page ${RUN}`], []], `V-scan ${RUN}`);
  await openInMapMode(page, doc.documentId);
  const toast = page.locator('.pvp-toast');
  const dragOn = async (pageNo: number): Promise<void> => {
    const pg = page.locator(`.pdfViewer .page[data-page-number="${pageNo}"]`);
    await pg.scrollIntoViewIfNeeded();
    const b = (await pg.boundingBox())!;
    const y = Math.max(b.y, 160) + 160;
    await page.mouse.move(b.x + b.width * 0.3, y);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width * 0.6, y + 40, { steps: 6 });
    await page.mouse.up();
  };
  await dragOn(1);
  await page.waitForTimeout(400);
  await expect(toast).toHaveCount(0);
  await dragOn(2);
  await expect(toast).toContainText('글자 정보가 없');
  await expect(toast).toContainText('스캔');
  await expect(toast).toContainText('그림 파일');
});
