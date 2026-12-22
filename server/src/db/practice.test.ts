// 같은 연결을 다시 쓰는 경우와 DB를 닫고 다시 여는 경우를 모두 확인한다.
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureBootstrapData } from './bootstrap.js';
import { getActiveCycle, isCycleEmpty, setActiveCycle } from './cycles.js';
import { listMigrations, openDatabaseWithStatus, runMigrations } from './migrate.js';
import { ensurePracticeData } from './practice.js';
import { runIntegrityCheck } from '../jobs/integrity.js';

const dirs: string[] = [];
const connections: Database.Database[] = [];
function temporary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-practice-'));
  dirs.push(dir);
  return { dir, file: path.join(dir, 'app.db'), files: path.join(dir, 'files') };
}
function open(file: string) {
  const result = openDatabaseWithStatus(file);
  connections.push(result.db);
  return result;
}
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('관리자 계정 없이도 한 번만 넣고 예시 주기를 현재 연도로 지정할 수 없다', async () => {
  const { file, files } = temporary();
  const { db, fresh } = open(file);
  db.exec(`INSERT INTO cycle (name, year, created_at) VALUES ('2031년 심사', 2031, '2031-01-01');
           INSERT INTO app_setting VALUES ('activeCycleId', '1')`);
  await ensurePracticeData(db, files, fresh);
  await ensurePracticeData(db, files, fresh);
  expect(db.prepare('SELECT * FROM user').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM cycle').all()).toHaveLength(2);
  expect(db.prepare("SELECT * FROM question WHERE body LIKE '[연습용 예시] %'").all()).toHaveLength(55);
  expect(db.prepare("SELECT * FROM document WHERE is_practice=1 AND title LIKE '[연습용 예시] %'").all()).toHaveLength(2);
  expect(db.prepare('SELECT * FROM question_passage').all()).toHaveLength(4);
  expect(db.prepare('SELECT * FROM question WHERE score IS NOT NULL').all()).toHaveLength(2);
  expect(db.prepare("SELECT * FROM change_log WHERE actor_kind <> 'system'").all()).toHaveLength(0);
  expect(runIntegrityCheck(db, files).ok).toBe(true);
  expect(setActiveCycle(db, 2, { actorId: null, actorKind: 'system' }).ok).toBe(false);
  expect(getActiveCycle(db)?.id).toBe(1);
  expect(isCycleEmpty(db, 1)).toBe(true);
}, 30_000);

it('두 서버가 모두 첫 기동으로 판단하고 동시에 읽기 시작해도 한 벌만 만든다', async () => {
  const { file, files, dir } = temporary();
  const { db: a, fresh } = open(file);
  const { db: b } = open(file);
  ensureBootstrapData(a, dir);
  ensureBootstrapData(b, dir);
  await Promise.all([ensurePracticeData(a, files, fresh), ensurePracticeData(b, files, fresh)]);
  expect(a.prepare('SELECT * FROM question').all()).toHaveLength(55);
  expect(b.prepare('SELECT * FROM document').all()).toHaveLength(2);
  expect(b.prepare('SELECT * FROM cycle').all()).toHaveLength(2);
  a.close();
  b.close();
  const next = open(file);
  expect(next.fresh).toBe(false);
  ensureBootstrapData(next.db, dir);
  await ensurePracticeData(next.db, files, next.fresh);
  expect(next.db.prepare('SELECT * FROM question').all()).toHaveLength(55);
}, 30_000);

it('다른 서버가 먼저 WAL을 설정하는 동안 잠시 잠긴 파일도 열 수 있다', () => {
  const { file } = temporary();
  const pragma = vi.spyOn(Database.prototype, 'pragma').mockImplementationOnce(() => {
    throw new Database.SqliteError('database is locked', 'SQLITE_BUSY');
  });
  try {
    const { db, fresh } = open(file);
    expect(fresh).toBe(true);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
  } finally {
    pragma.mockRestore();
  }
});

it('빈 파일을 두 프로세스가 함께 열어도 마이그레이션과 시드가 한 번만 반영된다', async () => {
  const { dir, file } = temporary();
  const script = `
    import { openDatabaseWithStatus } from './migrate.ts';
    import { ensureBootstrapData } from './bootstrap.ts';
    import { ensurePracticeData } from './practice.ts';
    const { db, fresh } = openDatabaseWithStatus(process.env.DB_FILE);
    ensureBootstrapData(db, process.env.SEED_DATA_DIR);
    await ensurePracticeData(db, process.env.SEED_DATA_DIR + '/files', fresh);
    db.close();
  `;
  const start = () => promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), windowsHide: true, timeout: 60_000,
    env: { ...process.env, DB_FILE: file, SEED_DATA_DIR: dir, ADMIN_INITIAL_PASSWORD: 'test-only-password' },
  });
  for (const r of await Promise.allSettled([start(), start()])) {
    if (r.status === 'rejected') throw r.reason;
  }
  const { db } = open(file);
  expect(db.prepare('SELECT * FROM cycle').all()).toHaveLength(2);
  expect(db.prepare('SELECT * FROM question').all()).toHaveLength(55);
  expect(db.prepare('SELECT * FROM document').all()).toHaveLength(2);
  expect(db.pragma('foreign_key_check')).toEqual([]);
}, 65_000);

it.each([9, 10, 11])('기존 설치(버전 %i)는 문항과 근거자료가 없어도 추가하지 않는다', async (version) => {
  const { file, files, dir } = temporary();
  const old = new Database(file);
  const migrations = path.join(dir, 'migrations');
  fs.mkdirSync(migrations);
  for (const m of listMigrations().filter((m) => m.version <= version)) {
    fs.copyFileSync(m.fullPath, path.join(migrations, m.fileName));
  }
  runMigrations(old, migrations);
  ensureBootstrapData(old, dir);
  old.close();
  const { db, fresh } = open(file);
  ensureBootstrapData(db, dir);
  await ensurePracticeData(db, files, fresh);
  expect(db.prepare('SELECT * FROM category').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM document').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM cycle').all()).toHaveLength(1);
});

it.each([
  "INSERT INTO document(title, deleted_at) VALUES ('지운 문서', '2026-01-01')",
  "INSERT INTO cycle(name, created_at) VALUES ('다른 주기', '2026-01-01')",
  `INSERT INTO category(cycle_id, code, name) VALUES (1, '50', '실제 분야');
   INSERT INTO question(category_id, question_no, body, updated_at) VALUES (1, '50.010.010', '실제 문항', '2026-01-01')`,
])('첫 기동 중에도 자료가 있으면 추가하지 않는다: %s', async (sql) => {
  const { file, files, dir } = temporary();
  const { db, fresh } = open(file);
  ensureBootstrapData(db, dir);
  db.exec(sql);
  await ensurePracticeData(db, files, fresh);
  expect(db.prepare('SELECT * FROM cycle WHERE is_practice=1').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM document WHERE is_practice=1').all()).toHaveLength(0);
});
