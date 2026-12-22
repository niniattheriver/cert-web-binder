// 관리자 공백, 계정 변경과 이력의 원자성, 열람자 만료일 (AS-04, PRE-27, AS-05, ROLE-02)
// :memory: DB + 실제 Express — users.integration.test.ts 와 같은 세션 shim(x-test-user 헤더의 id 를 로그인 사용자로).
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createAuthRouter } from './auth.js';
import { createUsersRouter } from './users.js';

let db: Database.Database;
let server: Server;
let base: string;

const DAY = 24 * 3600 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const uid = Number(req.headers['x-test-user']);
    const session: Record<string, unknown> = {
      regenerate: (cb: (e?: unknown) => void) => cb(),
      save: (cb: (e?: unknown) => void) => cb(),
      destroy: (cb: (e?: unknown) => void) => cb(),
    };
    if (Number.isInteger(uid) && uid > 0) {
      session.userId = uid;
      const u = db.prepare('SELECT id, username, display_name, role FROM user WHERE id = ?').get(uid) as
        | { id: number; username: string; display_name: string; role: string }
        | undefined;
      if (u) (req as unknown as { user: unknown }).user = { id: u.id, username: u.username, displayName: u.display_name, role: u.role };
    }
    (req as unknown as { session: unknown }).session = session;
    (req as unknown as { sessionID: string }).sessionID = `sid-${uid}`;
    next();
  });
  app.use('/api/admin/users', createUsersRouter(db));
  app.use('/api/auth', createAuthRouter(db));
  await new Promise<void>((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});

// 시험마다 사용자, 세션, 이력을 비우고 새로 만든다(서로 영향 없게)
beforeEach(() => {
  db.exec('DELETE FROM session; DELETE FROM change_log; DELETE FROM user;');
});

function addUser(username: string, role: string, opts: { expiresAt?: string | null; active?: 0 | 1; pw?: string } = {}): number {
  return Number(
    db
      .prepare(`INSERT INTO user (username, pw_hash, display_name, role, expires_at, active) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(username, bcrypt.hashSync(opts.pw ?? 'password-123', 4), username, role, opts.expiresAt ?? null, opts.active ?? 1)
      .lastInsertRowid,
  );
}

async function api(method: string, path: string, body: unknown, user: number): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-test-user': String(user) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function row(id: number): { role: string; active: number; expires_at: string | null; pw_hash: string; display_name: string } {
  return db.prepare('SELECT role, active, expires_at, pw_hash, display_name FROM user WHERE id = ?').get(id) as never;
}

/** 지금 쓸 수 있는 관리자 수(시각 at 기준) */
function usableAdminsAt(at: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM user WHERE role = 'admin' AND active = 1 AND (expires_at IS NULL OR expires_at > ?)`)
      .get(at) as { n: number }
  ).n;
}

function failChangeLog(): () => void {
  db.exec(`CREATE TRIGGER fail_log BEFORE INSERT ON change_log BEGIN SELECT RAISE(ABORT, 'log write failed'); END;`);
  return () => db.exec('DROP TRIGGER fail_log');
}

