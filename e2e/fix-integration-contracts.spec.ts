/**
 * 통합 계약 시험(1.7.2 통합): 그룹별로 고친 것이 한 빌드에서 함께 지켜지는지 본다.
 *  - G7 변경 요청 보호: 화면이 보내는 변경 요청의 모든 모양(JSON 의 PUT, PATCH, POST, 본문 있는 DELETE, FormData 업로드,
 *    keepalive 요청, 본문 없는 POST)에 X-Binder-User 가 붙는다. 같은 계정이면 보호 장치를 지나 끝점이 답하고,
 *    계정이 바뀐 탭이면 끝점에 닿기 전에 412 로 거부된다. 끝점: G3 현재 주기 지정, G2 채점(rowVersion),
 *    G1 자동 저장, G4 문항 가져오기, G5b 위치 고치기, 자유형식 문서 삭제(확인 값), 원본 첨부, G6 무결성 검사, 백업,
 *    문항 첨부 업로드.
 *  - 웹 소스에 감싼 fetch 를 비켜 가는 요청 수단(XMLHttpRequest, sendBeacon 등)이 없다.
 *  - G1 탭을 떠날 때 보내는 저장(keepalive)도 계정이 바뀐 탭에서는 412 로 거부되고, 글은 쓴 사람 몫으로만 보관된다.
 *  - G1 + G2 문항 화면의 채점 방식 바꾸기: 화면이 본 버전으로 보내고, 그사이 바뀌었으면 409 뒤 최신본으로 다시 바꿀 수 있다.
 *  - G5b, G6, G7 이 손댄 라우트를 포함해 로그인해야 받는 파일, 그림, 본문 응답은 브라우저 캐시에 남지 않는다(no-store).
 * 전제: 데모 시드(admin/day1pass). 문항 50.050.010(16), 50.050.020(17)만 쓰고 끝에 시드 값으로 되돌린다.
 * 편집자 계정은 실행마다 새로 만든다. 근거자료 문서는 지우는 기능이 없어 실행마다 하나 남는다(제목에 실행 표지).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page, type Request } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';
import { makeDocx, PNG_1X1, pt, sectPr } from '../server/src/office/docx/testkit.js';

const ADMIN = { username: 'admin', password: 'day1pass' };
const RUN = Date.now().toString(36);
const Q_SHAPES = 16; // 50.050.010 (배점 2, 단순 채점)
const Q_MODE = 17; // 50.050.020 (배점 2, 단순 채점)

function uniq(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
}

async function loginUi(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.locator('label', { hasText: '아이디' }).locator('input').fill(username);
  await page.locator('label', { hasText: '비밀번호' }).locator('input').fill(password);
  await page.getByRole('button', { name: /로그인/ }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
}

async function newEditor(api: APIRequestContext): Promise<{ username: string; password: string }> {
  const username = uniq('intE');
  const password = 'int-editor-pass-1';
  const r = await api.post('/api/admin/users', { data: { username, displayName: '통합 편집자', role: 'editor', password } });
  expect(r.status(), await r.text()).toBe(201);
  return { username, password };
}

/** 같은 브라우저(쿠키)에서 화면을 거치지 않고 계정을 바꾼다: 다른 탭에서 바꿨는데 이 탭에 알림이 닿지 않은 경우 */
async function switchAccount(page: Page, to: { username: string; password: string }): Promise<void> {
  expect((await page.context().request.post('/api/auth/logout')).status()).toBe(200);
  expect((await page.context().request.post('/api/auth/login', { data: to })).status()).toBe(200);
}

async function myId(page: Page): Promise<number> {
  const me = await (await page.context().request.get('/api/me')).json();
  return me.user.id as number;
}

async function serverQ(api: APIRequestContext, qid: number): Promise<any> {
  return (await api.get(`/api/questions/${qid}`)).json();
}

