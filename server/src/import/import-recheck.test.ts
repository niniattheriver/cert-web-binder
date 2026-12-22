// 가져오기의 재확인 표시와 미리보기 건수(G3-1, G3-5 ~ G3-9): 미리보기가 알린 것과 실행 결과가 같아야 한다.
// 가상 분야와 가상 문항만 쓴다. DB 는 :memory: 에 전체 마이그레이션을 적용한 것.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import type { ParsedQuestion, RevisionRow } from '../pdf/question-parser/types.js';
import { commitBatch, dryRunFromParsed, type DryRunOptions, type ImportMode, type ParsedFileInput } from './question-pdf-service.js';

const NO = '80.010.010';
const NO2 = '80.010.020';
const MODES = ['overwrite', 'keep_existing', 'reingest'] as const;

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role) VALUES ('tester', 'x', '테스터', 'editor')`).run();
});
afterEach(() => db.close());

const q = (questionNo: string, body: string, maxScore: number | null = 5, more: Partial<ParsedQuestion> = {}): ParsedQuestion => ({
  questionNo,
  body,
  maxScore,
  allowNa: false,
  ...more,
});
function pdf(questions: ParsedQuestion[], revisionSummary: RevisionRow[] = [], year = 2026, cover = '가상 관리', fileName = '가상.pdf'): ParsedFileInput {
  return {
    fileName,
    parse: { categoryCode: null, categoryName: cover, editionYear: year, revisionSummary, questions, warnings: [] },
  };
}
const dry = (f: ParsedFileInput, opts: DryRunOptions = {}) => dryRunFromParsed(db, [f], 1, opts);

/** 미리보고 실행한다. 고른 방식의 건수와 재확인 목록이 결과와 같은지 본다. 새로 재확인이 붙은 문항번호를 준다 */
async function run(f: ParsedFileInput, mode: ImportMode): Promise<string[]> {
  const d = dry(f).files[0]!.diff;
  const r = await commitBatch(db, dry(f).batchId, mode, 1, {});
  const flagged = r.rechecked.map((x) => x.questionNo);
  expect(d.recheckByMode[mode]).toEqual(flagged);
  expect({ create: d.create, ...d.countsByMode[mode] }).toEqual({ create: r.created, update: r.updated, unchanged: r.unchanged });
  return flagged;
}
const row = (no = NO) =>
  db
    .prepare(
      `SELECT q.id, q.body, q.max_score AS max, q.answer_choice AS choice, q.score, q.answer_plain AS answer, q.reviewed,
              q.needs_recheck AS recheck, q.revision_status AS status, q.row_version AS ver
         FROM question q WHERE q.question_no = ? ORDER BY q.id DESC LIMIT 1`,
    )
    .get(no) as Record<string, unknown> & { id: number };
/** 담당자가 '확인 필요'에서 재확인을 마침 */
const resolve = () => db.prepare(`UPDATE question SET needs_recheck = 0, row_version = row_version + 1`).run();
const work = (set: string, no = NO) => db.prepare(`UPDATE question SET ${set} WHERE question_no = ?`).run(no);

describe('새로 만들 문항의 재확인도 미리보기가 알린다 (G3-1)', () => {
  it('이미 있는 문항과 새 문항이 섞인 파일: 두 문항 모두 배점 변경을 예고한다', async () => {
    await run(pdf([q(NO, '장비를 점검하는가?', 4)]), 'overwrite');
    work(`answer_choice = 'yes', score = 4`);
    const mixed = pdf(
      [q(NO, '장비를 점검하는가?', 6), q(NO2, '일지를 쓰는가?', 2)],
      [NO, NO2].map((questionNo) => ({ kind: 'modified', questionNo, note: '배점 변경' })),
    );
    expect(dry(mixed).files[0]!.diff.recheckByMode).toEqual({ overwrite: [NO, NO2], keep_existing: [NO2], reingest: [NO, NO2] });
    expect(await run(mixed, 'overwrite')).toEqual([NO, NO2]);
  });

  for (const mode of MODES) {
    it(`${mode}: 물려받을 수정 문항과 배점이 맞지 않는 세부항목표를 예고하고, 신규 문항과 물려받기를 끈 때는 예고하지 않는다`, async () => {
      const nos = [NO, NO2, '80.010.030', '80.010.040'];
      await run(pdf(nos.map((no) => q(no, `${no} 지난 문항인가?`))), 'overwrite');
      const next = pdf(
        [
          q(nos[0]!, '바뀐 문항인가?'), // 개정표에 없지만 지난 연도와 다르다
          q(nos[1]!, `${nos[1]} 지난 문항인가?`),
          q(nos[2]!, '번호만 같은 새 문항인가?'),
          q(nos[3]!, `${nos[3]} 지난 문항인가?`, 5, { subItems: [{ label: '가', maxScore: 4 }] }),
        ],
        [{ kind: 'new', questionNo: nos[2]!, note: '신규' }],
        2027,
      );
      expect(dry(next, { carry: false }).files[0]!.diff.recheckByMode[mode]).toEqual([nos[3]]);
      expect(await run(next, mode)).toEqual([nos[0], nos[3]]);
    });
  }
});

describe('담당자가 손댄 문항의 본문이 정정본에서 바뀌면 재확인한다 (G3-5, G3-7)', () => {
  const OLD = '인수 기록을 남기는가?';
  const NEW = '점검 자료를 암호화했는가?';

  for (const mode of ['reingest', 'overwrite'] as const) {
    for (const [name, set] of [
      ['점수', `answer_choice = 'yes', score = 5`],
      ['선택', `answer_choice = 'na'`],
      ['답변', `answer_plain = '인수대장 9쪽'`],
      ['지적사항', `findings_text = '서명 누락'`],
      ['검토완료', `reviewed = 1`],
    ] as const) {
      it(`${mode}: ${name}만 있어도 표시를 붙이고, 확인을 마친 뒤 같은 PDF 는 아무것도 바꾸지 않는다`, async () => {
        await run(pdf([q(NO, OLD, 5, { allowNa: true })]), 'overwrite');
        work(set);
        const before = row();
        const revised = pdf([q(NO, NEW, 5, { allowNa: true })]);
        expect(await run(revised, mode)).toEqual([NO]);
        // 담당자가 넣은 것은 그대로 남는다
        expect(row()).toEqual({ ...before, body: NEW, recheck: 1, ver: 2 });
        resolve();
        const done = row();
        expect(await run(revised, mode)).toEqual([]);
        expect(row()).toEqual(done);
      });
    }

    it(`${mode}: 띄어쓰기와 줄바꿈만 다르거나 아무것도 넣지 않은 문항에는 붙이지 않는다`, async () => {
      await run(pdf([q(NO, OLD), q(NO2, OLD)]), 'overwrite');
      work(`answer_choice = 'yes', score = 5`);
      expect(await run(pdf([q(NO, '인수기록을\n남기는가?'), q(NO2, NEW)]), mode)).toEqual([]);
    });

    it(`${mode}: 본문이 같아도 개정표에서 신규로 바뀌면 한 번 붙인다`, async () => {
      await run(pdf([q(NO, OLD), q(NO2, OLD)]), 'overwrite');
      work(`answer_choice = 'yes', score = 5, reviewed = 1`);
      const asNew = pdf([q(NO, OLD), q(NO2, OLD)], [NO, NO2].map((questionNo) => ({ kind: 'new', questionNo, note: '새 기준' })));
      expect(await run(asNew, mode)).toEqual([NO]); // 아무것도 넣지 않은 NO2 는 빼고
      expect(row()).toMatchObject({ score: 5, reviewed: 1, status: 'new' });
      resolve();
      expect(await run(asNew, mode)).toEqual([]);
    });

    it(`${mode}: 분야를 확인한 뒤 실행 전에 채점된 문항도 실행할 때 표시를 붙여 결과에 알린다 (G3-7)`, async () => {
      await run(pdf([q(NO, OLD)], [], 2026, '가상 문서'), 'overwrite');
      const next = pdf([q(NO, NEW)], [], 2026, '가상 문서 점검', '2026_가상 문서.pdf');
      const key = dry(next).files[0]!.nameConflict!.key;
      const approved = dry(next, { confirmed: [key] });
      expect(approved.files[0]!.nameConflict!.target!.changed).toBe(0);
      expect(approved.files[0]!.diff.recheckByMode[mode]).toEqual([]);

      work(`answer_choice = 'yes', score = 5, answer_plain = '서명 예시', reviewed = 1`); // 다른 담당자
      expect(dry(next).files[0]!.nameConflict!.target!.changed).toBe(1);
      const r = await commitBatch(db, approved.batchId, mode, 1, {});
      expect(r.rechecked.map((x) => x.questionNo)).toEqual([NO]);
      expect(row()).toMatchObject({ body: NEW, score: 5, answer: '서명 예시', reviewed: 1, recheck: 1 });
    });
  }
});

describe('문항 배점이 0.5점 단위가 아니면 번호와 까닭을 알리고 재확인을 붙인다 (G3-6)', () => {
  const warned = (f: ParsedFileInput) => dry(f).files[0]!.warnings.filter((w) => w.includes('0.5점 단위'));

  it('새 문항', async () => {
    const f = pdf([q(NO, '가상 문항인가?', 1.25), q(NO2, '가상 문항인가?', 1.5)]);
    expect(warned(f)).toEqual([expect.stringContaining(`1건: ${NO}(1.25점). `)]);
    expect(await run(f, 'keep_existing')).toEqual([NO]);
    resolve();
    for (const mode of MODES) expect(await run(f, mode)).toEqual([]);
  });

  it('이미 있는 문항의 배점이 그런 값으로 바뀔 때', async () => {
    await run(pdf([q(NO, '가상 문항인가?', 1)]), 'overwrite');
    const f = pdf([q(NO, '가상 문항인가?', 1.25)]);
    expect(await run(f, 'overwrite')).toEqual([NO]);
    resolve();
    expect(await run(f, 'overwrite')).toEqual([]);
  });

  it('0.5점 단위의 배점과 배점이 없는 문항은 알리지 않는다', () => {
    expect(warned(pdf([q(NO, '가상 문항인가?', 0.5), q(NO2, '가상 문항인가?', null)]))).toEqual([]);
  });
});

describe('갱신과 변동 없음을 실행 방식별로 센다 (G3-8)', () => {
  it('네 칸이 다른 한 문항: 방식마다 실행 결과와 같은 문항 수를 알린다', async () => {
    await run(pdf([q(NO, '매일 점검하는가?', 4, { questionType: 'basic', gradeSymbol: 'B' })]), 'overwrite');
    work(`answer_choice = 'yes', score = 4`);
    const f = pdf([q(NO, '매일 점검하는가?', 8, { allowNa: true, questionType: 'required', gradeSymbol: 'R' })]);
    const counts = () => dry(f).files[0]!.diff.countsByMode;
    expect(counts()).toEqual({
      overwrite: { update: 1, unchanged: 0 },
      keep_existing: { update: 0, unchanged: 1 },
      reingest: { update: 1, unchanged: 0 },
    });
    await run(f, 'keep_existing');
    await run(f, 'reingest');
    resolve();
    // 이미 알린 차이라 '문항 설명만 새로 반영'은 바꿀 것이 없지만, 전부 바꾸기는 배점과 유형을 바꾼다
    expect(counts()).toMatchObject({ overwrite: { update: 1, unchanged: 0 }, reingest: { update: 0, unchanged: 1 } });
    expect(await run(f, 'overwrite')).toEqual([NO]);
    resolve();
    expect(await run(f, 'overwrite')).toEqual([]);
  });

  it('재확인이 이미 붙어 있는 문항과 세부항목이 다른 문항도 실행 결과와 같다', async () => {
    const sub = (a: number, b: number) => ({ subItems: [{ label: '가', maxScore: a }, { label: '나', maxScore: b }] });
    await run(pdf([q(NO, '가상 문항인가?', 4, sub(2, 2))]), 'overwrite');
    work(`answer_choice = 'yes', score = 4, needs_recheck = 1`);
    for (const mode of ['reingest', 'overwrite'] as const) {
      await run(pdf([q(NO, '가상 문항인가?', 4, sub(1, 3))]), mode);
      await run(pdf([q(NO, '가상 문항인가?', 6)]), mode);
      await run(pdf([q(NO, '가상 문항인가?', 6)]), mode);
    }
  });
});

describe('상하 관계가 있는 세부항목은 PDF 의 한 단계 표와 같지 않다 (G3-9)', () => {
  const flat = (max: number, sub: Array<[string, number]>) =>
    pdf([q(NO, '기록했는가?', max, { subItems: sub.map(([label, maxScore]) => ({ label, maxScore })) })]);
  const addItem = (parent: number | null, label: string, max: number): number =>
    Number(
      db
        .prepare(`INSERT INTO question_criterion (question_id, parent_id, sort, label, max_score) VALUES (?, ?, 1, ?, ?)`)
        .run(row().id, parent, label, max).lastInsertRowid,
    );
  const items = () => db.prepare(`SELECT parent_id, label, max_score FROM question_criterion ORDER BY id`).all();

  it('이름, 배점, 순서가 같아도 재확인을 붙이고 담당자가 만든 항목은 그대로 둔다', async () => {
    await run(pdf([q(NO, '기록했는가?', 1)]), 'overwrite');
    work(`scoring_mode = 'composite'`);
    const parent = addItem(null, '필수기록', 1);
    addItem(parent, '검증서명', 1);
    const before = items();
    const revised = flat(2, [
      ['필수기록', 1],
      ['검증서명', 1],
    ]);
    const d = dry(revised).files[0]!.diff;
    expect(d.criteriaDifferByMode.overwrite).toEqual([NO]);
    expect(await run(revised, 'overwrite')).toEqual([NO]); // 모두 만점을 주어도 1/2점
    expect(items()).toEqual(before);
    resolve();
    expect(await run(revised, 'overwrite')).toEqual([]);
  });
});
