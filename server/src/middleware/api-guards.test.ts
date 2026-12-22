// /api 공통 방어: 캐시 금지 기본값, 다른 출처의 변경 요청 거부(CSRF, AS-06), 계정이 바뀐 탭의 변경 요청 거부(AS-03, PRE-16).
// 브라우저가 붙이는 Origin, Sec-Fetch-Site, Host 를 그대로 흉내 내려고 node:http 로 보낸다(fetch 는 Host 를 못 바꾼다).
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyTrustProxy, noStoreApiResponses, rejectCrossOriginWrites, rejectStaleTabWrites, trustProxyWarning } from './api-guards.js';

let server: Server;
let port = 0;

beforeAll(async () => {
  const app = express();
  app.use('/api', noStoreApiResponses());
  app.use('/api', rejectCrossOriginWrites());
  app.use(express.json());
  // 세션 shim: x-test-user 헤더의 id 를 세션 사용자로
  app.use((req, _res, next) => {
    const uid = Number(req.headers['x-test-user']);
    (req as unknown as { session: { userId?: number } }).session = Number.isInteger(uid) && uid > 0 ? { userId: uid } : {};
    next();
  });
  app.use('/api', rejectStaleTabWrites());
  app.all('/api/echo', (_req, res) => res.json({ ok: true }));
  app.post('/api/auth/logout', (_req, res) => res.json({ ok: true }));
  app.get('/api/cached', (_req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json({ ok: true });
  });
  await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});

interface Res {
  status: number;
  body: any;
  headers: http.IncomingHttpHeaders;
}

