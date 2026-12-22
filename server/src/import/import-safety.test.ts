// 문항 PDF 가져오기의 안전장치 테스트(1.7.2): 실패한 가져오기 직전 스냅샷, 이름이 다른 분야, 정정본의 재확인,
// 읽어 낸 문항이 없는 묶음, 미리보기 뒤에 바뀐 현재 연도, 실행 중의 취소, 같은 PDF 를 다시 반영할 때의 재확인.
// 가상 분야와 가상 문항만 쓴다. DB 는 :memory: 에 전체 마이그레이션을 적용한 것.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getActiveCycle, resolveCycleScope, setActiveCycle } from '../db/cycles.js';
import { runMigrations } from '../db/migrate.js';
import { sweepStaleBackupTemps } from '../jobs/backup.js';
import type { ParseResult, ParsedQuestion, RevisionRow } from '../pdf/question-parser/types.js';
import {
  CategoryUnconfirmedError,
  commitBatch,
  discardPreview,
  dryRunFromParsed,
  expireOldPreviews,
  PREVIEW_TTL_MS,
  PreviewDiscardedError,
  StalePreviewError,
  type DryRunResult,
  type ParsedFileInput,
} from './question-pdf-service.js';

function makeDb(): Database.Database {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  runMigrations(d);
  d.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role) VALUES ('tester', 'x', '테스터', 'editor')`,
  ).run();
  return d;
}

/** 실제 파서처럼 분야코드는 null, 연도와 표지 분야명은 PDF 에서 읽은 것으로 둔다 */
function pdf(
  year: number | null,
  coverName: string,
  questions: ParsedQuestion[],
  revisionSummary: RevisionRow[] = [],
  fileName = '가상.pdf',
): ParsedFileInput {
  const parse: ParseResult = {
    categoryCode: null,
    categoryName: coverName,
    editionYear: year,
    revisionSummary,
    questions,
    warnings: [],
  };
  return { fileName, parse };
}
const question = (questionNo: string, body: string, maxScore: number | null = 5): ParsedQuestion => ({
  questionNo,
  body,
  maxScore,
  allowNa: false,
});

let db: Database.Database;
let tmp: string;

beforeEach(() => {
  db = makeDb();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'import-safety-'));
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** backup() 만 바꿔 끼운 DB. 나머지는 원래 DB 그대로 */
function withBackup(real: Database.Database, backup: (dest: string) => Promise<unknown>): Database.Database {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'backup') return backup;
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe('가져오기 직전 스냅샷이 실패하면', () => {
  /** 디스크가 차서 실패하는 백업: SQLite 처럼 반쯤 쓴 대상과 저널을 남기고 던진다 */
  const diskFull = (real: Database.Database) =>
    withBackup(real, async (dest) => {
      fs.writeFileSync(dest, Buffer.alloc(0));
      fs.writeFileSync(`${dest}-journal`, 'x');
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    });
  const DAY = 24 * 60 * 60 * 1000;

  function smallDb(p: string): void {
    const d = new Database(p);
    d.exec('CREATE TABLE t (x TEXT)');
    d.prepare('INSERT INTO t VALUES (?)').run('가상'.repeat(3000)); // 여러 쪽짜리 파일
    d.close();
  }
  /** 정상 스냅샷 20개: 2025-12-01 부터 하루에 하나 */
  function twentySnapshots(dir: string): string[] {
    const tiny = path.join(tmp, 'tiny.db');
    smallDb(tiny);
    const names: string[] = [];
    for (let d = 1; d <= 20; d++) {
      const name = `pre-import-202512${String(d).padStart(2, '0')}-0900.db`;
      fs.copyFileSync(tiny, path.join(dir, name));
      const at = new Date(2025, 11, d, 9);
      fs.utimesSync(path.join(dir, name), at, at);
      names.push(name);
    }
    return names;
  }

  it('빈 파일을 남기지 않고 가져오지도 않으며, 다음 성공의 정리가 정상 스냅샷을 밀어내지 않는다', async () => {
    const backupDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupDir);
    const old = twentySnapshots(backupDir);
    const dry = dryRunFromParsed(db, [pdf(2026, '가상 분야', [question('50.010.010', '가상 문항인가?')])], 1);
    for (let k = 0; k < 3; k++) {
      await expect(commitBatch(diskFull(db), dry.batchId, 'keep_existing', 1, { backupDir })).rejects.toThrow(
        /disk is full/,
      );
    }
    expect(fs.readdirSync(backupDir).sort()).toEqual(old); // 정식 이름도, 임시 파일도 남지 않는다
    expect(db.prepare(`SELECT COUNT(*) AS n FROM question`).get()).toEqual({ n: 0 });

    // 공간을 되찾은 뒤에는 같은 미리보기로 실행된다: 가장 오래된 정상 스냅샷 하나만 밀려난다
    const ok = await commitBatch(db, dry.batchId, 'keep_existing', 1, { backupDir });
    expect(ok.created).toBe(1);
    expect(fs.readdirSync(backupDir).sort()).toEqual([...old.slice(1), path.basename(ok.snapshotFile!)].sort());
    const snap = new Database(ok.snapshotFile!, { readonly: true });
    expect(snap.pragma('integrity_check', { simple: true })).toBe('ok');
    snap.close();
  });

  it('스냅샷을 뜨는 도중 서버가 꺼져 남은 임시 파일은 기동 정리가 하루 뒤 지운다(임시 이름이 그 규칙에 맞는다)', async () => {
    const backupDir = path.join(tmp, 'backups');
    let tmpName = '';
    const spying = withBackup(db, async (dest) => {
      tmpName = path.basename(dest);
      // 빈 파일을 먼저 만들어 둔다: 꽉 찬 디스크가 원인 모를 SQLITE_CANTOPEN 이 아니라 ENOSPC(507)로 드러나게
      expect(fs.existsSync(dest)).toBe(true);
      return db.backup(dest);
    });
    const dry = dryRunFromParsed(db, [pdf(2026, '가상 분야', [question('50.010.010', '가상 문항인가?')])], 1);
    await commitBatch(spying, dry.batchId, 'keep_existing', 1, { backupDir });
    const left = path.join(backupDir, tmpName);
    fs.writeFileSync(left, 'x');
    expect(sweepStaleBackupTemps(backupDir, path.join(tmp, 'files'))).toBe(0); // 방금 것은 두고
    const at = new Date(Date.now() - 2 * DAY);
    fs.utimesSync(left, at, at);
    expect(sweepStaleBackupTemps(backupDir, path.join(tmp, 'files'))).toBe(1);
    expect(fs.existsSync(left)).toBe(false);
  });

  // 통합(W3d + W3g): 기동 정리는 이름 끝의 숫자를 만든 프로세스로 읽는다. 순번이 끝에 오면 엉뚱한 번호의 프로세스가 살아
  // 있는지 보고, 지금 뜨는 스냅샷을 지우거나 꺼진 서버의 것을 하루 동안 남긴다
  it('임시 이름 끝의 번호는 만든 프로세스다: 살아 있는 서버의 것은 두고, 꺼진 서버가 남긴 것은 다시 켜자마자 지운다', async () => {
    const backupDir = path.join(tmp, 'backups');
    const own = Object.getOwnPropertyDescriptor(process, 'pid')!;
    /** pid 프로세스가 스냅샷을 뜨다가 꺼진 것처럼, 가져오기가 지은 이름 그대로 임시 파일을 남긴다 */
    const leftBy = async (pid: number, questionNo: string): Promise<string> => {
      const dry = dryRunFromParsed(db, [pdf(2026, '가상 분야', [question(questionNo, '가상 문항인가?')])], 1);
      let left = '';
      const spying = withBackup(db, async (dest) => {
        left = dest;
        return db.backup(dest);
      });
      Object.defineProperty(process, 'pid', { ...own, value: pid });
      try {
        await commitBatch(spying, dry.batchId, 'keep_existing', 1, { backupDir });
      } finally {
        Object.defineProperty(process, 'pid', own);
      }
      expect(path.basename(left)).toMatch(new RegExp(`^\\.tmp-backup-pre-import-.*-${pid}\\.db$`));
      fs.writeFileSync(left, 'x');
      fs.writeFileSync(`${left}-journal`, 'x');
      return left;
    };
    const mine = await leftBy(process.pid, '50.010.010');
    const running = await leftBy(process.ppid, '50.010.020');
    const dead = await leftBy(spawnSync(process.execPath, ['-e', '0']).pid, '50.010.030');
    expect(sweepStaleBackupTemps(backupDir, path.join(tmp, 'files'))).toBe(2); // 꺼진 프로세스의 스냅샷과 저널
    for (const p of [mine, `${mine}-journal`, running, `${running}-journal`]) expect(fs.existsSync(p), p).toBe(true);
    for (const p of [dead, `${dead}-journal`]) expect(fs.existsSync(p), p).toBe(false);
  });

  it('이미 남아 있는 온전하지 않은 스냅샷은 20개에 넣지 않는다. 하루가 지난 것만 지운다', async () => {
    const backupDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupDir);
    const old = twentySnapshots(backupDir);
    const whole = fs.readFileSync(path.join(backupDir, old[0]!));
    const put = (name: string, content: Buffer, ageMs: number) => {
      const p = path.join(backupDir, name);
      fs.writeFileSync(p, content);
      const at = new Date(Date.now() - ageMs);
      fs.utimesSync(p, at, at);
    };
    // 모두 정상 스냅샷보다 최근이라, 예전에는 정상 스냅샷 자리를 차지했다
    put('pre-import-20251221-0901.db', Buffer.alloc(0), 2 * DAY);
    put('pre-import-20251221-0902.db', whole.subarray(0, whole.length - 4096), 2 * DAY); // 도중에 끊긴 것
    put('pre-import-20251221-0903.db', Buffer.from('db 가 아닌 글'.repeat(200)), 2 * DAY);
    put('pre-import-20251221-0904.db', Buffer.alloc(0), 1000); // 방금 것은 다른 실행이 쓰는 중일 수 있어 둔다

    const dry = dryRunFromParsed(db, [pdf(2026, '가상 분야', [question('50.010.010', '가상 문항인가?')])], 1);
    const ok = await commitBatch(db, dry.batchId, 'keep_existing', 1, { backupDir });
    expect(fs.readdirSync(backupDir).sort()).toEqual(
      [...old.slice(1), 'pre-import-20251221-0904.db', path.basename(ok.snapshotFile!)].sort(),
    );
  });
});

describe('표지와 이름이 다른 분야는 코드가 같아도 사람이 확인하기 전에는 잇지 않는다', () => {
  const qA = question('50.010.010', '가상 A 분야의 첫 문항인가?');
  const qShared = question('50.010.020', '두 분야에 번호가 같은 문항인가?');

  /** 2026년 '가상 A'(코드 가상_A): 번호가 겹치는 문항에 답변과 링크가 있다 */
  async function seed2026(): Promise<void> {
    await commitBatch(
      db,
      dryRunFromParsed(db, [pdf(2026, '가상 A', [qA, qShared])], 1).batchId,
      'overwrite',
      1,
      {},
    );
    const id = (db.prepare(`SELECT id FROM question WHERE question_no = '50.010.020'`).get() as { id: number }).id;
    db.prepare(`UPDATE question SET answer_plain = '가상 A 담당자의 답변' WHERE id = ?`).run(id);
    db.prepare(
      `INSERT INTO question_link (question_id, url, label, sort, created_by, created_at)
       VALUES (?, 'http://intranet/a', '가상 A 문서', 1, 1, '2026-01-01T00:00:00.000Z')`,
    ).run(id);
  }
  /** 표지는 '가상 B'인데 파일 이름이 '가상 A': 2027년에 코드는 가상_A, 이름은 가상 B 인 분야가 생긴다 */
  async function seed2027B(): Promise<void> {
    const first = dryRunFromParsed(
      db,
      [pdf(2027, '가상 B', [question('50.020.010', '가상 B 분야의 문항인가?')], [], '가상 A.pdf')],
      1,
    );
    expect(first.files[0]!.categoryMatch.by).toBe('fileName');
    await commitBatch(db, first.batchId, 'overwrite', 1, {});
  }
  const row2027 = (no: string) =>
    db
      .prepare(
        `SELECT q.body, q.answer_plain AS answer, q.carried_from_id AS src,
                (SELECT COUNT(*) FROM question_link l WHERE l.question_id = q.id) AS links
           FROM question q JOIN category c ON c.id = q.category_id JOIN cycle cy ON cy.id = c.cycle_id
          WHERE cy.year = 2027 AND q.question_no = ?`,
      )
      .get(no) as { body: string; answer: string | null; src: number | null; links: number } | undefined;
  const names2027 = () =>
    db
      .prepare(`SELECT c.code, c.name FROM category c JOIN cycle cy ON cy.id = c.cycle_id WHERE cy.year = 2027`)
      .all();

  it('지난 연도의 같은 코드가 다른 이름의 분야면 물려받지 않고 두 분야를 보이며, 확인하면 물려받는다', async () => {
    await seed2026();
    await seed2027B();
    expect(names2027()).toEqual([{ code: '가상_A', name: '가상 B' }]);
    const fixed = () => [pdf(2027, '가상 B', [question('50.020.010', '가상 B 분야의 문항인가?'), qShared])];

    const ask = dryRunFromParsed(db, fixed(), 1);
    expect(ask.files[0]!.categoryMatch.by).toBe('coverName');
    expect(ask.files[0]!.nameConflict).toEqual({
      key: expect.any(String) as string, // R3-11: 확인은 분야코드가 아니라 이 값으로 한다
      cover: '가상 B',
      code: '가상_A',
      target: null,
      carry: { year: 2026, name: '가상 A', matched: 1, withAnswer: 1, withEvidence: 1 },
      confirmed: false,
    });
    expect(ask.carryMatched).toBe(0); // 확인 전에는 예고도 0건
    expect(ask.files[0]!.warnings.join(' ')).toMatch(/2026년.*'가상 A'.*물려받지 않습니다/);
    // 다른 분야의 확인이나 분야코드만으로는 확인되지 않는다
    for (const said of ['0123456789abcdef', '가상_A']) {
      expect(dryRunFromParsed(db, fixed(), 1, { confirmed: [said] }).files[0]!.nameConflict!.confirmed).toBe(false);
    }

    const r = await commitBatch(db, ask.batchId, 'overwrite', 1, {}); // 물려받지 않고 가져오는 것은 된다
    expect([r.created, r.carriedQuestions, r.carriedAnswers, r.carriedEvidence]).toEqual([1, 0, 0, 0]);
    expect(row2027('50.010.020')).toMatchObject({ answer: null, src: null, links: 0 });
  });

  it('확인한 미리보기는 물려받을 건수를 보이고 실행도 그대로 물려받는다(파일 이름으로 맞춘 분야도 같다)', async () => {
    await seed2026();
    const file = () => [pdf(2027, '가상 B', [qA, qShared], [], '가상 A.pdf')];
    const ask = dryRunFromParsed(db, file(), 1);
    expect(ask.files[0]!.categoryMatch.by).toBe('fileName');
    expect(ask.files[0]!.nameConflict).toMatchObject({ target: null, carry: { name: '가상 A', matched: 2 }, confirmed: false });
    expect(ask.carryMatched).toBe(0);

    const yes = dryRunFromParsed(db, file(), 1, { confirmed: [ask.files[0]!.nameConflict!.key] });
    expect(yes.files[0]!.nameConflict).toMatchObject({ confirmed: true });
    expect([yes.carryMatched, yes.carryWithAnswer, yes.carryWithEvidence]).toEqual([2, 1, 1]);
    const r = await commitBatch(db, yes.batchId, 'overwrite', 1, {});
    expect([r.carriedQuestions, r.carriedAnswers, r.carriedEvidence]).toEqual([2, 1, 1]);
    expect(row2027('50.010.020')).toMatchObject({ answer: '가상 A 담당자의 답변', links: 1 });

    // 물려받을 것이 남지 않은 정정본에서는 다시 묻지 않는다
    expect(dryRunFromParsed(db, file(), 1).files[0]!.nameConflict).toBeNull();
  });

  it('가져올 연도에서 코드만 같고 이름이 다른 분야면 확인하기 전에는 실행하지 않고, 확인해도 분야 이름은 그대로다', async () => {
    await seed2026();
    await seed2027B();
    const other = () => [pdf(2027, '가상 A', [question('50.020.010', '가상 A 로 덮어쓴 본문인가?')])];
    const ask = dryRunFromParsed(db, other(), 1);
    expect(ask.files[0]!.categoryMatch).toEqual({ code: '가상_A', by: 'code', matchedYear: 2027 });
    expect(ask.files[0]!.nameConflict).toEqual({
      key: expect.any(String) as string,
      cover: '가상 A',
      code: '가상_A',
      target: { year: 2027, name: '가상 B', changed: 0 }, // R3-13: 답변이나 점수가 있는데 본문이 바뀔 문항 수
      carry: null,
      confirmed: false,
    });
    const backupDir = path.join(tmp, 'backups');
    for (const mode of ['overwrite', 'reingest', 'keep_existing'] as const) {
      await expect(commitBatch(db, ask.batchId, mode, 1, { backupDir })).rejects.toBeInstanceOf(CategoryUnconfirmedError);
    }
    expect(fs.existsSync(backupDir)).toBe(false); // 스냅샷도 만들지 않는다
    expect(row2027('50.020.010')!.body).toBe('가상 B 분야의 문항인가?');

    const yes = dryRunFromParsed(db, other(), 1, { confirmed: [ask.files[0]!.nameConflict!.key] });
    const r = await commitBatch(db, yes.batchId, 'overwrite', 1, {});
    expect(r.updated).toBe(1);
    expect(row2027('50.020.010')!.body).toBe('가상 A 로 덮어쓴 본문인가?');
    expect(names2027()).toEqual([{ code: '가상_A', name: '가상 B' }]);
  });

  /** 2026년 '가상 A'(답변 있음), 2027년 '가상 B', 둘 다 코드는 가상_C: 표지가 '가상 C'인 파일은 두 분야와 모두 이름이 다르다 */
  async function seedThreeNames(): Promise<(carry: boolean, confirmed?: string[], cover?: string) => DryRunResult> {
    await seed2026();
    await seed2027B();
    db.prepare(`UPDATE category SET code = '가상_C'`).run();
    const questions = [question('50.020.010', '가상 C 의 본문인가?'), qShared];
    return (carry, confirmed = [], cover = '가상 C') =>
      dryRunFromParsed(db, [pdf(2027, cover, questions)], 1, { carry, confirmed });
  }
  const conflictOf = (d: DryRunResult) => d.files[0]!.nameConflict!;

  it('물려받기를 끄고 한 확인은 켠 미리보기에 쓰이지 않는다: 그때 보이지 않은 지난 연도 분야를 새로 묻는다 (R3-11)', async () => {
    const preview = await seedThreeNames();
    const off = conflictOf(preview(false));
    expect(off).toMatchObject({ target: { name: '가상 B' }, carry: null, confirmed: false });
    const said = [off.key];
    expect(conflictOf(preview(false, said)).confirmed).toBe(true); // 같은 것을 보고 한 확인은 다시 만들어도 듣는다

    const on = preview(true, said);
    expect(conflictOf(on)).toMatchObject({ target: { name: '가상 B' }, carry: { name: '가상 A', matched: 1 }, confirmed: false });
    expect(on.carryMatched).toBe(0);
    for (const mode of ['overwrite', 'reingest', 'keep_existing'] as const) {
      await expect(commitBatch(db, on.batchId, mode, 1, {})).rejects.toBeInstanceOf(CategoryUnconfirmedError);
    }
    expect(row2027('50.010.020')).toBeUndefined();
    expect(row2027('50.020.010')!.body).toBe('가상 B 분야의 문항인가?');

    // 거꾸로도 같다: 둘 다 보고 한 확인은 물려받기를 끈 미리보기에 쓰이지 않는다
    expect(conflictOf(preview(false, [conflictOf(on).key])).confirmed).toBe(false);
    // 두 분야를 다 보고 확인하면 물려받는다
    const yes = preview(true, [conflictOf(on).key]);
    expect([conflictOf(yes).confirmed, yes.carryMatched]).toEqual([true, 1]);
    await commitBatch(db, yes.batchId, 'overwrite', 1, {});
    expect(row2027('50.010.020')).toMatchObject({ answer: '가상 A 담당자의 답변', links: 1 });
  });

  it('확인한 뒤 표지, 가져올 분야, 물려받을 분야의 이름이나 연도가 하나라도 달라지면 다시 묻는다 (R3-11)', async () => {
    const preview = await seedThreeNames();
    const said = [conflictOf(preview(true)).key];
    const rename = db.prepare(
      `UPDATE category SET name = ? WHERE cycle_id = (SELECT id FROM cycle WHERE year = ?)`,
    );
    const askedAgain = (cover?: string): boolean => conflictOf(preview(true, said, cover)).confirmed === false;
    expect(askedAgain()).toBe(false);
    expect(askedAgain('가상_C')).toBe(true); // 코드는 그대로인데 표지가 다른 파일
    rename.run('가상 D', 2027);
    expect(askedAgain()).toBe(true);
    rename.run('가상 B', 2027);
    expect(askedAgain()).toBe(false);
    rename.run('가상 E', 2026);
    expect(askedAgain()).toBe(true);
    // 이름이 같아도 물려받을 연도가 바뀌면 다른 분야다
    rename.run('가상 A', 2026);
    db.prepare(`INSERT INTO cycle (name, year, status, created_at) VALUES ('가상 연도', 2025, 'active', '2025-01-01')`).run();
    db.prepare(`UPDATE category SET cycle_id = (SELECT id FROM cycle WHERE year = 2025)
                 WHERE cycle_id = (SELECT id FROM cycle WHERE year = 2026)`).run();
    expect(conflictOf(preview(true)).carry).toMatchObject({ year: 2025, name: '가상 A' });
    expect(askedAgain()).toBe(true);
  });

  it('표지는 다른 분야인데 파일 이름만 맞은 분야도 확인하기 전에는 실행하지 않고, 답변이나 점수가 있는데 본문이 바뀔 문항 수를 알린다 (R3-13)', async () => {
    const nos = ['50.010.010', '50.010.020', '50.010.030', '50.010.040', '50.010.050'];
    await commitBatch(
      db,
      dryRunFromParsed(db, [pdf(2026, '가상 A', nos.map((no) => question(no, `가상 A 의 ${no} 문항인가?`)))], 1).batchId,
      'overwrite',
      1,
      {},
    );
    const set = (no: string, sql: string) => db.prepare(`UPDATE question SET ${sql} WHERE question_no = ?`).run(no);
    set(nos[0]!, `answer_plain = '가상 A 담당자의 답변'`);
    set(nos[1]!, `score = 4`);
    set(nos[2]!, `answer_choice = 'yes'`);
    set(nos[3]!, `answer_plain = '본문이 같은 문항의 답변'`);
    const bodies = () => db.prepare(`SELECT question_no AS no, body FROM question ORDER BY question_no`).all();
    const before = bodies();
    // 넷째는 띄어쓰기만 다르고(같은 본문), 다섯째는 답변도 점수도 없다
    const other = () => [
      pdf(
        2026,
        '가상 Z',
        nos.map((no, i) => question(no, i === 3 ? `가상 A 의  ${no}\n문항인가?` : `가상 Z 의 ${no} 문항인가?`)),
        [],
        '2026_가상 A.pdf',
      ),
    ];
    const ask = dryRunFromParsed(db, other(), 1);
    expect(ask.files[0]!.categoryMatch).toEqual({ code: '가상_A', by: 'fileName', matchedYear: 2026 });
    expect(ask.files[0]!.nameConflict).toEqual({
      key: expect.any(String) as string,
      cover: '가상 Z',
      code: '가상_A',
      target: { year: 2026, name: '가상 A', changed: 3 },
      carry: null,
      confirmed: false,
    });
    const told = ask.files[0]!.warnings.join(' ');
    expect(told).toMatch(/'가상 Z'.*파일 이름만 보고 2026년 '가상 A' 분야에 맞췄습니다.*확인하기 전에는 가져오지 않습니다.*3건/);
    expect(told).not.toContain('코드(');
    for (const mode of ['overwrite', 'reingest', 'keep_existing'] as const) {
      await expect(commitBatch(db, ask.batchId, mode, 1, {})).rejects.toBeInstanceOf(CategoryUnconfirmedError);
    }
    expect(bodies()).toEqual(before);

    const yes = dryRunFromParsed(db, other(), 1, { confirmed: [ask.files[0]!.nameConflict!.key] });
    expect(yes.files[0]!.nameConflict!.confirmed).toBe(true);
    expect((await commitBatch(db, yes.batchId, 'overwrite', 1, {})).updated).toBe(5);
    expect(db.prepare(`SELECT code, name FROM category`).all()).toEqual([{ code: '가상_A', name: '가상 A' }]);
  });

  it('파일 이름으로 맞춰도 표지를 읽지 못했거나 표기만 다른 이름이면 묻지 않는다 (R3-13)', async () => {
    await seed2026();
    const noCover = pdf(2026, '', [qA, qShared], [], '가상 A.pdf');
    noCover.parse.categoryName = null;
    for (const file of [noCover, pdf(2026, '가상 A[공통]', [qA, qShared], [], '가상 A.pdf')]) {
      const dry = dryRunFromParsed(db, [file], 1);
      expect([dry.files[0]!.categoryMatch.by, dry.files[0]!.nameConflict]).toEqual(['fileName', null]);
      expect(dry.files[0]!.warnings.join(' ')).toContain("파일 이름으로 '가상 A' 분야에 맞췄습니다");
      expect((await commitBatch(db, dry.batchId, 'overwrite', 1, {})).unchanged).toBe(2);
    }
  });

  it('표기만 다른 이름(띄어쓰기, 기호, 끝의 대괄호 꼬리)은 묻지 않는다', async () => {
    const parse = pdf(2026, '가상분야[공통]', [qShared]);
    parse.parse.categoryCode = '가상분야'; // 예전 규칙의 코드(파일 이름)와 표지 분야명
    await commitBatch(db, dryRunFromParsed(db, [parse], 1).batchId, 'overwrite', 1, {});
    for (const cover of ['가상분야[공통]', '가상 분야 (공통)', '가상분야']) {
      const f = dryRunFromParsed(db, [pdf(2027, cover, [qShared])], 1).files[0]!;
      expect([cover, f.categoryMatch.by, f.nameConflict, f.carryMatched]).toEqual([cover, 'coverName', null, 1]);
    }
    // 대괄호 안이 서로 다르면 다른 분야다: 새 분야로 만들고 물려받지 않는다
    const f = dryRunFromParsed(db, [pdf(2027, '가상분야[특수]', [qShared])], 1).files[0]!;
    expect([f.categoryMatch.by, f.carryMatched]).toEqual(['new', 0]);
  });
});

describe('물려받은 문항이 정정본에서 또 바뀌면 다시 재확인한다', () => {
  const NOS = ['50.010.010', '50.010.020', '50.010.030'] as const;
  /** 본문 셋: 첫째는 개정표가 침묵, 둘째는 개정표 수정, 셋째는 지난 연도와 같음 */
  const y2027 = (bodies: [string, string, string], table: RevisionRow['kind'] = 'modified') =>
    pdf(
      2027,
      '가상 분야',
      NOS.map((no, i) => question(no, bodies[i]!)),
      [{ kind: table, questionNo: NOS[1], note: table === 'new' ? '신규 문항' : '설명 수정' }],
    );
  const LAST_YEAR = ['첫째 문항인가?', '둘째 문항인가?', '셋째 문항인가?'] as [string, string, string];

  const rows = () =>
    (
      db
        .prepare(
          `SELECT q.question_no AS no, q.needs_recheck AS recheck, q.answer_plain AS answer, q.row_version AS ver,
                  (SELECT COUNT(*) FROM question_link l WHERE l.question_id = q.id) AS links
             FROM question q JOIN category c ON c.id = q.category_id JOIN cycle cy ON cy.id = c.cycle_id
            WHERE cy.year = 2027 ORDER BY q.question_no`,
        )
        .all() as Array<{ no: string; recheck: number; answer: string | null; ver: number; links: number }>
    );
  const flagged = () => rows().filter((r) => r.recheck === 1).map((r) => r.no);
  const resolveAll = () => db.prepare(`UPDATE question SET needs_recheck = 0`).run(); // 담당자가 재확인을 마침

  async function carry2027(): Promise<void> {
    await commitBatch(
      db,
      dryRunFromParsed(db, [pdf(2026, '가상 분야', NOS.map((no, i) => question(no, LAST_YEAR[i]!)))], 1).batchId,
      'overwrite',
      1,
      {},
    );
    for (const { id } of db.prepare(`SELECT id FROM question`).all() as Array<{ id: number }>) {
      db.prepare(`UPDATE question SET answer_plain = '작년 답변' WHERE id = ?`).run(id);
      db.prepare(
        `INSERT INTO question_link (question_id, url, label, sort, created_by, created_at)
         VALUES (?, 'http://intranet/evidence', '근거', 1, 1, '2026-01-01T00:00:00.000Z')`,
      ).run(id);
    }
    const first = y2027(['첫째가 바뀌었는가?', '둘째가 바뀌었는가?', LAST_YEAR[2]]);
    await commitBatch(db, dryRunFromParsed(db, [first], 1).batchId, 'keep_existing', 1, {});
    expect(flagged()).toEqual([NOS[0], NOS[1]]);
    resolveAll();
  }

  for (const mode of ['reingest', 'overwrite'] as const) {
    /** 미리보기가 알린 문항과 실제로 재확인이 붙은 문항이 같아야 한다 */
    const apply = async (file: ParsedFileInput): Promise<string[]> => {
      const dry = dryRunFromParsed(db, [file], 1);
      const told = dry.files[0]!.diff.recheckByMode[mode];
      const r = await commitBatch(db, dry.batchId, mode, 1, {});
      expect(flagged()).toEqual(told);
      expect(r.updated).toBe(dry.files[0]!.diff.update);
      return told;
    };

    it(`${mode}: 본문이 또 바뀐 문항만 재확인이 붙고, 답변과 근거는 남으며, 같은 정정본을 다시 반영하면 붙지 않는다`, async () => {
      await carry2027();
      // 첫째와 둘째는 같은 표시(침묵, 같은 수정 사유)인 채 본문이 또 바뀌고, 셋째는 공백만 다르다
      const fixed = y2027(['첫째가 또 바뀌었는가?', '둘째가 또 바뀌었는가?', '셋째  문항인가?\n']);
      expect(await apply(fixed)).toEqual([NOS[0], NOS[1]]);
      expect(rows().map((r) => [r.answer, r.links])).toEqual(NOS.map(() => ['작년 답변', 1]));

      resolveAll();
      const before = rows();
      expect(await apply(fixed)).toEqual([]);
      expect(rows()).toEqual(before);

      // 지난 연도 본문으로 되돌아가도, 그 사이 답변을 고쳤을 수 있으니 다시 본다
      expect(await apply(y2027([LAST_YEAR[0], '둘째가 또 바뀌었는가?', '셋째  문항인가?\n']))).toEqual([NOS[0]]);
    });

    it(`${mode}: 개정표에서 신규로 바뀐 물려받은 문항은 본문이 같아도 재확인이 붙는다`, async () => {
      await carry2027();
      const asNew = y2027(['첫째가 바뀌었는가?', '둘째가 바뀌었는가?', LAST_YEAR[2]], 'new');
      expect(await apply(asNew)).toEqual([NOS[1]]);
      resolveAll();
      expect(await apply(asNew)).toEqual([]);
    });
  }
});

describe('읽어 낸 문항이 없는 묶음(스캔본, 잘못 올린 지침서)은 연도도 스냅샷도 만들지 않는다', () => {
  const blank = (fileName: string): ParsedFileInput => pdf(null, '가상 분야', [], [], fileName);
  const cycles = () => db.prepare(`SELECT id, year FROM cycle ORDER BY id`).all();
  const pinLogs = () => db.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity = 'app_setting'`).get();

  /** 문항이 없는 묶음을 2028년으로 골라 실행한다. 바뀐 것이 없어야 한다 */
  async function runBlank2028(): Promise<void> {
    const backupDir = path.join(tmp, 'backups');
    const before = { cycles: cycles(), active: getActiveCycle(db), pins: pinLogs() };
    const dry = dryRunFromParsed(db, [blank('스캔본.pdf'), blank('지침서.pdf')], 1, { year: 2028 });
    expect(dry.targetYear).toBe(2028);
    const r = await commitBatch(db, dry.batchId, 'keep_existing', 1, { backupDir });
    expect(r).toMatchObject({ created: 0, updated: 0, unchanged: 0, categoriesCreated: 0, snapshotFile: null, cycleId: 0 });
    // 건너뛴 파일과 이유는 그대로 알리고, 실행한 배치로 남긴다
    expect(r.skipped).toEqual(
      ['스캔본.pdf', '지침서.pdf'].map((fileName) => ({
        fileName,
        questionNo: '-',
        reason: '읽어 낸 문항이 없어 파일을 건너뜀',
      })),
    );
    expect(db.prepare(`SELECT dry_run, snapshot_file FROM import_batch WHERE id = ?`).get(dry.batchId)).toEqual({
      dry_run: 0,
      snapshot_file: null,
    });
    expect({ cycles: cycles(), active: getActiveCycle(db), pins: pinLogs() }).toEqual(before);
    expect(fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : []).toEqual([]);
  }

  it('첫 설치 직후(현재 연도가 비어 있음): 새 연도를 만들지 않고 현재 연도도 그대로다', async () => {
    db.prepare(
      `INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사', 'active', 2026, '2026-01-01')`,
    ).run();
    await runBlank2028();
  });

  it('문항이 있는 연도를 쓰는 중에도 새 연도를 만들지 않는다', async () => {
    await commitBatch(
      db,
      dryRunFromParsed(db, [pdf(2026, '가상 분야', [question('50.010.010', '가상 문항인가?')])], 1).batchId,
      'overwrite',
      1,
      {},
    );
    await runBlank2028();
  });

  it('연도 없는 묶음도 현재 연도를 새로 만들지 않는다', async () => {
    expect(cycles()).toEqual([]);
    const r = await commitBatch(db, dryRunFromParsed(db, [blank('스캔본.pdf')], 1).batchId, 'overwrite', 1, {});
    expect(r).toMatchObject({ created: 0, cycleId: 0 });
    expect(cycles()).toEqual([]);
  });

  it('읽어 낸 문항이 있는 파일이 하나라도 있으면 전과 같이 연도를 만들고 스냅샷을 남긴다', async () => {
    const files = [blank('스캔본.pdf'), pdf(2028, '가상 분야', [question('50.010.010', '가상 문항인가?')])];
    const backupDir = path.join(tmp, 'backups');
    const r = await commitBatch(db, dryRunFromParsed(db, files, 1).batchId, 'keep_existing', 1, { backupDir });
    expect(r).toMatchObject({ created: 1, categoriesCreated: 1 });
    expect(r.skipped).toHaveLength(1);
    expect(getActiveCycle(db)).toMatchObject({ id: r.cycleId, year: 2028 });
    expect(fs.readdirSync(backupDir)).toEqual([path.basename(r.snapshotFile!)]);
  });
});