describe('관리자 공백: 만료일이 있는 임시 관리자', () => {
  it('임시 관리자가 마지막 무기한 관리자를 비활성화하면 409 last_permanent_admin, 만료 뒤에도 관리자가 남는다', async () => {
    const perm = addUser('perm', 'admin');
    const temp = addUser('temp', 'admin', { expiresAt: inDays(1) });
    const r = await api('PATCH', `/api/admin/users/${perm}`, { active: false }, temp);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('last_permanent_admin');
    expect(row(perm).active).toBe(1);
    expect(usableAdminsAt(inDays(2))).toBe(1);
  });

  it('임시 관리자가 마지막 무기한 관리자에게 미래 만료일을 걸거나 강등하면 409', async () => {
    const perm = addUser('perm', 'admin');
    const temp = addUser('temp', 'admin', { expiresAt: inDays(1) });
    const expire = await api('PATCH', `/api/admin/users/${perm}`, { expiresAt: inDays(2) }, temp);
    expect(expire.status).toBe(409);
    expect(expire.body.error).toBe('last_permanent_admin');
    const demote = await api('PATCH', `/api/admin/users/${perm}`, { role: 'editor' }, temp);
    expect(demote.status).toBe(409);
    expect(row(perm)).toMatchObject({ role: 'admin', expires_at: null });
  });

  it('무기한 관리자가 둘이어도 임시 관리자는 무기한 관리자를 바꾸거나 비밀번호를 재설정할 수 없다(403 temporary_admin)', async () => {
    const perm1 = addUser('perm1', 'admin');
    addUser('perm2', 'admin');
    const temp = addUser('temp', 'admin', { expiresAt: inDays(1) });
    const before = row(perm1);
    for (const body of [{ active: false }, { expiresAt: inDays(30) }, { role: 'editor' }, { displayName: '바꿈' }]) {
      const r = await api('PATCH', `/api/admin/users/${perm1}`, body, temp);
      expect(r.status, JSON.stringify(body)).toBe(403);
      expect(r.body.error).toBe('temporary_admin');
    }
    const reset = await api('POST', `/api/admin/users/${perm1}/reset-password`, {}, temp);
    expect(reset.status).toBe(403);
    expect(row(perm1)).toEqual(before);
  });

  it('무기한 관리자가 있으면 임시 관리자는 무기한 관리자를 만들거나 자기 만료일을 풀 수 없다', async () => {
    addUser('perm', 'admin');
    const temp = addUser('temp', 'admin', { expiresAt: inDays(1) });
    const clearSelf = await api('PATCH', `/api/admin/users/${temp}`, { expiresAt: null }, temp);
    expect(clearSelf.status).toBe(403);
    expect(row(temp).expires_at).not.toBeNull();
    const create = await api('POST', '/api/admin/users', { username: 'newperm', displayName: '새관리자', role: 'admin', password: 'password-123' }, temp);
    expect(create.status).toBe(403);
    const ed = addUser('ed', 'editor');
    const promote = await api('PATCH', `/api/admin/users/${ed}`, { role: 'admin' }, temp);
    expect(promote.status).toBe(403);
    expect(row(ed).role).toBe('editor');
  });

  it('임시 관리자도 무기한 관리자가 아닌 계정의 일, 자기 표시명 변경은 그대로 할 수 있다', async () => {
    addUser('perm', 'admin');
    const temp = addUser('temp', 'admin', { expiresAt: inDays(1) });
    const ed = addUser('ed', 'editor');
    expect((await api('PATCH', `/api/admin/users/${temp}`, { displayName: '임시 관리자' }, temp)).status).toBe(200);
    expect((await api('PATCH', `/api/admin/users/${ed}`, { active: false }, temp)).status).toBe(200);
    expect((await api('POST', `/api/admin/users/${ed}/reset-password`, {}, temp)).status).toBe(200);
    const created = await api('POST', '/api/admin/users', { username: 'ed2', displayName: '편집2', role: 'editor', password: 'password-123' }, temp);
    expect(created.status).toBe(201);
  });

  it('무기한 관리자가 이미 0명인 설치본: 무해한 변경은 막지 않고, 임시 관리자가 자기 만료일을 풀어 복구할 수 있다', async () => {
    const t1 = addUser('t1', 'admin', { expiresAt: inDays(1) });
    const t2 = addUser('t2', 'admin', { expiresAt: inDays(3) });
    expect((await api('PATCH', `/api/admin/users/${t2}`, { displayName: '임시2' }, t1)).status).toBe(200);
    expect((await api('PATCH', `/api/admin/users/${t2}`, { expiresAt: inDays(5) }, t1)).status).toBe(200);
    const recover = await api('PATCH', `/api/admin/users/${t1}`, { expiresAt: null }, t1);
    expect(recover.status).toBe(200);
    expect(row(t1).expires_at).toBeNull();
  });

  it('무기한 관리자끼리는 기존 규칙 그대로: 다른 무기한 관리자의 비활성화, 만료일 설정을 허용한다', async () => {
    const perm1 = addUser('perm1', 'admin');
    const perm2 = addUser('perm2', 'admin');
    expect((await api('PATCH', `/api/admin/users/${perm2}`, { expiresAt: inDays(7) }, perm1)).status).toBe(200);
    expect((await api('PATCH', `/api/admin/users/${perm2}`, { active: false }, perm1)).status).toBe(200);
  });
});

