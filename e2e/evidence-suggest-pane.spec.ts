/** 문항에서 추천한 쪽을 바로 연다. 글을 끌어 [연결]을 누르기 전에는 근거가 생기지 않는다. */
import { test as base, expect, type Page } from '@playwright/test';
import { removeEvidenceLink } from './evidence-util';
import { login, questionId } from './fix3-w3c-cycle-helpers';

const Q = '60.050.010';
const NEXT = '60.050.020';
const QUOTE = '업무용 단말과 서버에 백신 소프트웨어를 설치하고 점검한다.';

type Doc = { documentId: number; versionId: number };

async function upload(page: Page, title: string, documentId?: number): Promise<Doc> {
  // 텍스트 자료는 60줄마다 한 쪽이다. 두 쪽에 같은 검색어를 두고, 새 버전에는 없앤다.
  const text = documentId ? `개정한 자료 ${title}` : `${QUOTE}\n${title}\n${'기록\n'.repeat(58)}${QUOTE}`;
  const res = await page.request.post('/api/docs', {
    multipart: {
      file: { name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(text) },
      year: '2026',
      versionLabel: documentId ? 'v2' : 'v1',
      ...(documentId ? { documentId: String(documentId) } : { title }),
    },
  });
  expect(res.status()).toBe(201);
  return res.json();
}

const test = base.extend<{ doc: Doc & { title: string; qid: number; revise: () => Promise<void> } }>({
  doc: async ({ page }, use) => {
    await login(page);
    const qid = await questionId(page, Q);
    const title = `추천 시험 ${Date.now().toString(36)}`;
    const doc = await upload(page, title);
    let revised = false;
    const revise = async () => {
      await upload(page, title, doc.documentId);
      revised = true;
    };
    await use({ ...doc, title, qid, revise });
    // 다시 시험할 때 앞의 자료가 추천 목록을 채우지 않게 한다.
    if (!revised) await revise();
  },
});

async function suggest(page: Page, doc: Doc & { qid: number }) {
  await page.goto(`/q/${doc.qid}`);
  await page.getByRole('button', { name: '근거 추천' }).click();
  const hit = (n: number) => page.locator(`.evd-suggest-list a[href^="/docs/${doc.documentId}?v=${doc.versionId}&page=${n}&q="]`);
  await expect(hit(2)).toBeVisible();
  return hit;
}

async function detach(page: Page) {
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: '창 분리' }).click();
  const win = await opened;
  await expect(win.locator('.pw-head')).toBeVisible();
  await expect(page.locator('.qd3-pane')).toHaveCount(0);
  return win;
}

async function dragSecond(win: Page) {
  const line = win.locator('.opv-page[data-page="2"] [data-o]');
  await expect(line).toBeInViewport();
  const box = await line.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = range.getClientRects();
    const a = rects[0]!;
    const b = rects[rects.length - 1]!;
    return { left: a.left + 1, right: b.right - 1, start: a.top + a.height / 2, end: b.top + b.height / 2 };
  });
  await win.mouse.move(box.left, box.start);
  await win.mouse.down();
  await win.mouse.move(box.right, box.end, { steps: 12 });
  await win.mouse.up();
  await expect.poll(() => win.evaluate(() => window.getSelection()?.toString())).toBe(QUOTE);
}

