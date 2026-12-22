// 서버 PC에서 다시 만든 비밀번호는 선택한 관리자 한 명에게만 적용한다.
import type Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './migrate.js';
import { listAdmins, resetAdminPassword, selectAdmin } from './password.js';

describe('관리자 비밀번호 다시 만들기', () => {
  let db: Database.Database;
  const oldPassword = randomUUID();
  const oldHash = bcrypt.hashSync(oldPassword, 10);
  const password = randomUUID();
  const past = '2000-01-01T00:00:00.000Z';
  const future = '2999-01-01T00:00:00.000Z';

  beforeEach(() => {
    db = openDatabase(':memory:');
  });
  afterEach(() => db.close());

  function account(username: string, role = 'admin', active = 1, expiresAt: string | null = null) {
    const info = db.prepare(
      'INSERT INTO user (username, display_name, pw_hash, role, active, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(username, '담당자', oldHash, role, active, expiresAt);
    const id = Number(info.lastInsertRowid);
    for (const sid of ['a', 'b']) {
      db.prepare('INSERT INTO session (sid, sess, expire) VALUES (?, ?, ?)').run(
        username + sid, JSON.stringify({ userId: id }), Date.now() + 60_000,
      );
    }
    return id;
  }

  function getUser(username = 'admin') {
    return db.prepare('SELECT * FROM user WHERE username = ?').get(username) as { pw_hash: string };
  }

  it('관리자만 표시하고 비활성, 만료된 계정을 되살리며 그 계정의 세션만 모두 끝낸다', () => {
    account('editor', 'editor');
    const id = account('second', 'admin', 0, past);
    account('admin', 'admin', 1, future);
    expect(listAdmins(db)).toEqual([
      { id: 3, username: 'admin', displayName: '담당자', active: true, expired: false },
      { id, username: 'second', displayName: '담당자', active: false, expired: true },
    ]);
    resetAdminPassword(db, selectAdmin(db, 'second'), password);
    const row = getUser('second');
    expect(row).toMatchObject({ id, active: 1, expires_at: null, display_name: '담당자', role: 'admin' });
    expect(bcrypt.getRounds(row.pw_hash)).toBe(10);
    expect(bcrypt.compareSync(password, row.pw_hash)).toBe(true);
    expect(bcrypt.compareSync(oldPassword, row.pw_hash)).toBe(false);
    expect(getUser().pw_hash).toBe(oldHash);
    expect(db.prepare('SELECT sid FROM session ORDER BY sid').pluck().all()).toEqual([
      'admina', 'adminb', 'editora', 'editorb',
    ]);
    const logs = db.prepare('SELECT * FROM change_log').all();
    expect(logs).toMatchObject([{
      actor_id: null, actor_kind: 'system', entity: 'user', entity_id: id, action: 'reset_password',
      after_json: expect.stringContaining('서버 PC'),
    }]);
    for (const secret of [password, oldPassword, oldHash, row.pw_hash]) {
      expect(JSON.stringify(logs).includes(secret)).toBe(false);
    }
  });

  it('아직 지나지 않은 만료일은 비활성 계정을 다시 켜도 남긴다', () => {
    account('admin', 'admin', 0, future);
    resetAdminPassword(db, selectAdmin(db, 'admin'), '가'.repeat(200));
    expect(getUser()).toMatchObject({ active: 1, expires_at: future });
  });

  it('다른 사용자가 있어도 관리자가 없으면 admin을 새로 만든다', () => {
    account('staff', 'editor');
    resetAdminPassword(db, selectAdmin(db, 'admin'), '가'.repeat(8));
    expect(getUser()).toMatchObject({ role: 'admin', display_name: '관리자', active: 1, expires_at: null });
    expect(bcrypt.compareSync('가'.repeat(8), getUser().pw_hash)).toBe(true);
    expect(getUser('staff').pw_hash).toBe(oldHash);
    expect(db.prepare("SELECT after_json FROM change_log WHERE actor_kind = 'system' AND entity_id = 2")
      .pluck().all().join('')).toContain('서버 PC');
  });

  it('admin이 일반 계정이면 관리자 권한을 주거나 덮어쓰지 않는다', () => {
    account('admin', 'editor');
    expect(() => selectAdmin(db, 'admin')).toThrow(/admin.*관리자/);
    expect(getUser()).toMatchObject({ role: 'editor', pw_hash: oldHash });
    expect(db.prepare('SELECT 1 FROM change_log').get()).toBeUndefined();
  });

  it('아이디를 잘못 적었거나 다른 관리자가 있으면 새 계정을 만들지 않는다', () => {
    expect(() => selectAdmin(db, 'other')).toThrow(/admin/);
    account('other', 'admin', 0, past);
    account('staff', 'editor');
    for (const name of ['admin', 'staff', '']) {
      expect(() => selectAdmin(db, name)).toThrow(/관리자/);
    }
    expect(getUser()).toBeUndefined();
  });

  it('입력하는 사이 첫 관리자가 생기거나 선택한 사람이 관리자가 아니게 되면 멈춘다', () => {
    const empty = selectAdmin(db, 'admin');
    account('admin');
    expect(() => resetAdminPassword(db, empty, password)).toThrow();
    const target = selectAdmin(db, 'admin');
    db.exec("UPDATE user SET role = 'editor'");
    expect(() => resetAdminPassword(db, target, password)).toThrow();
    expect(getUser().pw_hash).toBe(oldHash);
  });

  it.each([0, 7, 201])('비밀번호가 %i자이면 바꾸지 않는다', (length) => {
    account('admin');
    expect(() => resetAdminPassword(db, selectAdmin(db, 'admin'), 'a'.repeat(length))).toThrow(/8.*200/);
    expect(getUser().pw_hash).toBe(oldHash);
    expect(db.prepare('SELECT 1 FROM change_log').get()).toBeUndefined();
  });

  it('이력을 기록하지 못하면 비밀번호, 사용 여부, 만료일과 세션을 모두 그대로 둔다', () => {
    account('admin', 'admin', 0, past);
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON change_log BEGIN SELECT RAISE(ABORT, '중단'); END");
    expect(() => resetAdminPassword(db, selectAdmin(db, 'admin'), password)).toThrow('중단');
    expect(getUser()).toMatchObject({ pw_hash: oldHash, active: 0, expires_at: past });
    expect(db.prepare('SELECT count(*) FROM session').pluck().get()).toBe(2);
  });
});
