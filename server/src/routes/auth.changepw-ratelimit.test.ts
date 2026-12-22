// 비밀번호 변경의 '현재 비밀번호' 확인에도 시도 제한이 있어야 한다 (AS-11).
// 공용 PC 에 남은 로그인 화면을 얻은 사람이 현재 비밀번호를 제한 없이 맞혀 보고, 맞히면 비밀번호를 바꿔
// 원래 사용자의 다른 세션을 모두 끊고 계정을 가져가는 경로를 막는다. 로그인과 같이 5회 실패하면 60초 잠근다.
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createAuthRouter } from './auth.js';

let db: Database.Database;
let server: Server;
let base: string;
let victim = 0;
let other = 0;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const add = (u: string) =>
    Number(
      db
        .prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES (?, ?, ?, 'editor', 1)`)
        .run(u, bcrypt.hashSync('correct-pw-123', 4), u).lastInsertRowid,
    );
  victim = add('victim');
  other = add('other');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const noop = (cb: (e?: unknown) => void) => cb();
    const uid = Number(req.headers['x-test-user']);
    (req as unknown as { session: unknown }).session = { userId: uid, regenerate: noop, save: noop, destroy: noop };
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

async function changePw(user: number, currentPassword: string, newPassword = 'attacker-pw-999') {
  const r = await fetch(`${base}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': String(user) },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const body = (await r.json().catch(() => null)) as { error?: string; details?: string } | null;
  return { status: r.status, body, retryAfter: r.headers.get('retry-after') };
}

// bcrypt 비교와 새 해시를 여러 번 한다: 바쁜 CI 러너에서 기본 제한 5초를 넘긴 적이 있다
describe('비밀번호 변경의 현재 비밀번호 확인', { timeout: 30_000 }, () => {
  it('맞히면 실패 수를 지운다: 틀림 3회, 맞음 1회 뒤 다시 틀림 4회까지는 400', async () => {
    for (let i = 0; i < 3; i++) expect((await changePw(other, `guess-${i}`)).status).toBe(400);
    expect((await changePw(other, 'correct-pw-123', 'other-new-pw-1')).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await changePw(other, `guess-again-${i}`)).status).toBe(400);
  });

  it('연속 5회 틀리면 잠겨 429 + Retry-After, 잠긴 동안에는 맞는 비밀번호로도 바꿀 수 없다', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await changePw(victim, `guess-${i}`)).status);
    expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(statuses.slice(5)).toEqual([429, 429, 429]);
    const correct = await changePw(victim, 'correct-pw-123');
    expect(correct.status).toBe(429);
    expect(Number(correct.retryAfter)).toBeGreaterThan(0);
    expect(correct.body?.details).toMatch(/초 후/);
    const row = db.prepare('SELECT pw_hash FROM user WHERE id = ?').get(victim) as { pw_hash: string };
    expect(bcrypt.compareSync('correct-pw-123', row.pw_hash)).toBe(true);
  });
});
