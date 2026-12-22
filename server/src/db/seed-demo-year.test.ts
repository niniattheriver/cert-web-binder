/**
 * 데모 시드의 연도 경계 (PUB-03, cycle-scope-1): 1월 1일이 지난 뒤(2027-01-05)에 시드해도
 * 주기는 데모 문항이 든 2026년 심사 하나이고 그 주기가 현재 주기다. 근거자료 버전의 연도도 2026 이라
 * 버전 이름(2026-1)과 어긋나지 않는다.
 * 시드 스크립트를 자식 프로세스로 빈 임시 폴더(SEED_DATA_DIR)에 돌리고, 그 프로세스의 '지금'만 옮긴다.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FAKE_NOW = '2027-01-05T09:00:00+09:00';

/** 인자 없는 new Date() 와 Date.now() 만 FAKE_NOW 로 옮기는 모듈 (시계는 그대로 흐른다) */
const FAKE_DATE_MODULE = `
const RealDate = Date;
const offset = RealDate.parse(process.env.FAKE_NOW) - RealDate.now();
class FakeDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offset);
    else super(...args);
  }
  static now() {
    return RealDate.now() + offset;
  }
}
globalThis.Date = FakeDate;
`;

let tmp = '';
let db: Database.Database;

/**
 * 시드를 자식 프로세스로 돌린다. 시드는 일을 마친 뒤에도 쉬는 작업 스레드 때문에 한동안(약 1분) 살아 있으므로
 * 완료 줄을 보면 잠시 뒤 닫는다(완료 줄 바로 뒤에 DB 를 닫는다).
 */
function runSeed(dataDir: string, fakeDate: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(fakeDate).href, '--import', 'tsx', 'seed/seed-demo.ts'],
      { cwd: repoRoot, env: { ...process.env, SEED_DATA_DIR: dataDir, FAKE_NOW }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let settled = false;
    let closing = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (err) reject(err);
      else resolve(out);
    };
    const guard = setTimeout(() => {
      child.kill();
      finish(new Error(`시드가 끝나지 않았습니다:\n${out.slice(-2000)}`));
    }, 150_000);
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString('utf8');
      if (!closing && out.includes('[seed] 완료')) {
        closing = true;
        setTimeout(() => {
          child.kill();
          finish();
        }, 500);
      }
    });
    child.stderr.on('data', (b: Buffer) => {
      out += b.toString('utf8');
    });
    child.on('exit', (code) => {
      if (!closing) finish(new Error(`시드 실패(종료 코드 ${code}):\n${out.slice(-2000)}`));
    });
  });
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-year-'));
  const fakeDate = path.join(tmp, 'fake-date.mjs');
  fs.writeFileSync(fakeDate, FAKE_DATE_MODULE);
  const dataDir = path.join(tmp, 'data');
  await runSeed(dataDir, fakeDate);
  db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
}, 180_000);

afterAll(() => {
  db?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

describe('데모 시드: 1월 1일 뒤에 시드해도 데모 연도(2026)', () => {
  it('시드 프로세스의 날짜는 2027-01-05 였다 (시험 전제)', () => {
    const row = db.prepare(`SELECT created_at FROM cycle ORDER BY id LIMIT 1`).get() as { created_at: string };
    expect(row.created_at.startsWith('2027-01-0')).toBe(true);
  });

  it('주기는 2026년 심사 하나이고 현재 주기이며 데모 문항 55개가 그 주기에 있다', () => {
    const cycles = db.prepare(`SELECT id, name, year FROM cycle ORDER BY id`).all() as {
      id: number;
      name: string;
      year: number;
    }[];
    expect(cycles.map((c) => [c.name, c.year])).toEqual([['2026년 심사', 2026]]);
    const pin = db.prepare(`SELECT value FROM app_setting WHERE key = 'activeCycleId'`).get() as { value: string };
    expect(Number(pin.value)).toBe(cycles[0]!.id);
    const n = db
      .prepare(
        `SELECT COUNT(*) AS n FROM question q JOIN category c ON c.id = q.category_id
          WHERE c.cycle_id = ? AND q.deleted_at IS NULL AND c.deleted_at IS NULL`,
      )
      .get(cycles[0]!.id) as { n: number };
    expect(n.n).toBe(55);
  });

  it('근거자료 버전의 연도는 모두 2026 이고 버전 이름과 맞는다', () => {
    const versions = db.prepare(`SELECT year, version_label FROM document_version`).all() as {
      year: number | null;
      version_label: string | null;
    }[];
    expect(versions.length).toBeGreaterThanOrEqual(6);
    for (const v of versions) {
      expect(v.year).toBe(2026);
      if (v.version_label) expect(v.version_label.startsWith('2026')).toBe(true);
    }
  });
});
