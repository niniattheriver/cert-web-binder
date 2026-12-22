// /api/search 의 주기 범위(cycle-scope-2, PRE-13)와 번호 패스트패스 규칙(FIND-02) 시험.
// 2026(현재)과 2027 두 주기에 같은 번호 문항이 있고, 2027 에만 있는 문항, 영숫자 번호 문항이 있다.
import type Database from 'better-sqlite3';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { createSearchRouter } from './search.js';

let db: Database.Database;
let server: Server;
let base: string;
const id: Record<string, number> = {};

beforeAll(async () => {
  db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자','editor',1)`).run();
  const cycle = (name: string, year: number) =>
    Number(db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', ?, ?)`).run(name, year, now).lastInsertRowid);
  id.c26 = cycle('2026년 심사', 2026);
  id.c27 = cycle('2027년 심사', 2027);
  db.prepare(`INSERT INTO app_setting (key, value) VALUES ('activeCycleId', ?)`).run(String(id.c26));
  const category = (cycleId: number, code: string) =>
    Number(db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (?, ?, '분야', 1)`).run(cycleId, code).lastInsertRowid);
  id.cat26 = category(id.c26, '50');
  id.cat26b = category(id.c26, '90');
  id.cat27 = category(id.c27, '50');
  const question = (catId: number, no: string, body: string) =>
    Number(
      db
        .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, ?, 1, ?, ?)`)
        .run(catId, no, body, now).lastInsertRowid,
    );
  id.q26 = question(id.cat26, '50.010.010', '보호책임자를 지정하는가?');
  id.q26b = question(id.cat26, '50.020.010', '처리방침을 공개하는가?');
  id.q26alpha = question(id.cat26b, '90.A01.080', '영숫자 번호 문항');
  id.q27 = question(id.cat27, '50.010.010', '보호책임자를 지정하는가?');
  id.q27b = question(id.cat27, '50.020.010', '처리방침을 공개하는가?');
  id.q27new = question(id.cat27, '50.090.020', '국외 이전 절차가 있는가?');
  id.q27dup = question(id.cat27, '60.020.010', '처리방침 공개 절차(다른 분야 같은 뒷번호)');

  // 두 해 문항 모두에 이어진 하이라이트 하나
  const doc = Number(db.prepare(`INSERT INTO document (title) VALUES ('가상 지침')`).run().lastInsertRowid);
  const passage = Number(db.prepare(`INSERT INTO passage (document_id) VALUES (?)`).run(doc).lastInsertRowid);
  db.prepare(`INSERT INTO fts (kind, ref_id, content) VALUES ('passage', ?, '보호책임자 지정 공고 문구')`).run(passage);
  for (const q of [id.q26, id.q27]) {
    db.prepare(`INSERT INTO question_passage (question_id, passage_id, created_at) VALUES (?, ?, ?)`).run(q, passage, now);
  }

  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api/search', createSearchRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});

async function search(q: string, extra = ''): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}${extra}`);
  return { status: res.status, body: await res.json() };
}

describe('검색 범위: 지금 보는 연도의 문항 (cycle-scope-2)', () => {
  it('아무 범위도 없으면 현재 주기(2026)에서 찾고, 범위를 응답에 싣는다', async () => {
    const r = await search('50010010');
    expect(r.status).toBe(200);
    expect(r.body.cycle).toMatchObject({ id: id.c26, year: 2026 });
    expect(r.body.fastpath).toMatchObject({ questionId: id.q26, questionNo: '50.010.010', year: 2026 });
  });

  it('?cycle=, ?year=, ?question=, ?category= 로 2027 문항을 찾는다', async () => {
    for (const extra of [`&cycle=${id.c27}`, '&year=2027', `&question=${id.q27}`, `&category=${id.cat27}`]) {
      const r = await search('50.010.010', extra);
      expect(r.status, extra).toBe(200);
      expect(r.body.cycle, extra).toMatchObject({ id: id.c27, year: 2027 });
      expect(r.body.fastpath, extra).toMatchObject({ questionId: id.q27, year: 2027 });
    }
  });

  it('2027 에만 있는 문항은 2027 범위에서 번호와 본문으로 찾힌다', async () => {
    expect((await search('50.090.020')).body.fastpath).toBeNull();
    const byNo = await search('50.090.020', '&year=2027');
    expect(byNo.body.fastpath).toMatchObject({ questionId: id.q27new });
    const byText = await search('국외 이전', '&year=2027');
    expect(byText.body.questions.map((q: any) => q.id)).toEqual([id.q27new]);
    expect(byText.body.questions[0]).toMatchObject({ cycleId: id.c27, year: 2027 });
    const short = await search('국외', '&year=2027'); // 3자 미만: LIKE 경로
    expect(short.body.questions[0]).toMatchObject({ id: id.q27new, cycleId: id.c27, year: 2027 });
  });

  it('하이라이트에 이어진 문항 번호는 범위 주기의 것만 싣는다 (두 해 번호가 겹쳐 보이지 않게)', async () => {
    const r26 = await search('보호책임자 지정');
    expect(r26.body.passages[0].questionNos).toEqual(['50.010.010']);
    const r27 = await search('보호책임자 지정', '&year=2027');
    expect(r27.body.passages[0].questionNos).toEqual(['50.010.010']);
  });

  it('잘못된 범위는 400 (없는 주기, 형식 오류)', async () => {
    for (const extra of ['&cycle=abc', '&cycle=999', '&year=1999', '&year=2030', '&question=x']) {
      expect((await search('50010010', extra)).status, extra).toBe(400);
    }
    expect((await search('', '&cycle=abc')).status).toBe(400);
    // 사유는 화면이 보이는 자리(details)에 준다 (V3-CYCLE-07)
    expect((await search('50010010', '&year=2030')).body).toEqual({ error: 'validation', details: '2030년 주기가 없습니다.' });
  });

  it('화면 맥락에서 온 연도에 주기가 없으면(fallback=1) 막지 않고 현재 주기에서 찾는다 (V3-CYCLE-04)', async () => {
    for (const extra of ['&year=2030&fallback=1', '&cycle=999&fallback=1']) {
      const r = await search('50010010', extra);
      expect(r.status, extra).toBe(200);
      expect(r.body.cycle, extra).toMatchObject({ id: id.c26, year: 2026 });
      expect(r.body.fastpath, extra).toMatchObject({ questionId: id.q26 });
    }
    // 주기가 있는 연도는 그 연도에서
    expect((await search('50010010', '&year=2027&fallback=1')).body.fastpath).toMatchObject({ questionId: id.q27 });
  });

  it('맥락 문항을 찾지 못하면 현재 주기로 찾는다', async () => {
    const r = await search('50010010', '&question=99999');
    expect(r.status).toBe(200);
    expect(r.body.cycle).toMatchObject({ id: id.c26 });
  });
});

describe('번호 패스트패스 (FIND-02)', () => {
  it('8자리 번호가 그 연도에 없으면 뒷번호만 같은 다른 문항으로 바로 이동하지 않고 후보로만 돌려준다', async () => {
    const r = await search('60.010.010');
    expect(r.body.fastpath).toBeNull();
    expect(r.body.number).toEqual({ kind: 'full', canonical: '60.010.010' });
    expect(r.body.similar.map((q: any) => q.questionNo)).toEqual(['50.010.010']);
    expect(r.body.similar[0]).toMatchObject({ id: id.q26, cycleId: id.c26, year: 2026 });
  });

  it('정확히 있는 8자리 번호는 바로 이동, 후보는 비어 있다', async () => {
    const r = await search('50010010');
    expect(r.body.fastpath).toMatchObject({ questionId: id.q26 });
    expect(r.body.number).toEqual({ kind: 'full', canonical: '50.010.010' });
    expect(r.body.similar).toEqual([]);
  });

  it('뒷번호 6자리가 하나만 맞으면 바로 이동, 여럿이면 바로 이동 없이 후보로', async () => {
    const one = await search('020010');
    expect(one.body.fastpath).toMatchObject({ questionId: id.q26b });
    const many = await search('020010', '&year=2027');
    expect(many.body.fastpath).toBeNull();
    expect(many.body.number).toEqual({ kind: 'suffix', canonical: '020.010' });
    expect(many.body.similar.map((q: any) => q.questionNo).sort()).toEqual(['50.020.010', '60.020.010']);
  });

  it('중간 그룹이 영숫자인 번호(90.A01.080)를 구분자 없이, 소문자로 써도 찾는다', async () => {
    for (const typed of ['90A01080', '90a01080', '90.A01.080', 'A01080']) {
      const r = await search(typed);
      expect(r.body.fastpath, typed).toMatchObject({ questionId: id.q26alpha, questionNo: '90.A01.080' });
    }
  });

  it('번호가 아닌 검색어는 number 가 null', async () => {
    const r = await search('처리방침');
    expect(r.body.number).toBeNull();
    expect(r.body.similar).toEqual([]);
  });

  it('날짜는 번호로 보지 않는다: 그 번호의 문항이 있을 때만 구분자 없는 8자리를 번호로 읽는다 (V3-CYCLE-03)', async () => {
    for (const typed of ['2026. 1. 1.', '2026.01.05', '2026-01-01', '20260101']) {
      const r = await search(typed);
      expect(r.body.number, typed).toBeNull();
      expect(r.body.fastpath, typed).toBeNull();
      expect(r.body.similar, typed).toEqual([]);
    }
    // 번호 모양으로 쓴 것은 번호다: 그 연도에 없다고 알린다
    expect((await search('20.260.101')).body.number).toEqual({ kind: 'full', canonical: '20.260.101' });
    // 뒷번호가 같은 문항이 있으면 번호일 수 있다: 후보로 보인다(FIND-02)
    const near = Number(
      db
        .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, '50.260.102', 9, '가', ?)`)
        .run(id.cat26, new Date().toISOString()).lastInsertRowid,
    );
    const similar = await search('20260102');
    expect(similar.body.number).toEqual({ kind: 'full', canonical: '20.260.102' });
    expect(similar.body.similar.map((q: any) => q.id)).toEqual([near]);
    // 정확히 그 번호의 문항이 있으면 바로 이동한다
    const exact = Number(
      db
        .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, '20.260.101', 9, '나', ?)`)
        .run(id.cat26, new Date().toISOString()).lastInsertRowid,
    );
    const hit = await search('20260101');
    expect(hit.body.number).toEqual({ kind: 'full', canonical: '20.260.101' });
    expect(hit.body.fastpath).toMatchObject({ questionId: exact });
  });
});
