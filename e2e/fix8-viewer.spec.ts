/**
 * 문서 뷰어, 근거자료 메뉴, 인쇄 보기가 지금 화면의 문서, 버전, 연도만 따르는지 (G4-3, G4-4, G4-5, G4-10, G4-11)
 *  - 새 위치 지정은 시작한 문서와 버전에서만 이어진다
 *  - 늦게 온 앞 버전의 근거 목록이 지금 버전의 목록을 덮지 않는다
 *  - 열린 문서에서 통합 검색으로 같은 문서의 다른 발췌를 고르면 그 자리로 간다. 같은 발췌를 다시 골라도 다시 강조한다
 *  - 새 버전을 올리는 사이 연도를 바꾸면 바꾼 연도의 목록이 남는다
 *  - 인쇄 보기의 근거 그림이 오지 않으면 실패 안내와 [다시 불러오기]가 나온다
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass. 문항 연결은 끝에서 풀고, 근거자료는 지우는 길이 없어 남는다.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildDemoPng } from '../seed/image-fixtures.js';
import { removeEvidenceLink } from './evidence-util';

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const THIS_YEAR = new Date().getFullYear();
const QID = 6;

const links: number[] = [];

async function login(page: Page): Promise<void> {
  const res = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(res.ok()).toBeTruthy();
}

async function upload(page: Page, title: string, body: string | Buffer, documentId?: number) {
  const png = typeof body !== 'string';
  const res = await page.request.post('/api/docs', {
    multipart: {
      file: { name: `${title}.${png ? 'png' : 'txt'}`, mimeType: png ? 'image/png' : 'text/plain', buffer: Buffer.from(body) },
      versionLabel: documentId == null ? 'v1' : 'v2',
      year: String(THIS_YEAR),
      ...(documentId == null ? { title } : { documentId: String(documentId) }),
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as { documentId: number; versionId: number };
}

/** 글자 문서의 quote 를 QID 문항의 근거로 잇는다 */
async function anchor(page: Page, versionId: number, quote: string): Promise<{ passageId: number; anchorId: number }> {
  const { pages } = (await (await page.request.get(`/api/docs/versions/${versionId}/page-text`)).json()) as {
    pages: { pageNo: number; startOffset: number; text: string }[];
  };
  const p = pages.find((x) => x.text.includes(quote))!;
  const at = p.startOffset + p.text.indexOf(quote);
  const res = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: versionId,
      questionIds: [QID],
      quoteExact: quote,
      startOffset: at,
      endOffset: at + quote.length,
      pageStart: p.pageNo,
      pageEnd: p.pageNo,
      force: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const made = (await res.json()) as { passageId: number; anchorId: number };
  links.push(made.passageId);
  return made;
}

/** 앱 안 이동. 새로고침이 아니다 */
async function moveTo(page: Page, to: string): Promise<void> {
  await page.evaluate((url) => {
    window.history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  }, to);
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  for (const passageId of links.splice(0)) expect([200, 404]).toContain(await removeEvidenceLink(page.request, passageId, QID));
});

test('G4-3: 새 위치 지정 중 다른 문서나 버전으로 옮기면 지정이 끝난다', async ({ page }) => {
  await login(page);
  const a1 = await upload(page, `V8 원본 ${RUN}`, `항목 양성\n혈액 541 ${RUN}\n`);
  await anchor(page, a1.versionId, `혈액 541 ${RUN}`);
  const a2 = await upload(page, `V8 원본 ${RUN}`, `항목 음성\n혈액 342 ${RUN}\n`, a1.documentId);
  const b = await upload(page, `V8 다른 자료 ${RUN}`, `항목 양성\n소변 342 ${RUN}\n`);

  const start = page.locator('.docv-rail-relocate');
  const bar = page.locator('.pvp-relocatebar');
  const end = page.locator('.docv-relocate-end');
  await page.goto(`/docs/${a1.documentId}`);
  await start.click();
  await expect(bar).toBeVisible();

  // 다른 문서로
  await moveTo(page, `/docs/${b.documentId}`);
  await expect(page.locator('.docv-title')).toHaveText(`V8 다른 자료 ${RUN}`);
  await expect(page.locator('.docv-viewer')).toContainText('소변 342');
  await expect(bar).toHaveCount(0);
  await expect(end).toHaveCount(0);

  // 같은 문서의 이전 버전에 다녀와도 이어지지 않는다
  await moveTo(page, `/docs/${a1.documentId}`);
  await start.click();
  await expect(bar).toBeVisible();
  await moveTo(page, `/docs/${a1.documentId}?v=${a1.versionId}`);
  await expect(page.locator('.docv-viewer')).toContainText('혈액 541');
  await moveTo(page, `/docs/${a1.documentId}?v=${a2.versionId}`);
  await expect(page.locator('.docv-viewer')).toContainText('혈액 342');
  await expect(start).toBeVisible();
  await expect(bar).toHaveCount(0);
  await expect(end).toHaveCount(0);
});

