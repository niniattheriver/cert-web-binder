// 서버를 두 번 켜도 같은 설치 번호로 시작하고, 계정이 생긴 뒤에는 설치 번호가 남지 않아야 한다.
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureBootstrapData, initialAdminPasswordFile } from './bootstrap.js';
import { openDatabase } from './migrate.js';

describe('ensureBootstrapData: 두 프로세스 동시 첫 실행', () => {
  let dir: string;
  let file: string;
  let db: Database.Database;
  beforeEach(() => {
    vi.stubEnv('ADMIN_INITIAL_PASSWORD', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-boot-'));
    file = path.join(dir, 'setup-code.txt');
    db = openDatabase(path.join(dir, 'app.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('두 번째 실행이 끼어들어도 설치 번호는 하나이고 사용자와 초기 비밀번호 파일은 없다', () => {
    const second = new Database(db.name, { timeout: 100 });
    const write = fs.writeFileSync;
    let locked = false;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((name, data, options) => {
      write(name, data, options);
      try {
        ensureBootstrapData(second, dir);
      } catch (e) {
        locked = (e as NodeJS.ErrnoException).code === 'SQLITE_BUSY';
      }
    });
    try {
      ensureBootstrapData(db, dir);
      expect(locked).toBe(true);
      const code = fs.readFileSync(file, 'utf8').trim();
      expect(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code)).toBe(true);
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      ensureBootstrapData(second, dir);
      expect(fs.readFileSync(file, 'utf8').trim() === code).toBe(true);
      expect(fs.existsSync(initialAdminPasswordFile(dir))).toBe(false);
      expect(db.prepare('SELECT 1 FROM user').get()).toBeUndefined();
      expect(db.prepare('SELECT year FROM cycle').all()).toEqual([{ year: new Date().getFullYear() }]);
      expect(db.prepare("SELECT value FROM app_setting WHERE key='systemName'").get()).toBeDefined();
    } finally {
      second.close();
    }
  });

  it('환경변수로 만들면 설치 번호가 없어지고 기존 관리자의 비밀번호와 예전 안내 파일은 그대로 둔다', () => {
    const password = crypto.randomUUID();
    vi.stubEnv('ADMIN_INITIAL_PASSWORD', password);
    fs.writeFileSync(file, '');
    ensureBootstrapData(db, dir);
    expect(fs.existsSync(file)).toBe(false);
    const oldFile = initialAdminPasswordFile(dir);
    expect(fs.existsSync(oldFile)).toBe(false);
    fs.writeFileSync(oldFile, '예전 안내');
    fs.writeFileSync(file, '');
    vi.stubEnv('ADMIN_INITIAL_PASSWORD', undefined);
    ensureBootstrapData(db, dir);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(oldFile, 'utf8')).toBe('예전 안내');
    const rows = db.prepare("SELECT pw_hash FROM user WHERE username='admin'").all() as { pw_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(bcrypt.compareSync(password, rows[0]!.pw_hash)).toBe(true);
  });
});