/** 지적사항, 점수, 검토완료를 비우고 단순 채점으로 (데모 시드 값) */
async function resetQuestion(api: APIRequestContext, qid: number, findings: string | null = null): Promise<void> {
  const q = await serverQ(api, qid);
  if (q.scoringMode !== 'simple') {
    const r = await api.patch(`/api/questions/${qid}/scoring-mode`, { data: { mode: 'simple', rowVersion: q.rowVersion } });
    expect(r.status(), await r.text()).toBe(200);
  }
  const cur = await serverQ(api, qid);
  const r = await api.patch(`/api/questions/${qid}`, {
    data: { rowVersion: cur.rowVersion, answerChoice: null, findingsText: findings, reviewed: false },
  });
  expect(r.status(), await r.text()).toBe(200);
}

/** 변경 요청 한 건의 모양. 보내는 쪽은 화면의 fetch(감싼 것)다 */
interface Shape {
  name: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  json?: unknown;
  /** FormData 본문. 'empty' 는 파일 없는 양식, 'file' 은 작은 글 파일 하나 */
  form?: 'empty' | 'file';
  keepalive?: boolean;
  /** 같은 계정일 때 끝점이 줄 수 있는 상태(보호 장치를 지나 라우트가 답했다는 뜻) */
  ok?: number[];
}

async function send(page: Page, s: Shape): Promise<{ status: number; error: string | null }> {
  return page.evaluate(async (s) => {
    const init: RequestInit = { method: s.method, credentials: 'same-origin' };
    if (s.json !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(s.json);
    } else if (s.form) {
      const fd = new FormData();
      if (s.form === 'file') fd.append('file', new Blob(['integration'], { type: 'text/plain' }), 'integration.txt');
      init.body = fd;
    }
    if (s.keepalive) init.keepalive = true;
    const res = await fetch(s.url, init);
    let error: string | null = null;
    try {
      error = ((await res.json()) as { error?: string } | null)?.error ?? null;
    } catch {
      error = null;
    }
    return { status: res.status, error };
  }, s);
}

/** 화면이 보낸 /api 변경 요청과 그 X-Binder-User 를 모은다 */
function recordWrites(page: Page): { method: string; path: string; user: string | null }[] {
  const seen: { method: string; path: string; user: string | null }[] = [];
  page.on('request', (r: Request) => {
    const u = new URL(r.url());
    if (r.method() === 'GET' || r.method() === 'HEAD' || !u.pathname.startsWith('/api/')) return;
    seen.push({ method: r.method(), path: u.pathname, user: r.headers()['x-binder-user'] ?? null });
  });
  return seen;
}