describe('연도 없이 만든 미리보기는 그때의 현재 연도로만 실행된다', () => {
  let c2026: number;
  let c2027: number;
  beforeEach(async () => {
    const cycle = db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', ?, '2026-01-01')`);
    c2026 = Number(cycle.run('2026년 심사', 2026).lastInsertRowid);
    setActiveCycle(db, c2026, { actorId: 1, actorKind: 'user' });
    c2027 = Number(cycle.run('2027년 심사', 2027).lastInsertRowid);
  });
  const switchTo = (id: number) => setActiveCycle(db, id, { actorId: 1, actorKind: 'user' });
  /** 고른 연도도 PDF 연도도 없는 미리보기(API 호출, 명령줄 도구): 어느 연도에도 없는 새 분야 */
  const yearless = () =>
    dryRunFromParsed(db, [pdf(null, '가상 새 분야', [question('50.010.010', '가상 문항인가?')])], 1).batchId;
  const categories = () => db.prepare(`SELECT cycle_id AS cycle, name FROM category`).all();

  it('미리보기 뒤에 현재 연도가 바뀌면 다른 연도에 넣지 않고 거부하며, 되돌리면 실행된다', async () => {
    const backupDir = path.join(tmp, 'backups');
    const id = yearless();
    switchTo(c2027);
    const run = commitBatch(db, id, 'keep_existing', 1, { backupDir });
    await expect(run).rejects.toBeInstanceOf(StalePreviewError);
    await expect(run).rejects.toThrow(/현재 연도가 바뀌었습니다/);
    expect(categories()).toEqual([]);
    expect(fs.existsSync(backupDir)).toBe(false); // 스냅샷도 뜨지 않는다

    switchTo(c2026);
    expect((await commitBatch(db, id, 'keep_existing', 1, {})).cycleId).toBe(c2026);
    expect(categories()).toEqual([{ cycle: c2026, name: '가상 새 분야' }]);
  });

  it('스냅샷을 뜨는 사이에 현재 연도가 바뀌어도 거부한다', async () => {
    const id = yearless();
    const switching = withBackup(db, async (dest) => {
      switchTo(c2027);
      return db.backup(dest);
    });
    await expect(
      commitBatch(switching, id, 'keep_existing', 1, { backupDir: path.join(tmp, 'backups') }),
    ).rejects.toBeInstanceOf(StalePreviewError);
    expect(categories()).toEqual([]);
  });

  it('실행한 배치를 다시 실행하면 같은 연도에서는 변동이 없고, 현재 연도가 바뀐 뒤에는 거부한다', async () => {
    const id = yearless();
    await commitBatch(db, id, 'overwrite', 1, {});
    expect(await commitBatch(db, id, 'overwrite', 1, {})).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    switchTo(c2027);
    await expect(commitBatch(db, id, 'overwrite', 1, {})).rejects.toBeInstanceOf(StalePreviewError);
    expect(categories()).toHaveLength(1);
  });

  it('연도를 정한 미리보기는 현재 연도가 바뀌어도 그 연도로 실행된다', async () => {
    const id = dryRunFromParsed(db, [pdf(2026, '가상 새 분야', [question('50.010.010', '가상 문항인가?')])], 1).batchId;
    switchTo(c2027);
    expect((await commitBatch(db, id, 'keep_existing', 1, {})).cycleId).toBe(c2026);
  });
});

