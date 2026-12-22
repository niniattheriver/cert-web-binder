// 세션 쿠키 이름(V8-AUTH-05). 브라우저의 쿠키는 포트를 가리지 않는다: 한 서버 PC 에 두 벌(실사용과 교육용)을 다른 포트로 띄우면
// 이름이 같은 세션 쿠키를 서로 덮어써, 한쪽에 로그인하면 다른 쪽이 로그아웃됐다.
import bcrypt from 'bcryptjs';
import Database from 'better-sqlite3';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { runMigrations } from '../db/migrate.js';
import { createAuthRouter } from '../routes/auth.js';
import { createSessionMiddleware, sessionCookieName } from './session.js';

let db: Database.Database;
let dir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e', ?, '편집자', 'editor', 1)`).run(
    bcrypt.hashSync('fake-pass-1', 4),
  );
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-session-cookie-'));
  const app = express();
  app.use(express.json());
  app.use(createSessionMiddleware(db, dir));
  app.use('/api/auth', createAuthRouter(db));
  await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (url: string, body: unknown, cookie = ''): Promise<Response> =>
  fetch(`${base}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });

describe('세션 쿠키 이름', () => {
  it('설치본마다 다른 포트가 이름에 들어간다', () => {
    expect(sessionCookieName(8080)).toBe('webbinder.sid.8080');
    expect(sessionCookieName(8081)).not.toBe(sessionCookieName(8080));
  });

  it('로그인이 준 쿠키를 로그아웃이 같은 이름으로 지운다', async () => {
    const name = sessionCookieName(config.port);
    const login = await post('/api/auth/login', { username: 'e', password: 'fake-pass-1' });
    expect(login.status).toBe(200);
    const given = login.headers.getSetCookie();
    expect(given).toHaveLength(1);
    expect(given[0]).toMatch(new RegExp(`^${name.replace(/\./g, '\\.')}=s%3A`));
    const out = await post('/api/auth/logout', {}, given[0]!.split(';')[0]);
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie()).toEqual([expect.stringMatching(new RegExp(`^${name.replace(/\./g, '\\.')}=;.*Expires=Thu, 01 Jan 1970`))]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM session').get() as { n: number }).n).toBe(0);
  });
});
