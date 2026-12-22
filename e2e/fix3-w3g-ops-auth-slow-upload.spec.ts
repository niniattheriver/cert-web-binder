/**
 * U-upload-timeout (1.7.2, w3g-ops-auth): 느린 연결에서 올리는 시간이 서버의 한도(Node 기본 5분)를 넘으면 서버가 받던 중에 408 로
 * 끊는다. 그때 화면이 'Failed to fetch' 나 'HTTP 408' 이 아니라 원인과 할 일을 한국어로 알린다.
 * 5분을 기다릴 수 없으므로, 같은 Node 서버이되 한도를 2초로 줄인 프록시를 앞에 두고 브라우저의 올리는 속도를 늦춘다.
 * 전제: npm run seed:demo 데이터.
 */
import { test, expect, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

let proxy: http.Server;
let origin: string;

test.beforeAll(async ({ baseURL }) => {
  const upstream = new URL(baseURL!);
  proxy = http.createServer({ requestTimeout: 2000, headersTimeout: 1500, connectionsCheckingInterval: 250 }, (req, res) => {
    const up = http.request(
      { host: upstream.hostname, port: upstream.port || 80, method: req.method, path: req.url, headers: req.headers },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', () => res.destroy());
    req.on('close', () => {
      if (!req.complete) up.destroy();
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  origin = `http://localhost:${(proxy.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  proxy.closeAllConnections();
  await new Promise<void>((r) => proxy.close(() => r()));
});

async function loginSlowly(page: Page, path: string): Promise<void> {
  await page.goto(`${origin}/login`);
  await page.locator('label', { hasText: '아이디' }).locator('input').fill('admin');
  await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
  await page.getByRole('button', { name: /로그인/ }).click();
  await expect(page.getByRole('button', { name: '사용자 메뉴' })).toBeVisible();
  await page.goto(`${origin}${path}`);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 200 * 1024 });
}

/** 200 KB/초로 5초 걸리는 파일 */
const slowFile = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.alloc(1024 * 1024, 'a') });
const MESSAGE = '너무 오래 걸려';

test('문항 첨부가 너무 오래 걸려 서버가 끊으면 원인과 할 일을 알린다', async ({ page }) => {
  await loginSlowly(page, '/q/2');
  const timedOut = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/attachments'));
  await page.locator('input[type=file][multiple]').first().setInputFiles(slowFile('느린 첨부.txt'));
  expect((await timedOut).status()).toBe(408);
  await expect(page.locator('.save-status.is-error', { hasText: '느린 첨부.txt' })).toContainText(MESSAGE, { timeout: 30_000 });
});

test('근거자료 올리기도 같은 안내를 한다', async ({ page }) => {
  await loginSlowly(page, '/docs');
  const timedOut = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/docs'));
  await page.locator('input[type=file][multiple]').first().setInputFiles(slowFile('느린 자료.txt'));
  expect((await timedOut).status()).toBe(408);
  await expect(page.locator('main')).toContainText(MESSAGE, { timeout: 30_000 });
});
