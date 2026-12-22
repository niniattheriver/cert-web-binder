// 뒤바뀌어 닿은 자유형식 문서 저장(v1.7.2). 문항 저장(questions.save-order.test.ts)과 같은 차례(flow, seq, after)를 쓴다.
//  - 같은 화면의 더 나중 저장을 처리한 뒤에 닿은 앞 저장은 쓰지 않는다. 원래대로 되돌린 저장(바꿀 것이 없어 판이 그대로)이어도 같다.
//  - 문서에는 기준값이 따로 없어 판으로만 견준다: 화면이 답을 듣지 못한 제 앞 저장이 올린 판은 다른 사람의 저장이 아니다.
import type Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { createRichDocsRouter } from './richdocs.js';

let tmpDir: string;
let db: Database.Database;
let server: Server;
let base: string;
const A = 1;
const B = 2;
const C26 = 1;
const C27 = 2;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-rich-order-'));
  db = openDatabase(path.join(tmpDir, 'test.db'));
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','편집자A','editor',1), ('b','x','편집자B','editor',1)`,
  ).run();
  db.prepare(
    `INSERT INTO cycle (name, status, created_at, year) VALUES ('2026년 심사','active',@now,2026), ('2027년 심사','active',@now,2027)`,
  ).run({ now });
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'60','보안',1), (2,'60','보안',1)`).run();
  db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, updated_at)
     VALUES (1, '60.070.001', 1, '가상 문항', @now), (2, '60.070.001', 1, '가상 문항', @now)`,
  ).run({ now });
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: Number(req.header('x-user') ?? A) };
    next();
  });
  app.use('/api', createRichDocsRouter(db, { filesDir: path.join(tmpDir, 'files') }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method: string, urlPath: string, body: unknown, user = A): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-user': String(user) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const text = (t: string) => ({ title: '문서', contentJson: para(t), contentPlain: t });

async function newDoc(questionId?: number): Promise<number> {
  const r = await api('POST', '/api/richdocs', { ...text('처음'), ...(questionId ? { questionId } : {}) });
  expect(r.status).toBe(201);
  return r.body.id as number;
}
const save = (id: number, body: Record<string, unknown>, user = A) => api('PATCH', `/api/richdocs/${id}`, body, user);
const row = (id: number) =>
  db.prepare('SELECT content_plain, row_version FROM rich_doc WHERE id = ?').get(id) as { content_plain: string; row_version: number };
const lostCount = (id: number) =>
  (
    db
      .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity='rich_doc' AND entity_id = ? AND action='conflict_lost'`)
      .get(id) as { n: number }
  ).n;

describe('뒤바뀌어 닿은 자유형식 문서 저장', () => {
  it('원래대로 되돌린 내용이 먼저 처리되면, 늦게 닿은 중간 내용은 쓰지 않는다', async () => {
    const id = await newDoc();
    expect((await save(id, { rowVersion: 1, ...text('처음'), flow: 'r1', seq: 2 })).status).toBe(200);
    const late = await save(id, { rowVersion: 1, ...text('중간'), flow: 'r1', seq: 1 });
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({ contentPlain: '처음', rowVersion: 1 });
    expect(row(id)).toEqual({ content_plain: '처음', row_version: 1 });
    expect(lostCount(id)).toBe(0);
  });

  it('앞 저장이 들어갔지만 그 답을 듣지 못한 화면의 마지막 내용은 저장된다(탭을 닫거나 새로 고침, 끊긴 연결)', async () => {
    const id = await newDoc();
    expect((await save(id, { rowVersion: 1, ...text('중간'), flow: 'r2', seq: 1 })).body.rowVersion).toBe(2);
    expect((await save(id, { rowVersion: 1, ...text('마지막'), flow: 'r2', seq: 2 })).body.rowVersion).toBe(3);
    expect(row(id)).toEqual({ content_plain: '마지막', row_version: 3 });
    expect(lostCount(id)).toBe(0);
    // 새로 고친 화면은 그 저장이 들어간 내용을 보고 있는지 알 수 없다: 판이 옛것이면 묻는다
    const next = { rowVersion: 1, ...text('새 화면'), flow: 'r3', seq: 1, after: [{ flow: 'r2', seq: 2 }] };
    expect((await save(id, next)).status).toBe(409);
  });

  it('새로 연 화면이 저장한 뒤에 닿은 앞 화면의 저장은 마지막 것까지 쓰지 않는다', async () => {
    const id = await newDoc();
    const after = [{ flow: 'r7', seq: 2 }];
    expect((await save(id, { rowVersion: 1, ...text('처음'), flow: 'r8', seq: 1, after })).status).toBe(200);
    expect((await save(id, { rowVersion: 1, ...text('중간'), flow: 'r7', seq: 1 })).status).toBe(200);
    expect((await save(id, { rowVersion: 1, ...text('중간 이어서'), flow: 'r7', seq: 2 })).status).toBe(200);
    expect(row(id)).toEqual({ content_plain: '처음', row_version: 1 });
  });

  it('그사이 다른 사람이나 다른 화면이 저장했으면 전과 같이 409 다', async () => {
    const id = await newDoc();
    expect((await save(id, { rowVersion: 1, ...text('A 중간'), flow: 'r4', seq: 1 })).status).toBe(200);
    expect((await save(id, { rowVersion: 2, ...text('B 의 내용'), flow: 'other', seq: 1 }, B)).status).toBe(200);
    expect((await save(id, { rowVersion: 1, ...text('A 마지막'), flow: 'r4', seq: 2 })).status).toBe(409);
    expect((await save(id, { rowVersion: 1, ...text('A 의 다른 화면'), flow: 'r5', seq: 1 })).status).toBe(409);
    expect(row(id).content_plain).toBe('B 의 내용');
    expect(lostCount(id)).toBe(2);
  });

  it('저장은 연도마다 따로 센다: 한 연도로 저장한 뒤 늦게 닿은 다른 연도의 저장은 조용히 버리지 않고 거절한다', async () => {
    const id = await newDoc(1);
    db.prepare('INSERT INTO question_richdoc (question_id, rich_doc_id, sort) VALUES (2, ?, 1)').run(id);
    expect((await save(id, { rowVersion: 1, ...text('2027용'), cycleId: C27, flow: 'r6', seq: 2 })).status).toBe(200);
    const late = await save(id, { rowVersion: 1, ...text('2026용'), cycleId: C26, flow: 'r6', seq: 1 });
    expect(late.status).toBe(409);
    expect(late.body.reason).toBe('edit_year_not_linked');
    expect(row(id).content_plain).toBe('2027용');
  });

  it('차례를 싣지 않은 요청(1.7.1 화면)은 예전처럼 판만 본다', async () => {
    const id = await newDoc();
    expect((await save(id, { rowVersion: 1, ...text('첫 저장') })).status).toBe(200);
    expect((await save(id, { rowVersion: 1, ...text('늦은 저장') })).status).toBe(409);
    expect((await save(id, { rowVersion: 2, ...text('다음 저장') })).status).toBe(200);
    expect(row(id).content_plain).toBe('다음 저장');
  });
});
