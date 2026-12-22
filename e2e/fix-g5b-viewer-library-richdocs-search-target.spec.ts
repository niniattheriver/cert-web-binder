/**
 * 사라진 검색 결과의 하이라이트를 열 때 E2E (ANC-10).
 * 검색 창에 하이라이트 결과가 떠 있는 사이 그 하이라이트의 마지막 연결이 풀리고, 제목이 같은 다른 자료가 올라왔다.
 * 그 결과를 누르면 다른 자료를 열지 않고 다시 검색하라고 알려야 한다. 예전에는 모든 문서의 앵커를 차례로 훑은 뒤
 * 제목이 같은 첫 문서를 열었다. 열린 하이라이트는 발췌 번호 한 번의 조회(/api/passages/:id/target)로 정한다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { removeEvidenceLink } from './evidence-util'; // 연결을 풀 때 본 버전(versionId)이 있어야 한다(ANC-03)

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const THIS_YEAR = new Date().getFullYear();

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
  return r.questions.find((x) => x.questionNo === no)!.id;
}

async function upload(page: Page, name: string, mimeType: string, buffer: Buffer, title: string) {
  const res = await page.request.post('/api/docs', {
    multipart: { file: { name, mimeType, buffer }, title, versionLabel: 'v1', year: String(THIS_YEAR) },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as { documentId: number; versionId: number };
}

test('지워진 하이라이트 결과를 누르면 제목이 같은 다른 자료를 열지 않고 다시 검색하라고 알린다', async ({ page }) => {
  await login(page);
  const title = `target ${RUN}`;
  const word = `zqv${RUN}`;
  const sentence = `Fictional retention rule ${word} applies.`;
  const qid = await questionId(page, '60.060.020');
  const txt = await upload(page, 'target.txt', 'text/plain', Buffer.from(sentence, 'utf8'), title);
  const pt = (await (await page.request.get(`/api/docs/versions/${txt.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const at = pt.pages[0]!.startOffset + pt.pages[0]!.text.indexOf(sentence);
  const made = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: txt.versionId,
      questionIds: [qid],
      quoteExact: sentence,
      startOffset: at,
      endOffset: at + sentence.length,
      pageStart: 1,
      pageEnd: 1,
      force: true,
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const { passageId } = (await made.json()) as { passageId: number };

  // 검색 창에 하이라이트 결과를 띄운다
  await page.keyboard.press('ControlOrMeta+k');
  const omni = page.getByRole('dialog', { name: '검색' });
  await expect(omni).toBeVisible();
  await omni.getByRole('textbox').fill(word);
  const hit = omni.locator('[role="option"]').filter({ hasText: word }).first();
  await expect(hit).toBeVisible();

  // 그사이: 마지막 연결이 풀려 하이라이트가 지워지고, 제목이 같은 다른 자료가 올라온다
  expect(await removeEvidenceLink(page.request, passageId, qid)).toBe(200);
  const other = await upload(page, 'target.pdf', 'application/pdf', Buffer.from(buildTestPdf([['Another fictional file.']])), title);
  expect(other.documentId).not.toBe(txt.documentId);

  await hit.click();
  await expect(omni.locator('.omni-error')).toBeVisible();
  await expect(omni.locator('.omni-error')).toContainText('검색을 다시');
  await expect(page).not.toHaveURL(new RegExp(`/docs/${other.documentId}(\\?|$)`));
});

test('살아 있는 하이라이트 결과는 그 문서, 그 버전, 그 하이라이트로 연다 (발췌 번호 한 번의 조회)', async ({ page }) => {
  await login(page);
  const word = `zqw${RUN}`;
  const sentence = `Fictional backup rule ${word} applies.`;
  const qid = await questionId(page, '60.060.020');
  const txt = await upload(page, 'alive.txt', 'text/plain', Buffer.from(sentence, 'utf8'), `alive ${RUN}`);
  const pt = (await (await page.request.get(`/api/docs/versions/${txt.versionId}/page-text`)).json()) as {
    pages: { startOffset: number; text: string }[];
  };
  const at = pt.pages[0]!.startOffset + pt.pages[0]!.text.indexOf(sentence);
  const made = await page.request.post('/api/anchors', {
    data: {
      documentVersionId: txt.versionId,
      questionIds: [qid],
      quoteExact: sentence,
      startOffset: at,
      endOffset: at + sentence.length,
      pageStart: 1,
      pageEnd: 1,
      force: true,
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const { passageId, anchorId } = (await made.json()) as { passageId: number; anchorId: number };
  try {
    const targetCalls: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/docs/versions/') || u.pathname.startsWith('/api/passages/')) targetCalls.push(u.pathname);
    });
    await page.keyboard.press('ControlOrMeta+k');
    const omni = page.getByRole('dialog', { name: '검색' });
    await omni.getByRole('textbox').fill(word);
    const hit = omni.locator('[role="option"]').filter({ hasText: word }).first();
    await expect(hit).toBeVisible();
    await hit.click();
    await expect(page).toHaveURL(new RegExp(`/docs/${txt.documentId}\\?v=${txt.versionId}&hl=${anchorId}$`));
    // 문서마다 앵커를 훑지 않는다: 열기 전 조회는 발췌 번호 한 번
    expect(targetCalls[0]).toBe(`/api/passages/${passageId}/target`);
  } finally {
    await removeEvidenceLink(page.request, passageId, qid);
  }
});
