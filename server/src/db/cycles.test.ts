// 현재 주기(app_setting activeCycleId) 핀 도우미 시험 (cycle-scope-1, PUB-03)
// 가져오기와 엮은 시나리오는 cycles.import.test.ts 에 있다.
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureBootstrapData } from './bootstrap.js';
import { getActiveCycle, pinActiveCycleIfEmpty, resolveCycleScope } from './cycles.js';
import { openDatabase } from './migrate.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const f of cleanups.splice(0).reverse()) f();
});

/** 빈 data 폴더에서 처음 기동한 것과 같은 DB (시계는 at 으로 고정) */
function freshInstall(at: string): Database.Database {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-cycles-'));
  const prevPw = process.env.ADMIN_INITIAL_PASSWORD;
  process.env.ADMIN_INITIAL_PASSWORD = 'day1pass';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at));
  const db = openDatabase(path.join(dir, 'app.db'));
  ensureBootstrapData(db, dir);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevPw === undefined) delete process.env.ADMIN_INITIAL_PASSWORD;
    else process.env.ADMIN_INITIAL_PASSWORD = prevPw;
  });
  return db;
}

describe('pinActiveCycleIfEmpty', () => {
  it('지운(soft delete) 분야만 있는 주기는 빈 주기로 본다', () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const cur = getActiveCycle(db)!;
    db.prepare(`INSERT INTO category (cycle_id, code, name, sort, deleted_at) VALUES (?, '50', '가', 1, ?)`).run(
      cur.id,
      new Date().toISOString(),
    );
    const other = Number(
      db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(
        new Date().toISOString(),
      ).lastInsertRowid,
    );
    expect(pinActiveCycleIfEmpty(db, other, { actorId: null, actorKind: 'system' })).toBe(true);
    expect(getActiveCycle(db)!.id).toBe(other);
  });

  it('대상이 이미 현재 주기이거나 없는 주기면 아무것도 하지 않는다', () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const cur = getActiveCycle(db)!;
    const logs = () => (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;
    const n0 = logs();
    expect(pinActiveCycleIfEmpty(db, cur.id, { actorId: null, actorKind: 'system' })).toBe(false);
    expect(pinActiveCycleIfEmpty(db, 9999, { actorId: null, actorKind: 'system' })).toBe(false);
    expect(getActiveCycle(db)!.id).toBe(cur.id);
    expect(logs()).toBe(n0);
  });
});

describe('resolveCycleScope', () => {
  function twoYears() {
    const db = freshInstall('2026-03-02T09:00:00+09:00'); // 현재 = 2026년 심사(id 1)
    const now = new Date().toISOString();
    const c27 = Number(
      db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2027년 심사','active',2027,?)`).run(now)
        .lastInsertRowid,
    );
    const cat = Number(
      db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (?, '50', '가', 1)`).run(c27).lastInsertRowid,
    );
    const qid = Number(
      db
        .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, '50.010.010', 1, '본문', ?)`)
        .run(cat, now).lastInsertRowid,
    );
    return { db, c27, cat, qid };
  }

  it('아무것도 없으면 현재 주기', () => {
    const { db } = twoYears();
    expect(resolveCycleScope(db, {})).toMatchObject({ ok: true, cycle: { id: 1, year: 2026 } });
  });

  it('cycle > year > question > category 순서로 정한다', () => {
    const { db, c27, cat, qid } = twoYears();
    expect(resolveCycleScope(db, { cycle: String(c27) })).toMatchObject({ ok: true, cycle: { id: c27 } });
    expect(resolveCycleScope(db, { year: '2027' })).toMatchObject({ ok: true, cycle: { id: c27 } });
    expect(resolveCycleScope(db, { question: String(qid) })).toMatchObject({ ok: true, cycle: { id: c27 } });
    expect(resolveCycleScope(db, { category: String(cat) })).toMatchObject({ ok: true, cycle: { id: c27 } });
    expect(resolveCycleScope(db, { cycle: '1', year: '2027', question: String(qid) })).toMatchObject({
      ok: true,
      cycle: { id: 1 },
    });
    expect(resolveCycleScope(db, { year: '2026', question: String(qid) })).toMatchObject({ ok: true, cycle: { id: 1 } });
  });

  it('고른 값(cycle, year)이 틀리거나 없는 주기면 ok=false', () => {
    const { db } = twoYears();
    for (const q of [{ cycle: 'abc' }, { cycle: '0' }, { cycle: '999' }, { cycle: ['1', '2'] }, { cycle: '1.5' }, { cycle: '' }]) {
      expect(resolveCycleScope(db, q).ok).toBe(false);
    }
    for (const q of [{ year: '1999' }, { year: '2030' }, { year: 'x' }, { year: '' }]) {
      expect(resolveCycleScope(db, q).ok).toBe(false);
    }
    expect(resolveCycleScope(db, { year: '2030' })).toEqual({ ok: false, error: '2030년 주기가 없습니다.' });
  });

  it('맥락 값(question, category)은 형식만 검사하고 못 찾으면 현재 주기', () => {
    const { db } = twoYears();
    expect(resolveCycleScope(db, { question: 'x' }).ok).toBe(false);
    expect(resolveCycleScope(db, { category: '-1' }).ok).toBe(false);
    expect(resolveCycleScope(db, { question: '99999' })).toMatchObject({ ok: true, cycle: { id: 1 } });
    expect(resolveCycleScope(db, { category: '99999' })).toMatchObject({ ok: true, cycle: { id: 1 } });
  });

  it('fallback 을 켜면 없는 연도, 주기도 현재 주기로 둔다. 있는 연도는 그대로 고른다 (V3-CYCLE-04)', () => {
    const { db, c27 } = twoYears();
    for (const q of [{ year: '2030' }, { year: '1999' }, { cycle: '999' }, { cycle: 'abc' }]) {
      expect(resolveCycleScope(db, q, { fallback: true }), JSON.stringify(q)).toMatchObject({ ok: true, cycle: { id: 1 } });
    }
    expect(resolveCycleScope(db, { year: '2027' }, { fallback: true })).toMatchObject({ ok: true, cycle: { id: c27 } });
  });
});
