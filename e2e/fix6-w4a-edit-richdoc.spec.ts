/**
 * 자유형식 문서 저장의 회귀 시험(v1.7.2, R3-03, R3-05, R3-06, R3-07).
 * 시험마다 문서를 만들고 끝에 지운다. 두 연도를 실제로 만드는 시험 하나는 데이터를 바꾸므로 E2E_G3_NEWYEAR=1 일 때만 새로 시드한
 * 서버에서 따로 돌린다(fix3-w3f-viewer-two-years.spec.ts 와 같다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type APIRequestContext, type Page } from '@playwright/test';
import { adminApi, editor, notice } from './fix3-w3a-edit-helpers';
import { savedTimes, saveGate, watchText } from './fix6-w4a-edit-helpers';
import { removeRichDoc } from './richdoc-util';

const expect = baseExpect.configure({ timeout: 15_000 });
const QID = 40; // 60.030.030
const area = (p: Page) => p.locator('.re-editor .ProseMirror');
const status = (p: Page) => p.locator('.re-head .save-status');
const banner = (p: Page) => p.locator('.re-conflict');
const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

let api: APIRequestContext;
let gate: Awaited<ReturnType<typeof saveGate>>;
let A: Awaited<ReturnType<typeof editor>>;
const made: number[] = [];
test.beforeEach(async ({ playwright, browser, baseURL }) => {
  api = await adminApi(playwright, baseURL);
  gate = await saveGate(baseURL);
  A = await editor(browser, 'w3aA', gate.origin);
});
test.afterEach(async () => {
  await A.ctx.close();
  await gate.close();
  for (const id of made.splice(0)) await removeRichDoc({ request: api }, id);
  await api.dispose();
});

async function newDoc(title: string, questionId = QID): Promise<number> {
  const r = await api.post('/api/richdocs', {
    data: { title, contentJson: para('BASE'), contentPlain: 'BASE', questionId },
  });
  expect(r.status()).toBe(201);
  const { id } = (await r.json()) as { id: number };
  made.push(id);
  return id;
}
const serverDoc = async (id: number) => (await api.get(`/api/richdocs/${id}`)).json();
/** 다른 사용자가 편집 화면에서 저장한 것과 같은 요청 */
async function saveAsOther(id: number, text: string, cycleId?: number): Promise<void> {
  const d = await serverDoc(id);
  const r = await api.patch(`/api/richdocs/${id}`, {
    data: { rowVersion: d.rowVersion, title: d.title, contentJson: para(text), contentPlain: text, ...(cycleId ? { cycleId } : {}) },
  });
  expect(r.status()).toBe(200);
}
async function openDoc(id: number, questionId = QID): Promise<Page> {
  await A.page.goto(`/rich/${id}?question=${questionId}`);
  await expect(area(A.page)).toHaveText('BASE');
  return A.page;
}
async function typeAtEnd(p: Page, text: string): Promise<void> {
  await area(p).locator('p').last().click();
  await p.keyboard.press('End');
  await p.keyboard.type(text);
}
const parkedDocs = (p: Page) => p.evaluate(() => JSON.parse(sessionStorage.getItem('cwb-unsaved-richdocs') ?? '[]'));

test('고쳤다가 되돌린 뒤 새로 고치면, 늦게 닿은 중간 내용이 되살아나지 않는다', async () => {
  const id = await newDoc('되돌린 문서');
  const p = await openDoc(id);
  gate.plan((b) => (b.contentPlain === 'BASE 중간' ? 'hold' : 'pass'));
  await typeAtEnd(p, ' 중간');
  const middle = await gate.next((b) => b.contentPlain === 'BASE 중간');
  for (let i = 0; i < 3; i++) await p.keyboard.press('Backspace');
  await expect(area(p)).toHaveText('BASE');
  await p.reload();
  await expect.poll(() => gate.saves.find((s) => s.body.contentPlain === 'BASE')?.status).toBe(200);
  middle.release();
  await expect.poll(() => middle.status).toBe(200);
  expect((await serverDoc(id)).contentPlain).toBe('BASE');
  await expect(area(p)).toHaveText('BASE');
  await expect(banner(p)).toHaveCount(0);
});

test('되돌린 내용의 저장이 끊겨도 새 화면이 다시 보내, 늦게 닿은 중간 내용이 되살아나지 않는다', async () => {
  const id = await newDoc('끊긴 문서');
  const p = await openDoc(id);
  let cut = 0;
  gate.plan((b) => (b.contentPlain === 'BASE 중간' ? 'hold' : b.contentPlain === 'BASE' && cut++ === 0 ? 'drop' : 'pass'));
  await typeAtEnd(p, ' 중간');
  const middle = await gate.next((b) => b.contentPlain === 'BASE 중간');
  for (let i = 0; i < 3; i++) await p.keyboard.press('Backspace');
  await expect(area(p)).toHaveText('BASE');
  await p.reload();
  await expect.poll(() => gate.saves.some((s) => s.body.contentPlain === 'BASE' && s.status === 200)).toBe(true);
  middle.release();
  await expect.poll(() => middle.status).toBe(200);
  expect((await serverDoc(id)).contentPlain).toBe('BASE');
  await expect(area(p)).toHaveText('BASE');
  await expect(banner(p)).toHaveCount(0);
});

