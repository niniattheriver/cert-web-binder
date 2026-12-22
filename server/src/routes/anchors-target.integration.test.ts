// 검색 결과의 하이라이트(발췌)를 여는 자리 (ANC-10)
// 검색 결과에는 발췌 번호(passageId)와 문서 제목만 있어 화면이 모든 문서의 앵커를 차례로 훑고, 못 찾으면 제목이 같은
// 다른 문서를 열었다. 발췌 번호로 한 번에 문서, 버전, 앵커를 받고, 발췌가 사라졌으면 404 로 다시 검색하라고 한다.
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
let docA = 0;
let vOld = 0;
let vCur = 0;
let pBoth = 0;
let pOld = 0;
let pGone = 0;
let aCur = 0;
let aOld = 0;

async function target(passageId: number): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api/passages/${passageId}/target`);
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('viewer1','x','열람자','viewer',1)`).run();
  const insD = db.prepare(`INSERT INTO document (title) VALUES (?)`);
  docA = Number(insD.run('target').lastInsertRowid);
  const docB = Number(insD.run('target').lastInsertRowid); // 제목이 같은 다른 문서
  const insV = db.prepare(
    `INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at)
     VALUES (?,?,?,?,10,'active',?,?)`,
  );
  vOld = Number(insV.run(docA, 'v1', '1'.repeat(64), 'target.txt', 0, now).lastInsertRowid);
  vCur = Number(insV.run(docA, 'v2', '2'.repeat(64), 'target.txt', 1, now).lastInsertRowid);
  insV.run(docB, 'v1', '3'.repeat(64), 'target.pdf', 1, now);
  const insP = db.prepare(`INSERT INTO passage (document_id, color, deleted_at) VALUES (?, 'yellow', ?)`);
  const insA = db.prepare(`INSERT INTO passage_anchor (passage_id, document_version_id, quote_exact, status) VALUES (?,?,?,?)`);
  pBoth = Number(insP.run(docA, null).lastInsertRowid);
  insA.run(pBoth, vOld, '이월된 문장', 'resolved');
  aCur = Number(insA.run(pBoth, vCur, '이월된 문장', 'resolved_auto').lastInsertRowid);
  pOld = Number(insP.run(docA, null).lastInsertRowid);
  aOld = Number(insA.run(pOld, vOld, '옛 버전에만 있는 문장', 'resolved').lastInsertRowid);
  pGone = Number(insP.run(docA, now).lastInsertRowid); // 마지막 연결을 풀어 지워진 발췌
  insA.run(pGone, vCur, '지워진 발췌', 'resolved');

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

describe('ANC-10: GET /api/passages/:id/target', () => {
  it('현재 버전에 앵커가 있으면 그 문서, 현재 버전, 앵커', async () => {
    const r = await target(pBoth);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ documentId: docA, versionId: vCur, anchorId: aCur, status: 'resolved_auto', isCurrent: true });
  });

  it('이전 버전에만 있으면 그 버전과 앵커 (이전 버전 보기)', async () => {
    const r = await target(pOld);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ documentId: docA, versionId: vOld, anchorId: aOld, isCurrent: false });
  });

  it('지워진 발췌는 404 (제목이 같은 다른 문서를 열지 않는다), 없는 번호도 404', async () => {
    const gone = await target(pGone);
    expect(gone.status).toBe(404);
    expect(String(gone.body.details)).toContain('검색을 다시');
    expect((await target(999999)).status).toBe(404);
  });

  it('문서가 지워졌으면 404', async () => {
    db.prepare('UPDATE document SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), docA);
    try {
      expect((await target(pBoth)).status).toBe(404);
    } finally {
      db.prepare('UPDATE document SET deleted_at = NULL WHERE id = ?').run(docA);
    }
  });
});
