// 서버가 DB를 열어 둔 채로 다른 폴더에서 실제 복구 명령을 실행한다.
import bcrypt from 'bcryptjs';
import type Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initialAdminPasswordFile } from './db/bootstrap.js';
import { openDatabase } from './db/migrate.js';
import { setupCodeFile } from './setup-code.js';

describe('서버 PC에서 관리자 비밀번호 다시 만들기', { timeout: 30_000 }, () => {
  const src = path.dirname(fileURLToPath(import.meta.url));
  const oldHash = bcrypt.hashSync(randomUUID(), 10);
  const password = ` 한글 ${randomUUID()} `;
  let root: string;
  let dataDir: string;
  let db: Database.Database;

  beforeAll(() => {
    // 실제 설치 폴더처럼 명령 파일 두 단계 위에 설정을 둔다. 작업 폴더는 따로 둔다.
    root = fs.mkdtempSync(path.resolve(src, '..', '..', 'wb-reset-'));
    fs.cpSync(src, path.join(root, 'server', 'src'), { recursive: true, filter: (p) => !p.endsWith('.test.ts') });
    fs.mkdirSync(path.join(root, 'work'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(root, '시험 자료-'));
    fs.writeFileSync(path.join(root, 'config.json'), '\uFEFF' + JSON.stringify({ dataDir: path.basename(dataDir) }));
    db = openDatabase(path.join(dataDir, 'app.db'));
  });
  afterEach(() => db.close());

  function addAdmins() {
    db.prepare(`INSERT INTO user (username, display_name, role, pw_hash)
                VALUES ('admin', '관리자', 'admin', ?), ('second', '다른 관리자', 'admin', ?)`).run(oldHash, oldHash);
    fs.writeFileSync(initialAdminPasswordFile(dataDir), '예전 안내');
  }

  function run(input: string, ...args: string[]) {
    const script = path.join(root, 'server', 'src', 'reset-admin-password.ts');
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, ...args, '--password-stdin'], {
      cwd: path.join(root, 'work'), input, encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    expect(r.error).toBeUndefined();
    const output = r.stdout + r.stderr;
    expect(output.includes(password.trim()) || output.includes(oldHash)).toBe(false);
    return { status: r.status, output };
  }

  function hash(username: string): string {
    return db.prepare('SELECT pw_hash FROM user WHERE username = ?').pluck().get(username) as string;
  }

  it('지정한 계정만 바꾸고 줄 끝 문자 외의 공백은 비밀번호에 남긴다', () => {
    addAdmins();
    const r = run(password + '\r\n', '--user', 'second');
    expect(r.status).toBe(0);
    expect(bcrypt.compareSync(password, hash('second'))).toBe(true);
    expect(r.output.includes(hash('second'))).toBe(false);
    expect(hash('admin') === oldHash).toBe(true);
    expect(fs.existsSync(initialAdminPasswordFile(dataDir))).toBe(true);
  });

  it('아이디를 생략하면 admin을 바꾸고 예전 초기 비밀번호 파일을 지운다', () => {
    addAdmins();
    expect(run(password).status).toBe(0);
    expect(bcrypt.compareSync(password, hash('admin'))).toBe(true);
    expect(fs.existsSync(initialAdminPasswordFile(dataDir))).toBe(false);
  });

  it('아직 계정이 없으면 admin을 만들고 설치 번호를 지운다', () => {
    fs.writeFileSync(setupCodeFile(dataDir), 'ABCD-2345\n');
    const r = run(password + '\n');
    expect(r.status).toBe(0);
    expect(r.output.includes('ABCD-2345')).toBe(false);
    expect(bcrypt.compareSync(password, hash('admin'))).toBe(true);
    expect(fs.existsSync(setupCodeFile(dataDir))).toBe(false);
  });

  it('설정한 자료 폴더에 DB가 없으면 새로 만들지 않고 알린다', () => {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ dataDir: './work' }));
    const r = run(password + '\n');
    expect(r.status).toBe(1);
    expect(r.output).toMatch(/자료|데이터|app\.db/);
    expect(fs.existsSync(path.join(root, 'work', 'app.db'))).toBe(false);
  });

  it('여러 줄을 보내면 입력을 노출하지 않고 거절한다', () => {
    addAdmins();
    const r = run(password + '\n' + password + '\n');
    expect(r.status).toBe(1);
    expect(r.output).toContain('비밀번호');
    expect(hash('admin') === oldHash).toBe(true);
  });

  it('다른 연결에서 쓰기 잠금을 놓지 않으면 실패를 알리고 기존 계정을 유지한다', () => {
    addAdmins();
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = run(password + '\n');
      expect(r.status).toBe(1);
      expect(r.output).toMatch(/잠시|다시|사용 중|잠겨/);
      expect(hash('admin') === oldHash).toBe(true);
      expect(fs.existsSync(initialAdminPasswordFile(dataDir))).toBe(true);
    } finally {
      db.exec('ROLLBACK');
    }
  });
});
