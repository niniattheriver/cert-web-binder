// 뒤바뀌어 닿은 문항 저장(v1.7.2). :memory: DB + 전체 마이그레이션 + 실제 라우터, 편집자 A(1), B(2)를 x-user 헤더로 구분한다.
//  - 화면(flow)과 보낸 순번(seq)을 실은 저장은, 같은 칸의 더 나중 저장을 처리한 뒤에 닿으면 쓰지 않는다. 답은 200 과 지금 값이고
//    거절 기록(conflict_lost)도 남기지 않는다. 나중 저장이 바꿀 것이 없던 것(글을 원래대로 되돌림)이어도 같다.
//  - 점수와 검토완료도 글 칸처럼, 답을 받지 못한 앞 저장(sentScores, sentReviewed)이 들어갔으면 그 값을 기준값으로 본다.
//  - 이 필드가 없는 요청(1.7.1 화면)은 예전 그대로다.
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { questionHash } from '../domain/seen-question.js';
import { createQuestionsRouter } from './questions.js';

let db: Database.Database;
let server: Server;
let base: string;
const A = 1;
const B = 2;
let nextNo = 0;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','편집자A','editor',1), ('b','x','편집자B','editor',1)`,
  ).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','시험 분야',1)`).run();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: Number(req.header('x-user') ?? A) };
    next();
  });
  app.use('/api', createQuestionsRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});

/** 배점 5점, 해당없음 있음. 새 문항의 판은 1 이다 */
function newQuestion(): number {
  nextNo += 1;
  return Number(
    db
      .prepare(
        `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
         VALUES (1, ?, ?, '본문', 5, 1, ?)`,
      )
      .run(`50.200.${String(nextNo).padStart(3, '0')}`, nextNo, new Date().toISOString()).lastInsertRowid,
  );
}

/** 기준값을 실은 점수, 검토완료 저장은 화면이 본 문항의 확인값도 함께 보낸다. 없으면 옛 판의 저장을 받지 않는다(G2-3) */
const HASH = questionHash({ body: '본문', max_score: 5, allow_na: 1, question_type: null });

async function save(user: number, qid: number, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const seen = 'baseAnswerChoice' in body || 'baseReviewed' in body ? { questionHash: HASH } : {};
  const res = await fetch(`${base}/api/questions/${qid}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-user': String(user) },
    body: JSON.stringify({ ...seen, ...body }),
  });
  return { status: res.status, body: await res.json() };
}
const row = (qid: number) =>
  db.prepare('SELECT findings_text, answer_choice, score, reviewed, row_version FROM question WHERE id = ?').get(qid) as {
    findings_text: string | null;
    answer_choice: string | null;
    score: number | null;
    reviewed: number;
    row_version: number;
  };
const lostCount = (qid: number) =>
  (
    db
      .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity='question' AND entity_id = ? AND action='conflict_lost'`)
      .get(qid) as { n: number }
  ).n;

/** 화면 하나: 보낼 때마다 순번이 는다 */
const flowOf = (flow: string) => {
  let seq = 0;
  return () => ({ flow, seq: ++seq });
};

