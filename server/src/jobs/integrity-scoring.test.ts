// 무결성 점검의 채점 부분(점검 3, 7): 점수가 배점을 벗어난 문항을 세 채점 방식에서 모두 잡는다(V2-SCORING-03, SCO-01, SCO-02).
// 새 문항 PDF 로 배점이 줄거나 없어진 뒤 남은 점수, 그리고 1.7.1 이전에 재확인을 꺼 버려 확인 필요에도 안 뜨는 옛 자료가
// 대상이다. 점검 항목의 이름과 수는 그대로다(이름은 운영 점검 화면과 다른 시험이 쓴다).
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { runIntegrityCheck } from './integrity.js';

const SIMPLE = '단순 채점의 선택과 점수가 맞음';
const MODES = '합산, 자동 채점의 점수가 계산값과 맞음';

let db: Database.Database;
let seq = 0;

beforeEach(() => {
  db = openDatabase(':memory:');
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,'now')`).run();
  db.prepare(`INSERT INTO category (cycle_id, code, name) VALUES (1,'50','가상')`).run();
});
afterEach(() => {
  db.close();
});

interface Fields {
  mode?: 'simple' | 'composite' | 'auto';
  choice?: 'yes' | 'no' | 'na' | null;
  score: number | null;
  max: number | null;
  allowNa?: boolean;
  recheck?: boolean;
  overridden?: boolean;
}

function insert(f: Fields): number {
  seq += 1;
  return Number(
    db
      .prepare(
        `INSERT INTO question (category_id, question_no, body, scoring_mode, answer_choice, score, max_score, allow_na,
                               needs_recheck, score_overridden, updated_at)
         VALUES (1, ?, '가상', ?, ?, ?, ?, ?, ?, ?, 'now')`,
      )
      .run(
        `50.010.${String(seq).padStart(3, '0')}`,
        f.mode ?? 'simple',
        f.choice ?? null,
        f.score,
        f.max,
        f.allowNa ? 1 : 0,
        f.recheck ? 1 : 0,
        f.overridden ? 1 : 0,
      ).lastInsertRowid,
  );
}

function insertAuto(f: Fields, computed: number | null): number {
  const id = insert({ ...f, mode: 'auto' });
  db.prepare('INSERT INTO auto_score_state (question_id, computed_score, stale, computed_at) VALUES (?, ?, 0, ?)').run(id, computed, 'now');
  return id;
}

/** 합산 문항과 리프 [배점, 점수] */
function insertComposite(f: Fields, leaves: [number, number | null][]): number {
  const id = insert({ ...f, mode: 'composite' });
  leaves.forEach(([max, score], i) =>
    db
      .prepare('INSERT INTO question_criterion (question_id, parent_id, sort, label, max_score, score) VALUES (?, NULL, ?, ?, ?, ?)')
      .run(id, i + 1, `항목${i + 1}`, max, score),
  );
  return id;
}

/** 점검 하나에서 그 문항에 걸린 사유들 */
function reasons(check: string, questionId: number): string[] {
  const c = runIntegrityCheck(db, '/nonexistent').checks.find((x) => x.name === check)!;
  expect(c, check).toBeDefined();
  const mine = (c.offenders as { questionId: number; reason: string }[]).filter((o) => o.questionId === questionId);
  if (mine.length > 0) expect(c.ok, check).toBe(false);
  return mine.map((o) => o.reason);
}

describe('점검 7: 자동, 합산 점수가 배점을 벗어남', () => {
  it('자동: 계산값과 같아도 배점을 넘으면 위반. 재확인 대기 중이면 그렇다고 적는다', () => {
    const waiting = insertAuto({ score: 5, max: 2, recheck: true }, 5);
    const cleared = insertAuto({ score: 5, max: 2 }, 5); // 1.7.1 이전에 재확인을 끈 자료: 이 점검만이 찾아낸다
    expect(reasons(MODES, waiting)).toEqual(['점수(5)가 배점(2) 범위를 벗어남, 재확인 대기']);
    expect(reasons(MODES, cleared)).toEqual(['점수(5)가 배점(2) 범위를 벗어남']);
  });

  it('자동: 사람이 직접 넣은 점수(계산값 비교에서 빠지는 문항)도 배점은 넘을 수 없다', () => {
    const over = insertAuto({ score: 4, max: 3, overridden: true }, 1);
    const ok = insertAuto({ score: 3, max: 3, overridden: true }, 1);
    expect(reasons(MODES, over)).toEqual(['점수(4)가 배점(3) 범위를 벗어남']);
    expect(reasons(MODES, ok)).toEqual([]);
  });

  it('자동, 합산: 배점이 없는데 0점이 넘는 점수가 남으면 위반', () => {
    const auto = insertAuto({ score: 2, max: null, recheck: true }, 2);
    const composite = insertComposite({ score: 2, max: null }, [[2, 2]]);
    expect(reasons(MODES, auto)).toEqual(['배점이 없는데 점수(2)가 남음, 재확인 대기']);
    expect(reasons(MODES, composite)).toEqual(['배점이 없는데 점수(2)가 남음']);
  });

  it('합산: 배점 합 비교와 따로, 점수가 문항 배점을 넘은 것도 적는다', () => {
    const id = insertComposite({ score: 8, max: 6, recheck: true }, [[4, 4], [4, 4]]);
    expect(reasons(MODES, id)).toEqual(['배점(6) ≠ Σ세부항목 배점(8)', '점수(8)가 배점(6) 범위를 벗어남, 재확인 대기']);
  });

  it('배점 안의 점수, 미채점, 배점 없는 문항의 0점은 정상', () => {
    const fine = [
      insertAuto({ score: 5, max: 5 }, 5),
      insertAuto({ score: null, max: null }, null),
      insertAuto({ score: 0, max: null }, 0),
      insertComposite({ score: 6, max: 8 }, [[4, 4], [4, 2]]),
      insertComposite({ score: null, max: null }, [[4, null]]),
    ];
    for (const id of fine) expect(reasons(MODES, id)).toEqual([]);
  });
});

describe('점검 3: 단순 채점의 예', () => {
  it('배점이 없는데 남은 점수도 위반이다', () => {
    const waiting = insert({ choice: 'yes', score: 2, max: null, recheck: true });
    const cleared = insert({ choice: 'yes', score: 2, max: null });
    expect(reasons(SIMPLE, waiting)).toEqual(['배점이 없는데 점수(2)가 남음, 재확인 대기']);
    expect(reasons(SIMPLE, cleared)).toEqual(['배점이 없는데 점수(2)가 남음']);
  });

  it('배점을 넘는 점수, 고를 수 없게 된 해당없음도 재확인 대기 여부를 함께 적는다', () => {
    const over = insert({ choice: 'yes', score: 5, max: 2, recheck: true });
    const na = insert({ choice: 'na', score: null, max: 2, recheck: true });
    expect(reasons(SIMPLE, over)).toEqual(['점수(5)가 배점(2) 범위를 벗어남, 재확인 대기']);
    expect(reasons(SIMPLE, na)).toEqual(["'해당없음'을 고를 수 없는 문항인데 해당없음, 재확인 대기"]);
  });

  it('배점 없는 문항의 예(점수 없음)와 아니오(0점), 배점 안의 점수는 정상', () => {
    const fine = [
      insert({ choice: 'yes', score: null, max: null }),
      insert({ choice: 'no', score: 0, max: null }),
      insert({ choice: 'yes', score: 2.5, max: 3 }),
      insert({ choice: 'na', score: null, max: 3, allowNa: true }),
    ];
    for (const id of fine) expect(reasons(SIMPLE, id)).toEqual([]);
  });
});