test('웹 소스: 변경 요청은 모두 감싼 fetch 로 같은 출처 /api 에 가고, 감싸기는 앱이 뜰 때 한 번 설치된다', () => {
  const root = path.join(process.cwd(), 'web', 'src'); // 저장소 루트에서 실행
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
    }
  };
  walk(root);
  expect(files.length).toBeGreaterThan(20);
  // 감싼 fetch 를 비켜 가는 요청 수단: 헤더가 붙지 않아 계정이 바뀐 탭의 저장을 막지 못한다
  const forbidden: [string, RegExp][] = [
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
    ['sendBeacon', /\bsendBeacon\b/],
    ['EventSource', /\bnew\s+EventSource\b/],
    ['WebSocket', /\bnew\s+WebSocket\b/],
    ['fetchLater', /\bfetchLater\b/],
    ['axios', /from\s+['"]axios['"]/],
    ['fetch 를 따로 잡아 둔 참조', /\b(window|globalThis|self)\.fetch\b/],
    ['다른 출처로 쿠키를 싣는 요청', /credentials:\s*['"]include['"]/],
    ['절대 주소로 보내는 fetch', /fetch\(\s*['"`](https?:)?\/\//],
    ['서버로 바로 제출하는 form', /<form[^>]*\b(method|action)=/i],
  ];
  const hits: string[] = [];
  for (const f of files) {
    if (f.endsWith(`${path.sep}session-guard.ts`)) continue; // 감싸는 곳
    const src = fs.readFileSync(f, 'utf8');
    for (const [label, re] of forbidden) if (re.test(src)) hits.push(`${path.relative(root, f)}: ${label}`);
  }
  expect(hits).toEqual([]);
  // 모듈을 불러올 때(첫 요청 전) 설치한다
  expect(fs.readFileSync(path.join(root, 'auth.tsx'), 'utf8')).toMatch(/^installSessionGuard\(\);$/m);
});

test('G7 x 전 그룹: 변경 요청의 모든 모양에 X-Binder-User 가 붙고, 같은 계정은 통과, 계정이 바뀐 탭은 412 로 막힌다', async ({
  page,
  playwright,
  baseURL,
}) => {
  const admin = await playwright.request.newContext({ baseURL });
  expect((await admin.post('/api/auth/login', { data: ADMIN })).status()).toBe(200);
  // 지적사항을 한 번 저장해 버전을 올려 둔다: '옛 버전'(rv - 1)이 1 이상이어야 검증(400)이 아닌 버전 확인(409)까지 간다
  await resetQuestion(admin, Q_SHAPES, 'INT-shapes');
  const ed = await newEditor(admin);
  try {
    await loginUi(page, ADMIN.username, ADMIN.password);
    const adminId = await myId(page);
    const seen = recordWrites(page);
    const org = await (await admin.get('/api/org')).json();
    const cycleId = org.activeCycle.id as number;
    const rv = (await serverQ(admin, Q_SHAPES)).rowVersion as number;
    expect(rv).toBeGreaterThan(1);
    const Q = Q_SHAPES;

    // 1) 같은 계정: 보호 장치를 지나 끝점이 답한다(403, 412 가 아니다). 상태를 바꾸지 않는 요청만 보낸다
    const pass: Shape[] = [
      { name: 'G3 현재 주기 지정(JSON PUT, 지금 주기 그대로)', method: 'PUT', url: '/api/org/active-cycle', json: { cycleId }, ok: [200] },
      { name: 'G2 채점 방식(JSON PATCH, 같은 방식)', method: 'PATCH', url: `/api/questions/${Q}/scoring-mode`, json: { mode: 'simple', rowVersion: rv }, ok: [200] },
      { name: 'G2 세부항목 추가(JSON POST, 옛 버전)', method: 'POST', url: `/api/questions/${Q}/criteria`, json: { label: '통합', maxScore: 1, rowVersion: rv - 1 }, ok: [400, 409] },
      { name: 'G2 세부항목 삭제(본문 있는 DELETE)', method: 'DELETE', url: '/api/questions/criteria/999999', json: { rowVersion: rv }, ok: [404] },
      { name: 'G2 자동배점 계산(JSON POST, 옛 버전)', method: 'POST', url: `/api/questions/${Q}/auto-rule/compute`, json: { rowVersion: rv - 1 }, ok: [400, 409] },
      { name: 'G1 자동 저장(keepalive PATCH, 옛 버전)', method: 'PATCH', url: `/api/questions/${Q}`, json: { rowVersion: rv - 1, findingsText: '옛 화면' }, keepalive: true, ok: [409] },
      { name: 'G4 문항 PDF 미리보기(FormData POST, 파일 없음)', method: 'POST', url: '/api/import/question-pdfs', form: 'empty', ok: [400] },
      { name: 'G4 가져오기 실행(JSON POST)', method: 'POST', url: '/api/import/question-pdfs/999999/commit', json: { mode: 'overwrite' }, ok: [400, 404] },
      { name: 'G4 미리보기 버리기(keepalive DELETE, 본문 없음)', method: 'DELETE', url: '/api/import/question-pdfs/999999', keepalive: true, ok: [200, 404] },
      { name: 'G5b 위치 고치기(JSON POST)', method: 'POST', url: '/api/anchors/999999/relocate', json: {}, ok: [400, 404] },
      // 삭제 본문은 화면처럼 세 값(rowVersion, questionIds, cycleId)을 모두 보낸다: 없으면 400 이 됐다(ANC-07)
      { name: 'G5b 자유형식 문서 삭제(확인 값, 본문 있는 DELETE)', method: 'DELETE', url: '/api/richdocs/999999', json: { rowVersion: 1, questionIds: [], cycleId: null }, ok: [400, 404] },
      { name: 'G5b 원본 첨부(FormData POST)', method: 'POST', url: '/api/docs/versions/999999/source-file', form: 'file', ok: [400, 404] },
      { name: 'G7 문항 첨부 업로드(FormData POST, 파일 없음)', method: 'POST', url: `/api/questions/${Q}/attachments`, form: 'empty', ok: [400] },
      { name: 'G6 무결성 검사(본문 없는 POST)', method: 'POST', url: '/api/admin/integrity/run', ok: [200] },
    ];
    for (const s of pass) {
      const r = await send(page, s);
      expect(s.ok, `${s.name}: ${r.status} ${r.error}`).toContain(r.status);
    }
    expect((await serverQ(admin, Q)).rowVersion).toBe(rv);
    const attachmentsBefore = ((await (await admin.get(`/api/questions/${Q}/files`)).json()).attachments as unknown[]).length;

    // 2) 다른 탭에서 계정이 바뀐 뒤: 끝점에 닿기 전에 412. 같은 계정이면 저장됐을 요청도 보낸다
    await switchAccount(page, ed);
    const blocked: Shape[] = [
      { name: 'G3 현재 주기 지정', method: 'PUT', url: '/api/org/active-cycle', json: { cycleId } },
      { name: 'G2 채점 방식 바꾸기', method: 'PATCH', url: `/api/questions/${Q}/scoring-mode`, json: { mode: 'composite', rowVersion: rv } },
      { name: 'G2 세부항목 추가', method: 'POST', url: `/api/questions/${Q}/criteria`, json: { label: '통합', maxScore: 1, rowVersion: rv } },
      { name: 'G2 세부항목 삭제', method: 'DELETE', url: '/api/questions/criteria/999999', json: { rowVersion: rv } },
      { name: 'G2 자동배점 계산', method: 'POST', url: `/api/questions/${Q}/auto-rule/compute`, json: { rowVersion: rv } },
      { name: 'G2 재확인 해소', method: 'POST', url: `/api/questions/${Q}/recheck-resolve`, json: { rowVersion: rv } },
      { name: 'G1 자동 저장(keepalive)', method: 'PATCH', url: `/api/questions/${Q}`, json: { rowVersion: rv, findingsText: '바뀐 계정 이름으로 저장되면 안 됨' }, keepalive: true },
      { name: 'G4 문항 PDF 미리보기', method: 'POST', url: '/api/import/question-pdfs', form: 'file' },
      { name: 'G4 가져오기 실행', method: 'POST', url: '/api/import/question-pdfs/999999/commit', json: { mode: 'overwrite' } },
      { name: 'G4 미리보기 버리기(keepalive)', method: 'DELETE', url: '/api/import/question-pdfs/999999', keepalive: true },
      { name: 'G5b 위치 고치기', method: 'POST', url: '/api/anchors/999999/relocate', json: {} },
      { name: 'G5b 자유형식 문서 삭제', method: 'DELETE', url: '/api/richdocs/999999', json: { rowVersion: 1, questionIds: [], cycleId: null } },
      { name: 'G5b 원본 첨부', method: 'POST', url: '/api/docs/versions/999999/source-file', form: 'file' },
      { name: 'G7 문항 첨부 업로드', method: 'POST', url: `/api/questions/${Q}/attachments`, form: 'file' },
      { name: 'G6 무결성 검사', method: 'POST', url: '/api/admin/integrity/run' },
      { name: 'G6 백업', method: 'POST', url: '/api/admin/backup' },
    ];
    for (const s of blocked) {
      const r = await send(page, s);
      expect([r.status, r.error], s.name).toEqual([412, 'session_user_changed']);
    }
    // 아무것도 바뀌지 않았다
    const after = await serverQ(admin, Q);
    expect([after.rowVersion, after.scoringMode, after.findingsText]).toEqual([rv, 'simple', 'INT-shapes']);
    expect(((await (await admin.get(`/api/questions/${Q}/files`)).json()).attachments as unknown[]).length).toBe(attachmentsBefore);
    expect((await (await admin.get('/api/org')).json()).activeCycle.id).toBe(cycleId);
    // 412 를 받은 탭은 잠긴다
    await expect(page.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' })).toBeVisible();

    // 모든 변경 요청에 이 탭이 아는 계정(관리자)이 실렸다
    const sent = seen.filter((w) => !w.path.startsWith('/api/auth/'));
    expect(sent.length).toBe(pass.length + blocked.length);
    expect(sent.filter((w) => w.user !== String(adminId))).toEqual([]);
  } finally {
    await resetQuestion(admin, Q_SHAPES);
    await admin.dispose();
  }
});

test('G1 x G7: 탭을 떠날 때 보내는 저장(keepalive)도 계정이 바뀐 탭에서는 412, 글은 쓴 사람 몫으로만 보관된다', async ({
  page,
  playwright,
  baseURL,
}) => {
  const admin = await playwright.request.newContext({ baseURL });
  expect((await admin.post('/api/auth/login', { data: ADMIN })).status()).toBe(200);
  const qid = Q_SHAPES;
  await resetQuestion(admin, qid, 'INT16');
  const ed = await newEditor(admin);
  const box = page.locator('textarea.qd3-textarea');
  try {
    await loginUi(page, ADMIN.username, ADMIN.password);
    const adminId = await myId(page);
    await page.goto(`/q/${qid}`);
    await expect(box).toHaveValue('INT16');
    const rv = (await serverQ(admin, qid)).rowVersion;

    await switchAccount(page, ed);
    await box.focus();
    await page.keyboard.press('End');
    await page.keyboard.type(' flush', { delay: 20 });
    // 탭을 다른 곳으로 옮긴다(visibilitychange hidden): 기다리던 자동 저장을 바로 keepalive 로 보낸다
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/questions/${qid}`);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const res = await saved;
    expect(res.status()).toBe(412);
    expect(res.request().headers()['x-binder-user']).toBe(String(adminId));
    expect(JSON.parse(res.request().postData() ?? '{}')).toMatchObject({ findingsText: 'INT16 flush', baseFindingsText: 'INT16' });
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const lock = page.getByRole('alertdialog', { name: '로그인 계정이 바뀌었습니다' });
    await expect(lock).toBeVisible();
    // 새 계정 이름으로 저장되지 않았다
    const q = await serverQ(admin, qid);
    expect([q.findingsText, q.rowVersion]).toEqual(['INT16', rv]);
    // 글은 이 탭의 보관함에 쓴 사람(관리자) 몫으로 남는다
    await expect
      .poll(async () =>
        page.evaluate(() => JSON.parse(sessionStorage.getItem('cwb-unsaved-drafts') ?? '[]') as { userId: number; qid: number; text: string }[]),
      )
      .toContainEqual(expect.objectContaining({ userId: adminId, qid, text: 'INT16 flush' }));

    // 지금 계정(편집자)으로 다시 열면 관리자의 글은 보이지 않는다
    await lock.getByRole('button', { name: '지금 계정으로 다시 불러오기' }).click();
    await expect(box).toHaveValue('INT16');
    await expect(page.getByRole('alert', { name: '저장하지 못한 입력' })).toHaveCount(0);

    // 관리자가 이 탭에서 다시 로그인해 문항을 열면 보관한 글을 이어서 저장한다
    await switchAccount(page, ADMIN);
    await page.reload();
    await expect(box).toHaveValue('INT16 flush', { timeout: 10_000 });
    await expect.poll(async () => (await serverQ(admin, qid)).findingsText, { timeout: 10_000 }).toBe('INT16 flush');
  } finally {
    await resetQuestion(admin, qid);
    await admin.dispose();
  }
});

test('G1 x G2: 문항 화면의 채점 방식 바꾸기는 화면이 본 버전으로 보내고, 그사이 바뀌었으면 409 뒤 최신본으로 다시 바꿀 수 있다', async ({
  page,
  playwright,
  baseURL,
}) => {
  const other = await playwright.request.newContext({ baseURL });
  expect((await other.post('/api/auth/login', { data: ADMIN })).status()).toBe(200);
  const qid = Q_MODE;
  await resetQuestion(other, qid);
  try {
    await loginUi(page, ADMIN.username, ADMIN.password);
    await page.goto(`/q/${qid}`);
    const mode = page.getByLabel('채점 방식');
    await expect(mode).toHaveValue('simple');
    page.on('dialog', (d) => void d.accept());

    // 다른 사람이 같은 문항의 지적사항을 저장해 버전이 오른다(이 화면은 모른다)
    const cur = await serverQ(other, qid);
    expect((await other.patch(`/api/questions/${qid}`, { data: { rowVersion: cur.rowVersion, findingsText: '다른 사람' } })).status()).toBe(200);

    const first = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/questions/${qid}/scoring-mode`));
    await mode.selectOption('composite');
    const r1 = await first;
    expect(r1.status()).toBe(409);
    expect(JSON.parse(r1.request().postData() ?? '{}')).toMatchObject({ mode: 'composite', rowVersion: cur.rowVersion });
    await expect(page.locator('.save-status.is-error')).toContainText('먼저 저장');
    // 최신본을 다시 불러왔다: 방식은 그대로, 다른 사람의 글이 보인다
    await expect(mode).toHaveValue('simple');
    await expect(page.locator('textarea.qd3-textarea')).toHaveValue('다른 사람');
    expect((await serverQ(other, qid)).scoringMode).toBe('simple');

    // 다시 고르면 최신 버전으로 보내 바뀐다
    const second = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/questions/${qid}/scoring-mode`));
    await mode.selectOption('composite');
    expect((await second).status()).toBe(200);
    await expect(page.locator('.scoring-panel')).toBeVisible();
    await expect.poll(async () => (await serverQ(other, qid)).scoringMode).toBe('composite');

    // 되돌리기도 화면이 받은 새 버전으로 간다(자기 변경에 409 를 맞지 않는다)
    const third = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/questions/${qid}/scoring-mode`));
    await mode.selectOption('simple');
    expect((await third).status()).toBe(200);
    await expect.poll(async () => (await serverQ(other, qid)).scoringMode).toBe('simple');
    await expect(page.locator('.save-status.is-error')).toHaveCount(0);
  } finally {
    await resetQuestion(other, qid);
    await other.dispose();
  }
});

test('G2 x G3: 분야 목록의 미채점 필터는 채점을 끝내지 않은 문항(예만 고르고 점수 비움)을 보이고, 설명도 그 정의를 말한다', async ({
  page,
  playwright,
  baseURL,
}) => {
  const api = await playwright.request.newContext({ baseURL });
  expect((await api.post('/api/auth/login', { data: ADMIN })).status()).toBe(200);
  const qid = Q_MODE;
  await resetQuestion(api, qid);
  try {
    const cur = await serverQ(api, qid);
    const r = await api.patch(`/api/questions/${qid}`, { data: { rowVersion: cur.rowVersion, answerChoice: 'yes', score: null } });
    expect(r.status(), await r.text()).toBe(200);
    expect((await serverQ(api, qid)).grading).toBe('partial');

    await loginUi(page, ADMIN.username, ADMIN.password);
    await page.goto(`/c/${cur.category.id}`);
    const chip = page.locator('.chip', { hasText: '미채점' });
    await expect(chip).toHaveAttribute('title', /예만 고르고 점수를 비움/);
    await chip.click();
    await expect(page.locator('.qrow-body', { has: page.locator('.q-no', { hasText: '50.050.020' }) })).toHaveCount(1);
  } finally {
    await resetQuestion(api, qid);
    await api.dispose();
  }
});

/** 그림 하나가 든 docx (문항 첨부 미리보기와 그 안의 그림) */
function docxWithImage(): Buffer {
  const blip =
    '<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><a:graphic><a:graphicData uri="x"><pic:pic>' +
    '<pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  return makeDocx({
    rels: [{ id: 'rImg', type: 'image', target: 'media/img.png' }],
    files: { 'word/media/img.png': PNG_1X1 },
    body: `<w:p>${blip}</w:p>` + pt('통합 시험 본문') + sectPr(),
  });
}

