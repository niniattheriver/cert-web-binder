// 처음 한 명만 만들 수 있다. 접속 위치 판정과 실제 세션, 설치 번호 검사를 함께 확인한다.
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import express, { type Request } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureBootstrapData, initialAdminPasswordFile } from '../db/bootstrap.js';
import { runMigrations } from '../db/migrate.js';
import { resetAdminPassword, selectAdmin } from '../db/password.js';
import { isSetupLocal, rejectCrossOriginWrites } from '../middleware/api-guards.js';
import { createSessionMiddleware } from '../middleware/session.js';
import { clearLoginFailures, createAuthRouter, createMeHandler } from './auth.js';

describe('설치 번호 없이 설정할 수 있는 서버 PC', () => {
  it.each([
    ['127.0.0.1', '127.0.0.1', 'localhost:8301', 'http://localhost:8301', true],
    ['127.0.0.2', '127.0.0.1', '127.0.0.2', undefined, true],
    ['::1', '::1', '[::1]:8301', 'https://[::1]', true],
    ['::ffff:127.0.0.1', '::ffff:127.0.0.1', os.hostname().toUpperCase(), undefined, true],
    ['192.0.2.1', '::ffff:192.0.2.1', '192.0.2.1:8301', 'http://192.0.2.1:8301', true],
    ['::ffff:192.0.2.1', '192.0.2.1', '[::ffff:192.0.2.1]', undefined, true],
    ['192.0.2.2', '192.0.2.1', 'localhost', undefined, false],
    ['::ffff:192.0.2.2', '192.0.2.1', '192.0.2.1', undefined, false],
    [undefined, undefined, 'localhost', undefined, false],
    ['::1', '::1', undefined, undefined, false],
    ['::1', '::1', '127.0.0.1.example.org', undefined, false],
    ['::1', '::1', '[127.0.0.1]', undefined, false],
    ['::1', '::1', 'localhost', 'http://[127.0.0.1]', false],
    ['::1', '::1', 'localhost', 'https://other.example.org', false],
    ['::1', '::1', 'localhost', 'null', false],
    ['::1', '::1', 'localhost', '', false],
    ['::1', '::1', 'other.example.org@localhost', undefined, false],
  ] as const)('소켓 %s → %s, Host %s, Origin %s', (remoteAddress, localAddress, host, origin, allowed) => {
    expect(isSetupLocal({
      ip: '127.0.0.1', socket: { remoteAddress, localAddress }, headers: { host, origin },
    } as Request)).toBe(allowed);
  });

  it.each(['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via'])(
    '%s 머리글은 비어 있어도 번호가 필요하다', (name) => {
      expect(isSetupLocal({
        socket: { remoteAddress: '::1', localAddress: '::1' }, headers: { host: 'localhost', [name]: '' },
      } as Request)).toBe(false);
    },
  );
});