function send(method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
        resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const self = () => `localhost:${port}`;

describe('API 응답 캐시', () => {
  it('API 응답은 기본으로 private, no-store, 라우트가 정한 값은 그대로', async () => {
    expect((await send('GET', '/api/echo')).headers['cache-control']).toBe('private, no-store');
    expect((await send('GET', '/api/cached')).headers['cache-control']).toBe('private, max-age=60');
  });
});

describe('다른 출처의 변경 요청 거부 (CSRF)', () => {
  it('Sec-Fetch-Site: same-origin(또는 none)만 통과, same-site, cross-site 는 403 cross_site', async () => {
    expect((await send('POST', '/api/echo', { 'Sec-Fetch-Site': 'same-origin', Host: self() })).status).toBe(200);
    expect((await send('POST', '/api/echo', { 'Sec-Fetch-Site': 'none' })).status).toBe(200);
    const sameSite = await send('POST', '/api/echo', { 'Sec-Fetch-Site': 'same-site', Origin: `http://localhost:${port + 1}` });
    expect(sameSite.status).toBe(403);
    expect(sameSite.body.error).toBe('cross_site');
    expect((await send('POST', '/api/echo', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
  });

  it('Sec-Fetch-Site 가 없는 비보안 연결(http://내부망IP): Origin 이 요청 주소와 같아야 통과', async () => {
    const host = `192.168.0.10:${port}`;
    expect((await send('POST', '/api/echo', { Host: host, Origin: `http://${host}` })).status).toBe(200);
    // 같은 서버의 다른 포트(같은 사이트, 다른 출처)
    expect((await send('POST', '/api/echo', { Host: host, Origin: `http://192.168.0.10:${port + 1}` })).status).toBe(403);
    // 같은 상위 도메인의 다른 서비스
    expect((await send('POST', '/api/echo', { Host: 'binder.lab.local', Origin: 'http://wiki.lab.local' })).status).toBe(403);
    // 불투명 출처(샌드박스 iframe, Referrer-Policy no-referrer 의 no-cors 요청)
    expect((await send('POST', '/api/echo', { Host: host, Origin: 'null' })).status).toBe(403);
    expect((await send('POST', '/api/echo', { Host: host, Origin: 'garbage' })).status).toBe(403);
  });

  it('multipart 업로드, 본문 없는 POST, DELETE, PATCH 도 같은 규칙', async () => {
    const boundary = '----x';
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhi\r\n--${boundary}--\r\n`;
    const cross = { Host: self(), Origin: `http://localhost:${port + 1}` };
    expect(
      (await send('POST', '/api/echo', { ...cross, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, multipart)).status,
    ).toBe(403);
    for (const m of ['POST', 'DELETE', 'PATCH', 'PUT']) expect((await send(m, '/api/echo', cross)).status, m).toBe(403);
  });

  it('프록시 뒤: Host 가 내부 주소로 바뀌어도 X-Forwarded-Host 와 같으면 통과(기본 포트는 생략과 같다)', async () => {
    expect(
      (await send('POST', '/api/echo', { Host: '127.0.0.1:8080', 'X-Forwarded-Host': 'binder.lab.local:443', Origin: 'https://binder.lab.local' }))
        .status,
    ).toBe(200);
    expect(
      (await send('POST', '/api/echo', { Host: '127.0.0.1:8080', 'X-Forwarded-Host': 'binder.lab.local', Origin: 'https://evil.lab.local' }))
        .status,
    ).toBe(403);
  });

  // V8-AUTH-01: nginx 의 기본 proxy_pass 처럼 Host 를 내부 주소로 바꾸고 X-Forwarded-Host 도 주지 않는 http 프록시 뒤에서는
  // Origin 대조가 늘 어긋나 로그인과 저장이 모두 403 이었다. 화면이 붙이는 고정 헤더로 우리 화면의 요청임을 확인한다.
  it('Host 를 바꾸는 http 프록시 뒤: 화면이 붙인 X-Binder-Request 가 있으면 통과, 없으면 403', async () => {
    const viaProxy = { Host: '127.0.0.1:8080', Origin: 'http://binder.lab.local' };
    expect((await send('POST', '/api/echo', { ...viaProxy, 'X-Binder-Request': '1' })).status).toBe(200);
    expect((await send('POST', '/api/echo', viaProxy)).status).toBe(403);
    expect((await send('POST', '/api/echo', { ...viaProxy, 'X-Binder-Request': '0' })).status).toBe(403);
  });

  it('브라우저가 다른 출처라고 밝힌 요청(Sec-Fetch-Site)은 X-Binder-Request 가 있어도 403', async () => {
    for (const site of ['same-site', 'cross-site']) {
      const r = await send('POST', '/api/echo', { Host: self(), 'Sec-Fetch-Site': site, 'X-Binder-Request': '1' });
      expect(r.status, site).toBe(403);
    }
  });

  it('다른 출처의 사전 요청(OPTIONS)에 허용 헤더를 주지 않는다: X-Binder-Request 를 믿을 수 있는 전제', async () => {
    const r = await send('OPTIONS', '/api/echo', {
      Host: self(),
      Origin: `http://localhost:${port + 1}`,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'x-binder-request',
    });
    expect(Object.keys(r.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });

  it('거부하면 안내가 프록시의 Host 설정을 가리키고, 서버 창에 Origin 과 Host 를 남긴다(같은 짝은 10분에 한 번)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const headers = { Host: '127.0.0.1:8080', Origin: 'http://log-once.lab.local:8936' };
      const r = await send('POST', '/api/echo?q=secret-query', headers);
      expect(r.body.details).toContain('새로 고친 뒤');
      expect(r.body.details).toContain('프록시');
      await send('POST', '/api/echo', headers);
      await send('DELETE', '/api/echo', headers);
      const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('log-once.lab.local'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('POST /api/echo');
      expect(lines[0]).toContain('Origin http://log-once.lab.local:8936');
      expect(lines[0]).toContain('Host 127.0.0.1:8080');
      expect(lines[0]).toContain('proxy_set_header Host');
      expect(lines[0]).not.toContain('secret-query');
    } finally {
      warn.mockRestore();
    }
  });

  it('GET 은 출처와 무관하게 통과, 브라우저가 아닌 도구(Origin, Sec-Fetch-Site 없음)의 POST 도 통과', async () => {
    expect((await send('GET', '/api/echo', { Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' })).status).toBe(200);
    expect((await send('POST', '/api/echo')).status).toBe(200);
  });
});

// V8-AUTH-04: 홉 수는 '바로 앞에서 접속한 쪽은 프록시다' 라는 뜻이라, 앱 포트에 직접 접속한 사람이 X-Forwarded-For 로 주소를 지어낼 수 있다
describe('trustProxy 를 홉 수로 적은 설정의 안내', () => {
  it('시작할 때 위험과 주소로 적는 방법을 알리고, 주소로 적은 설정과 끈 설정에는 아무 말도 하지 않는다', () => {
    const text = trustProxyWarning(1);
    expect(text).toContain('X-Forwarded-For');
    expect(text).toContain('"trustProxy": "loopback"');
    for (const v of [undefined, false, 0, 'loopback', '10.0.0.5', 'loopback, 10.0.0.5']) expect(trustProxyWarning(v)).toBeNull();
  });

  it('따옴표로 감싼 숫자는 주소로 읽혀 아무 프록시도 믿지 않으므로, 그 까닭과 주소로 적는 방법을 알린다', () => {
    const text = trustProxyWarning('1');
    expect(text).toContain('따옴표');
    expect(text).toContain('"trustProxy": "loopback"');
  });
});

describe('trustProxy 값을 Express 에 넣기', () => {
  it('Express 가 읽는 값은 넣고 null, 읽지 못하는 값은 던지지 않고 고치는 방법을 담은 문장', () => {
    for (const v of [1, 0, '1', 'loopback', '127.0.0.1', '192.0.2.0/24', 'loopback, 192.0.2.10']) {
      expect(applyTrustProxy(express(), v), String(v)).toBeNull();
    }
    for (const v of ['proxy.example', '192.0.2.10:443', '']) {
      const text = applyTrustProxy(express(), v);
      expect(text).toContain(JSON.stringify(v));
      expect(text).toContain('"trustProxy": "loopback"');
    }
  });
});

describe('계정이 바뀐 탭의 변경 요청 거부', () => {
  it('X-Binder-User 가 세션 사용자와 다르면 412 session_user_changed, 같으면 통과', async () => {
    const stale = await send('POST', '/api/echo', { 'x-test-user': '2', 'X-Binder-User': '1' });
    expect(stale.status).toBe(412);
    expect(stale.body.error).toBe('session_user_changed');
    expect((await send('PATCH', '/api/echo', { 'x-test-user': '2', 'X-Binder-User': '2' })).status).toBe(200);
  });

  it('헤더 없는 요청, GET, 로그아웃, 로그인 안 된 세션은 대조하지 않는다', async () => {
    expect((await send('POST', '/api/echo', { 'x-test-user': '2' })).status).toBe(200);
    expect((await send('GET', '/api/echo', { 'x-test-user': '2', 'X-Binder-User': '1' })).status).toBe(200);
    expect((await send('POST', '/api/auth/logout', { 'x-test-user': '2', 'X-Binder-User': '1' })).status).toBe(200);
    expect((await send('POST', '/api/echo', { 'X-Binder-User': '1' })).status).toBe(200);
  });
});