test('로그인해야 받는 파일, 그림, 본문 응답은 모두 브라우저 캐시에 남지 않는다(G5b, G6, G7 이 손댄 라우트 포함)', async ({ page }) => {
  await loginUi(page, ADMIN.username, ADMIN.password);
  const req = page.request; // 화면과 같은 쿠키
  const docs = (await (await req.get('/api/docs')).json()).docs as {
    currentVersion: { id: number; fileKind: string } | null;
  }[];
  const vidOf = (kind: string): number => {
    const v = docs.find((d) => d.currentVersion?.fileKind === kind)?.currentVersion?.id;
    expect(v, `데모 근거자료(${kind})`).toBeTruthy();
    return v!;
  };
  const pdf = vidOf('pdf');
  const docx = vidOf('docx');
  const image = vidOf('image');

  // 편집용 원본이 붙은 버전: 실행마다 새 PDF 문서를 올린다(문서는 지우는 기능이 없어 남는다)
  const up = await req.post('/api/docs', {
    multipart: {
      file: { name: 'int-cache.pdf', mimeType: 'application/pdf', buffer: Buffer.from(buildTestPdf([[`Integration cache check ${RUN}`]])) },
      title: `INT-cache ${RUN}`,
      versionLabel: 'v1',
      year: String(new Date().getFullYear()),
    },
  });
  expect(up.status(), await up.text()).toBe(201);
  const { versionId } = (await up.json()) as { versionId: number };
  const src = await req.post(`/api/docs/versions/${versionId}/source-file`, {
    multipart: { file: { name: 'int-source.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('integration source') } },
  });
  expect(src.status(), await src.text()).toBe(201);
  // 문항 첨부(docx 안 그림 포함)와 자유형식 문서 그림
  const att = await req.post(`/api/questions/${Q_SHAPES}/attachments`, {
    multipart: {
      file: {
        name: 'int-cache.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: docxWithImage(),
      },
    },
  });
  expect(att.status(), await att.text()).toBe(201);
  const aid = ((await att.json()) as { id: number }).id;
  const rich = await req.post('/api/attachments', { multipart: { file: { name: 'int.png', mimeType: 'image/png', buffer: PNG_1X1 } } });
  expect(rich.status(), await rich.text()).toBe(201);
  const richUrl = ((await rich.json()) as { url: string }).url;
  try {
    const urls = [
      `/api/docs/versions/${pdf}/file`,
      `/api/docs/versions/${pdf}/page-text`,
      `/api/docs/versions/${pdf}/meta`,
      `/api/docs/versions/${docx}/render`,
      `/api/docs/versions/${docx}/file`,
      `/api/docs/versions/${image}/file`,
      `/api/docs/versions/${image}/media/0`,
      `/api/docs/versions/${versionId}/source-file`,
      `/api/questions/attachments/${aid}/file`,
      `/api/questions/attachments/${aid}/preview`,
      `/api/questions/attachments/${aid}/media/0`,
      richUrl,
      `/api/questions/${Q_SHAPES}/files`,
    ];
    const got: string[] = [];
    for (const u of urls) {
      const r = await req.get(u);
      got.push(`${r.status()} ${r.headers()['cache-control'] ?? '(없음)'} ${u}`);
    }
    expect(got).toEqual(urls.map((u) => `200 private, no-store ${u}`));
    const x = await req.get('/api/export/all.xlsx');
    expect(x.status()).toBe(200);
    expect(x.headers()['cache-control']).toContain('no-store');
  } finally {
    expect((await req.delete(`/api/questions/attachments/${aid}`)).status()).toBeLessThan(300);
  }
});