test('G4-3: 새 위치를 확정하는 요청에 위치를 고른 버전이 실린다', async ({ page }) => {
  await login(page);
  const a1 = await upload(page, `V8 버전 ${RUN}`, `항목 양성\n혈액 541 ${RUN}\n`);
  await anchor(page, a1.versionId, `혈액 541 ${RUN}`);
  const a2 = await upload(page, `V8 버전 ${RUN}`, `항목 음성\n혈액 342 ${RUN}\n`, a1.documentId);
  await page.goto(`/docs/${a1.documentId}`);
  await page.locator('.docv-rail-relocate').click();
  await expect(page.locator('.pvp-relocatebar')).toBeVisible();
  const text = page.locator('.docv-viewer [data-o]').filter({ hasText: `혈액 342 ${RUN}` }).last();
  const box = await text.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    const b = r.getBoundingClientRect();
    return { l: b.left, r: b.right, y: b.top + b.height / 2 };
  });
  await page.mouse.move(box.l + 1, box.y);
  await page.mouse.down();
  await page.mouse.move((box.l + box.r) / 2, box.y, { steps: 6 });
  await page.mouse.move(box.r - 1, box.y, { steps: 6 });
  await page.mouse.up();
  const sent = page.waitForRequest((r) => r.url().endsWith('/relocate'));
  await page.locator('.pvp-relocate-toolbar').getByRole('button', { name: /이 위치로 정하기/ }).click();
  expect(((await sent).postDataJSON() as { documentVersionId?: number }).documentVersionId).toBe(a2.versionId);
  await expect(page.locator('.pvp-toast')).toContainText('근거의 새 위치를 정했습니다');
  await expect(page.locator('.docv-rail-relocate')).toHaveCount(0);
});

test('G4-4: 버전을 바꾼 뒤 늦게 온 앞 버전의 근거 목록은 버린다', async ({ page }) => {
  await login(page);
  const v1 = await upload(page, `V8 목록 ${RUN}`, `첫 줄\n혈액 541 ${RUN}\n`);
  await anchor(page, v1.versionId, `혈액 541 ${RUN}`);
  const v2 = await upload(page, `V8 목록 ${RUN}`, `첫 줄\n혈액 342 ${RUN}\n`, v1.documentId);

  // 현재 버전의 목록 응답만 늦춘다
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let done = 0;
  await page.route(`**/api/docs/versions/${v2.versionId}/anchors`, async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
    done += 1;
  });
  await page.goto(`/docs/${v1.documentId}`);
  await page.getByLabel('버전 선택').selectOption(String(v1.versionId));
  const item = page.locator('.docv-rail-item');
  await expect(item).toBeEnabled();
  await expect(item).not.toContainText('위치 확인 필요');

  release();
  await expect.poll(() => done).toBeGreaterThan(0);
  await page.waitForTimeout(500); // 늦은 응답이 화면에 반영될 틈
  await expect(item).toBeEnabled();
  await expect(item).not.toContainText('위치 확인 필요');
});

test('G4-5: 열린 문서에서 통합 검색으로 같은 문서의 발췌를 고르면 그 자리로 가고, 다시 골라도 다시 강조한다', async ({ page }) => {
  await login(page);
  const one = `가상조항하나${RUN}`;
  const two = `가상조항둘${RUN}`;
  const filler = Array.from({ length: 120 }, (_, i) => `채움 줄 ${i}`).join('\n');
  const doc = await upload(page, `V8 검색 ${RUN}`, `${one}\n${filler}\n${two}\n`);
  const a1 = await anchor(page, doc.versionId, one);
  const a2 = await anchor(page, doc.versionId, two);
  await page.goto(`/docs/${doc.documentId}`);
  await expect(page.locator('.docv-rail-item')).toHaveCount(2);

  const pick = async (word: string, anchorId: number) => {
    await page.keyboard.press('ControlOrMeta+k');
    const omni = page.getByRole('dialog', { name: '검색' });
    await omni.getByRole('textbox').fill(word);
    // 본문 결과가 아니라 발췌 결과: 발췌만 위치(hl)를 가진다
    const group = omni.locator('[role="option"]').filter({ hasText: word });
    await expect(group.first()).toBeVisible();
    await group.first().click();
    await expect(page).toHaveURL(new RegExp(`hl=${anchorId}$`));
    const part = page.locator(`.pvp-part.hl-pulse[data-anchor="${anchorId}"]`).first();
    await expect(part).toBeVisible();
    await expect(part).toBeInViewport();
    await expect(page.locator('.pvp-part.hl-pulse')).toHaveCount(0); // 강조가 끝난다
  };
  await pick(two, a2.anchorId);
  await pick(one, a1.anchorId);
  await pick(one, a1.anchorId);

  // 오른쪽 목록을 거푸 눌러도 그때마다 강조한다
  for (let i = 0; i < 2; i += 1) {
    await page.locator('.docv-rail-item').filter({ hasText: two }).click();
    await expect(page.locator(`.pvp-part.hl-pulse[data-anchor="${a2.anchorId}"]`).first()).toBeVisible();
    await expect(page.locator('.pvp-part.hl-pulse')).toHaveCount(0);
  }
});