describe('한 연도에 주기가 둘이면 화면이 보이는 주기(현재 주기, 아니면 나중에 만든 주기)로 가져오고 물려받는다 (R3-17)', () => {
  let first: number;
  let second: number;
  const file = (year: number, name: string, body: string) => [pdf(year, name, [question('50.010.010', body)])];
  const switchTo = (id: number) => setActiveCycle(db, id, { actorId: 1, actorKind: 'user' });
  /** 결과 요약, 확인 필요, 기관 정보, 검색이 ?year=2026 으로 여는 주기 */
  const shown = () => (resolveCycleScope(db, { year: '2026' }) as { cycle: { id: number } }).cycle.id;
  const bodies = () =>
    db
      .prepare(`SELECT c.cycle_id AS cycle, q.body FROM question q JOIN category c ON c.id = q.category_id ORDER BY q.id`)
      .all();

  beforeEach(async () => {
    const cycle = db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', 2026, '2026-01-01')`);
    first = Number(cycle.run('2026년 심사').lastInsertRowid);
    switchTo(first);
    await commitBatch(db, dryRunFromParsed(db, file(2026, '가상 분야', '첫 본문인가?'), 1).batchId, 'overwrite', 1, {});
    second = Number(cycle.run('2026년 심사(둘째)').lastInsertRowid);
  });

  it('현재 주기가 그 연도면 그 주기의 문항을 갱신한다: 나중에 만든 같은 연도의 주기에 새로 넣지 않는다', async () => {
    const dry = dryRunFromParsed(db, file(2026, '가상 분야', '고친 본문인가?'), 1);
    expect(dry.files[0]!.diff).toMatchObject({ create: 0, update: 1 });
    expect((await commitBatch(db, dry.batchId, 'overwrite', 1, {})).cycleId).toBe(first);
    expect(shown()).toBe(first);
    expect(bodies()).toEqual([{ cycle: first, body: '고친 본문인가?' }]);

    switchTo(second);
    const other = dryRunFromParsed(db, file(2026, '가상 분야', '둘째 본문인가?'), 1);
    expect(other.files[0]!.diff).toMatchObject({ create: 1, update: 0 });
    expect((await commitBatch(db, other.batchId, 'overwrite', 1, {})).cycleId).toBe(second);
    expect(shown()).toBe(second);
  });

  it('현재 주기가 다른 연도면 나중에 만든 주기로 가져온다', async () => {
    const next = db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2027년 심사', 'active', 2027, '2027-01-01')`);
    switchTo(Number(next.run().lastInsertRowid));
    const dry = dryRunFromParsed(db, file(2026, '가상 분야', '둘째 본문인가?'), 1);
    expect(dry.files[0]!.diff).toMatchObject({ create: 1, update: 0 });
    expect((await commitBatch(db, dry.batchId, 'overwrite', 1, {})).cycleId).toBe(second);
    expect(shown()).toBe(second);
  });

  it('물려받을 지난 연도도 같은 순서로 고른다', async () => {
    switchTo(second);
    await commitBatch(db, dryRunFromParsed(db, file(2026, '가상 분야', '둘째 본문인가?'), 1).batchId, 'overwrite', 1, {});
    const source = () => dryRunFromParsed(db, file(2027, '가상 분야', '새해 본문인가?'), 1).carrySourceCycleId;
    expect(source()).toBe(second);
    switchTo(first);
    expect(source()).toBe(first);
  });

  it('미리보기 뒤에 현재 주기가 같은 연도의 다른 주기로 바뀌면 그 주기에 넣지 않고 거부한다', async () => {
    const { batchId } = dryRunFromParsed(db, file(2026, '가상 새 분야', '새 본문인가?'), 1); // 어느 주기에도 없는 분야
    switchTo(second);
    await expect(commitBatch(db, batchId, 'overwrite', 1, {})).rejects.toBeInstanceOf(StalePreviewError);
    expect(bodies()).toHaveLength(1);
    switchTo(first);
    expect((await commitBatch(db, batchId, 'overwrite', 1, {})).cycleId).toBe(first);
  });
});