for (const detached of [false, true]) {
  test(`${detached ? '분리 창' : '오른쪽 칸'}에서 추천한 쪽을 다시 열고 직접 고른 문장만 이 문항에 연결한다`, async ({ page, doc }) => {
    const hit = await suggest(page, doc);
    const win = detached ? await detach(page) : page;
    const writes: unknown[] = [];
    page.context().on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/api/anchors')) writes.push(r.postDataJSON());
    });
    const second = win.locator('.opv-page[data-page="2"]');
    await hit(1).click();
    await expect(win.locator('.pvp-mapbar')).toContainText(`「${Q}」`);
    await expect(win.locator('.qd3-pane-head.is-map, .pw-head.is-map')).toContainText(`연결 중: ${doc.title} → 「${Q}」`);
    await expect(win.locator('.ovp-search').first()).toBeInViewport();
    await expect(second).not.toBeInViewport();
    await hit(2).click();
    await expect(hit(2)).toHaveAttribute('aria-current', 'true');
    await expect(hit(1)).not.toHaveAttribute('aria-current', 'true');
    await expect(second).toBeInViewport();
    await win.locator('.ovp-scroll').evaluate((el) => { el.scrollTop = 0; });
    await expect(second).not.toBeInViewport();
    await hit(2).click();
    await dragSecond(win);
    const toolbar = win.getByRole('toolbar', { name: '근거 연결' });
    await expect(toolbar).toContainText(`「${Q}」`);

    // 다음 문항의 본문만 먼저 와도 방금 고른 글을 그 문항에 이을 수 없어야 한다.
    const next = await questionId(page, NEXT);
    const evidence = await hold(page, `**/api/questions/${next}/evidence`);
    await page.locator(`#rail-q-${next}`).click();
    await evidence.requested;
    await expect(page.locator('.qd3-head')).toContainText(NEXT);
    await expect(toolbar).toHaveCount(0);
    await expect(win.locator('.pvp-mapbar')).toHaveCount(0);
    await evidence.finish();

    await page.locator(`#rail-q-${doc.qid}`).click();
    await expect(page.locator('.qd3-head')).toContainText(Q);
    await page.getByRole('button', { name: '근거 추천' }).click();
    await hit(2).click();
    await dragSecond(win);
    await expect(toolbar).toContainText(`「${Q}」`);
    const card = page.locator('.evd-card').filter({ hasText: doc.title });
    await expect(card).toHaveCount(0);
    expect(writes).toHaveLength(0);
    const saved = win.waitForResponse('**/api/anchors');
    await toolbar.getByRole('button', { name: /^연결/ }).click();
    const res = await saved;
    expect(res.status()).toBe(201);
    const { passageId } = await res.json();
    try {
      expect(writes).toEqual([expect.objectContaining({
        questionIds: [doc.qid], documentVersionId: doc.versionId, pageStart: 2, quoteExact: QUOTE,
      })]);
      await expect(card).toContainText(QUOTE);
    } finally {
      expect(await removeEvidenceLink(page.request, passageId, doc.qid)).toBe(200);
    }
  });
}

test('열람자는 추천한 쪽과 검색어를 두 창에서 읽을 수 있고, 글을 골라도 연결할 수 없다', async ({ page, doc, browser, baseURL }) => {
  const username = `reader${Date.now().toString(36)}`;
  const created = await page.request.post('/api/admin/users', {
    data: { username, displayName: '추천 시험 열람자', role: 'viewer', expiresAt: new Date(Date.now() + 300_000).toISOString() },
  });
  expect(created.ok()).toBeTruthy();
  const { user, password } = await created.json();
  const reader = await browser.newPage({ baseURL });
  try {
    const res = await reader.request.post('/api/auth/login', { data: { username, password } });
    expect(res.ok()).toBeTruthy();
    const hit = await suggest(reader, doc);
    await hit(2).click();
    await expect(hit(2)).toHaveAttribute('aria-current', 'true');
    for (const detached of [false, true]) {
      const win = detached ? await detach(reader) : reader;
      await expect(win.locator('.ovp-search').first()).toBeInViewport();
      await expect(win.locator('.pvp-mapbar')).toHaveCount(0);
      await dragSecond(win);
      await expect(win.getByRole('toolbar', { name: '근거 연결' })).toHaveCount(0);
    }
  } finally {
    await reader.close();
    await page.request.patch(`/api/admin/users/${user.id}`, { data: { active: false } });
  }
});

test('Ctrl과 가운데 단추는 새 탭을 열고, 그냥 누르면 추천한 PDF 쪽이 오른쪽에 열린다', async ({ page, doc }) => {
  const hit = await suggest(page, doc);
  const href = await hit(2).getAttribute('href');
  for (const middle of [false, true]) {
    const opened = page.context().waitForEvent('page');
    await hit(2).click(middle ? { button: 'middle' } : { modifiers: ['Control'] });
    const tab = await opened;
    await expect(tab).toHaveURL(href!);
    await tab.close();
    await expect(page.locator('.qd3-pane-head.is-map')).toHaveCount(0);
  }
  const pdf = page.locator('.evd-suggest-list a').filter({ hasText: '가상기관 정보보안 운영지침' }).first();
  const url = new URL((await pdf.getAttribute('href'))!, page.url());
  await pdf.click();
  await expect(page.locator('.qd3-pane-head.is-map')).toContainText(Q);
  await expect(page.locator(`.qd3-pane .pdfViewer .page[data-page-number="${url.searchParams.get('page')}"]`)).toBeInViewport();
});

