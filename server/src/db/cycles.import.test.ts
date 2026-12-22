// 현재 주기(app_setting activeCycleId) 고정 규칙 시험 (cycle-scope-1, PUB-03)
// 첫 설치 때 달력 연도로 만든 빈 주기가 현재로 남고, 문항은 PDF 개정판 연도의 다른 주기로 들어가
// 검색, 결과 요약, 확인 필요, 기관 정보가 비어 보이던 회귀를 막는다.
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getQuestionMetric } from '../domain/auto-score.js';
import { commitBatch, dryRunFromParsed, StalePreviewError } from '../import/question-pdf-service.js';
import type { ParseResult } from '../pdf/question-parser/types.js';
import { ensureBootstrapData } from './bootstrap.js';
import { getActiveCycle, setActiveCycle } from './cycles.js';
import { openDatabase } from './migrate.js';

function fixture(editionYear: number): ParseResult {
  return {
    categoryCode: null,
    categoryName: '개인정보 보호',
    editionYear,
    revisionSummary: [],
    questions: [
      { questionNo: '50.010.010', body: '보호책임자를 지정하고 공개하는가?', maxScore: 3, allowNa: false },
      { questionNo: '50.010.020', body: '처리방침을 공개하는가?', maxScore: 3, allowNa: false },
    ],
    warnings: [],
  };
}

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

async function importEdition(db: Database.Database, editionYear: number, screenYear: number): Promise<number> {
  const d = dryRunFromParsed(db, [{ fileName: 'x.pdf', parse: fixture(editionYear) }], 1, { year: screenYear });
  return (await commitBatch(db, d.batchId, 'overwrite', 1, {})).cycleId;
}

function addMetric(db: Database.Database, cycleId: number, key: string, value: string): number {
  return Number(
    db
      .prepare(
        `INSERT INTO org_metric (cycle_id, metric_key, label, value, value_type, updated_at)
         VALUES (?, ?, ?, ?, 'number', ?)`,
      )
      .run(cycleId, key, `지표 ${key}`, value, new Date().toISOString()).lastInsertRowid,
  );
}

function addCycle(db: Database.Database, year: number): number {
  return Number(
    db
      .prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', ?, ?)`)
      .run(`${year}년 심사`, year, new Date().toISOString()).lastInsertRowid,
  );
}

