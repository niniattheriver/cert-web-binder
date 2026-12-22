// PDF 근거 검증(ANC-06)과 확인 필요 근거의 새 위치 지정(ANC-02)
// - PDF 근거도 정본 쪽 글자와 대조한다: 문서에 없는 쪽, 범위, 인용과 0..1 밖의 좌표는 400
// - 사각형은 인용 글자가 있는 쪽에만 있어야 한다: 1쪽의 글자를 2쪽에 칠하지 않는다(R2-08)
// - 확인 필요 근거는 [새 위치 지정]으로 같은 발췌(passageId)와 문항 연결을 그대로 둔 채 현재 버전의 위치만 바꾼다.
//   확인 필요 목록(needs_review)과 검색 색인의 옛 인용이 함께 바뀐다
import type Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { buildPageOffsets } from '../pdf/offsets.js';
import { createAnchorsRouter } from './anchors.js';

let db: Database.Database;
let server: Server;
let base = '';
let q1 = 0;
let q2 = 0;
let v1 = 0;
let v2 = 0;

const PAGES_V2 = [
  { pageNo: 1, text: 'Label A = 123\nLabel B = 123' },
  { pageNo: 2, text: 'Annual training is held three times a year.' },
];
const OFFSETS_V2 = buildPageOffsets(PAGES_V2);
const P2 = OFFSETS_V2[1]!.startOffset;
const RECTS = [{ page: 2, rects: [[0.1, 0.1, 0.6, 0.12]] }];

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function anchorReq(over: Record<string, unknown>): Record<string, unknown> {
  return {
    documentVersionId: v2,
    questionIds: [q1],
    quoteExact: 'Label B = 123',
    startOffset: 14,
    endOffset: 27,
    pageStart: 1,
    pageEnd: 1,
    rects: [{ page: 1, rects: [[0.1, 0.12, 0.3, 0.14]] }],
    force: true,
    ...over,
  };
}