async function hold(page: Page, url: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  // 문항을 다시 읽는 요청까지 함께 잡아 두어야 본문보다 근거 목록이 먼저 오는 순서가 보장된다.
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  return {
    requested: page.waitForRequest(url, { timeout: 5000 }),
    async finish() {
      const loaded = page.waitForResponse(url);
      release();
      await (await loaded).finished();
    },
  };
}

test('문항을 옮긴 뒤 늦게 도착한 앞 문항의 추천과 자료는 열리지 않는다', async ({ page, doc }) => {
  const hit = await suggest(page, doc);
  const next = await questionId(page, NEXT);
  const meta = await hold(page, `**/api/docs/versions/${doc.versionId}/meta`);
  await hit(2).click();
  await meta.requested;
  await page.locator(`#rail-q-${next}`).click();
  await expect(page.locator('.qd3-head')).toContainText(NEXT);
  await meta.finish();
  await expect(page.getByRole('button', { name: '근거 추천' })).toBeEnabled();
  await expect(page.locator('.evd-suggest-list')).toHaveCount(0);
  await expect(page.locator('.qd3-pane-head.is-map')).toHaveCount(0);

  // 돌아가는 길에는 근거 목록만 먼저 받고 새 문항 본문과 떠나는 문항의 추천을 늦춘다.
  const pending = await hold(page, `**/api/questions/${next}/evidence-suggest`);
  await page.getByRole('button', { name: '근거 추천' }).click();
  await pending.requested;
  const question = await hold(page, `**/api/questions/${doc.qid}`);
  const evidence = page.waitForResponse(`**/api/questions/${doc.qid}/evidence`);
  await page.locator(`#rail-q-${doc.qid}`).click();
  await question.requested;
  await (await evidence).finished();
  await pending.finish();
  await expect(page.locator('.qd3-head')).toContainText(NEXT);
  await expect(page.locator('.evd-suggest button:enabled, .evd-suggest-list')).toHaveCount(0);
  await question.finish();
  await expect(page.locator('.qd3-head')).toContainText(Q);
  await expect(page.getByRole('button', { name: '근거 추천' })).toBeEnabled();
  await expect(page.locator('.evd-suggest-list')).toHaveCount(0);
});

test('추천을 받은 뒤 새 버전이 올라오면 앞 버전을 열지 않고 다시 추천하라고 알린다', async ({ page, doc }) => {
  const hit = await suggest(page, doc);
  await doc.revise();
  await hit(2).click();
  await expect(page.getByText(/새 버전.*근거 추천/)).toBeVisible();
  await expect(page.locator('.qd3-pane-head.is-map')).toHaveCount(0);
});

test('추천을 열고 글을 고른 뒤 새 버전이 올라와도 앞 버전에 연결하지 않는다', async ({ page, doc }) => {
  const hit = await suggest(page, doc);
  await hit(2).click();
  await dragSecond(page);
  await doc.revise();
  await page.getByRole('toolbar', { name: '근거 연결' }).getByRole('button', { name: /^연결/ }).click();
  await expect(page.getByText(/근거 추천/).filter({ hasText: /다시/ })).toBeVisible();
  const res = await page.request.get(`/api/questions/${doc.qid}/evidence`);
  expect((await res.json()).items).not.toContainEqual(expect.objectContaining({ documentId: doc.documentId }));
});

test('기존 하이라이트에 추가할지 묻는 사이 버전이 바뀌면 다시 추천하도록 안내한다', async ({ page, doc }) => {
  const next = await questionId(page, NEXT);
  const text = await page.request.get(`/api/docs/versions/${doc.versionId}/page-text`);
  const { startOffset } = (await text.json()).pages[1];
  const made = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: doc.versionId, questionIds: [next], quoteExact: QUOTE,
      startOffset, endOffset: startOffset + QUOTE.length, pageStart: 2, pageEnd: 2,
    },
  });
  expect(made.status()).toBe(201);
  const { passageId } = await made.json();
  try {
    const hit = await suggest(page, doc);
    await hit(2).click();
    await dragSecond(page);
    await page.getByRole('toolbar', { name: '근거 연결' }).getByRole('button', { name: /^연결/ }).click();
    const add = page.getByRole('button', { name: /기존 하이라이트에/ });
    await expect(add).toBeVisible();
    await doc.revise();
    await add.click();
    await expect(page.locator('.pvp-toast')).toContainText('근거 추천');
    const res = await page.request.get(`/api/questions/${doc.qid}/evidence`);
    expect((await res.json()).items).not.toContainEqual(expect.objectContaining({ passageId }));
  } finally {
    expect(await removeEvidenceLink(page.request, passageId, next)).toBe(200);
  }
});