describe('계정 변경과 변경 이력은 한 트랜잭션', () => {
  it('이력 기록이 실패하면 역할 변경도 남지 않는다', async () => {
    const admin = addUser('adm', 'admin');
    const ed = addUser('ed', 'editor');
    const restore = failChangeLog();
    try {
      const r = await api('PATCH', `/api/admin/users/${ed}`, { role: 'admin' }, admin);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(row(ed).role).toBe('editor');
    } finally {
      restore();
    }
  });

  it('이력 기록이 실패하면 계정도 만들어지지 않는다', async () => {
    const admin = addUser('adm', 'admin');
    const restore = failChangeLog();
    try {
      const r = await api('POST', '/api/admin/users', { username: 'ghost', displayName: '유령', role: 'editor', password: 'password-123' }, admin);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM user WHERE username = 'ghost'`).get()).toEqual({ n: 0 });
    } finally {
      restore();
    }
  });

  it('이력 기록이 실패하면 비밀번호 재설정도, 세션 무효화도 남지 않는다', async () => {
    const admin = addUser('adm', 'admin');
    const ed = addUser('ed', 'editor');
    db.prepare('INSERT INTO session (sid, sess, expire) VALUES (?, ?, ?)').run('ed-sid', JSON.stringify({ userId: ed }), Date.now() + 60_000);
    const before = row(ed).pw_hash;
    const restore = failChangeLog();
    try {
      const r = await api('POST', `/api/admin/users/${ed}/reset-password`, {}, admin);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(row(ed).pw_hash).toBe(before);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM session WHERE sid = 'ed-sid'`).get()).toEqual({ n: 1 });
    } finally {
      restore();
    }
  });

  it('이력 기록이 실패하면 내 비밀번호 변경도 남지 않는다', async () => {
    const ed = addUser('ed', 'editor', { pw: 'current-pw-1' });
    const before = row(ed).pw_hash;
    const restore = failChangeLog();
    try {
      const r = await api('POST', '/api/auth/change-password', { currentPassword: 'current-pw-1', newPassword: 'next-pw-123' }, ed);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(row(ed).pw_hash).toBe(before);
    } finally {
      restore();
    }
  });
});

describe('열람자 계정의 만료일 (설계서 심사위원 열람 모드: 만료일 필수)', () => {
  it('만료일 없이 열람자를 만들면 400 viewer_expiry_required, 만료일이 있으면 201', async () => {
    const admin = addUser('adm', 'admin');
    const none = await api('POST', '/api/admin/users', { username: 'audit1', displayName: '심사1', role: 'viewer', password: 'password-123' }, admin);
    expect(none.status).toBe(400);
    expect(none.body.error).toBe('viewer_expiry_required');
    const ok = await api('POST', '/api/admin/users', { username: 'audit1', displayName: '심사1', role: 'viewer', password: 'password-123', expiresAt: inDays(7) }, admin);
    expect(ok.status).toBe(201);
    expect(ok.body.user.expiresAt).not.toBeNull();
  });

  it('열람자의 만료일 해제, 만료일 없는 계정을 열람자로 바꾸기는 400, 만료일을 함께 주면 200', async () => {
    const admin = addUser('adm', 'admin');
    const viewer = addUser('v1', 'viewer', { expiresAt: inDays(7) });
    const clear = await api('PATCH', `/api/admin/users/${viewer}`, { expiresAt: null }, admin);
    expect(clear.status).toBe(400);
    expect(clear.body.error).toBe('viewer_expiry_required');
    const ed = addUser('ed', 'editor');
    expect((await api('PATCH', `/api/admin/users/${ed}`, { role: 'viewer' }, admin)).status).toBe(400);
    const both = await api('PATCH', `/api/admin/users/${ed}`, { role: 'viewer', expiresAt: inDays(7) }, admin);
    expect(both.status).toBe(200);
  });

  it('예전에 만든 만료일 없는 열람자도 표시명 변경, 비활성화는 막지 않는다', async () => {
    const admin = addUser('adm', 'admin');
    const legacy = addUser('legacy', 'viewer');
    expect((await api('PATCH', `/api/admin/users/${legacy}`, { displayName: '예전 열람자' }, admin)).status).toBe(200);
    expect((await api('PATCH', `/api/admin/users/${legacy}`, { active: false }, admin)).status).toBe(200);
    // 비활성 열람자를 만료일 없이 다시 살리는 것은 새 무기한 열람자를 만드는 것과 같다
    expect((await api('PATCH', `/api/admin/users/${legacy}`, { active: true }, admin)).status).toBe(400);
  });
});
