/**
 * V8-AUTH-01 (1.7.2, w3g-ops-auth): Host 를 바꾸는 http 프록시(nginx 의 기본 proxy_pass) 뒤에서 로그인, 저장, 로그아웃이 되고,
 * 그 상태에서도 같은 호스트의 다른 포트(다른 출처)가 보낸 변경 요청은 거부된다.
 * binder.test 를 127.0.0.1 로 풀어 http://내부망IP 처럼 보안 연결이 아닌 출처로 만든다: 이런 출처의 요청에는 브라우저가
 * Sec-Fetch-Site 를 붙이지 않는다. 프록시와 공격 페이지는 빈 포트에 띄운다. 전제: npm run seed:demo 데이터.
 */
import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOST = 'binder.test';
const QID = 2;
test.use({ launchOptions: { args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] } });

async function listen(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return {
    port: (srv.address() as AddressInfo).port,
    close: () => {
      srv.closeAllConnections();
      return new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

/** Host 를 뒤쪽 주소로 바꾸고 X-Forwarded-Host 를 주지 않는 프록시. 지나간 변경 요청의 Sec-Fetch-Site 를 적어 둔다 */
function rewritingProxy(upstream: URL, seen: (string | undefined)[]): http.RequestListener {
  return (req, res) => {
    if (req.method !== 'GET') seen.push(req.headers['sec-fetch-site'] as string | undefined);
    const up = http.request(
      {
        host: upstream.hostname,
        port: upstream.port || 80,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: upstream.host },
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', () => res.destroy());
    req.pipe(up);
  };
}

async function loginUi(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/login`);
  await page.locator('label', { hasText: '아이디' }).locator('input').fill('admin');
  await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
  await page.getByRole('button', { name: /로그인/ }).click();
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
}

const attachmentNames = (page: Page): Promise<string[]> =>
  page.evaluate(
    async (qid) =>
      ((await (await fetch(`/api/questions/${qid}/files`)).json()) as { attachments: { origName: string }[] }).attachments.map(
        (a) => a.origName,
      ),
    QID,
  );

test('Host 를 바꾸는 http 프록시 뒤에서 로그인, 첨부 올리기, 로그아웃이 된다', async ({ page, baseURL }) => {
  const seen: (string | undefined)[] = [];
  const proxy = await listen(rewritingProxy(new URL(baseURL!), seen));
  try {
    const origin = `http://${HOST}:${proxy.port}`;
    await loginUi(page, origin);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    const name = `프록시-${Date.now()}.txt`;
    const status = await page.evaluate(
      async ({ qid, name }) => {
        const fd = new FormData();
        fd.append('file', new Blob([name], { type: 'text/plain' }), name);
        return (await fetch(`/api/questions/${qid}/attachments`, { method: 'POST', body: fd })).status;
      },
      { qid: QID, name },
    );
    expect(status).toBe(201);
    expect(await attachmentNames(page)).toContain(name);
    await page.getByRole('button', { name: '사용자 메뉴' }).click();
    await page.getByRole('menuitem', { name: '로그아웃' }).click();
    await expect(page).toHaveURL(/\/login/);
    // 전제 확인: 이 요청들에는 Sec-Fetch-Site 가 없었다(있으면 이 시험은 프록시 문제를 재현하지 못한다)
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.filter((s) => s !== undefined)).toEqual([]);
  } finally {
    await proxy.close();
  }
});

test('그 프록시 뒤에서도 다른 포트의 페이지가 X-Binder-Request 를 꾸며 보낸 업로드와 로그아웃은 거부된다', async ({ page, baseURL }) => {
  const proxy = await listen(rewritingProxy(new URL(baseURL!), []));
  const target = `http://${HOST}:${proxy.port}`;
  const attack = await listen((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><meta charset="utf-8"><title>x</title><script>
(async () => {
  const fd = () => { const f = new FormData(); f.append('file', new Blob(['forged'], { type: 'text/plain' }), 'forged-header.txt'); return f; };
  const headers = { 'X-Binder-Request': '1' };
  const out = [];
  for (const mode of ['no-cors', 'cors']) {
    for (const [path, body] of [['/api/questions/${QID}/attachments', fd()], ['/api/auth/logout', undefined]]) {
      try {
        const r = await fetch('${target}' + path, { method: 'POST', mode, credentials: 'include', headers, body });
        out.push(mode + ' ' + r.type);
      } catch { out.push(mode + ' blocked'); }
    }
  }
  document.title = 'done ' + out.join(',');
})();
</script>`);
  });
  try {
    await loginUi(page, target);
    const before = await attachmentNames(page);
    const other = await page.context().newPage();
    const statuses: number[] = [];
    other.on('response', (r) => {
      if (r.url().includes('/api/') && r.request().method() === 'POST') statuses.push(r.status());
    });
    await other.goto(`http://${HOST}:${attack.port}/`);
    await expect(other).toHaveTitle('done no-cors opaque,no-cors opaque,cors blocked,cors blocked');
    expect(statuses).toEqual([403, 403]);
    expect(await attachmentNames(page)).toEqual(before);
    await page.reload();
    await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
  } finally {
    await proxy.close();
    await attack.close();
  }
});