test('문서를 떠났다 돌아왔을 때 옛 내용이 늦게 와도, 그사이 저장된 내용을 보여 준다', async () => {
  const id = await newDoc('돌아온 문서');
  const p = await openDoc(id);
  let held = 0;
  gate.plan((b) => (b.contentPlain === 'BASE 하나' && held++ === 0 ? 'hold' : 'pass'));
  await typeAtEnd(p, ' 하나');
  const save = await gate.next((b) => b.contentPlain === 'BASE 하나');
  await p.getByRole('link', { name: /60\.030\.030/ }).click();
  await expect(p).toHaveURL(new RegExp(`/q/${QID}$`));
  await expect(area(p)).toHaveCount(0); // 주소가 먼저 바뀐다: 편집기가 사라지기 전에 돌아가면 떠난 적이 없는 것이 된다
  // 돌아온 화면이 받는 문서는 저장 전의 것이고, 그 답이 저장의 답보다 늦게 온다
  await p.route(`**/api/richdocs/${id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    save.release();
    await expect.poll(() => save.status).toBe(200);
    await p.waitForTimeout(300);
    await route.fulfill({ response: res });
  });
  await p.goBack();
  await expect(area(p)).toHaveText(/^BASE/);
  await expect(area(p)).toHaveText('BASE 하나');
  await typeAtEnd(p, ' 둘');
  await expect(status(p)).toContainText('저장됨');
  expect((await serverDoc(id)).contentPlain).toBe('BASE 하나 둘');
});

test('앞 저장이 들어갔지만 그 답을 듣기 전에 화면을 닫아도 마지막 내용이 저장된다', async () => {
  const id = await newDoc('바로 닫은 문서');
  const p = await openDoc(id);
  gate.plan((b) => (b.contentPlain === 'BASE 하나' ? 'hold-answer' : 'pass'));
  await typeAtEnd(p, ' 하나');
  const first = await gate.next((b) => b.contentPlain === 'BASE 하나');
  await expect.poll(() => first.status).toBe(200);
  await p.keyboard.type(' 둘');
  await p.goto('about:blank');
  await expect.poll(async () => (await serverDoc(id)).contentPlain).toBe('BASE 하나 둘');
});

test('앞 저장이 끝나도 이어 쓴 내용이 저장되기 전에는 저장됨이라고 하지 않는다', async () => {
  const id = await newDoc('이어 쓴 문서');
  const p = await openDoc(id);
  gate.plan((b) => (b.contentPlain === 'BASE 하나' ? 'hold-answer' : 'pass'));
  await typeAtEnd(p, ' 하나');
  const first = await gate.next((b) => b.contentPlain === 'BASE 하나');
  const log = await watchText(p, '.re-head .save-status');
  await p.keyboard.type(' 둘');
  first.release();
  await expect.poll(async () => (await serverDoc(id)).contentPlain).toBe('BASE 하나 둘');
  await expect(status(p)).toContainText('저장됨');
  expect(savedTimes(await log())).toBe(1);
});

test('삭제하기 전 저장이 실패하면 삭제를 묻지도 지우지도 않고, 고친 내용은 화면을 떠나도 남는다', async () => {
  const id = await newDoc('지우지 못한 문서');
  const p = await openDoc(id);
  const asked: string[] = [];
  p.on('dialog', (d) => {
    asked.push(d.message());
    void d.accept();
  });
  gate.plan(() => 'drop');
  await typeAtEnd(p, ' 고침');
  await p.getByRole('button', { name: '삭제…' }).click();
  await expect(status(p)).toContainText('삭제하지 않았습니다');
  expect(asked).toEqual([]);
  expect((await serverDoc(id)).contentPlain).toBe('BASE');
  // 화면을 떠나며 다시 보낸 저장까지 끊겨도 내용은 보관돼 있고, 문서를 열면 되살아나 저장된다
  await p.getByRole('link', { name: /60\.030\.030/ }).click();
  await expect(notice(p)).toContainText('자유형식 문서 「지우지 못한 문서」의 내용을 저장하지 못했습니다');
  gate.plan(() => 'pass');
  await notice(p).getByRole('button', { name: '문서 열기' }).click();
  await expect(area(p)).toHaveText('BASE 고침');
  await expect(status(p)).toContainText('저장됨');
  expect((await serverDoc(id)).contentPlain).toBe('BASE 고침');
});

test('삭제가 실패하면 문서와 고친 내용이 그대로 있고, 까닭을 알린다', async () => {
  const id = await newDoc('삭제가 끊긴 문서');
  const p = await openDoc(id);
  p.on('dialog', (d) => void d.accept());
  await p.route(`**/api/richdocs/${id}`, (route) =>
    route.request().method() === 'DELETE' ? route.abort('internetdisconnected') : route.fallback(),
  );
  await typeAtEnd(p, ' 고침');
  await p.getByRole('button', { name: '삭제…' }).click();
  await expect(status(p)).toContainText('삭제하지 못했습니다');
  await expect(area(p)).toHaveText('BASE 고침');
  expect((await serverDoc(id)).contentPlain).toBe('BASE 고침'); // 지우기 전에 저장한 내용
});

test('다른 연도에 같은 내용이 저장돼 있어도, 저장하지 못한 내 연도의 내용을 버리지 않고 어디를 열지 알린다', async () => {
  const id = await newDoc('연도가 다른 문서');
  // 데모 시드는 한 연도라, 상세 응답에 다음 연도 문항을 끼워 넣는다(서버의 문서에는 이어져 있지 않다)
  const real = (await serverDoc(id)).questions[0];
  const p = A.page;
  await p.route(`**/api/richdocs/${id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const r = await route.fetch();
    const gone = { ...real, questionId: 999_999, cycleId: 999, year: real.year + 1 };
    await route.fulfill({ response: r, json: { ...(await r.json()), questions: [real, gone], editCycleId: 999 } });
  });
  await p.goto(`/rich/${id}?question=999999`);
  await expect(area(p)).toHaveText('BASE');
  await saveAsOther(id, 'BASE 같은 글');
  await typeAtEnd(p, ' 같은 글');
  await expect(banner(p)).toContainText('이제 이 문서를 근거로 쓰지 않습니다');
  await p.unroute(`**/api/richdocs/${id}`);

  await p.goto('/c/1');
  await notice(p).getByRole('button', { name: '문서 열기' }).click();
  await expect(area(p)).toHaveText('BASE 같은 글');
  await expect(banner(p)).toContainText('이제 이 문서를 근거로 쓰지 않습니다');
  await expect(banner(p).getByRole('link', { name: '문항 열기' })).toHaveAttribute('href', '/q/999999');
  await expect(banner(p).getByRole('button', { name: '내 내용으로 덮어쓰기' })).toHaveCount(0);
  await p.goto('/c/1');
  await expect(notice(p)).toContainText('자유형식 문서 「연도가 다른 문서」의 내용을 저장하지 못했습니다'); // 버릴 때까지 남는다
});

