// 문항 첨부와 근거자료 메뉴의 사본 (PRE-25, IMPDOC-02)
// 첨부한 파일은 근거자료 메뉴에도 올라가고, 첨부를 지워도 그 사본은 남는다(설계서 2026-10-14). 화면이 지우기 전에
// 그 사실과 사본의 위치를 보일 수 있게, 첨부 목록과 삭제 응답에 같은 내용(sha256)의 근거자료를 싣는다.
import Database from 'better-sqlite3';
import express from 'express';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createQuestionFilesRouter } from './question-files.js';

let db: Database.Database;
let filesDir: string;
let server: Server;
let base = '';
let questionId = 0;

const BYTES = new TextEncoder().encode('%PDF-1.4 fictional memo for the library copy test');
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','가상 분야',1)`).run();
  questionId = Number(
    db
      .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (1,'50.010.010',1,'가상',?)`)
      .run(now).lastInsertRowid,
  );
  // 근거자료 메뉴의 사본: 같은 내용의 판본을 가진 문서 하나, 지운(숨긴) 문서 하나, 다른 내용의 문서 하나
  const insD = db.prepare(`INSERT INTO document (title, deleted_at) VALUES (?, ?)`);
  const insV = db.prepare(
    `INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at, year)
     VALUES (?, 'v1', ?, 'memo.pdf', 10, 'active', 1, ?, 2026)`,
  );
  insV.run(Number(insD.run('가상 메모', null).lastInsertRowid), SHA, now);
  insV.run(Number(insD.run('숨긴 메모', now).lastInsertRowid), SHA, now);
  insV.run(Number(insD.run('다른 자료', null).lastInsertRowid), 'f'.repeat(64), now);

  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-qfiles-lib-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api', createQuestionFilesRouter(db, { filesDir }));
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

describe('첨부 목록과 삭제 응답의 근거자료 사본 (PRE-25, IMPDOC-02)', () => {
  it('목록의 첨부마다 같은 내용의 근거자료(숨긴 문서 제외)를 싣고, 삭제 응답도 같은 사본을 알린다', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([BYTES.slice().buffer], { type: 'application/pdf' }), 'memo.pdf');
    const up = await fetch(`${base}/api/questions/${questionId}/attachments`, { method: 'POST', body: fd });
    expect(up.status).toBe(201);
    const { id } = (await up.json()) as { id: number };

    const list = (await (await fetch(`${base}/api/questions/${questionId}/files`)).json()) as {
      attachments: { id: number; libraryDocs: { documentId: number; title: string }[] }[];
    };
    const row = list.attachments.find((a) => a.id === id);
    expect(row?.libraryDocs.map((d) => d.title)).toEqual(['가상 메모']);

    const del = await fetch(`${base}/api/questions/attachments/${id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const body = (await del.json()) as { ok: boolean; libraryDocs: { documentId: number; title: string }[] };
    expect(body.ok).toBe(true);
    expect(body.libraryDocs.map((d) => d.title)).toEqual(['가상 메모']);
  });

  it('사본마다 그 내용을 담은 버전을 알린다: 현재 버전이 같으면 현재 버전, 아니면 같은 내용의 가장 최근 버전 (V6-VIEWER-03)', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.4 fictional memo that was revised later');
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const other = '0'.repeat(64);
    const now = new Date().toISOString();
    /** 버전들의 내용을 차례로 주면 마지막이 현재 버전인 문서를 만든다 */
    const addDoc = (title: string, shas: string[]): { docId: number; versionIds: number[] } => {
      const docId = Number(db.prepare(`INSERT INTO document (title) VALUES (?)`).run(title).lastInsertRowid);
      const versionIds = shas.map((s, i) =>
        Number(
          db
            .prepare(
              `INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at)
               VALUES (?, ?, ?, 'memo.pdf', 10, ?, ?, ?)`,
            )
            .run(docId, `v${i + 1}`, s, i === shas.length - 1 ? 'active' : 'superseded', i === shas.length - 1 ? 1 : 0, now)
            .lastInsertRowid,
        ),
      );
      return { docId, versionIds };
    };
    const revised = addDoc('그 뒤 개정한 자료', [sha, other]);
    const yearly = addDoc('해마다 같은 파일로 등록한 자료', [sha, sha]);
    const both = addDoc('같은 파일 두 해 뒤 개정한 자료', [sha, sha, other]);

    const fd = new FormData();
    fd.append('file', new Blob([bytes.slice().buffer], { type: 'application/pdf' }), 'revised.pdf');
    const up = await fetch(`${base}/api/questions/${questionId}/attachments`, { method: 'POST', body: fd });
    const { id } = (await up.json()) as { id: number };
    const expected = [
      { documentId: revised.docId, title: '그 뒤 개정한 자료', versionId: revised.versionIds[0], versionLabel: 'v1', isCurrent: false },
      { documentId: yearly.docId, title: '해마다 같은 파일로 등록한 자료', versionId: yearly.versionIds[1], versionLabel: 'v2', isCurrent: true },
      { documentId: both.docId, title: '같은 파일 두 해 뒤 개정한 자료', versionId: both.versionIds[1], versionLabel: 'v2', isCurrent: false },
    ];
    const list = (await (await fetch(`${base}/api/questions/${questionId}/files`)).json()) as {
      attachments: { id: number; libraryDocs: unknown[] }[];
    };
    expect(list.attachments.find((a) => a.id === id)?.libraryDocs).toEqual(expected);
    const del = await fetch(`${base}/api/questions/attachments/${id}`, { method: 'DELETE' });
    expect(((await del.json()) as { libraryDocs: unknown[] }).libraryDocs).toEqual(expected);
  });
});