function questionCount(db: Database.Database, cycleId: number): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM question q JOIN category c ON c.id = q.category_id
         WHERE c.cycle_id = ? AND q.deleted_at IS NULL`,
      )
      .get(cycleId) as { n: number }
  ).n;
}

describe('첫 설치 뒤 다른 개정판 연도의 문항 PDF 를 가져올 때 현재 주기', () => {
  it('2027-01-05 설치 + 2026 개정판: 현재 주기가 문항이 들어간 2026 주기가 된다', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    expect(getActiveCycle(db)).toMatchObject({ year: 2027 }); // 설치 첫 기동: 달력 연도 주기
    const cycleId = await importEdition(db, 2026, 2027); // 가져오기 화면 기본값 = 현재 주기 연도
    const active = getActiveCycle(db)!;
    expect(active.id).toBe(cycleId);
    expect(active.year).toBe(2026);
    expect(questionCount(db, active.id)).toBe(2);
    // 빈 2027 주기는 지우지 않는다(하드삭제 금지)
    expect((db.prepare('SELECT COUNT(*) AS n FROM cycle').get() as { n: number }).n).toBe(2);
    // 바꾼 사실을 가져오기 배치와 함께 남긴다
    const log = db
      .prepare(
        `SELECT actor_kind, batch_id, before_json, after_json FROM change_log
         WHERE entity = 'app_setting' AND action = 'update' ORDER BY id DESC LIMIT 1`,
      )
      .get() as { actor_kind: string; batch_id: number | null; before_json: string; after_json: string };
    expect(log.actor_kind).toBe('import');
    expect(log.batch_id).not.toBeNull();
    expect(JSON.parse(log.after_json)).toMatchObject({ activeCycleId: cycleId });
  });

  it('2026-12 설치 + 2027 개정판: 현재 주기가 2027 주기가 된다', async () => {
    const db = freshInstall('2026-12-10T09:00:00+09:00');
    const cycleId = await importEdition(db, 2027, 2026);
    expect(getActiveCycle(db)).toMatchObject({ id: cycleId, year: 2027 });
  });

  // 예전에는 '지표가 있으면 바꾸지 않는다'였다. 처음 설정 카드 순서(기관 정보, 문항 PDF)대로 하면 검색과 요약이 비어 있어 바꿨다(V3-CYCLE-01)
  it('기관 지표를 먼저 넣고 가져와도 문항이 들어간 주기가 현재가 되고, 지표도 그 주기로 옮긴다', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const before = getActiveCycle(db)!;
    const metricId = addMetric(db, before.id, 'annual_test_count', '1200');
    const cycleId = await importEdition(db, 2026, 2027);
    expect(cycleId).not.toBe(before.id);
    expect(getActiveCycle(db)).toMatchObject({ id: cycleId, year: 2026 });
    // 같은 행이 옮겨졌고(값 그대로), 자동배점이 그 문항의 주기에서 지표를 찾는다
    expect(db.prepare('SELECT cycle_id, value, row_version, deleted_at FROM org_metric WHERE id = ?').get(metricId)).toEqual({
      cycle_id: cycleId,
      value: '1200',
      row_version: 2,
      deleted_at: null,
    });
    const q = db
      .prepare(`SELECT q.id FROM question q JOIN category c ON c.id = q.category_id WHERE c.cycle_id = ? LIMIT 1`)
      .get(cycleId) as { id: number };
    expect(getQuestionMetric(db, 'annual_test_count', q.id)).toMatchObject({ value: '1200' });
    // 옮긴 사실을 같은 가져오기 배치로 남긴다
    const log = db
      .prepare(
        `SELECT actor_kind, batch_id, action, before_json, after_json FROM change_log
         WHERE entity = 'org_metric' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(metricId) as { actor_kind: string; batch_id: number | null; action: string; before_json: string; after_json: string };
    expect(log).toMatchObject({ actor_kind: 'import', action: 'update' });
    expect(log.batch_id).not.toBeNull();
    expect(JSON.parse(log.before_json)).toMatchObject({ cycle_id: before.id, value: '1200' });
    expect(JSON.parse(log.after_json)).toMatchObject({ cycle_id: cycleId, value: '1200' });
  });

  it('문항이 들어간 주기에 따로 넣은 지표가 있으면 현재 주기만 옮기고 지표는 두 주기에 그대로 둔다', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const before = getActiveCycle(db)!;
    const m27 = addMetric(db, before.id, 'annual_test_count', '1300');
    const m27b = addMetric(db, before.id, 'staff_count', '12');
    const c26 = addCycle(db, 2026);
    const m26 = addMetric(db, c26, 'annual_test_count', '1200');
    expect(await importEdition(db, 2026, 2027)).toBe(c26);
    expect(getActiveCycle(db)!.id).toBe(c26);
    const rows = db.prepare('SELECT id, cycle_id, value FROM org_metric ORDER BY id').all();
    expect(rows).toEqual([
      { id: m27, cycle_id: before.id, value: '1300' },
      { id: m27b, cycle_id: before.id, value: '12' },
      { id: m26, cycle_id: c26, value: '1200' },
    ]);
  });

  it('가져오기 결과가 현재 연도를 옮겼는지와 함께 옮긴 지표 수를 알린다(완료 화면의 한 문장)', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const before = getActiveCycle(db)!;
    addMetric(db, before.id, 'annual_test_count', '1300');
    addMetric(db, before.id, 'staff_count', '12');
    const commit = async (editionYear: number) => {
      const d = dryRunFromParsed(db, [{ fileName: 'x.pdf', parse: fixture(editionYear) }], 1, { year: 2027 });
      return commitBatch(db, d.batchId, 'overwrite', 1, {});
    };
    expect((await commit(2026)).currentMoved).toEqual({ from: before, metrics: 2 });
    expect((await commit(2026)).currentMoved).toBeNull(); // 다시 가져와도 이미 현재 연도다
    expect((await commit(2027)).currentMoved).toBeNull(); // 현재 주기에 문항이 있으면 옮기지 않는다
  });

  it('같은 코드의 지운 지표가 대상 주기에 있으면 그 지표만 남기고 나머지를 옮긴다', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const before = getActiveCycle(db)!;
    const kept = addMetric(db, before.id, 'annual_test_count', '1300');
    const moved = addMetric(db, before.id, 'staff_count', '12');
    const c26 = addCycle(db, 2026);
    const gone = addMetric(db, c26, 'annual_test_count', '1200');
    db.prepare('UPDATE org_metric SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), gone);
    await importEdition(db, 2026, 2027);
    expect(getActiveCycle(db)!.id).toBe(c26);
    const cycleOf = (id: number) =>
      (db.prepare('SELECT cycle_id FROM org_metric WHERE id = ?').get(id) as { cycle_id: number }).cycle_id;
    expect(cycleOf(kept)).toBe(before.id);
    expect(cycleOf(moved)).toBe(c26);
  });

  it('관리자가 직접 현재로 지정한 주기는 아직 문항이 없어도 가져오기가 바꾸지 않는다', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const c27 = getActiveCycle(db)!.id;
    const c26 = await importEdition(db, 2026, 2027);
    expect(getActiveCycle(db)!.id).toBe(c26);
    // 새해 준비: 2027 을 현재로 지정한다. 그사이 누가 2026 문항을 다시 가져온다
    expect(setActiveCycle(db, c27, { actorId: 1, actorKind: 'user' })).toMatchObject({ ok: true, changed: true });
    expect(await importEdition(db, 2026, 2027)).toBe(c26);
    expect(getActiveCycle(db)!.id).toBe(c27);
    // 2027 지표를 먼저 넣어 두었을 때도 같다: 지표를 2026 으로 옮기지 않는다
    const m27 = addMetric(db, c27, 'annual_test_count', '1300');
    expect(await importEdition(db, 2026, 2027)).toBe(c26);
    expect(getActiveCycle(db)!.id).toBe(c27);
    expect(db.prepare('SELECT cycle_id FROM org_metric WHERE id = ?').get(m27)).toEqual({ cycle_id: c27 });
  });

  it('현재 주기에 문항이 있으면(연차 이월) 새 연도를 가져와도 현재 주기는 그대로다', async () => {
    const db = freshInstall('2026-03-02T09:00:00+09:00');
    const c26 = await importEdition(db, 2026, 2026);
    expect(getActiveCycle(db)!.id).toBe(c26);
    const c27 = await importEdition(db, 2027, 2026);
    expect(c27).not.toBe(c26);
    expect(getActiveCycle(db)!.id).toBe(c26);
  });
});

