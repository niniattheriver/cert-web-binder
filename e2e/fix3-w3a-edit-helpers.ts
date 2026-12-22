/**
 * fix3-w3a-edit-*.spec.ts 공용 도구(문항 화면의 자동 저장, 충돌, 세션 시험, v1.7.2).
 * 전제: 데모 시드(admin / day1pass). 편집자 w3aA(편집자가), w3aB(편집자나)를 API 로 만든다(있으면 그대로 쓴다).
 */
import {
  expect,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
  type PlaywrightWorkerArgs,
} from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const PW = 'w3a-edit-pass-1';

export async function adminApi(
  playwright: PlaywrightWorkerArgs['playwright'],
  baseURL: string | undefined,
): Promise<APIRequestContext> {
  const api = await playwright.request.newContext({ baseURL });
  expect((await api.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } })).status()).toBe(200);
  for (const [username, displayName] of [
    ['w3aA', '편집자가'],
    ['w3aB', '편집자나'],
  ] as const) {
    const r = await api.post('/api/admin/users', { data: { username, displayName, role: 'editor', password: PW } });
    expect([201, 409]).toContain(r.status());
  }
  return api;
}

/** 로그인 화면에서 로그인한다 */
export async function signInUi(p: Page, username: string): Promise<void> {
  await p.locator('label', { hasText: '아이디' }).locator('input').fill(username);
  await p.locator('label', { hasText: '비밀번호' }).locator('input').fill(PW);
  await p.getByRole('button', { name: /로그인/ }).click();
  await expect(p.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
}

/**
 * 이 브라우저(쿠키)의 계정을 화면을 거치지 않고 바꾼다: 열려 있는 탭은 모른다. 로그아웃을 따로 하지 않는다: 그 틈에 아직 자료를
 * 받던 탭이 401 을 받고 로그인 화면으로 가 버린다
 */
export async function signInContext(ctx: BrowserContext, username: string): Promise<void> {
  expect((await ctx.request.post('/api/auth/login', { data: { username, password: PW } })).status()).toBe(200);
}

/** 편집자로 로그인한 새 브라우저. origin 을 주면 그 주소로 연다(느린 서버 흉내, slowProxy) */
export async function editor(
  browser: Browser,
  username: string,
  origin?: string,
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext(origin ? { baseURL: origin } : {});
  await signInContext(ctx, username);
  return { ctx, page: await ctx.newPage() };
}

export async function serverQ(api: APIRequestContext, qid: number) {
  return (await api.get(`/api/questions/${qid}`)).json();
}

/** 지적사항을 findings 로, 점수, 검토완료는 비운다(단순 채점, 세부항목 없음) */
export async function resetQuestion(api: APIRequestContext, qid: number, findings: string | null) {
  const version = async () => (await serverQ(api, qid)).rowVersion as number;
  const scoring = await (await api.get(`/api/questions/${qid}/scoring`)).json();
  for (const c of (scoring.criteria ?? []) as { id: number }[]) {
    expect((await api.delete(`/api/questions/criteria/${c.id}`, { data: { rowVersion: await version() } })).status()).toBe(200);
  }
  if ((await serverQ(api, qid)).scoringMode !== 'simple') {
    const r = await api.patch(`/api/questions/${qid}/scoring-mode`, { data: { mode: 'simple', rowVersion: await version() } });
    expect(r.status()).toBe(200);
  }
  const r = await api.patch(`/api/questions/${qid}`, {
    data: { rowVersion: await version(), answerChoice: null, findingsText: findings, reviewed: false },
  });
  expect(r.status()).toBe(200);
}

/** 다른 편집자의 저장 흉내: 지금 판으로 보낸다 */
export async function apiPatch(api: APIRequestContext, qid: number, fields: Record<string, unknown>) {
  const r = await api.patch(`/api/questions/${qid}`, {
    data: { rowVersion: (await serverQ(api, qid)).rowVersion, ...fields },
  });
  expect(r.status()).toBe(200);
  return r.json();
}

export const box = (p: Page) => p.locator('textarea.qd3-textarea');
export const conflictDialog = (p: Page) => p.getByRole('dialog', { name: '저장 충돌' });
export const notice = (p: Page) => p.getByRole('alert', { name: '저장하지 못한 입력' });
export const title = (p: Page) => p.locator('h1.q-title');
export const radio = (p: Page, label: RegExp) => p.locator('label.score-radio', { hasText: label });
export const saved = (p: Page) => p.locator('.save-status', { hasText: '저장됨' }).first();
export const railItem = (p: Page, no: string) =>
  p.locator('.qd3-rail-item', { has: p.locator('.qd3-rail-no', { hasText: no }) }).first();

export async function openQ(p: Page, qid: number, no: string) {
  await p.goto(`/q/${qid}`);
  await expect(title(p)).toHaveText(no, { timeout: 15_000 });
}

/** 칸 끝에 이어 친다(blur 없음). macOS 의 Chrome 은 End 가 글자 위치를 옮기지 않으므로 선택 범위를 직접 끝으로 둔다 */
export async function typeAtEnd(p: Page, text: string) {
  await box(p).focus();
  await box(p).evaluate((el) => {
    const t = el as HTMLTextAreaElement;
    t.setSelectionRange(t.value.length, t.value.length);
  });
  await p.keyboard.type(text, { delay: 15 });
}

/** 문항 저장(PATCH /api/questions/:id) 요청인가. 본문에 든 글자로 더 좁힌다 */
export const isSave = (method: string, url: string, qid: number, body?: string | null, contains?: string) =>
  method === 'PATCH' &&
  new URL(url).pathname === `/api/questions/${qid}` &&
  (contains == null || (body ?? '').includes(contains));

/** 탭 보관함(sessionStorage). 로그아웃 뒤 로그인 화면으로 넘어가는 중이면 읽는 자리가 사라지므로, 다 넘어간 뒤 다시 읽는다 */
export async function parked(
  p: Page,
): Promise<{ userId: number; qid: number; field: string; text: string; reason: string }[]> {
  for (let i = 0; ; i++) {
    try {
      return await p.evaluate(() => JSON.parse(sessionStorage.getItem('cwb-unsaved-drafts') ?? '[]'));
    } catch (err) {
      if (i >= 5 || !/context was destroyed/i.test(String(err))) throw err;
      await p.waitForLoadState('load');
    }
  }
}

/**
 * 문항 저장만 delayMs 만큼 늦게 넘기는 프록시(느린 서버 흉내). 본문을 다 받은 뒤 늦추고, 보낸 탭이 닫혀도 서버에 넘긴다.
 * page.route 로는 페이지가 사라진 뒤의 요청을 이어 보낼 수 없어 따로 둔다. 빈 포트를 쓴다.
 */
export async function slowProxy(target: string | undefined) {
  const to = new URL(target ?? 'http://localhost:5173');
  const state = { delayMs: 0 };
  const saves: { body: Record<string, unknown>; status?: number }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const isQPatch = req.method === 'PATCH' && /^\/api\/questions\/\d+$/.test(req.url ?? '');
      const entry: (typeof saves)[number] = { body: isQPatch ? JSON.parse(body.toString('utf8')) : {} };
      if (isQPatch) saves.push(entry);
      setTimeout(
        () => {
          const fwd = http.request(
            { hostname: to.hostname, port: to.port, path: req.url, method: req.method, headers: req.headers },
            (up) => {
              entry.status = up.statusCode;
              res.writeHead(up.statusCode ?? 502, up.headers);
              up.pipe(res);
            },
          );
          fwd.on('error', () => res.destroy());
          fwd.end(body);
        },
        isQPatch ? state.delayMs : 0,
      );
    });
  });
  // 포트는 운영체제가 주는 빈 것을 쓴다. 정해진 포트만 써야 하는 곳에서는 E2E_PROXY_PORT 로 준다
  await new Promise<void>((resolve) => server.listen(Number(process.env.E2E_PROXY_PORT ?? 0), 'localhost', resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    /** 받은 문항 저장과 서버의 답 */
    saves,
    setDelay(ms: number) {
      state.delayMs = ms;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
