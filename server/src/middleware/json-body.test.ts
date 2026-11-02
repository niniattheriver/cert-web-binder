// 전역 JSON 파서와 JSON 오류 응답 (index.ts 와 같은 미들웨어를 실제 Express 에 달아 확인)
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { jsonBody, jsonErrorHandler } from './json-body.js';

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(jsonBody());
  app.post('/echo', (req, res) => {
    res.json({ got: req.body });
  });
  app.get('/boom', () => {
    throw new Error('예상한 시험 오류');
  });
  app.use(jsonErrorHandler);
  await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});

const post = (body: string | Buffer, headers: Record<string, string>) =>
  fetch(`${base}/echo`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

describe('전역 JSON 파서', () => {
  it('압축하지 않은 JSON 은 그대로 읽는다', async () => {
    const r = await post(JSON.stringify({ a: 1 }), {});
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ got: { a: 1 } });
  });

  it('압축한 본문(gzip, deflate)은 풀지 않고 415 로 거절하며 서버 오류 로그를 남기지 않는다', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const enc of ['gzip', 'deflate']) {
        const r = await post(gzipSync(JSON.stringify({ a: 1 })), { 'Content-Encoding': enc });
        expect(r.status).toBe(415);
        expect(await r.json()).toEqual({ error: 'encoding.unsupported' });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('2MB 를 넘는 본문은 413, 깨진 JSON 은 400', async () => {
    const big = await post(JSON.stringify({ s: 'x'.repeat(2 * 1024 * 1024 + 10) }), {});
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'entity.too.large' });
    const bad = await post('{"a":', {});
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid_json' });
  });

  it('그 밖의 예외는 500 과 오류 로그', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = await fetch(`${base}/boom`);
      expect(r.status).toBe(500);
      expect(await r.json()).toEqual({ error: 'internal' });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
