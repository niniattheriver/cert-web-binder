// 점수와 검토완료는 사용자가 본 그 문항, 그 점수에 대한 것만 저장한다(v1.7.2, G2-2, G2-3, G2-5, G2-8, G2-11, G3-3).
// :memory: DB + 전체 마이그레이션 + 실제 문항, 채점 라우터. 편집자 A(1), B(2)를 x-user 헤더로 구분한다.
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createQuestionsRouter } from './questions.js';
import { createScoringRouter } from './scoring.js';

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
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','편집자A','editor',1), ('b','x','편집자B','editor',1)`,
  ).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(new Date().toISOString());
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','시험 분야',1)`).run();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: Number(req.header('x-user') ?? A) };
    next();
  });
  app.use('/api', createQuestionsRouter(db));
  app.use('/api', createScoringRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/questions`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});

/** 배점 4점. 새 문항의 판은 1 이다 */
function newQuestion(): number {
  nextNo += 1;
  return Number(
    db
      .prepare(
        `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
         VALUES (1, ?, ?, '수기 기록을 보관하는가?', 4, 0, ?)`,
      )
      .run(`50.300.${String(nextNo).padStart(3, '0')}`, nextNo, new Date().toISOString()).lastInsertRowid,
  );
}
/** 정정본이 문항을 바꾼다: 채점은 그대로 두고 판만 오른다 */
const correct = (qid: number, set: string) => db.prepare(`UPDATE question SET ${set}, row_version = row_version + 1 WHERE id = ?`).run(qid);

async function send(user: number, method: string, path: string, body?: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-user': String(user) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const get = async (qid: number) => (await send(A, 'GET', String(qid))).body;
const save = (user: number, qid: number, body: Record<string, unknown>) => send(user, 'PATCH', String(qid), body);
/** 답을 받지 못한 4점 자동 채움을 다시 보내는 저장 */
const again = (score: number, extra: Record<string, unknown> = {}) => ({
  rowVersion: 1,
  answerChoice: 'yes',
  score,
  scoreAutofilled: false,
  baseAnswerChoice: null,
  baseScore: null,
  baseScoreAutofilled: false,
  sentScores: [{ answerChoice: 'yes', score, scoreAutofilled: false, rowVersion: 1 }],
  ...extra,
});

describe('본 문항', () => {
  for (const [what, set] of [
    ['본문', `body = '전자 서명을 검증하는가?'`],
    ['배점', 'max_score = 8'],
    ['해당없음 유무', 'allow_na = 1'],
    ['유형', `question_type = 'core'`],
  ] as const) {
    it(`${what}: 바뀌었으면 다시 보낸 점수도, 함께 보낸 검토완료도 저장하지 않는다`, async () => {
      const qid = newQuestion();
      const seen = { questionHash: (await get(qid)).questionHash };
      correct(qid, set);
      const lost = await save(A, qid, again(4, { ...seen, reviewed: true, baseReviewed: false }));
      expect(lost.status).toBe(409);
      expect(lost.body.server.questionHash).not.toBe(seen.questionHash);
      expect((await save(A, qid, again(4, seen))).status).toBe(409);
      // 판만 최신이 된 화면(다른 칸 저장의 답)이어도 같다
      expect((await save(A, qid, { rowVersion: 2, answerChoice: 'no', ...seen })).status).toBe(409);
      expect(await get(qid)).toMatchObject({ answerChoice: null, score: null, reviewed: false, rowVersion: 2 });
    });
  }

  it('본 문항을 밝히지 않은 요청은 옛 판이면 기준값이 맞아도 받지 않는다', async () => {
    const qid = newQuestion();
    correct(qid, `body = '전자 서명을 검증하는가?'`);
    expect((await save(A, qid, again(4))).status).toBe(409);
    expect((await get(qid)).score).toBeNull();
  });
});

describe('본 점수', () => {
  it('앞서 들어간 내 점수를 다시 보내며 켠 검토완료는, 그 뒤 다른 사람이 점수를 바꿨으면 켜지 않는다(G2-2)', async () => {
    const qid = newQuestion();
    const { questionHash } = await get(qid);
    expect((await save(A, qid, { rowVersion: 1, answerChoice: 'yes', score: 3, scoreAutofilled: false, flow: 'p', seq: 1 })).status).toBe(200);
    expect((await save(B, qid, { rowVersion: 2, answerChoice: 'yes', score: 1 })).status).toBe(200);
    const r = await save(A, qid, again(3, { questionHash, reviewed: true, baseReviewed: false, flow: 'p', seq: 2 }));
    expect(r.status).toBe(409);
    expect(await get(qid)).toMatchObject({ score: 1, reviewed: false });
    // 바뀐 점수가 없으면 켠다
    const ok = newQuestion();
    expect((await save(A, ok, { rowVersion: 1, answerChoice: 'yes', score: 3, scoreAutofilled: false, flow: 'p', seq: 3 })).status).toBe(200);
    expect((await save(A, ok, again(3, { questionHash, reviewed: true, baseReviewed: false, flow: 'p', seq: 4 }))).status).toBe(200);
    expect(await get(ok)).toMatchObject({ score: 3, reviewed: true });
  });

  it('판이 맞아도 본 점수가 지금 점수와 다르면 검토완료를 켜지 않는다(G2-8)', async () => {
    const qid = newQuestion();
    const { questionHash } = await get(qid);
    await save(B, qid, { rowVersion: 1, answerChoice: 'yes', score: 1 });
    const on = { rowVersion: 2, reviewed: true, questionHash };
    expect((await save(A, qid, { ...on, seenScore: { answerChoice: 'yes', score: 4 } })).status).toBe(409);
    expect((await save(A, qid, { ...on, seenScore: { answerChoice: 'yes', score: 1 } })).body.reviewed).toBe(true);

    // 합산: 총점이 같아도 항목별 점수가 다르면 본 채점이 아니다
    const sum = newQuestion();
    const v = async () => (await get(sum)).rowVersion;
    await send(A, 'PATCH', `${sum}/scoring-mode`, { mode: 'composite', rowVersion: await v() });
    for (const label of ['계획', '시행']) await send(A, 'POST', `${sum}/criteria`, { label, maxScore: 2, rowVersion: await v() });
    const [a, b] = (await send(A, 'GET', `${sum}/scoring`)).body.criteria.map((c: { id: number }) => `criteria/${c.id}`) as [string, string];
    await send(A, 'PATCH', a, { score: 2, rowVersion: await v() });
    const shown = (await send(A, 'PATCH', b, { score: 1, rowVersion: await v() })).body;
    expect(shown.scoringHash).toBe((await get(sum)).scoringHash);
    await send(B, 'PATCH', a, { score: 1, rowVersion: await v() });
    await send(B, 'PATCH', b, { score: 2, rowVersion: await v() });
    const seen = { questionHash: shown.questionHash, seenScoring: shown.scoringHash };
    expect((await save(A, sum, { rowVersion: await v(), reviewed: true, ...seen })).status).toBe(409);
    // 채점 방식 바꾸기도 본 적 없는 점수를 지우지 않는다
    expect((await send(A, 'PATCH', `${sum}/scoring-mode`, { mode: 'simple', rowVersion: await v(), ...seen })).status).toBe(409);
    expect(await get(sum)).toMatchObject({ scoringMode: 'composite', score: 3, reviewed: false });
    const now = (await get(sum)).scoringHash;
    expect((await save(A, sum, { rowVersion: await v(), reviewed: true, ...seen, seenScoring: now })).body.reviewed).toBe(true);
  });

  it('다른 사람이 먼저 확정한 같은 점수를, 늦게 다시 보낸 자동 채움이 미확정으로 되돌리지 않는다(G2-5)', async () => {
    const qid = newQuestion();
    const { questionHash } = await get(qid);
    await save(B, qid, { rowVersion: 1, answerChoice: 'yes', score: 4, scoreAutofilled: false });
    const auto = { questionHash, scoreAutofilled: true };
    const r = await save(A, qid, again(4, { ...auto, reviewed: true, baseReviewed: false }));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ score: 4, scoreAutofilled: false, reviewed: true });
    // 그 확정을 보지 못하고 고른 다른 점수는 덮지 않는다
    const seenAuto = { baseAnswerChoice: 'yes', baseScore: 4, baseScoreAutofilled: true };
    expect((await save(A, qid, again(2, { questionHash, ...seenAuto }))).status).toBe(409);
    expect((await get(qid)).score).toBe(4);
  });
});

describe('두 번 온 같은 요청(G2-11)', () => {
  it('처음 한 번만 쓰고, 다시 온 것에는 지금 값을 돌려준다: 다른 사람이 되돌린 글을 덮지 않는다', async () => {
    const qid = newQuestion();
    await save(B, qid, { rowVersion: 1, findingsText: 'BASE' });
    const mine = { rowVersion: 2, findingsText: '변경', baseFindingsText: 'BASE', flow: 'page', seq: 1 };
    expect((await save(A, qid, mine)).body).toMatchObject({ findingsText: '변경', rowVersion: 3 });
    await save(B, qid, { rowVersion: 3, findingsText: 'BASE' });
    const repeat = await save(A, qid, mine);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ findingsText: 'BASE', rowVersion: 4 });
  });

  it('기준값을 싣지 않은 점수 저장도 충돌이 아니고, 뒤이은 점수는 저장된다', async () => {
    const qid = newQuestion();
    const two = { rowVersion: 1, answerChoice: 'yes', score: 2, flow: 'page', seq: 1 };
    expect((await save(A, qid, two)).status).toBe(200);
    expect(await save(A, qid, two)).toMatchObject({ status: 200, body: { score: 2, rowVersion: 2 } });
    expect((await save(A, qid, { rowVersion: 2, answerChoice: 'yes', score: 4, flow: 'page', seq: 2 })).body.score).toBe(4);
  });

  it('채점 패널의 변경도 같다: 항목을 두 번 만들지도, 지우지 못했다고 하지도 않는다', async () => {
    const qid = newQuestion();
    const order = (seq: number, rowVersion: number) => ({ rowVersion, flow: 'panel', seq });
    const twice = async (method: string, path: string, body: Record<string, unknown>) => {
      const first = await send(A, method, path, body);
      expect(first.status).toBeLessThan(300);
      const second = await send(A, method, path, body);
      expect(second).toEqual({ status: 200, body: first.body });
      return first.body;
    };
    await twice('PATCH', `${qid}/scoring-mode`, { mode: 'composite', ...order(1, 1) });
    const made = await twice('POST', `${qid}/criteria`, { label: '계획', maxScore: 2, ...order(2, 2) });
    expect(made.criteria).toHaveLength(1);
    const c = made.criteria[0].id as number;
    await twice('PATCH', `criteria/${c}`, { score: 2, ...order(3, 3) });
    expect((await twice('DELETE', `criteria/${c}`, order(4, 4))).criteria).toHaveLength(0);
    // 거절된 요청은 다시 와도 거절한다
    const old = { label: '늦음', maxScore: 1, ...order(5, 1) };
    expect((await send(A, 'POST', `${qid}/criteria`, old)).status).toBe(409);
    expect((await send(A, 'POST', `${qid}/criteria`, old)).status).toBe(409);
  });
});