// 통합(G3 + G4): 현재 주기 고정(pinActiveCycleIfEmpty)은 미리보기가 아직 맞을 때(assertPreviewCurrent)만 실행 안에서 일어난다.
// 낡은 미리보기의 실행이 거부되면서 현재 주기만 바꿔 놓는 일이 없어야 한다.
describe('통합: 낡은 미리보기의 실행은 거부되고 현재 주기도 바꾸지 않는다', () => {
  it('첫 설치(빈 2027 현재 주기) 뒤 2026 개정판 미리보기, 그사이 2026 같은 분야가 생기면 거부되고 현재 주기는 그대로', async () => {
    const db = freshInstall('2027-01-05T09:00:00+09:00');
    const before = getActiveCycle(db)!;
    expect(before.year).toBe(2027);
    const d = dryRunFromParsed(db, [{ fileName: 'x.pdf', parse: fixture(2026) }], 1, { year: 2027 });
    const logsBefore = (db.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity = 'app_setting'`).get() as { n: number }).n;
    // 미리보기 뒤 다른 경로로 2026 주기와 같은 분야의 문항이 생긴다(그사이 다른 사람이 가져온 것과 같다)
    const now = new Date().toISOString();
    const cy = db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사', 'active', 2026, ?)`).run(now)
      .lastInsertRowid;
    const cat = db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (?, '50', '개인정보 보호', 1)`).run(cy)
      .lastInsertRowid;
    db.prepare(
      `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
       VALUES (?, '50.010.010', 1, '그사이 들어온 본문인가?', 3, 0, ?)`,
    ).run(cat, now);

    await expect(commitBatch(db, d.batchId, 'overwrite', 1, {})).rejects.toBeInstanceOf(StalePreviewError);
    // 비어 있던 현재 주기는 그대로이고(고정하지 않음), 바꾼 기록도 없다. 그사이 들어온 문항도 덮지 않았다
    expect(getActiveCycle(db)!.id).toBe(before.id);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity = 'app_setting'`).get() as { n: number }).n).toBe(
      logsBefore,
    );
    expect(questionCount(db, Number(cy))).toBe(1);
    expect((db.prepare(`SELECT body FROM question WHERE category_id = ?`).get(cat) as { body: string }).body).toBe(
      '그사이 들어온 본문인가?',
    );

    // 새로 미리보고 실행하면 그때 고정한다
    const fresh = dryRunFromParsed(db, [{ fileName: 'x.pdf', parse: fixture(2026) }], 1, { year: 2027 });
    const r = await commitBatch(db, fresh.batchId, 'overwrite', 1, {});
    expect(getActiveCycle(db)!.id).toBe(r.cycleId);
  });
});
