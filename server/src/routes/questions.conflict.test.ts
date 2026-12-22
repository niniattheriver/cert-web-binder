// 문항 저장 충돌 안전망 통합 테스트(v1.7.2: CS-01/PRE-11, CS-08/PRE-21)
// :memory: DB + 전체 마이그레이션 + 실제 라우터. 두 편집자(A=1, B=2)를 x-user 헤더로 구분한다.
//  - 글 칸(지적/권장, 답변) 저장에 화면 초안의 기준값(baseFindingsText, baseAnswerPlain)을 함께 보내면, 판(rowVersion)이
//    맞아도 지금 값이 기준값과 다를 때 409 로 거절하고 거절된 글을 change_log 에 남긴다.
//  - 글 칸만 담고 기준값이 모두 맞는 저장은 그사이 점수, 검토완료, 세부항목으로 판만 올랐어도 받는다(V1-EDIT-01).
//  - 화면이 보냈지만 답을 받지 못한 글(sentFindingsText)이 실제로 들어갔는지는 변경 기록으로 가린다(V1-EDIT-02).
//  - 근거 메모 저장은 순번(sort)을 보내지 않아도 되고, 옛 화면이 보낸 순번이 다른 근거와 겹치면 409 로 되돌린다.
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

function newQuestion(no: string): number {
  return Number(
    db
      .prepare(
        `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
         VALUES (1, ?, ?, '본문', 3, 0, ?)`,
      )
      .run(no, Number(no.replace(/\D/g, '')), new Date().toISOString()).lastInsertRowid,
  );
}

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
    const u = Number(req.header('x-user') ?? A);
    (req as unknown as { session: { userId: number } }).session = { userId: u };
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

async function call(
  user: number,
  method: string,
  p: string,
  bodyObj?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-user': String(user) },
    body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
  });
  return { status: res.status, body: await res.json() };
}

