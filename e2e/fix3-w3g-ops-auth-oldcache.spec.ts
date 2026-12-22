/**
 * V8-AUTH-03 (1.7.2, w3g-ops-auth): 1.7.1 까지는 근거자료의 본문과 그림을 브라우저가 1년 동안 보관했다. 올린 뒤 그 브라우저에서
 * 한 번 로그인하면 남아 있던 것을 지워, 로그아웃한 공용 PC 에서 옛 주소로 열리지 않게 한다.
 * 앞에 둔 프록시가 옛 주소의 응답에 1.7.1 의 Cache-Control 을 붙여 예전 버전을 흉내 낸다. binder.test 를 127.0.0.1 로 풀어
 * http://내부망IP 처럼 보안 연결이 아닌 출처로 만든다: 이런 출처에서는 브라우저가 로그아웃의 Clear-Site-Data 를 무시한다.
 * 전제: npm run seed:demo 데이터(PDF 외 근거자료가 있음).
 */
import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const HOST = 'binder.test';
const OLD_ADDRESS = /^\/api\/docs\/versions\/\d+\/(render|media\/\d+)$/;
test.use({ launchOptions: { args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] } });

/** 이 브라우저의 캐시에 남아 있는 옛 주소 (서버에 묻지 않는다) */
const stillCached = (page: Page, urls: string[]): Promise<string[]> =>
  page.evaluate(async (list) => {
    const out: string[] = [];
    for (const u of list) {
      try {
        const r = await fetch(u, { cache: 'only-if-cached', mode: 'same-origin' });
        await r.body?.cancel();
        if (r.ok) out.push(u);
      } catch {
        /* 캐시에 없음 */
      }
    }
    return out;
  }, urls);

test('1.7.1 이 브라우저에 남긴 문서 본문과 그림은 한 번 로그인하면 지워져, 로그아웃한 뒤 옛 주소로 열리지 않는다', async ({ page, baseURL }) => {
  const upstream = new URL(baseURL!);
  let version171 = true;
  const oldAsked: string[] = [];
  const proxy = http.createServer((req, res) => {
    if (OLD_ADDRESS.test(req.url ?? '')) oldAsked.push(req.url!);
    const up = http.request(
      { host: upstream.hostname, port: upstream.port || 80, method: req.method, path: req.url, headers: req.headers },
      (r) => {
        const headers = { ...r.headers };
        if (version171 && r.statusCode === 200 && OLD_ADDRESS.test(req.url ?? '')) {
          headers['cache-control'] = 'private, max-age=31536000, immutable';
        }
        res.writeHead(r.statusCode ?? 502, headers);
        r.pipe(res);
      },
    );
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const origin = `http://${HOST}:${(proxy.address() as AddressInfo).port}`;
    // 1.7.1 을 쓰던 때: 앱 화면 없이 로그인해 PDF 외 문서의 본문과 그림을 옛 주소로 받는다
    await page.goto(`${origin}/api/health`);
    const seen = await page.evaluate(async () => {
      const post = (url: string, body: unknown) =>
        fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      await post('/api/auth/login', { username: 'admin', password: 'day1pass' });
      const { docs } = (await (await fetch('/api/docs')).json()) as { docs: { currentVersion: { id: number; fileKind: string } | null }[] };
      const urls: string[] = [];
      for (const d of docs) {
        const v = d.currentVersion;
        if (!v || v.fileKind === 'pdf') continue;
        const render = `/api/docs/versions/${v.id}/render`;
        const res = await fetch(render);
        if (!res.ok) continue;
        urls.push(render);
        const media = ((await res.json()) as { media?: unknown[] }).media ?? [];
        for (let i = 0; i < media.length; i += 1) {
          const m = await fetch(`/api/docs/versions/${v.id}/media/${i}`);
          await m.arrayBuffer();
          if (m.ok) urls.push(`/api/docs/versions/${v.id}/media/${i}`);
        }
      }
      await post('/api/auth/logout', {});
      return urls;
    });
    expect(seen.some((u) => u.endsWith('/render'))).toBe(true);
    expect(seen.some((u) => u.includes('/media/'))).toBe(true);
    version171 = false;
    expect(await stillCached(page, seen)).toEqual(seen); // 로그아웃해도 그대로 남아 있다

    // 올린 뒤: 로그인한다
    await page.goto(`${origin}/login`);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    await page.locator('label', { hasText: '아이디' }).locator('input').fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
    await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
    await expect.poll(() => stillCached(page, seen), { timeout: 20_000 }).toEqual([]);

    // 브라우저마다 한 번이다: 새로 불러와도 다시 훑지 않는다
    await expect.poll(() => page.evaluate(() => localStorage.getItem('old-cache-cleared'))).toBe('1');
    const probed: string[] = [];
    page.on('request', (r) => {
      if (OLD_ADDRESS.test(new URL(r.url()).pathname + new URL(r.url()).search)) probed.push(r.url());
    });
    await page.reload();
    await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
    await page.waitForTimeout(5000);
    expect(probed).toEqual([]);

    await page.getByRole('button', { name: '사용자 메뉴' }).click();
    await page.getByRole('menuitem', { name: '로그아웃' }).click();
    await expect(page).toHaveURL(/\/login/);
    expect((await page.goto(`${origin}${seen[0]}`))!.status()).toBe(401);
    // 캐시에 없던 주소는 서버에 묻지 않았다: 훑는 동안 서버가 받은 옛 주소는 남아 있던 것(받을 때와 지울 때)과 방금 연 하나뿐이다
    expect(oldAsked.slice(seen.length).sort()).toEqual([...seen, seen[0]!].sort());
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((r) => proxy.close(() => r()));
  }
});
