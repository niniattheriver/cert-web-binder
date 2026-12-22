/**
 * 확인 필요 근거의 새 위치 지정 E2E (ANC-02).
 * 근거자료 개정으로 자동으로 옮기지 못한 근거를 문서 화면 오른쪽 목록의 [새 위치 지정]으로 고르면, 새 근거를
 * 만들지 않고 같은 근거(문항 연결 그대로)가 그 위치로 확정된다. 확인 필요 표시와 옛 인용 검색 결과가 함께 사라진다.
 * 서버 규칙은 server/src/routes/anchors-verify.integration.test.ts 가 본다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 이 파일이 만든 문항 연결은 끝에서 지운다.
 */
import { test, expect as baseExpect, type Locator, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const THIS_YEAR = new Date().getFullYear();
const QNOS = ['60.060.010', '60.060.020'];
const OLD = `Annual training is held twice a year ${RUN}.`;
const NEW = `Annual training is held three times a year ${RUN}.`;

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
  return (await res.json()) as { documentId: number; versionId: number; reanchor?: { auto: number; needsReview: number } };
}

interface AnchorRow {
  anchorId: number;
  passageId: number;
  status: string;
  quote: string;
  questions: { id: number }[];
}

async function anchorsOf(page: Page, vid: number): Promise<AnchorRow[]> {
  return ((await (await page.request.get(`/api/docs/versions/${vid}/anchors`)).json()) as { anchors: AnchorRow[] }).anchors;
}

/** 글자 조각 안의 sub 를 마우스로 끌어 고른다 (e2e/office.spec.ts 와 같은 방법) */
async function dragSelect(page: Page, piece: Locator, sub: string): Promise<void> {
  await piece.scrollIntoViewIfNeeded();
  const pts = await piece.evaluate((el, s) => {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes(s));
    if (!node) throw new Error(`글자 노드에서 '${s}' 를 찾지 못했다`);
    const from = (node.textContent ?? '').indexOf(s);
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
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain(sub.slice(0, 6));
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

test('개정으로 확인 필요가 된 근거: [새 위치 지정]으로 고르면 같은 근거가 새 문장으로 확정되고 확인 필요, 옛 인용 검색에서 빠진다', async ({ page }) => {
  await login(page);
  const qids = await Promise.all(QNOS.map((no) => questionId(page, no)));
  const v1 = await uploadPdf(page, [OLD, 'Other line of the fictional guideline.'], { title: `V-reloc ${RUN}`, label: 'v1' });
  // v1 에 근거를 만든다 (두 문항이 함께 쓰는 근거)
  const pt = (await (await page.request.get(`/api/docs/versions/${v1.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const idx = pt.pages[0]!.text.indexOf(OLD);
  expect(idx).toBeGreaterThanOrEqual(0);
  const made = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: v1.versionId,
      questionIds: qids,
      quoteExact: OLD,
      startOffset: pt.pages[0]!.startOffset + idx,
      endOffset: pt.pages[0]!.startOffset + idx + OLD.length,
      pageStart: 1,
      pageEnd: 1,
      rects: [{ page: 1, rects: [[0.1, 0.07, 0.7, 0.1]] }],
      force: true,
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const { passageId } = (await made.json()) as { passageId: number };
  for (const q of qids) createdLinks.push({ passageId, questionId: q });

  // 문장이 바뀐 새 버전: 자동으로 옮기지 못해 확인 필요가 된다
  const v2 = await uploadPdf(page, [NEW, 'Other line of the fictional guideline.'], { label: 'v2', documentId: v1.documentId });
  const pending = (await anchorsOf(page, v2.versionId)).find((a) => a.passageId === passageId);
  expect(pending?.status).toBe('needs_review');

  await page.goto(`/docs/${v1.documentId}`);
  const span = page.locator('.textLayer span').filter({ hasText: NEW }).first();
  await expect(span).toBeVisible({ timeout: 30_000 });
  // 안내대로 연결 모드로 다시 이으려 하면, 그 문항이 쓰는 확인 필요 근거가 있으니 [새 위치 지정]을 쓰라고 알린다
  await page.getByRole('button', { name: '근거 연결 모드(M)' }).click();
  const picker = page.getByRole('dialog', { name: /근거를 연결할 문항 고르기/ });
  await picker.getByRole('textbox', { name: '문항 번호 또는 검색어' }).fill(QNOS[0]!.replace(/\./g, ''));
  await expect(picker.locator('[role="option"]').first()).toContainText(QNOS[0]!, { timeout: 10_000 });
  await picker.getByRole('textbox', { name: '문항 번호 또는 검색어' }).press('Enter');
  await expect(page.locator('.pvp-mapbar-pending')).toContainText('[새 위치 지정]');
  await page.keyboard.press('Escape');
  await expect(page.locator('.pvp-mapbar')).toHaveCount(0);

  const item = page.locator('.docv-rail-list li').filter({ hasText: OLD.slice(0, 20) });
  await item.getByRole('button', { name: '새 위치 지정' }).click();
  // 고르기 전에 적용 범위(두 문항, 연도)를 보인다
  const bar = page.locator('.pvp-relocatebar');
  await expect(bar).toContainText('문항 2개');
  for (const no of QNOS) await expect(bar).toContainText(`「${no}」`);

  await dragSelect(page, span, NEW);
  const toolbar = page.locator('.pvp-relocate-toolbar');
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: /이 위치로 정하기/ }).click();
  await expect(page.locator('.pvp-toast')).toContainText('근거의 새 위치를 정했습니다');
  await expect(bar).toHaveCount(0);

  // 같은 근거가 새 문장으로 확정: 새 발췌를 만들지 않았고 두 문항 연결이 그대로다
  const after = (await anchorsOf(page, v2.versionId)).filter((a) => a.passageId === passageId);
  expect(after).toHaveLength(1);
  expect(after[0]!.status).toBe('resolved');
  expect(after[0]!.quote).toContain(`three times a year ${RUN}`);
  expect(after[0]!.questions.map((q) => q.id).sort()).toEqual([...qids].sort());
  expect((await anchorsOf(page, v2.versionId)).filter((a) => a.status === 'needs_review')).toHaveLength(0);
  await expect(page.locator('.docv-rail-list li').filter({ hasText: '확인 필요' })).toHaveCount(0);

  // 검색: 옛 인용으로는 이 근거가 나오지 않고 새 인용으로 나온다
  const search = async (q: string) =>
    ((await (await page.request.get(`/api/search?q=${encodeURIComponent(q)}`)).json()) as { passages: { passageId: number }[] })
      .passages;
  expect((await search(`twice a year ${RUN}`)).some((p) => p.passageId === passageId)).toBe(false);
  expect((await search(`three times a year ${RUN}`)).some((p) => p.passageId === passageId)).toBe(true);
});