describe('첫 관리자 설정', () => {
  let db: Database.Database;
  let server: Server;
  let base: string;
  let dir: string;
  let file: string;
  const password = crypto.randomUUID();
  const proxy = { 'X-Forwarded-For': '192.0.2.2' };
  const operations: string[] = [];
  const messages: string[] = [];

  beforeEach(async () => {
    vi.stubEnv('ADMIN_INITIAL_PASSWORD', undefined);
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => { messages.push(args.join(' ')); });
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-setup-'));
    file = path.join(dir, 'setup-code.txt');
    db = new Database(':memory:', { verbose: (sql) => {
      // 값은 기록하지 않고 쓰기 잠금을 잡는 순서만 확인한다.
      if (typeof sql !== 'string') return;
      if (/^BEGIN IMMEDIATE/i.test(sql)) operations.push('잠금');
      if (/^SELECT .* FROM user\b/i.test(sql)) operations.push('확인');
      if (/^INSERT INTO user\b/i.test(sql)) operations.push('생성');
      if (/^COMMIT/i.test(sql)) operations.push('완료');
    } });
    runMigrations(db);
    // 서비스처럼 실행 창 없이 시작한다. 시험을 터미널에서 돌려도 번호가 출력되면 안 된다.
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    try {
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
      ensureBootstrapData(db, dir);
    } finally {
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
    }
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(rejectCrossOriginWrites());
    app.use(express.json());
    app.use(createSessionMiddleware(db, dir));
    const initialPwFile = initialAdminPasswordFile(dir);
    app.use('/api/auth', createAuthRouter(db, { initialPwFile, setupCodeFile: file }));
    app.get('/api/me', createMeHandler(db, initialPwFile));
    await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    operations.length = 0;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    clearLoginFailures('', '127.0.0.1');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    messages.length = 0;
  });

  function setup(body: object, headers: Record<string, string> = {}) {
    return fetch(base + '/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
  }

  it('서버 PC와 다른 PC의 안내가 다르고, 화면 요청 표시가 있어도 다른 출처에는 번호가 필요하다', async () => {
    const local = await (await fetch(base + '/api/me')).json();
    expect(local).toMatchObject({ settings: { needsSetup: true, setupLocal: true, hasInitialAdminPassword: false } });
    const remote = await (await fetch(base + '/api/me', { headers: proxy })).json();
    expect(remote).toMatchObject({ settings: { needsSetup: true, setupLocal: false } });
    for (const headers of [proxy, { 'X-Binder-Request': '1', Origin: 'http://other.example.org' }]) {
      const res = await setup({ password }, headers);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'setup_code_required', details: expect.stringContaining('설치 번호') });
    }
  });

  it('비밀번호는 8자부터 200자까지 받는다', async () => {
    for (const length of [7, 201, 200]) {
      expect((await setup({ password: password.padEnd(201).slice(0, length) })).status).toBe(length === 200 ? 200 : 400);
    }
  });

  it('동시 요청 중 하나만 성공하고 같은 쓰기 잠금 안에서 계정을 확인하고 만든다', async () => {
    const pair = await Promise.all([setup({ password: password.slice(0, 8) }), setup({ password })]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(operations.slice(0, 4)).toEqual(['잠금', '확인', '생성', '완료']);
    expect(await pair.find((r) => r.status === 409)!.json()).toMatchObject({ error: 'already_setup' });
    const ok = pair.find((r) => r.status === 200)!;
    const user = { id: 1, username: 'admin', displayName: '관리자', role: 'admin' };
    expect(await ok.json()).toEqual({ user });
    const cookie = ok.headers.get('set-cookie')!.split(';')[0]!;
    const me = await (await fetch(base + '/api/me', { headers: { cookie } })).json();
    expect(me).toMatchObject({ user, settings: { needsSetup: false } });
    expect(me).not.toHaveProperty('settings.setupLocal');
    expect(fs.existsSync(file)).toBe(false);
    expect((await setup({}, proxy)).status).toBe(409);
    expect(db.prepare('SELECT username FROM user').all()).toEqual([{ username: 'admin' }]);
  });

  it('설치 번호는 파일에서 매번 읽고 소문자, 공백, 하이픈 생략을 받는다. 이력과 로그에는 값이 없다', async () => {
    fs.writeFileSync(initialAdminPasswordFile(dir), '이전 버전에서 계정을 만들기 전에 중단됨');
    const code = fs.readFileSync(file, 'utf8').trim();
    fs.unlinkSync(file);
    expect((await setup({ password, code }, proxy)).status).toBe(403);
    fs.writeFileSync(file, code);
    const typed = ' ' + code.toLowerCase().replace('-', ' ') + ' ';
    const res = await setup({ password, code: typed }, proxy);
    expect(res.status).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(initialAdminPasswordFile(dir))).toBe(false);
    const row = db.prepare('SELECT pw_hash FROM user').get() as { pw_hash: string };
    expect(bcrypt.compareSync(password, row.pw_hash)).toBe(true);
    const changes = db.prepare("SELECT * FROM change_log WHERE entity='user'").all();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ actor_kind: 'system', action: 'create' });
    const output = JSON.stringify([changes, await res.json(), ...messages]);
    expect(output.includes('setup-code.txt')).toBe(true);
    expect([password, code, typed, row.pw_hash].some((s) => output.includes(s))).toBe(false);
  });

  it.each(['login', 'change-password'])('서버 PC에서 복구하는 사이 이전 비밀번호로 보낸 %s 요청은 거절한다', async (route) => {
    const first = await setup({ password });
    const cookie = first.headers.get('set-cookie')!.split(';')[0]!;
    const recovered = crypto.randomUUID();
    // 비밀번호를 확인하고 세션이나 새 비밀번호를 저장하기 전에 다른 프로세스의 복구가 끝난 경우.
    const compare = bcrypt.compareSync;
    vi.spyOn(bcrypt, 'compareSync').mockImplementationOnce((value, hash) => {
      const ok = compare(value, hash);
      resetAdminPassword(db, selectAdmin(db, 'admin'), recovered);
      return ok;
    });
    const body = route === 'login' ? { username: 'admin', password } : { currentPassword: password, newPassword: crypto.randomUUID() };
    const res = await fetch(base + '/api/auth/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body),
    });
    expect(res.status).toBe(401);
    expect(db.prepare('SELECT 1 FROM session').get()).toBeUndefined();
    const hash = db.prepare('SELECT pw_hash FROM user').pluck().get() as string;
    expect(compare(recovered, hash)).toBe(true);
  }, 20_000);

  it('번호를 다섯 번 틀리면 전달 주소를 바꾸어도 잠긴다. 서버 PC의 직접 설정과 로그인은 가능하다', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await setup({ password, code: '0'.repeat(8) }, proxy);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'setup_code_invalid', details: expect.stringContaining('설치 번호') });
    }
    const code = fs.readFileSync(file, 'utf8').trim();
    const locked = await setup({ password, code }, { 'X-Forwarded-For': '192.0.2.3' });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await setup({ password })).status).toBe(200);
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }),
    });
    expect(login.status).toBe(200);
  });
});