beforeAll(async () => {
  db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2026년 심사','active',?,2026)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','가상 분야',1)`).run();
  const insQ = db.prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (1,?,?,?,?)`);
  q1 = Number(insQ.run('50.010.010', 1, '가상 문항', now).lastInsertRowid);
  q2 = Number(insQ.run('50.010.020', 2, '가상 문항 2', now).lastInsertRowid);
  const docId = Number(db.prepare(`INSERT INTO document (title) VALUES ('가상 지침')`).run().lastInsertRowid);
  const insV = db.prepare(
    `INSERT INTO document_version
       (document_id, version_label, file_sha256, file_name, file_size, page_count, status, is_current, uploaded_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  v1 = Number(insV.run(docId, 'v1', '1'.repeat(64), 'a.pdf', 10, 2, 'active', 0, now).lastInsertRowid);
  v2 = Number(insV.run(docId, 'v2', '2'.repeat(64), 'b.pdf', 10, 2, 'active', 1, now).lastInsertRowid);
  const insT = db.prepare(`INSERT INTO page_text (document_version_id, page_no, start_offset, text) VALUES (?,?,?,?)`);
  for (const p of OFFSETS_V2) insT.run(v2, p.pageNo, p.startOffset, p.text);
  insT.run(v1, 1, 0, 'Annual training is held twice a year.');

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

describe('ANC-06: PDF 근거를 정본 글자와 쪽 범위로 검증한다', () => {
  it('문서에 없는 쪽, 범위, 인용은 400 이고 아무것도 만들지 않는다', async () => {
    const before = (db.prepare('SELECT COUNT(*) AS n FROM passage').get() as { n: number }).n;
    const fake = await call(
      'POST',
      '/api/anchors',
      anchorReq({
        quoteExact: '문서에 없는 인용',
        startOffset: 990,
        endOffset: 998,
        pageStart: 8,
        pageEnd: 8,
        rects: [{ page: 8, rects: [[0.1, 0.1, 0.5, 0.2]] }],
      }),
    );
    expect(fake.status).toBe(400);
    const wrongQuote = await call('POST', '/api/anchors', anchorReq({ quoteExact: 'Label C = 999' }));
    expect(wrongQuote.status).toBe(400);
    const wrongPage = await call('POST', '/api/anchors', anchorReq({ pageStart: 2, pageEnd: 2 }));
    expect(wrongPage.status).toBe(400);
    expect((db.prepare('SELECT COUNT(*) AS n FROM passage').get() as { n: number }).n).toBe(before);
  });

  it('0..1 밖이거나 뒤집힌 좌표, 쪽 수를 넘는 좌표는 400', async () => {
    for (const rects of [
      [{ page: 1, rects: [[-0.5, 0.1, 2, 0.2]] }],
      [{ page: 1, rects: [[0.6, 0.1, 0.2, 0.2]] }],
      [{ page: 3, rects: [[0.1, 0.1, 0.2, 0.2]] }],
    ]) {
      const r = await call('POST', '/api/anchors', anchorReq({ rects }));
      expect(r.status, JSON.stringify(rects)).toBe(400);
    }
  });

  it('R2-08: 글자가 있는 쪽이 아닌 쪽의 사각형이 섞이면 400 이고 아무것도 만들지 않는다', async () => {
    const before = (db.prepare('SELECT COUNT(*) AS n FROM passage').get() as { n: number }).n;
    const on = (page: number): unknown => ({ page, rects: [[0.1, 0.1, 0.2, 0.2]] });
    for (const rects of [[on(2)], [on(1), on(2)]]) {
      const r = await call('POST', '/api/anchors', anchorReq({ rects }));
      expect(r.status, JSON.stringify(rects)).toBe(400);
      expect(r.body.details).toContain('글자의 쪽과 맞지 않습니다');
    }
    // 1쪽 끝에서 2쪽 처음까지 이어지는 인용은 두 쪽에 사각형이 있다
    const over = { quoteExact: '123\nAnnual', startOffset: P2 - 4, endOffset: P2 + 6, pageStart: 1, pageEnd: 2 };
    expect((await call('POST', '/api/anchors', anchorReq({ ...over, rects: [on(1), on(3)] }))).status).toBe(400);
    expect((db.prepare('SELECT COUNT(*) AS n FROM passage').get() as { n: number }).n).toBe(before);
    expect((await call('POST', '/api/anchors', anchorReq({ ...over, rects: [on(1), on(2)] }))).status).toBe(201);
  });

  it('정본 글자와 맞는 선택은 그대로 만든다(같은 쪽에 같은 문구가 있어도 오프셋이 가리키는 곳)', async () => {
    const r = await call('POST', '/api/anchors', anchorReq({}));
    expect(r.status).toBe(201);
    const a = db.prepare('SELECT start_offset, end_offset, status FROM passage_anchor WHERE id = ?').get(r.body.anchorId) as {
      start_offset: number;
      end_offset: number;
      status: string;
    };
    expect(a).toEqual({ start_offset: 14, end_offset: 27, status: 'resolved' });
  });
});

describe('ANC-02: 확인 필요 근거의 새 위치 지정', () => {
  let passageId = 0;
  let anchorV2 = 0;

  beforeAll(() => {
    const now = new Date().toISOString();
    const docId = (db.prepare('SELECT document_id FROM document_version WHERE id = ?').get(v2) as { document_id: number })
      .document_id;
    passageId = Number(db.prepare(`INSERT INTO passage (document_id, color) VALUES (?, 'yellow')`).run(docId).lastInsertRowid);
    const insA = db.prepare(
      `INSERT INTO passage_anchor
         (passage_id, document_version_id, quote_exact, start_offset, end_offset, page_start, page_end, rects_json, status, method)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    insA.run(passageId, v1, 'Annual training is held twice a year.', 0, 37, 1, 1, JSON.stringify(RECTS), 'resolved', 'manual');
    anchorV2 = Number(
      insA.run(passageId, v2, 'Annual training is held twice a year.', null, null, null, null, null, 'needs_review', null)
        .lastInsertRowid,
    );
    const insL = db.prepare(`INSERT INTO question_passage (question_id, passage_id, sort, created_at) VALUES (?,?,1,?)`);
    insL.run(q1, passageId, now);
    insL.run(q2, passageId, now);
    db.prepare(`INSERT INTO fts (kind, ref_id, content) VALUES ('passage', ?, ?)`).run(passageId, 'Annual training is held twice a year.');
  });

  const newQuote = 'Annual training is held three times a year.';

  // G4-3: 같은 양식의 다른 문서에서 고른 위치는 글자, 오프셋, 쪽이 모두 맞을 수 있다. 고른 버전으로 가른다
  it('위치를 고른 버전이 없거나 그 근거의 버전이 아니면 거절하고 근거는 확인 필요로 남는다', async () => {
    const now = new Date().toISOString();
    const otherDoc = Number(db.prepare(`INSERT INTO document (title) VALUES ('가상 지침 B')`).run().lastInsertRowid);
    const other = Number(
      db
        .prepare(
          `INSERT INTO document_version
             (document_id, version_label, file_sha256, file_name, file_size, page_count, status, is_current, uploaded_at)
           VALUES (?,'v1',?,'c.pdf',10,2,'active',1,?)`,
        )
        .run(otherDoc, '3'.repeat(64), now).lastInsertRowid,
    );
    const body = { quoteExact: newQuote, startOffset: P2, endOffset: P2 + newQuote.length, pageStart: 2, pageEnd: 2, rects: RECTS };
    const missing = await call('POST', `/api/anchors/${anchorV2}/relocate`, body);
    expect(missing.status).toBe(400);
    expect(missing.body.details).toContain('화면을 새로 고친 뒤');
    for (const documentVersionId of [other, v1]) {
      const r = await call('POST', `/api/anchors/${anchorV2}/relocate`, { ...body, documentVersionId });
      expect(r.status).toBe(409);
      expect(r.body.details).toContain('문서 버전이 이 근거의 문서 버전과 달라');
    }
    expect(db.prepare('SELECT status, start_offset FROM passage_anchor WHERE id = ?').get(anchorV2)).toEqual({
      status: 'needs_review',
      start_offset: null,
    });
  });

  it('새 위치를 고르면 같은 발췌의 현재 버전 앵커가 확인됨으로 바뀌고 문항 연결, 검색 색인이 따라온다', async () => {
    const r = await call('POST', `/api/anchors/${anchorV2}/relocate`, {
      documentVersionId: v2,
      quoteExact: newQuote,
      startOffset: P2,
      endOffset: P2 + newQuote.length,
      pageStart: 2,
      pageEnd: 2,
      rects: RECTS,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, passageId, anchorId: anchorV2 });
    const a = db
      .prepare('SELECT status, method, quote_exact, start_offset, end_offset, page_start FROM passage_anchor WHERE id = ?')
      .get(anchorV2);
    expect(a).toEqual({
      status: 'resolved',
      method: 'manual',
      quote_exact: newQuote,
      start_offset: P2,
      end_offset: P2 + newQuote.length,
      page_start: 2,
    });
    // 문항 연결은 그대로(두 문항 모두), 이전 버전 앵커도 그대로
    expect(
      (db.prepare('SELECT question_id FROM question_passage WHERE passage_id = ? ORDER BY question_id').all(passageId) as {
        question_id: number;
      }[]).map((x) => x.question_id),
    ).toEqual([q1, q2]);
    expect((db.prepare(`SELECT status FROM passage_anchor WHERE passage_id = ? AND document_version_id = ?`).get(passageId, v1) as { status: string }).status).toBe('resolved');
    // 확인 필요 목록에서 빠진다
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM passage_anchor WHERE document_version_id = ? AND status IN ('needs_review','unresolved')`).get(v2) as { n: number }).n,
    ).toBe(0);
    // 검색 색인: 옛 인용 대신 새 인용
    expect((db.prepare(`SELECT content FROM fts WHERE kind = 'passage' AND ref_id = ?`).all(passageId) as { content: string }[])).toEqual([
      { content: newQuote },
    ]);
    const log = db
      .prepare(`SELECT action, before_json FROM change_log WHERE entity = 'passage_anchor' AND entity_id = ? ORDER BY id DESC LIMIT 1`)
      .get(anchorV2) as { action: string; before_json: string };
    expect(log.action).toBe('relocate');
    expect(JSON.parse(log.before_json)).toMatchObject({ status: 'needs_review', quoteExact: 'Annual training is held twice a year.' });
  });

  it('이미 확인된 근거, 이전 버전의 근거, 문서와 맞지 않는 위치는 바꾸지 않는다', async () => {
    const body = { documentVersionId: v2, quoteExact: newQuote, startOffset: P2, endOffset: P2 + newQuote.length, pageStart: 2, pageEnd: 2, rects: RECTS };
    expect((await call('POST', `/api/anchors/${anchorV2}/relocate`, body)).status).toBe(409);
    const oldAnchor = (db.prepare(`SELECT id FROM passage_anchor WHERE passage_id = ? AND document_version_id = ?`).get(passageId, v1) as { id: number }).id;
    expect((await call('POST', `/api/anchors/${oldAnchor}/relocate`, { ...body, documentVersionId: v1 })).status).toBe(409);
    db.prepare(`UPDATE passage_anchor SET status = 'needs_review' WHERE id = ?`).run(anchorV2);
    const bad = await call('POST', `/api/anchors/${anchorV2}/relocate`, { ...body, quoteExact: 'Not in this document at all' });
    expect(bad.status).toBe(400);
    // R2-08: 2쪽의 글자에 1쪽의 사각형
    const elsewhere = await call('POST', `/api/anchors/${anchorV2}/relocate`, { ...body, rects: [{ page: 1, rects: [[0.1, 0.1, 0.6, 0.12]] }] });
    expect(elsewhere.status).toBe(400);
    expect(db.prepare('SELECT status FROM passage_anchor WHERE id = ?').get(anchorV2)).toEqual({ status: 'needs_review' });
    expect((await call('POST', '/api/anchors/999999/relocate', body)).status).toBe(404);
  });
});
