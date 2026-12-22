// 근거자료 목록의 하이라이트, 연결 문항 수 (ANC-08)
// 연도를 고른 목록은 그 연도의 버전(yearVersion)을 보인다. 두 수도 그 버전 기준이어야 한다:
// 하이라이트 = 그 버전에 앵커가 있는 발췌, 연결 문항 = 그 발췌에 걸린 그 연도 주기의 문항.
// 연도를 고르지 않은 목록(전체)은 예전처럼 문서 전체(모든 연도) 합이다.
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createDocsRouter } from './docs.js';

let db: Database.Database;
let filesDir: string;
let server: Server;
let base = '';
let docId = 0;

interface ListedDoc {
  id: number;
  yearVersion?: { id: number; year: number };
  passageCount: number;
  mappedQuestionCount: number;
}

async function list(year?: number): Promise<ListedDoc | undefined> {
  const res = await fetch(`${base}/api/docs${year != null ? `?year=${year}` : ''}`, { headers: { 'x-test-user': '1' } });
  const body = (await res.json()) as { docs: ListedDoc[] };
  return body.docs.find((d) => d.id === docId);
}

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('viewer1','x','열람자','viewer',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2026년 심사','active',?,2026), ('2027년 심사','active',?,2027)`).run(now, now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'60','가상 분야',1), (2,'60','가상 분야',1)`).run();
  const insQ = db.prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?,?,?,?,?)`);
  const q26 = Number(insQ.run(1, '60.060.010', 1, '가상', now).lastInsertRowid);
  const q27 = Number(insQ.run(2, '60.060.010', 1, '가상', now).lastInsertRowid);
  const q27b = Number(insQ.run(2, '60.060.020', 2, '가상', now).lastInsertRowid);

  docId = Number(db.prepare(`INSERT INTO document (title) VALUES ('가상 지침')`).run().lastInsertRowid);
  const insV = db.prepare(
    `INSERT INTO document_version
       (document_id, version_label, file_sha256, file_name, file_size, page_count, status, is_current, uploaded_at, year)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const v26 = Number(insV.run(docId, 'v2026', '1'.repeat(64), 'a.pdf', 10, 1, 'active', 0, now, 2026).lastInsertRowid);
  const v27 = Number(insV.run(docId, 'v2027', '2'.repeat(64), 'b.pdf', 10, 1, 'active', 1, now, 2027).lastInsertRowid);
  const insP = db.prepare(`INSERT INTO passage (document_id, color) VALUES (?, 'yellow')`);
  const insA = db.prepare(
    `INSERT INTO passage_anchor (passage_id, document_version_id, quote_exact, status) VALUES (?,?,?,?)`,
  );
  const insL = db.prepare(`INSERT INTO question_passage (question_id, passage_id, sort, created_at) VALUES (?,?,1,?)`);
  // 이월된 근거: 두 버전에 앵커, 2026 과 2027 문항이 함께 쓴다
  const shared = Number(insP.run(docId).lastInsertRowid);
  insA.run(shared, v26, '공통 문장', 'resolved');
  insA.run(shared, v27, '공통 문장', 'resolved_auto');
  insL.run(q26, shared, now);
  insL.run(q27, shared, now);
  // 2027 버전에만 있는 근거 (2027 문항)
  const only27 = Number(insP.run(docId).lastInsertRowid);
  insA.run(only27, v27, '2027 에만 있는 문장', 'resolved');
  insL.run(q27b, only27, now);

  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-docs-counts-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const uid = Number(req.headers['x-test-user']);
    (req as unknown as { session: { userId?: number } }).session = Number.isInteger(uid) && uid > 0 ? { userId: uid } : {};
    next();
  });
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

describe('ANC-08: 연도별 목록의 하이라이트, 연결 문항 수는 보이는 버전 기준', () => {
  it('2026년 목록: 2026 버전에 있는 근거 1건, 그 연도 문항 1개', async () => {
    const d = await list(2026);
    expect(d?.yearVersion?.year).toBe(2026);
    expect(d).toMatchObject({ passageCount: 1, mappedQuestionCount: 1 });
  });

  it('2027년 목록: 2027 버전의 근거 2건, 2027 문항 2개 (이월 전 2026 문항은 세지 않는다)', async () => {
    const d = await list(2027);
    expect(d?.yearVersion?.year).toBe(2027);
    expect(d).toMatchObject({ passageCount: 2, mappedQuestionCount: 2 });
  });

  it('전체 목록: 문서 전체(모든 연도) 합 그대로', async () => {
    const d = await list();
    expect(d).toMatchObject({ passageCount: 2, mappedQuestionCount: 3 });
  });
});