describe('주기가 하나도 없던 DB 에서 연도 없이 만든 미리보기 (R2-21)', () => {
  it('그 사이 다른 가져오기가 첫 연도를 만들면, 그 연도에 넣지 않고 거부한다', async () => {
    const yearless = dryRunFromParsed(db, [pdf(null, '가상 새 분야', [question('50.010.010', '가상 문항인가?')])], 1);
    const other = dryRunFromParsed(db, [pdf(2029, '가상 다른 분야', [question('60.010.010', '다른 문항인가?')])], 1);
    await commitBatch(db, other.batchId, 'overwrite', 1, {});
    const run = commitBatch(db, yearless.batchId, 'overwrite', 1, {});
    await expect(run).rejects.toBeInstanceOf(StalePreviewError);
    await expect(run).rejects.toThrow(/현재 연도가 바뀌었습니다/);
    expect(db.prepare(`SELECT name FROM category`).pluck().all()).toEqual(['가상 다른 분야']);
  });

  it('연도를 정한 미리보기는 그 사이 다른 가져오기가 그 연도를 만들어도 그 연도로 실행된다', async () => {
    const [a, b] = ['가상 분야 하나', '가상 분야 둘'].map((name, i) =>
      dryRunFromParsed(db, [pdf(2029, name, [question(`${i + 5}0.010.010`, `${name} 문항인가?`)])], 1),
    );
    const { cycleId } = await commitBatch(db, a!.batchId, 'overwrite', 1, {});
    expect(await commitBatch(db, b!.batchId, 'overwrite', 1, {})).toMatchObject({ cycleId, created: 1 });
  });
});