test('G4-10: 새 버전을 올리는 사이 연도를 바꾸면 바꾼 연도의 목록이 남는다', async ({ page }) => {
  await login(page);
  const title = `V8 연도 ${RUN}`;
  await upload(page, title, `첫 내용 ${RUN}`);
  await page.goto('/docs');
  const year = page.getByLabel('근거자료 연도');
  await year.selectOption(String(THIS_YEAR));
  const row = page.locator('tr', { hasText: title });
  await row.getByRole('button', { name: '새 버전 업로드' }).click();
  const form = page.locator('form.doclib-upload');
  await form.locator('label.field', { hasText: '버전 이름' }).locator('input').fill('v2');
  await form.locator('input[type="file"]').first().setInputFiles({
    name: `${title}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from(`바뀐 내용 ${RUN}`),
  });

  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  await page.route('**/api/docs', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await form.getByRole('button', { name: '업로드', exact: true }).click();
  // 이 자료가 없는 연도로 바꾼다
  await year.selectOption(String(THIS_YEAR + 1));
  await expect(row).toHaveCount(0);
  release();
  await expect(page.locator('.doclib-notice')).toBeVisible();
  await page.waitForTimeout(700); // 끝난 뒤의 목록 조회가 화면에 반영될 틈
  await expect(year).toHaveValue(String(THIS_YEAR + 1));
  await expect(row).toHaveCount(0);
  await year.selectOption(String(THIS_YEAR));
  await expect(row).toContainText('v2');
});

test('G4-11: 근거 그림이 오지 않으면 인쇄 보기가 실패로 세고, [다시 불러오기]가 새 주소로 받는다', async ({ page }) => {
  await login(page);
  const title = `V8 그림 ${RUN}`;
  const doc = await upload(page, title, Buffer.concat([buildDemoPng(), Buffer.from(RUN)]));
  const made = await page.request.post('/api/anchors/image', { data: { documentVersionId: doc.versionId, questionIds: [QID] } });
  expect(made.status()).toBe(201);
  links.push(((await made.json()) as { passageId: number }).passageId);
  const q = (await (await page.request.get(`/api/questions/${QID}`)).json()) as { questionNo: string; category: { id: number } };

  const asked: string[] = [];
  let missing = true;
  await page.route(`**/api/docs/versions/${doc.versionId}/media/**`, async (route) => {
    asked.push(route.request().url());
    if (missing) await route.fulfill({ status: 404, json: { error: 'file_missing' } });
    else await route.fallback();
  });
  await page.addInitScript(() => {
    (window as unknown as { printed: number }).printed = 0;
    window.print = () => {
      (window as unknown as { printed: number }).printed += 1;
    };
  });
  await page.goto(`/print/${q.category.id}?q=${encodeURIComponent(q.questionNo)}`);
  const evidence = page.locator('.pr-field-evidence').filter({ hasText: title });
  const alert = page.locator('.pr-load-error');
  await expect(evidence.locator('.pr-load-failed')).toContainText('그림을 불러오지 못했습니다');
  await expect(alert).toContainText('1개 문항');
  let asks = '';
  page.on('dialog', (d) => {
    asks = d.message();
    void d.dismiss();
  });
  await page.getByRole('button', { name: '인쇄', exact: true }).click();
  expect(asks).toContain('1개');
  expect(await page.evaluate(() => (window as unknown as { printed: number }).printed)).toBe(0);

  // 아직 없으면 다시 실패로 남고, 되살아나면 그림이 나오고 안내가 사라진다
  await page.getByRole('button', { name: '다시 불러오기' }).click();
  await expect.poll(() => asked.length).toBe(2);
  await expect(evidence.locator('.pr-load-failed')).toBeVisible();
  missing = false;
  await page.getByRole('button', { name: '다시 불러오기' }).click();
  await expect.poll(() => evidence.locator('img.pr-img').evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(960);
  await expect(alert).toHaveCount(0);
  expect(new Set(asked).size).toBe(asked.length); // 매번 새 주소다

  // 그림을 받는 중에 [인쇄]를 누르면 빠질 수 있다고 묻는다
  await page.unroute(`**/api/docs/versions/${doc.versionId}/media/**`);
  let arrive = () => {};
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(`**/api/docs/versions/${doc.versionId}/media/**`, async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto(page.url());
  await expect(evidence.locator('img.pr-img')).toBeAttached();
  await page.getByRole('button', { name: '인쇄', exact: true }).click();
  expect(asks).toContain('받는 중');
  const printed = () => page.evaluate(() => (window as unknown as { printed: number }).printed);
  expect(await printed()).toBe(0);
  arrive();
  await expect.poll(() => evidence.locator('img.pr-img').evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(960);
  await page.getByRole('button', { name: '인쇄', exact: true }).click();
  expect(await printed()).toBe(1);
});