describe('늦게 닿은 앞 저장', () => {
  it('원래대로 되돌린 글이 먼저 처리되면, 늦게 닿은 중간 글은 쓰지 않는다(R3-03)', async () => {
    const qid = newQuestion();
    const order = flowOf('page-1');
    const middle = { rowVersion: 1, findingsText: '중간 글', baseFindingsText: null, ...order() };
    const last = {
      rowVersion: 1,
      findingsText: null,
      baseFindingsText: null,
      sentFindingsText: [{ text: '중간 글', rowVersion: 1 }],
      ...order(),
    };
    expect((await save(A, qid, last)).status).toBe(200);
    const late = await save(A, qid, middle);
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({ findingsText: null, rowVersion: 1 });
    expect(row(qid)).toMatchObject({ findings_text: null, row_version: 1 });
    expect(lostCount(qid)).toBe(0);
  });

  it('차례대로 닿으면 예전과 같다: 중간 글이 들어갔다가 되돌린 글로 바뀐다', async () => {
    const qid = newQuestion();
    const order = flowOf('page-2');
    expect((await save(A, qid, { rowVersion: 1, findingsText: '중간 글', baseFindingsText: null, ...order() })).status).toBe(200);
    const last = await save(A, qid, {
      rowVersion: 1,
      findingsText: null,
      baseFindingsText: null,
      sentFindingsText: [{ text: '중간 글', rowVersion: 1 }],
      ...order(),
    });
    expect(last.status).toBe(200);
    expect(row(qid).findings_text).toBeNull();
  });

  it('칸마다 따로 가린다: 늦은 칸만 빼고 나머지는 저장한다. 다른 사람, 다른 문항, 다른 화면의 순번과 섞이지 않는다', async () => {
    const qid = newQuestion();
    const other = newQuestion();
    expect((await save(A, qid, { rowVersion: 1, reviewed: true, baseReviewed: false, flow: 'page-3', seq: 5 })).status).toBe(200);
    // 점수는 처음이고 검토완료는 늦었다
    const mixed = await save(A, qid, {
      rowVersion: 2,
      answerChoice: 'yes',
      score: 2,
      reviewed: false,
      baseAnswerChoice: null,
      baseScore: null,
      baseReviewed: false,
      flow: 'page-3',
      seq: 4,
    });
    expect(mixed.status).toBe(200);
    expect(row(qid)).toMatchObject({ answer_choice: 'yes', score: 2, reviewed: 1 });
    expect((await save(A, other, { rowVersion: 1, reviewed: true, flow: 'page-3', seq: 1 })).body.reviewed).toBe(true);
    expect((await save(A, qid, { rowVersion: 3, reviewed: false, flow: 'page-4', seq: 1 })).body.reviewed).toBe(false);
    expect((await save(B, qid, { rowVersion: 4, reviewed: true, flow: 'page-3', seq: 1 })).body.reviewed).toBe(true);
    expect(lostCount(qid)).toBe(0);
  });

  it('거절된 저장은 처리한 것으로 치지 않는다: 같은 요청이 다시 와도 또 거절하고, 저장된 척하지 않는다', async () => {
    const qid = newQuestion();
    expect((await save(B, qid, { rowVersion: 1, findingsText: 'B 의 글' })).status).toBe(200);
    const mine = { rowVersion: 1, findingsText: 'A 의 글', baseFindingsText: null, flow: 'page-5', seq: 2 };
    expect((await save(A, qid, mine)).status).toBe(409);
    expect((await save(A, qid, mine)).status).toBe(409);
    expect(row(qid).findings_text).toBe('B 의 글');
  });

  it('새로 연 화면의 저장은 같은 탭의 앞 화면이 보낸 것(after)을 모두 늦은 것으로 만든다', async () => {
    const qid = newQuestion();
    // 앞 화면(page-7): 1번 중간 글(아직 닿지 않음), 2번 되돌린 글(끝내 닿지 않음). 새 화면이 되돌린 글을 다시 보냈다
    const resumed = {
      rowVersion: 1,
      findingsText: null,
      baseFindingsText: null,
      sentFindingsText: [{ text: '중간 글', rowVersion: 1 }],
      flow: 'page-8',
      seq: 1,
      after: [{ flow: 'page-7', seq: 2 }],
    };
    expect((await save(A, qid, resumed)).status).toBe(200);
    expect((await save(A, qid, { rowVersion: 1, findingsText: '중간 글', baseFindingsText: null, flow: 'page-7', seq: 1 })).status).toBe(200);
    expect(row(qid).findings_text).toBeNull();
    // 새 화면이 쓰지 않은 칸은 앞 화면의 저장도 그대로 받는다. 앞 화면이 되살아나 이어서 보낸 것(더 큰 순번)도 받는다
    expect((await save(A, qid, { rowVersion: 1, reviewed: true, flow: 'page-7', seq: 1 })).body.reviewed).toBe(true);
    expect((await save(A, qid, { rowVersion: 2, findingsText: '이어 쓴 글', baseFindingsText: null, flow: 'page-7', seq: 3 })).body.findingsText).toBe(
      '이어 쓴 글',
    );
  });

  it('순번이 없는 요청(1.7.1 화면)은 예전처럼 판만 본다', async () => {
    const qid = newQuestion();
    expect((await save(A, qid, { rowVersion: 1, findingsText: '첫 글' })).status).toBe(200);
    expect((await save(A, qid, { rowVersion: 1, findingsText: '늦은 글' })).status).toBe(409);
    expect((await save(A, qid, { rowVersion: 2, findingsText: '다음 글' })).status).toBe(200);
    expect(row(qid).findings_text).toBe('다음 글');
    expect(lostCount(qid)).toBe(1);
  });

  it('순번 값이 잘못됐으면 400', async () => {
    const qid = newQuestion();
    for (const bad of [{ flow: '', seq: 1 }, { flow: 'x'.repeat(65), seq: 1 }, { flow: 'x', seq: 0 }, { flow: 'x', seq: 1.5 }]) {
      expect((await save(A, qid, { rowVersion: 1, reviewed: true, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect(row(qid).reviewed).toBe(0);
  });
});

describe('답을 받지 못한 앞 점수, 검토완료(R3-04)', () => {
  const pick = (score: number, extra: Record<string, unknown> = {}) => ({
    rowVersion: 1,
    answerChoice: 'yes',
    score,
    baseAnswerChoice: null,
    baseScore: null,
    ...extra,
  });
  const sent2 = { sentScores: [{ answerChoice: 'yes', score: 2, rowVersion: 1 }] };

  it('마지막 점수가 앞 점수보다 먼저 닿아도, 앞 점수가 먼저 들어갔어도 마지막 점수가 저장된다', async () => {
    const first = newQuestion();
    const order = flowOf('page-10');
    const two = pick(2, order());
    const four = pick(4, { ...sent2, ...order() });
    expect((await save(A, first, four)).status).toBe(200);
    expect((await save(A, first, two)).status).toBe(200);
    expect(row(first)).toMatchObject({ answer_choice: 'yes', score: 4 });
    expect(lostCount(first)).toBe(0);

    const second = newQuestion();
    expect((await save(A, second, { rowVersion: 1, answerChoice: 'yes', score: 2, flow: 'page-11', seq: 1 })).status).toBe(200);
    expect((await save(A, second, pick(4, { ...sent2, flow: 'page-11', seq: 2 }))).status).toBe(200);
    expect(row(second)).toMatchObject({ answer_choice: 'yes', score: 4 });
  });

  it('그사이 다른 사람이 채점했으면 409. 앞 점수가 들어간 뒤 기준값으로 되돌려 놓은 것도 덮지 않는다', async () => {
    const other = newQuestion();
    expect((await save(B, other, { rowVersion: 1, answerChoice: 'yes', score: 1 })).status).toBe(200);
    expect((await save(A, other, pick(4, sent2))).status).toBe(409);
    expect(row(other).score).toBe(1);

    const undone = newQuestion();
    expect((await save(A, undone, { rowVersion: 1, answerChoice: 'yes', score: 2 })).status).toBe(200);
    expect((await save(B, undone, { rowVersion: 2, answerChoice: null })).status).toBe(200);
    expect((await save(A, undone, pick(4, sent2))).status).toBe(409);
    expect(row(undone)).toMatchObject({ answer_choice: null, score: null });
  });

  it('이미 들어갔던 점수를 다시 보내면(되살린 탭) 그 뒤 다른 사람이 바꾼 점수를 되돌리지 않고 지금 값을 돌려준다', async () => {
    const qid = newQuestion();
    expect((await save(A, qid, { rowVersion: 1, answerChoice: 'yes', score: 2 })).status).toBe(200);
    expect((await save(B, qid, { rowVersion: 2, answerChoice: 'yes', score: 5 })).status).toBe(200);
    const again = await save(A, qid, pick(2, sent2));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ score: 5, rowVersion: 3 });
    expect(lostCount(qid)).toBe(0);
  });

  it('다른 사람이 같은 점수를 먼저 넣었으면 덮을 것이 없으니 충돌이 아니다', async () => {
    const qid = newQuestion();
    expect((await save(B, qid, { rowVersion: 1, answerChoice: 'yes', score: 4 })).status).toBe(200);
    const mine = await save(A, qid, pick(4));
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ score: 4, rowVersion: 2 });
  });

  it('검토완료도 같다: 켰다 끈 것이 뒤바뀌어 닿아도 마지막 값이 남고, 그사이 다른 사람이 바꿨으면 409', async () => {
    const qid = newQuestion();
    const sentReviewed = [{ reviewed: true, rowVersion: 1 }];
    const on = { rowVersion: 1, reviewed: true, baseReviewed: false, flow: 'page-12', seq: 1 };
    const off = { rowVersion: 1, reviewed: false, baseReviewed: false, sentReviewed, flow: 'page-12', seq: 2 };
    expect((await save(A, qid, off)).status).toBe(200);
    expect((await save(A, qid, on)).status).toBe(200);
    expect(row(qid).reviewed).toBe(0);

    const landed = newQuestion();
    expect((await save(A, landed, on)).status).toBe(200);
    expect((await save(A, landed, off)).status).toBe(200);
    expect(row(landed).reviewed).toBe(0);
  });

  it('저장하지 못한 점수와 검토완료를 한 번에 보내면, 점수의 기준값이 다를 때 둘 다 저장하지 않는다(R3-01)', async () => {
    const both = { ...pick(4), reviewed: true, baseReviewed: false };
    const ok = newQuestion();
    // 다른 사람이 지적만 고쳐 판이 올랐다: 점수와 겹치지 않는다
    expect((await save(B, ok, { rowVersion: 1, findingsText: 'B 의 글' })).status).toBe(200);
    expect((await save(A, ok, both)).status).toBe(200);
    expect(row(ok)).toMatchObject({ answer_choice: 'yes', score: 4, reviewed: 1, findings_text: 'B 의 글' });

    const refused = newQuestion();
    expect((await save(B, refused, { rowVersion: 1, answerChoice: 'no' })).status).toBe(200);
    expect((await save(A, refused, both)).status).toBe(409);
    expect(row(refused)).toMatchObject({ answer_choice: 'no', score: 0, reviewed: 0 });
  });
});