test('두 연도가 함께 쓰던 문서가 나뉜 뒤, 다른 연도에 같은 글이 저장돼 있어도 내 연도의 글을 버리지 않는다', async () => {
  test.skip(process.env.E2E_G3_NEWYEAR !== '1', '데이터를 바꾸는 시험: E2E_G3_NEWYEAR=1 일 때만 새 시드 서버에서 따로 돌린다');
  const boot = async () => (await api.get('/api/bootstrap')).json();
  if (!(await boot()).cycles.some((c: { year: number }) => c.year === 2027)) {
    const form = new FormData();
    const dir = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027');
    for (const name of ['가상문항-50-개인정보보호.pdf', '가상문항-60-정보보안.pdf']) {
      form.append('files', new Blob([fs.readFileSync(path.join(dir, name))], { type: 'application/pdf' }), name);
    }
    const { batchId } = await (await api.post('/api/import/question-pdfs', { multipart: form })).json();
    expect((await api.post(`/api/import/question-pdfs/${batchId}/commit`, { data: { mode: 'overwrite' } })).ok()).toBeTruthy();
  }
  const { cycles } = (await boot()) as { cycles: { id: number; year: number }[] };
  const qidIn = async (year: number) =>
    ((await (await api.get(`/api/search?q=50.030.010&year=${year}`)).json()) as { fastpath: { questionId: number } }).fastpath.questionId;
  const [q26, q27] = [await qidIn(2026), await qidIn(2027)];
  const id = await newDoc('나뉜 문서', q26);
  expect((await api.post(`/api/richdocs/${id}/links`, { data: { questionId: q27 } })).status()).toBe(201);

  const p = await openDoc(id, q26);
  await saveAsOther(id, 'BASE 같은 글', cycles.find((c) => c.year === 2027)!.id);
  await typeAtEnd(p, ' 같은 글');
  await expect(banner(p)).toContainText('2026년 문항은 이제 이 문서를 근거로 쓰지 않습니다');
  await p.goto('/c/1');
  await notice(p).getByRole('button', { name: '문서 열기' }).click();
  await expect(area(p)).toHaveText('BASE 같은 글');
  await expect(banner(p)).toContainText('2026년 문항은 이제 이 문서를 근거로 쓰지 않습니다');
  await expect(banner(p).getByRole('link', { name: '문항 열기' })).toHaveAttribute('href', `/q/${q26}`);
  // 2026 문항이 지금 쓰는 사본은 고치기 전 내용 그대로다
  const { items } = (await (await api.get(`/api/questions/${q26}/evidence`)).json()) as {
    items: { richDocId?: number; title?: string }[];
  };
  const copy = items.find((it) => it.title === '나뉜 문서')!.richDocId!;
  made.push(copy);
  expect(copy).not.toBe(id);
  expect((await serverDoc(copy)).contentPlain).toBe('BASE');
});