const lostCount = (qid: number) =>
  (
    db
      .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity='question' AND entity_id = ? AND action='conflict_lost'`)
      .get(qid) as { n: number }
  ).n;

describe('글 칸 기준값 확인(CS-01/PRE-11)', () => {
  it('판이 최신이어도 지적/권장의 기준값이 지금 값과 다르면 409, 다른 편집자의 글은 그대로, 거절된 글은 change_log 에', async () => {
    const qid = newQuestion('50.100.010');
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    // B 화면: 지적 '' 기준. A 가 먼저 지적을 저장한다
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: 'A 의 지적' });
    expect(a.status).toBe(200);
    // B 는 점수 409 등으로 판만 최신(a.body.rowVersion)이 됐고, 지적 칸의 초안은 옛 기준('' = null)에서 썼다
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, {
      rowVersion: a.body.rowVersion,
      findingsText: 'B 가 옛 값 위에 쓴 글',
      baseFindingsText: null,
    });
    expect(b.status).toBe(409);
    expect(b.body.server.findingsText).toBe('A 의 지적');
    const row = db.prepare('SELECT findings_text, row_version FROM question WHERE id = ?').get(qid) as {
      findings_text: string;
      row_version: number;
    };
    expect(row.findings_text).toBe('A 의 지적');
    expect(row.row_version).toBe(a.body.rowVersion);
    expect(lostCount(qid)).toBe(1);
    const lost = db
      .prepare(`SELECT after_json FROM change_log WHERE entity='question' AND entity_id = ? AND action='conflict_lost'`)
      .get(qid) as { after_json: string };
    expect(lost.after_json).toContain('B 가 옛 값 위에 쓴 글');
  });

  it('기준값을 보내는 글 자신으로 두면 서버의 글은 바뀌지 않고, 그 글은 기록에 남으며 최신본을 돌려준다(R2-17)', async () => {
    const qid = newQuestion('50.100.015');
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: 'A 의 지적' });
    // 비교 창에서 [최신 내용 불러오기]를 고른 B 가 버리는 글(판은 최신이든 옛것이든)
    for (const rowVersion of [v1, a.body.rowVersion as number]) {
      const b = await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: 'B 의 글', baseFindingsText: 'B 의 글' });
      expect(b.status).toBe(409);
      expect(b.body.server).toMatchObject({ findingsText: 'A 의 지적', rowVersion: a.body.rowVersion });
    }
    expect(lostCount(qid)).toBe(2);
    // 서버의 글이 마침 같으면 바꿀 것이 없다
    const same = await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: 'A 의 지적', baseFindingsText: 'A 의 지적' });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ findingsText: 'A 의 지적', rowVersion: a.body.rowVersion });
  });

  it('기준값이 지금 값과 같으면 저장된다(null 과 빈 글은 같은 값)', async () => {
    const qid = newQuestion('50.100.020');
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const first = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: '첫 글', baseFindingsText: '' });
    expect(first.status).toBe(200);
    const second = await call(A, 'PATCH', `/api/questions/${qid}`, {
      rowVersion: first.body.rowVersion,
      findingsText: '첫 글 + 이어 씀',
      baseFindingsText: '첫 글',
    });
    expect(second.status).toBe(200);
    expect(second.body.findingsText).toBe('첫 글 + 이어 씀');
    // 비우기도 같은 규칙
    const cleared = await call(A, 'PATCH', `/api/questions/${qid}`, {
      rowVersion: second.body.rowVersion,
      findingsText: null,
      baseFindingsText: '첫 글 + 이어 씀',
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.findingsText).toBeNull();
    expect(lostCount(qid)).toBe(0);
  });

  it('기준값을 보내지 않는 요청(예전 화면, API)은 지금처럼 판만 본다', async () => {
    const qid = newQuestion('50.100.030');
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: 'A' });
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion: a.body.rowVersion, findingsText: 'B' });
    expect(b.status).toBe(200);
    expect(b.body.findingsText).toBe('B');
  });

  it('점수만 저장하는 요청은 지적 기준값을 보지 않는다(글 칸을 쓰지 않으므로)', async () => {
    const qid = newQuestion('50.100.040');
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: 'A' });
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, {
      rowVersion: a.body.rowVersion,
      answerChoice: 'yes',
      score: 3,
      baseFindingsText: null,
    });
    expect(b.status).toBe(200);
    expect(b.body.findingsText).toBe('A');
    expect(b.body.answerChoice).toBe('yes');
  });

  it('답변(answerPlain)도 기준값이 다르면 409', async () => {
    const qid = newQuestion('50.100.050');
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, answerPlain: 'A 답변' });
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, {
      rowVersion: a.body.rowVersion,
      answerPlain: 'B 답변',
      baseAnswerPlain: null,
    });
    expect(b.status).toBe(409);
    expect((db.prepare('SELECT answer_plain FROM question WHERE id = ?').get(qid) as { answer_plain: string }).answer_plain).toBe('A 답변');
  });
});

describe('글은 그대로이고 판만 오른 저장(V1-EDIT-01)', () => {
  /** 지적이 '처음 글'인 문항을 A 가 열어 둔 상태. 돌려주는 rowVersion 이 A 화면의 판이다 */
  async function opened(no: string): Promise<{ qid: number; rowVersion: number }> {
    const qid = newQuestion(no);
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const r = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: '처음 글', baseFindingsText: null });
    return { qid, rowVersion: r.body.rowVersion as number };
  }

  it('다른 편집자가 점수만 바꾼 뒤 옛 판으로 보낸 지적은 저장되고, 그 점수는 그대로 남는다(거절 기록 없음)', async () => {
    const { qid, rowVersion } = await opened('50.110.010');
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, answerChoice: 'yes', score: 2 });
    expect(b.status).toBe(200);
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, {
      rowVersion,
      findingsText: '처음 글 + 이어 씀',
      baseFindingsText: '처음 글',
    });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({
      findingsText: '처음 글 + 이어 씀',
      answerChoice: 'yes',
      score: 2,
      rowVersion: b.body.rowVersion + 1,
    });
    expect(lostCount(qid)).toBe(0);
    // 변경 기록: A 의 저장은 글만 바꿨고, 점수는 B 가 넣은 값 그대로다
    const log = db
      .prepare(
        `SELECT actor_id, before_json, after_json FROM change_log
         WHERE entity='question' AND entity_id = ? AND action='update' ORDER BY id DESC LIMIT 1`,
      )
      .get(qid) as { actor_id: number; before_json: string; after_json: string };
    expect(log.actor_id).toBe(A);
    expect(JSON.parse(log.before_json)).toMatchObject({ findingsText: '처음 글', answerChoice: 'yes', score: 2 });
    expect(JSON.parse(log.after_json)).toMatchObject({ findingsText: '처음 글 + 이어 씀', answerChoice: 'yes', score: 2 });
  });

  it('검토완료만 바뀐 경우, 비우는 저장도 같다', async () => {
    const { qid, rowVersion } = await opened('50.110.020');
    expect((await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, reviewed: true })).status).toBe(200);
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: null, baseFindingsText: '처음 글' });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ findingsText: null, reviewed: true });
    expect(lostCount(qid)).toBe(0);
  });

  it('글이 실제로 바뀌었으면 지금처럼 409 이고 다른 편집자의 글은 그대로다', async () => {
    const { qid, rowVersion } = await opened('50.110.030');
    expect((await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: 'B 의 글', baseFindingsText: '처음 글' })).status).toBe(200);
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: 'A 의 글', baseFindingsText: '처음 글' });
    expect(a.status).toBe(409);
    expect(a.body.server.findingsText).toBe('B 의 글');
    expect(lostCount(qid)).toBe(1);
  });

  it('기준값을 보내지 않았거나 점수, 답변 서식을 함께 담은 저장은 판이 다르면 409', async () => {
    const { qid, rowVersion } = await opened('50.110.040');
    expect((await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, reviewed: true })).status).toBe(200);
    const bodies = [
      { findingsText: 'X' },
      { findingsText: 'X', baseFindingsText: '처음 글', answerChoice: 'no', score: 0 },
      { findingsText: 'X', baseFindingsText: '처음 글', reviewed: false },
      { findingsText: 'X', baseFindingsText: '처음 글', answerPlain: '답변' },
      { answerPlain: '답변', baseAnswerPlain: null, answerJson: { type: 'doc' } },
      { baseFindingsText: '처음 글' },
    ];
    for (const b of bodies) {
      const r = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion, ...b });
      expect(r.status, JSON.stringify(b)).toBe(409);
    }
    const row = db.prepare('SELECT findings_text, answer_plain, answer_choice, reviewed FROM question WHERE id = ?').get(qid);
    expect(row).toEqual({ findings_text: '처음 글', answer_plain: null, answer_choice: null, reviewed: 1 });
  });

  it('이미 서버에 있는 글과 같은 글을 보내면 기준값이 옛것이어도 충돌이 아니다(판도 그대로)', async () => {
    const { qid, rowVersion } = await opened('50.110.050');
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: '같은 글', baseFindingsText: '처음 글' });
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: '같은 글', baseFindingsText: '처음 글' });
    expect(a.status).toBe(200);
    expect(a.body.rowVersion).toBe(b.body.rowVersion);
    expect(lostCount(qid)).toBe(0);
  });

  it('409 는 그 글을 마지막으로 바꾼 사람을 알려 준다(그 뒤 점수만 바꾼 사람이 아니라)', async () => {
    const { qid, rowVersion } = await opened('50.110.060');
    const b = await call(B, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: 'B 의 글', baseFindingsText: '처음 글' });
    // B 가 글을 바꾼 뒤 A 가 다른 탭에서 점수만 넣었다: updated_by 는 A 지만 글은 B 가 썼다
    expect((await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: b.body.rowVersion, answerChoice: 'no' })).status).toBe(200);
    const a = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion, findingsText: 'A 의 글', baseFindingsText: '처음 글' });
    expect(a.status).toBe(409);
    expect(a.body.server.updatedByName).toBe('편집자A');
    expect(a.body.textSavedBy).toMatchObject({ id: B, name: '편집자B' });
    expect(a.body.textSavedBy.at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

describe('답을 받지 못한 앞 저장(V1-EDIT-02)', () => {
  /** 지적이 '처음'인 문항. A 화면이 아는 판(v)까지 돌려준다 */
  async function opened(no: string): Promise<{ qid: number; v: number }> {
    const qid = newQuestion(no);
    const v1 = (await call(A, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    const r = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v1, findingsText: '처음', baseFindingsText: null });
    return { qid, v: r.body.rowVersion as number };
  }
  const save = (user: number, qid: number, body: Record<string, unknown>) => call(user, 'PATCH', `/api/questions/${qid}`, body);
  const findings = (qid: number) =>
    (db.prepare('SELECT findings_text AS t FROM question WHERE id = ?').get(qid) as { t: string | null }).t;

  it('앞 저장이 들어간 것을 모르고 옛 기준값으로 보낸 새 글은 충돌이 아니다. 앞 저장이 아직이어도 같다', async () => {
    const { qid, v } = await opened('50.120.010');
    const sent = [{ text: '처음 하나', rowVersion: v }];
    // 앞 저장이 먼저 들어간 경우
    expect((await save(A, qid, { rowVersion: v, findingsText: '처음 하나', baseFindingsText: '처음' })).status).toBe(200);
    const two = await save(A, qid, { rowVersion: v, findingsText: '처음 하나 둘', baseFindingsText: '처음', sentFindingsText: sent });
    expect(two.status).toBe(200);
    expect(two.body.findingsText).toBe('처음 하나 둘');
    // 차례가 뒤바뀐 경우: 새 글이 먼저 닿고, 뒤늦게 닿은 앞 저장은 새 글을 덮지 못한다
    const o = await opened('50.120.011');
    const first = await save(A, o.qid, {
      rowVersion: o.v,
      findingsText: '처음 하나 둘',
      baseFindingsText: '처음',
      sentFindingsText: [{ text: '처음 하나', rowVersion: o.v }],
    });
    expect(first.status).toBe(200);
    expect((await save(A, o.qid, { rowVersion: o.v, findingsText: '처음 하나', baseFindingsText: '처음' })).status).toBe(409);
    expect(findings(o.qid)).toBe('처음 하나 둘');
  });

  it('앞 저장이 들어간 뒤 다른 사람이 바꿨으면 409: 기준값과 같은 글로 되돌려 놓았어도 덮지 않는다', async () => {
    for (const [no, other] of [
      ['50.120.020', 'B 의 글'],
      ['50.120.021', '처음'],
    ] as const) {
      const { qid, v } = await opened(no);
      const one = await save(A, qid, { rowVersion: v, findingsText: '처음 하나', baseFindingsText: '처음' });
      expect((await save(B, qid, { rowVersion: one.body.rowVersion, findingsText: other, baseFindingsText: '처음 하나' })).status).toBe(200);
      const two = await save(A, qid, {
        rowVersion: v,
        findingsText: '처음 하나 둘',
        baseFindingsText: '처음',
        sentFindingsText: [{ text: '처음 하나', rowVersion: v }],
      });
      expect(two.status, other).toBe(409);
      expect(two.body.textSavedBy).toMatchObject({ id: B });
      expect(findings(qid)).toBe(other);
    }
  });

  it('이미 들어갔던 글을 다시 보내면(닫은 탭을 되살림) 그 뒤 다른 사람이 지우거나 고친 것을 되돌리지 않고 지금 값을 돌려준다', async () => {
    for (const [no, other] of [
      ['50.120.030', null],
      ['50.120.031', '처음'],
      ['50.120.032', 'B 가 고친 글'],
    ] as const) {
      const { qid, v } = await opened(no);
      const one = await save(A, qid, { rowVersion: v, findingsText: '처음 하나', baseFindingsText: '처음' });
      const b = await save(B, qid, { rowVersion: one.body.rowVersion, findingsText: other, baseFindingsText: '처음 하나' });
      const again = await save(A, qid, {
        rowVersion: v,
        findingsText: '처음 하나',
        baseFindingsText: '처음',
        sentFindingsText: [{ text: '처음 하나', rowVersion: v }],
      });
      expect(again.status, String(other)).toBe(200);
      expect(again.body).toMatchObject({ findingsText: other, rowVersion: b.body.rowVersion });
      expect(lostCount(qid)).toBe(0);
    }
  });

  it('보냈다고 한 글이 실제로는 들어가지 않았으면 기준값만 본다: 예전에 저장한 같은 글, 다른 사람의 같은 글은 내 저장이 아니다', async () => {
    const { qid, v } = await opened('50.120.040');
    // '처음'은 v 가 되기 전에 저장한 글이다. v 뒤에 A 가 보낸 '처음'은 닿지 않았고, 그사이 B 가 바꿨다
    expect((await save(B, qid, { rowVersion: v, findingsText: 'B 의 글', baseFindingsText: '처음' })).status).toBe(200);
    const old = await save(A, qid, {
      rowVersion: v,
      findingsText: '처음',
      baseFindingsText: '다른 기준',
      sentFindingsText: [{ text: '처음', rowVersion: v }],
    });
    expect(old.status).toBe(409);
    // B 가 저장한 글과 같은 글을 A 가 보냈다고 해도, B 의 글이 바뀐 뒤면 A 의 저장으로 치지 않는다
    const cur = (await call(B, 'GET', `/api/questions/${qid}`)).body.rowVersion as number;
    expect((await save(B, qid, { rowVersion: cur, findingsText: 'B 의 새 글', baseFindingsText: 'B 의 글' })).status).toBe(200);
    const same = await save(A, qid, {
      rowVersion: v,
      findingsText: 'B 의 글',
      baseFindingsText: '처음',
      sentFindingsText: [{ text: 'B 의 글', rowVersion: v }],
    });
    expect(same.status).toBe(409);
    expect(findings(qid)).toBe('B 의 새 글');
  });

  it('탭을 떠나며 앞 저장의 답을 기다리지 못하고 보낸 점수, 검토완료는 기준값을 싣는다: 내 지적 저장으로 오른 판에 막히지 않는다', async () => {
    const { qid, v } = await opened('50.120.050');
    expect((await save(A, qid, { rowVersion: v, findingsText: '처음 하나', baseFindingsText: '처음' })).status).toBe(200);
    // 화면이 본 문항의 확인값과, 검토완료를 누를 때 본 점수도 함께 보낸다(G2-2, G2-3)
    const seen = { questionHash: questionHash({ body: '본문', max_score: 3, allow_na: 0, question_type: null }) };
    const scored = await save(A, qid, { rowVersion: v, answerChoice: 'yes', score: 2, baseAnswerChoice: null, baseScore: null, ...seen });
    expect(scored.status).toBe(200);
    expect(scored.body).toMatchObject({ answerChoice: 'yes', score: 2, findingsText: '처음 하나' });
    const seenScore = { answerChoice: 'yes', score: 2 };
    const reviewed = await save(A, qid, { rowVersion: v, reviewed: true, baseReviewed: false, ...seen, seenScore });
    expect(reviewed.status).toBe(200);
    expect(reviewed.body).toMatchObject({ reviewed: true, answerChoice: 'yes', score: 2 });
  });

  it('그사이 다른 사람이 채점했으면 기준값이 달라 409: 그 점수를 덮지 않는다', async () => {
    const { qid, v } = await opened('50.120.060');
    expect((await save(B, qid, { rowVersion: v, answerChoice: 'yes', score: 1 })).status).toBe(200);
    for (const body of [
      { answerChoice: 'no', baseAnswerChoice: null, baseScore: null },
      { answerChoice: 'yes', score: 3, baseAnswerChoice: 'yes', baseScore: 2 },
      { answerChoice: 'no', baseAnswerChoice: 'yes' }, // 기준값이 하나라도 빠지면 판으로 확인한다
      { answerChoice: 'no', baseScore: 1 },
      { reviewed: true, answerChoice: 'no', baseReviewed: false },
    ]) {
      expect((await save(A, qid, { rowVersion: v, ...body })).status, JSON.stringify(body)).toBe(409);
    }
    const row = db.prepare('SELECT answer_choice, score, reviewed FROM question WHERE id = ?').get(qid);
    expect(row).toEqual({ answer_choice: 'yes', score: 1, reviewed: 0 });
  });
});

describe('근거 메모와 순서(CS-08/PRE-21)', () => {
  function seedEvidence(qid: number): [number, number] {
    const doc = Number(db.prepare(`INSERT INTO document (title) VALUES ('지침서')`).run().lastInsertRowid);
    const p1 = Number(db.prepare('INSERT INTO passage (document_id) VALUES (?)').run(doc).lastInsertRowid);
    const p2 = Number(db.prepare('INSERT INTO passage (document_id) VALUES (?)').run(doc).lastInsertRowid);
    const now = new Date().toISOString();
    const ins = db.prepare('INSERT INTO question_passage (question_id, passage_id, sort, created_at) VALUES (?, ?, ?, ?)');
    ins.run(qid, p1, 1, now);
    ins.run(qid, p2, 2, now);
    return [p1, p2];
  }
  const sortsOf = (qid: number) =>
    (
      db.prepare('SELECT passage_id, sort FROM question_passage WHERE question_id = ? ORDER BY passage_id').all(qid) as {
        passage_id: number;
        sort: number;
      }[]
    ).map((x) => x.sort);

  it('메모만 저장하는 요청(sort 없음)은 다른 편집자가 바꾼 순서를 그대로 둔다', async () => {
    const qid = newQuestion('50.200.010');
    const [p1, p2] = seedEvidence(qid);
    const reorder = await call(A, 'PATCH', `/api/questions/${qid}/evidence`, {
      items: [
        { type: 'passage', passageId: p2, sort: 1 },
        { type: 'passage', passageId: p1, sort: 2 },
      ],
    });
    expect(reorder.status).toBe(200);
    const r = await call(B, 'PATCH', `/api/questions/${qid}/evidence`, {
      items: [{ type: 'passage', passageId: p1, note: 'B 메모' }],
    });
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: { passageId: number }) => i.passageId)).toEqual([p2, p1]);
    expect(r.body.items.find((i: { passageId: number }) => i.passageId === p1).note).toBe('B 메모');
    expect(sortsOf(qid)).toEqual([2, 1]);
  });

  it('옛 화면이 메모와 함께 보낸 순번이 다른 근거와 겹치면 409, 순서와 메모는 그대로', async () => {
    const qid = newQuestion('50.200.020');
    const [p1, p2] = seedEvidence(qid);
    await call(A, 'PATCH', `/api/questions/${qid}/evidence`, {
      items: [
        { type: 'passage', passageId: p2, sort: 1 },
        { type: 'passage', passageId: p1, sort: 2 },
      ],
    });
    // 예전 화면의 saveNote 와 같은 요청: 옛 순번(1)을 함께 보낸다
    const r = await call(B, 'PATCH', `/api/questions/${qid}/evidence`, {
      items: [{ type: 'passage', passageId: p1, sort: 1, note: 'B 메모' }],
    });
    expect(r.status).toBe(409);
    expect(sortsOf(qid)).toEqual([2, 1]);
    const note = db.prepare('SELECT note FROM question_passage WHERE question_id = ? AND passage_id = ?').get(qid, p1) as {
      note: string | null;
    };
    expect(note.note).toBeNull();
  });

  it('전체 순서 저장(1..n)과, 겹치지 않는 순번을 담은 메모 저장은 그대로 된다', async () => {
    const qid = newQuestion('50.200.030');
    const [p1, p2] = seedEvidence(qid);
    const reorder = await call(A, 'PATCH', `/api/questions/${qid}/evidence`, {
      items: [
        { type: 'passage', passageId: p2, sort: 1 },
        { type: 'passage', passageId: p1, sort: 2 },
      ],
    });
    expect(reorder.status).toBe(200);
    expect(sortsOf(qid)).toEqual([2, 1]);
    const r = await call(A, 'PATCH', `/api/questions/${qid}/evidence`, {
      items: [{ type: 'passage', passageId: p1, sort: 2, note: '같은 순번' }],
    });
    expect(r.status).toBe(200);
    expect(sortsOf(qid)).toEqual([2, 1]);
  });
});