describe('스냅샷을 뜨는 동안의 취소와 만료: 취소됐다고 답한 미리보기가 실행되지 않는다', () => {
  let backupDir: string;
  let id: number;
  beforeEach(() => {
    backupDir = path.join(tmp, 'backups');
    id = dryRunFromParsed(db, [pdf(2026, '가상 분야', [question('50.010.010', '가상 문항인가?')])], 1).batchId;
  });
  /** 스냅샷을 뜨는 도중에 act 를 한다(그 사이 다른 요청이 들어온 것) */
  const during = (act: () => void) =>
    withBackup(db, async (dest) => {
      await db.backup(dest);
      act();
    });
  const batch = () => {
    const row = db.prepare(`SELECT dry_run, summary_json FROM import_batch WHERE id = ?`).get(id) as {
      dry_run: number;
      summary_json: string;
    };
    const summary = JSON.parse(row.summary_json) as { files?: unknown[]; discarded?: { reason: string } };
    return { dryRun: row.dry_run, files: summary.files?.length ?? 0, discarded: summary.discarded?.reason ?? null };
  };
  const questions = () => (db.prepare(`SELECT COUNT(*) AS n FROM question`).get() as { n: number }).n;

  it('실행 중인 미리보기의 취소는 거절하고(false) 실행을 마친다: 실행을 누르고 화면을 떠난 경우', async () => {
    let cancelled: boolean | null = null;
    const r = await commitBatch(during(() => (cancelled = discardPreview(db, id, 1))), id, 'keep_existing', 1, { backupDir });
    expect(cancelled).toBe(false);
    expect(r.created).toBe(1);
    expect(batch()).toEqual({ dryRun: 0, files: 1, discarded: null });
  });

  it('실행 중에 하루가 지나도 만료시키지 않는다(다른 사람이 만든 미리보기가 만료를 돌림)', async () => {
    const later = Date.now() + PREVIEW_TTL_MS + 60_000;
    let expired = -1;
    const r = await commitBatch(during(() => (expired = expireOldPreviews(db, later))), id, 'keep_existing', 1, { backupDir });
    expect(expired).toBe(0);
    expect(r.created).toBe(1);
    expect(batch()).toEqual({ dryRun: 0, files: 1, discarded: null });
  });

  it('그래도 배치가 지워졌으면(다른 프로세스) 스냅샷 뒤에 다시 보고 아무것도 쓰지 않는다', async () => {
    const wipe = () =>
      db
        .prepare(`UPDATE import_batch SET summary_json = ? WHERE id = ?`)
        .run(JSON.stringify({ discarded: { at: '2026-01-01T00:00:00.000Z', reason: 'cancel' } }), id);
    await expect(commitBatch(during(wipe), id, 'keep_existing', 1, { backupDir })).rejects.toBeInstanceOf(PreviewDiscardedError);
    expect(questions()).toBe(0);
    expect(batch()).toEqual({ dryRun: 1, files: 0, discarded: 'cancel' }); // 취소 표시가 그대로 남는다
  });

  it('실행이 실패한 미리보기는 다시 취소할 수 있다', async () => {
    const failing = withBackup(db, async () => {
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    });
    await expect(commitBatch(failing, id, 'keep_existing', 1, { backupDir })).rejects.toThrow(/disk is full/);
    expect(discardPreview(db, id, 1)).toBe(true);
    expect(batch()).toEqual({ dryRun: 1, files: 0, discarded: 'cancel' });
  });
});

