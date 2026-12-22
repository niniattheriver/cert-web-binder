// 로그인 실패 응답 시간으로 계정 존재, 활성 여부를 알 수 없어야 한다 (AS-10).
// 없는 아이디, 비활성, 만료 계정도 bcrypt 비교를 한 번 한다. 대신 아이디를 바꿔 가며 넣으면 비교 비용이 쌓이므로
// 아이디와 무관한 IP 단위 실패 상한(1분 안 30회)을 둔다. 상한을 넘은 주소는 막지 않고 천천히 받는다: 프록시, 공유기, 원격
// 데스크톱 서버처럼 여러 직원이 주소 하나로 보이는 곳에서 남의 실패 때문에 맞는 비밀번호까지 막히지 않게(V8-AUTH-02).
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createAuthRouter, recordIpLoginFailure, recordLoginFailure, takeIpLoginTurn } from './auth.js';

let db: Database.Database;
let server: Server;
let base: string;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const hash = bcrypt.hashSync('correct-pw-123', 10);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('realuser', ?, '실계정', 'editor', 1)`).run(hash);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('gone', ?, '퇴직', 'editor', 0)`).run(hash);
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active, expires_at) VALUES ('expired', ?, '만료', 'viewer', 1, ?)`,
  ).run(hash, new Date(Date.now() - 60_000).toISOString());
  const app = express();
  app.set('trust proxy', true); // 시험마다 다른 주소(X-Forwarded-For)로 세게 한다
  app.use(express.json());
  app.use((req, _res, next) => {
    const noop = (cb: (e?: unknown) => void) => cb();
    (req as unknown as { session: unknown }).session = { regenerate: noop, save: noop, destroy: noop };
    next();
  });
  app.use('/api/auth', createAuthRouter(db));
  await new Promise<void>((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});

async function login(
  username: string,
  password = 'wrong-password',
  ip = '10.0.0.1',
): Promise<{ status: number; retryAfter: string | null; details: unknown; ms: number }> {
  const t0 = performance.now();
  const r = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: JSON.stringify({ username, password }),
  });
  const body = (await r.json()) as { details?: unknown };
  return { status: r.status, retryAfter: r.headers.get('retry-after'), details: body.details, ms: performance.now() - t0 };
}

// bcrypt 비교를 여러 번 한다: 바쁜 CI 러너에서 기본 제한 5초를 넘긴 적이 있다
describe('로그인 실패 응답 시간', { timeout: 120_000 }, () => {
  it('있는 아이디, 없는 아이디, 비활성, 만료 계정 모두 bcrypt 비교를 한 번 한다', async () => {
    const spy = vi.spyOn(bcrypt, 'compareSync');
    const calls: number[] = [];
    const statuses: number[] = [];
    for (const u of ['realuser', 'no-such-user', 'gone', 'expired']) {
      const before = spy.mock.calls.length;
      statuses.push((await login(u)).status);
      calls.push(spy.mock.calls.length - before);
    }
    spy.mockRestore();
    expect(statuses).toEqual([401, 401, 401, 401]);
    expect(calls).toEqual([1, 1, 1, 1]);
  });

  it('비활성, 만료 계정은 비밀번호가 맞아도 401 이다(비교를 해도 결과는 그대로)', async () => {
    expect((await login('gone', 'correct-pw-123')).status).toBe(401);
    expect((await login('expired', 'correct-pw-123')).status).toBe(401);
  });
});

// 30번 비교에 더해 차례를 기다리는 2초가 든다: Windows 러너에서는 기본 제한 5초를 넘긴다
describe('IP 단위 로그인 실패 상한', { timeout: 120_000 }, () => {
  /** 상한에 닿게 한다: 여러 사람이 한 주소에서 저마다 틀린 것처럼 아이디를 바꿔 가며 30번 */
  function reachLimit(ip: string, now?: number): void {
    for (let i = 0; i < 30; i++) recordIpLoginFailure(ip, now);
  }

  // 예전 시험은 상한에 닿은 IP 에서 맞는 비밀번호도 1분 동안 429 인 것을 기대했다: 그것이 V8-AUTH-02 의 결함이라 바꿨다
  it('아이디를 바꿔 가며 30번 틀린 주소에서도 맞는 비밀번호는 차례가 되면 로그인된다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ip = '10.0.0.2';
      for (let i = 0; i < 30; i++) expect((await login(`random-${i}`, 'wrong-password', ip)).status).toBe(401);
      const first = await login('realuser', 'correct-pw-123', ip);
      expect(first.status).toBe(200);
      const second = await login('realuser', 'correct-pw-123', ip); // 바로 뒤의 시도는 약 2초 기다린다
      expect(second.status).toBe(200);
      expect(second.ms).toBeGreaterThan(1000);
      // 다른 주소는 기다리지 않는다
      expect((await login('realuser', 'correct-pw-123', '10.0.0.3')).ms).toBeLessThan(1000);
      // 관리자가 원인을 찾도록 서버 창에 주소를 한 줄만 남긴다
      const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('[로그인 제한]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(ip);
    } finally {
      warn.mockRestore();
    }
  });

  it('기다리는 줄이 길면 429: 비밀번호가 아니라 이 주소의 실패가 많아서라고 알리고, 비교도 실패 기록도 하지 않는다', async () => {
    const ip = '10.0.0.4';
    reachLimit(ip);
    while (takeIpLoginTurn(ip) !== null); // 줄을 채운다
    const spy = vi.spyOn(bcrypt, 'compareSync');
    const r = await login('realuser', 'correct-pw-123', ip);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(r.status).toBe(429);
    expect(Number(r.retryAfter)).toBeGreaterThan(0);
    expect(Number(r.retryAfter)).toBeLessThanOrEqual(15);
    expect(String(r.details)).toContain('같은 네트워크 주소에서 로그인 실패가 많아');
    expect(String(r.details)).toContain(`${r.retryAfter}초`);
  });

  it('차례를 기다리는 동안 그 아이디가 잠기면 비교하지 않고 429', async () => {
    const ip = '10.0.0.5';
    reachLimit(ip);
    takeIpLoginTurn(ip);
    const spy = vi.spyOn(bcrypt, 'compareSync');
    const pending = login('realuser', 'correct-pw-123', ip);
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < 5; i++) recordLoginFailure('realuser', ip);
    expect((await pending).status).toBe(429);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('상한을 넘은 주소의 확인은 1분에 30번을 넘지 않는다(그 전에는 기다리지 않는다)', () => {
    const ip = '10.9.9.8';
    const t0 = 5_000_000;
    for (let i = 0; i < 29; i++) recordIpLoginFailure(ip, t0);
    expect(takeIpLoginTurn(ip, t0)).toBe(0);
    expect(takeIpLoginTurn(ip, t0)).toBe(0);
    recordIpLoginFailure(ip, t0);
    // 0.1초마다 1분 동안 보내고, 받아 준 시도가 모두 실패한다
    const checked: number[] = [];
    for (let t = t0; t < t0 + 60_000; t += 100) {
      const wait = takeIpLoginTurn(ip, t);
      if (wait === null) continue;
      expect(wait).toBeLessThanOrEqual(10_000);
      checked.push(t + wait);
      recordIpLoginFailure(ip, t + wait);
    }
    expect(checked.filter((t) => t < t0 + 60_000).length).toBeLessThanOrEqual(30);
    expect(checked.length).toBeGreaterThanOrEqual(30);
    for (let i = 1; i < checked.length; i++) expect(checked[i]! - checked[i - 1]!).toBeGreaterThanOrEqual(2000);
  });

  it('1분 창이 지나면 실패 수를 새로 세고, 천천히 받기는 마지막 실패에서 1분이 지나야 끝난다', () => {
    const ip = '10.9.9.9';
    const t0 = 5_000_000;
    const slow = (t: number): boolean => {
      takeIpLoginTurn(ip, t);
      return takeIpLoginTurn(ip, t) !== 0;
    };
    for (let i = 0; i < 29; i++) recordIpLoginFailure(ip, t0);
    expect(slow(t0)).toBe(false);
    // 창이 지난 뒤의 실패는 1회째
    recordIpLoginFailure(ip, t0 + 61_000);
    expect(slow(t0 + 61_000)).toBe(false);
    for (let i = 0; i < 29; i++) recordIpLoginFailure(ip, t0 + 62_000);
    expect(slow(t0 + 62_000)).toBe(true);
    recordIpLoginFailure(ip, t0 + 62_000 + 50_000); // 천천히 받는 동안에도 계속 틀림
    expect(slow(t0 + 62_000 + 61_000)).toBe(true);
    expect(slow(t0 + 62_000 + 50_000 + 60_000)).toBe(false);
    // 끝나면 처음부터 다시 센다
    recordIpLoginFailure(ip, t0 + 62_000 + 50_000 + 60_000);
    expect(slow(t0 + 62_000 + 50_000 + 60_000)).toBe(false);
  });
});
