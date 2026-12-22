// 뷰어 팝오버의 근거 연결 문항: 연도 표시(UI-01)와 이전 버전, 확인 필요 근거의 연결 변경 막기(ANC-03)
// - GET /api/docs/versions/:vid/anchors 는 문항마다 연도(cycleId, year, cycleName)와 그 버전이 현재 버전인지(isCurrent)를 싣는다
// - 연결 추가, 해제 요청은 본 버전(versionId)을 꼭 싣고(없으면 400), 그 버전이 문서의 현재 버전일 때만 바꾼다(아니면 409)
// - 현재 버전에서 위치를 다시 확인해야 하는(needs_review, unresolved) 근거에는 새 문항을 잇지 않는다(409)
import type Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { createAnchorsRouter } from './anchors.js';

let db: Database.Database;
let server: Server;
let base = '';
let q26 = 0;
let q27 = 0;
let q27b = 0;
let v1 = 0;
let v2 = 0;
let passageP = 0;
let passageR = 0;

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function linkedIds(passageId: number): number[] {
  return (
    db.prepare('SELECT question_id FROM question_passage WHERE passage_id = ? ORDER BY question_id').all(passageId) as {
      question_id: number;
    }[]
  ).map((r) => r.question_id);
}

beforeAll(async () => {
  db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2026년 심사','active',?,2026)`).run(now);
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2027년 심사','active',?,2027)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'60','가상 분야',1), (2,'60','가상 분야',1)`).run();
  const insQ = db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?,?,?,?,?)`,
  );
  q26 = Number(insQ.run(1, '60.060.020', 1, '가상 문항 본문', now).lastInsertRowid);
  q27 = Number(insQ.run(2, '60.060.020', 1, '가상 문항 본문', now).lastInsertRowid);
  q27b = Number(insQ.run(2, '60.060.030', 2, '다른 가상 문항', now).lastInsertRowid);

  const docId = Number(db.prepare(`INSERT INTO document (title) VALUES ('가상 지침')`).run().lastInsertRowid);
  const insV = db.prepare(
    `INSERT INTO document_version
       (document_id, version_label, file_sha256, file_name, file_size, page_count, status, is_current, uploaded_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  v1 = Number(insV.run(docId, 'v1', '1'.repeat(64), 'a.pdf', 10, 1, 'active', 0, now).lastInsertRowid);
  v2 = Number(insV.run(docId, 'v2', '2'.repeat(64), 'b.pdf', 10, 1, 'active', 1, now).lastInsertRowid);

  const insP = db.prepare(`INSERT INTO passage (document_id, color) VALUES (?, 'yellow')`);
  const insA = db.prepare(
    `INSERT INTO passage_anchor
       (passage_id, document_version_id, quote_exact, start_offset, end_offset, page_start, page_end, rects_json, status, method)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const rects = JSON.stringify([{ page: 1, rects: [[0.1, 0.1, 0.5, 0.12]] }]);
  passageP = Number(insP.run(docId).lastInsertRowid);
  insA.run(passageP, v1, '복구 시험 결과', 0, 7, 1, 1, rects, 'resolved', 'manual');
  insA.run(passageP, v2, '복구 시험 결과', 0, 7, 1, 1, rects, 'resolved_auto', 'exact');
  passageR = Number(insP.run(docId).lastInsertRowid);
  insA.run(passageR, v1, '두 번이다', 10, 15, 1, 1, rects, 'resolved', 'manual');
  insA.run(passageR, v2, '두 번이다', null, null, null, null, null, 'needs_review', null);
  const insL = db.prepare(`INSERT INTO question_passage (question_id, passage_id, sort, created_at) VALUES (?,?,1,?)`);
  insL.run(q26, passageP, now);
  insL.run(q27, passageP, now);
  insL.run(q26, passageR, now);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api', createAnchorsRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});

describe('UI-01: 근거 목록의 문항 연도', () => {
  it('문항마다 연도와 주기 이름, 버전이 현재 버전인지 싣는다', async () => {
    const cur = await call('GET', `/api/docs/versions/${v2}/anchors`);
    expect(cur.status).toBe(200);
    expect(cur.body.isCurrent).toBe(true);
    const p = cur.body.anchors.find((a: { passageId: number }) => a.passageId === passageP);
    expect(p.questions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: q26, questionNo: '60.060.020', cycleId: 1, year: 2026, cycleName: '2026년 심사' }),
        expect.objectContaining({ id: q27, questionNo: '60.060.020', cycleId: 2, year: 2027, cycleName: '2027년 심사' }),
      ]),
    );
    const old = await call('GET', `/api/docs/versions/${v1}/anchors`);
    expect(old.body.isCurrent).toBe(false);
  });
});

describe('ANC-03: 이전 버전 화면과 확인 필요 근거에서는 연결을 바꾸지 않는다', () => {
  it('이전 버전(versionId)으로 온 추가, 해제는 409 이고 연결은 그대로다', async () => {
    const add = await call('POST', `/api/passages/${passageP}/links`, { questionId: q27b, versionId: v1 });
    expect(add.status).toBe(409);
    expect(add.body.error).toBe('version_not_current');
    const del = await call('DELETE', `/api/passages/${passageP}/links/${q26}?versionId=${v1}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toBe('version_not_current');
    expect(linkedIds(passageP)).toEqual([q26, q27]);
  });

  it('현재 버전(versionId)이면 추가, 해제가 된다', async () => {
    const add = await call('POST', `/api/passages/${passageP}/links`, { questionId: q27b, versionId: v2 });
    expect(add.status).toBe(201);
    const del = await call('DELETE', `/api/passages/${passageP}/links/${q27b}?versionId=${v2}`);
    expect(del.status).toBe(200);
    expect(linkedIds(passageP)).toEqual([q26, q27]);
  });

  it('본 버전(versionId) 없이 온 추가, 해제는 400 으로 새로 고치라고 알리고 연결은 그대로다', async () => {
    const links = `/api/passages/${passageP}/links`;
    for (const [method, path, body] of [
      ['POST', links, { questionId: q27b }],
      ['POST', links, { questionId: q27b, versionId: null }],
      ['DELETE', `${links}/${q26}`],
      ['DELETE', `${links}/${q26}?confirm=1`],
      ['DELETE', `${links}/${q26}?versionId=`],
      ['DELETE', `${links}/${q26}?versionId=abc`],
    ] as [string, string, unknown?][]) {
      const r = await call(method, path, body);
      expect([r.status, r.body.error], `${method} ${path}`).toEqual([400, 'validation']);
      expect(r.body.details, `${method} ${path}`).toContain('화면을 새로 고친 뒤 다시');
    }
    expect(linkedIds(passageP)).toEqual([q26, q27]);
  });

  it('현재 버전에서 위치를 다시 확인해야 하는 근거에는 새 문항을 잇지 않는다(409)', async () => {
    const add = await call('POST', `/api/passages/${passageR}/links`, { questionId: q27b, versionId: v2 });
    expect(add.status).toBe(409);
    expect(add.body.error).toBe('anchor_needs_review');
    expect(linkedIds(passageR)).toEqual([q26]);
  });
});