describe('저장된 값이 PDF 와 다른 문항: 같은 PDF 를 다시 반영해도 마친 재확인을 되살리거나 버전을 올리지 않는다', () => {
  type Sub = Array<[label: string, maxScore: number]>;
  const NO = '50.010.010';
  const TABLE: Sub = [
    ['가', 2],
    ['나', 2],
  ];
  const file = (maxScore: number | null, sub: Sub | null = null, body = '가상 세부 문항인가?'): ParsedFileInput =>
    pdf(2026, '가상 분야', [
      {
        ...question(NO, body, maxScore),
        ...(sub ? { subItems: sub.map(([label, max]) => ({ label, maxScore: max })) } : {}),
      },
    ]);

  const row = () =>
    db
      .prepare(
        `SELECT id, max_score AS max, scoring_mode AS mode, needs_recheck AS recheck, row_version AS ver FROM question`,
      )
      .get() as { id: number; max: number; mode: string; recheck: number; ver: number };
  const live = () =>
    db
      .prepare(`SELECT label, max_score AS max FROM question_criterion WHERE deleted_at IS NULL ORDER BY sort, id`)
      .all()
      .map((c) => Object.values(c as object));
  /** 담당자가 '확인 필요'에서 재확인을 마침(routes/review.ts 와 같은 갱신) */
  const resolve = () => db.prepare(`UPDATE question SET needs_recheck = 0, row_version = row_version + 1`).run();

  /**
   * 미리보기를 만들어 실행하고, 둘이 같은 수를 말하는지 본다. 배점까지 바꾸는 덮어쓰기는 미리보기의 갱신 수(문항 설명만
   * 새로 반영 기준)와 기준이 달라 수는 견주지 않는다.
   */
  async function apply(f: ParsedFileInput, mode: 'reingest' | 'overwrite') {
    const before = row();
    const dry = dryRunFromParsed(db, [f], 1);
    const d = dry.files[0]!.diff;
    const r = await commitBatch(db, dry.batchId, mode, 1, {});
    const after = row();
    const flagged = before.recheck === 0 && after.recheck === 1 ? [NO] : [];
    expect(d.recheckByMode[mode]).toEqual(flagged);
    expect(r.rechecked.map((x) => x.questionNo)).toEqual(flagged);
    expect(d.criteriaDifferByMode[mode]).toEqual(r.criteriaDiffer.map((x) => x.questionNo));
    if (mode === 'reingest' || after.max === before.max) {
      expect({ update: d.update, unchanged: d.unchanged }).toEqual({ update: r.updated, unchanged: r.unchanged });
    }
    return { updated: r.updated, recheck: after.recheck, bumped: after.ver - before.ver, differ: r.criteriaDiffer.length };
  }
  const QUIET = { updated: 0, recheck: 0, bumped: 0 };
  const RAISED = { updated: 1, recheck: 1, bumped: 1 };
  const first = async (f: ParsedFileInput) => {
    await commitBatch(db, dryRunFromParsed(db, [f], 1).batchId, 'overwrite', 1, {});
  };

  for (const mode of ['reingest', 'overwrite'] as const) {
    it(`${mode}: 담당자가 세부항목 이름을 고친 문항은 몇 번을 다시 반영해도 그대로이고, PDF 의 표가 바뀌면 한 번만 알린다`, async () => {
      await first(file(4, TABLE));
      expect(row()).toMatchObject({ mode: 'composite', recheck: 0 });
      db.prepare(`UPDATE question_criterion SET label = '가(수정)' WHERE label = '가'`).run(); // scoring.ts 의 PATCH 와 같다
      for (let i = 0; i < 2; i++) expect(await apply(file(4, TABLE), mode)).toEqual({ ...QUIET, differ: 1 });

      const changed = file(4, [
        ['가', 1],
        ['나', 3],
      ]);
      expect(await apply(changed, mode)).toEqual({ ...RAISED, differ: 1 });
      resolve();
      for (let i = 0; i < 2; i++) expect(await apply(changed, mode)).toEqual({ ...QUIET, differ: 1 });
      expect(live()).toEqual([
        ['가(수정)', 2],
        ['나', 2],
      ]); // 담당자가 고친 세부항목은 덮어쓰지 않는다
    });

    it(`${mode}: 담당자가 세부항목을 모두 지운 문항에 같은 PDF 의 표를 되살리지 않고, 표가 바뀐 PDF 는 넣는다`, async () => {
      await first(file(4, TABLE));
      db.prepare(`UPDATE question_criterion SET deleted_at = '2026-02-01T00:00:00.000Z'`).run();
      db.prepare(`UPDATE question SET scoring_mode = 'simple'`).run();
      expect(await apply(file(4, TABLE), mode)).toEqual({ ...QUIET, differ: 1 });
      expect(row().mode).toBe('simple');
      expect(live()).toEqual([]);

      await commitBatch(db, dryRunFromParsed(db, [file(4, [['다', 4]])], 1).batchId, mode, 1, {});
      expect(live()).toEqual([['다', 4]]);
    });

    it(`${mode}: 합계가 배점과 다른 세부항목표도 한 번만 알린다`, async () => {
      await first(file(4));
      const wrong = file(4, [
        ['가', 2],
        ['나', 3],
      ]);
      expect(await apply(wrong, mode)).toEqual({ ...RAISED, differ: 0 });
      resolve();
      expect(await apply(wrong, mode)).toEqual({ ...QUIET, differ: 0 });
    });

    it(`${mode}: 재확인이 아직 켜져 있을 때 반영한 PDF 도 알린 것으로 친다(그 뒤에 재확인을 마침)`, async () => {
      await first(file(4, TABLE));
      db.prepare(`UPDATE question SET needs_recheck = 1`).run(); // 다른 이유로 켜져 있음
      const changed = file(4, [
        ['가', 1],
        ['나', 3],
      ]);
      expect(await apply(changed, mode)).toEqual({ updated: 1, recheck: 1, bumped: 1, differ: 1 });
      resolve();
      expect(await apply(changed, mode)).toEqual({ ...QUIET, differ: 1 });
    });
  }

  it('reingest: 지켜 둔 배점이 PDF 와 다르면 한 번만 알리고, PDF 의 배점이 또 바뀌면 다시 알린다', async () => {
    await first(file(4));
    expect(await apply(file(5), 'reingest')).toEqual({ ...RAISED, differ: 0 });
    resolve();
    for (let i = 0; i < 2; i++) expect(await apply(file(5), 'reingest')).toEqual({ ...QUIET, differ: 0 });
    // 본문만 바뀐 정정본: 문항은 갱신하지만, 이미 본 배점 차이로 재확인을 켜지 않는다
    expect(await apply(file(5, null, '고친 가상 문항인가?'), 'reingest')).toEqual({ updated: 1, recheck: 0, bumped: 1, differ: 0 });
    expect(await apply(file(5, null, '고친 가상 문항인가?'), 'reingest')).toEqual({ ...QUIET, differ: 0 });
    expect(await apply(file(6, null, '고친 가상 문항인가?'), 'reingest')).toEqual({ ...RAISED, differ: 0 });
    expect(row().max).toBe(4);
  });

  it('덮어쓰기로 배점이 바뀌는데 담당자가 고친 세부항목이 남으면, 전에 본 표라도 다시 알린다(합계가 새 배점과 어긋난다)', async () => {
    await first(file(4, TABLE));
    db.prepare(`UPDATE question_criterion SET label = '가(수정)' WHERE label = '가'`).run();
    const bigger = file(6, [
      ['가', 3],
      ['나', 3],
    ]);
    expect(await apply(bigger, 'reingest')).toMatchObject({ updated: 1, recheck: 1 }); // 배점 4를 지킴
    resolve();
    expect(await apply(bigger, 'overwrite')).toEqual({ ...RAISED, differ: 1 }); // 배점이 6이 되고 세부항목 합은 4
    resolve();
    expect(await apply(bigger, 'overwrite')).toEqual({ ...QUIET, differ: 1 });
  });

  it('덮어쓰기로 합산 문항의 배점이 바뀌면, 세부항목표가 없는 PDF 여도 남는 세부항목의 합계를 새 배점과 견준다 (R3-12)', async () => {
    await first(file(4, TABLE)); // 세부항목 2 + 2, 아직 채점 전
    expect(await apply(file(8), 'overwrite')).toEqual({ ...RAISED, differ: 0 }); // 모두 만점을 주어도 4/8
    expect(row()).toMatchObject({ max: 8, mode: 'composite' });
    resolve();
    expect(await apply(file(8), 'overwrite')).toEqual({ ...QUIET, differ: 0 }); // 배점이 그대로면 다시 알리지 않는다
    expect(await apply(file(4), 'overwrite')).toEqual({ updated: 1, recheck: 0, bumped: 1, differ: 0 }); // 합계와 같다
    expect(await apply(file(3), 'overwrite')).toEqual({ ...RAISED, differ: 0 });
    resolve();
    expect(await apply(file(null), 'overwrite')).toEqual({ ...RAISED, differ: 0 }); // 배점을 읽지 못함
  });

  it('그 합계는 합산에 쓰는 항목만 센다: 하위 항목이 있는 항목과 지운 항목은 빼고 (R3-12)', async () => {
    await first(file(4, TABLE));
    const parent = db.prepare(`SELECT id FROM question_criterion WHERE label = '가'`).pluck().get() as number;
    const add = db.prepare(
      `INSERT INTO question_criterion (question_id, parent_id, sort, label, max_score, deleted_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    add.run(row().id, parent, 1, '가의 첫째', 1, null);
    add.run(row().id, parent, 2, '가의 둘째', 1, null);
    add.run(row().id, null, 3, '지운 항목', 2, '2026-02-01T00:00:00.000Z');
    expect(await apply(file(6), 'overwrite')).toEqual({ ...RAISED, differ: 0 }); // 1 + 1 + 2 = 4
    resolve();
    expect(await apply(file(4), 'overwrite')).toEqual({ updated: 1, recheck: 0, bumped: 1, differ: 0 });
  });

  it('배점을 넘은 점수가 재확인 없이 남아 있던 예전 자료는, 같은 PDF 를 덮어써도 미리보기가 알린 대로 한 번 재확인을 붙인다 (R3-12)', async () => {
    await first(file(4));
    db.prepare(`UPDATE question SET answer_choice = 'yes', score = 5`).run(); // 1.7.1 은 이런 문항의 재확인도 끌 수 있었다
    for (const flagged of [[NO], []]) {
      const dry = dryRunFromParsed(db, [file(4)], 1);
      expect(dry.files[0]!.diff.recheckByMode.overwrite).toEqual(flagged);
      const r = await commitBatch(db, dry.batchId, 'overwrite', 1, {});
      expect(r.rechecked.map((x) => x.questionNo)).toEqual(flagged);
      expect(row().recheck).toBe(1);
    }
  });

  it('분야코드를 적지 않던 예전 배치로 들인 문항도 같은 PDF 로 알아본다', async () => {
    const old = { ...file(4, TABLE), fileName: '가상_분야.pdf' };
    await first(old);
    const batch = db.prepare(`SELECT id, summary_json AS json FROM import_batch`).get() as { id: number; json: string };
    const summary = JSON.parse(batch.json) as { files: Array<{ resolvedCategoryCode?: string }> };
    for (const f of summary.files) delete f.resolvedCategoryCode;
    db.prepare(`UPDATE import_batch SET summary_json = ? WHERE id = ?`).run(JSON.stringify(summary), batch.id);
    db.prepare(`UPDATE question_criterion SET label = '가(수정)' WHERE label = '가'`).run();
    expect(await apply(old, 'reingest')).toEqual({ ...QUIET, differ: 1 });
  });
});
