// 근거자료 선택 삭제: 연도로 거른 목록에서도 문서의 모든 버전과 문항 연결을 함께 확인한다.
import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getEvidenceItems, updateEvidence } from '../anchors/evidence.js';
import { runMigrations } from '../db/migrate.js';
import { buildTestPdf } from '../docs/test-pdf-util.js';
import { deleteQuestionPdfs, listQuestionPdfs } from '../import/question-pdf-files.js';
import { commitBatch, dryRunFromParsed } from '../import/question-pdf-service.js';
import { createAnchorsRouter } from './anchors.js';
import { createDocsRouter } from './docs.js';

let db: Database.Database;
let server: Server;
let base: string;
let filesDir: string;

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  // 문항 둘에 같은 근거가 있고, 한 문항에는 지울 자료와 남길 자료가 함께 있다.
  db.exec(`
    INSERT INTO user(username, pw_hash, display_name, role)
      VALUES ('admin','x','관리자','admin'), ('edit','x','편집자','editor'), ('read','x','열람자','viewer');
    INSERT INTO cycle(name, year, created_at) VALUES ('2026년',2026,'a'), ('2027년',2027,'b');
    INSERT INTO category(cycle_id, code, name) VALUES (1,'60','가상'), (2,'60','가상');
    INSERT INTO question(category_id, question_no, body, score, updated_at)
      VALUES (1,'60.060.010','문항',5,'a'), (2,'60.060.010','다음 해 문항',2,'b');
    INSERT INTO document(title) VALUES ('지침'), ('점검표'), ('규정');
    INSERT INTO document_version(document_id, version_label, file_sha256, file_name, file_size, status,
                                 is_current, uploaded_at, year, source_sha256)
      VALUES (1,'옛 버전','1','지침.pdf',1,'superseded',0,'a',2026,'원본'),
             (1,'새 버전','2','지침.pdf',1,'active',1,'b',2027,NULL),
             (2,'기본','3','점검표.pdf',1,'active',1,'a',2026,NULL),
             (3,'기본','4','규정.pdf',1,'active',1,'a',2026,NULL);
    INSERT INTO question_attachment(question_id, sha256, orig_name, mime, size, uploaded_at)
      VALUES (1,'1','지침.pdf','application/pdf',1,'a');
    INSERT INTO passage(document_id) VALUES (1), (2), (3);
    INSERT INTO passage_anchor(passage_id, document_version_id, quote_exact, status)
      VALUES (1,1,'가상 지침','historical'), (1,2,'가상 지침','resolved_auto'),
             (2,3,'점검표','needs_review'), (3,4,'규정','resolved');
    INSERT INTO question_passage(question_id, passage_id, note, created_at)
      VALUES (1,1,'메모','a'), (2,1,NULL,'b'), (1,2,NULL,'a'), (1,3,NULL,'a');
    INSERT INTO page_text(document_version_id, page_no, start_offset, text)
      VALUES (2,1,0,'지침 본문'), (4,1,0,'규정 본문');
    INSERT INTO fts(kind, ref_id, content) SELECT 'page_text', rowid, text FROM page_text;
    INSERT INTO fts(kind, ref_id, content) VALUES ('passage',1,'가상 지침'), ('passage',3,'규정');
  `);
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-docs-delete-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { session: { userId: Number(req.headers['x-test-user']) } });
    next();
  });
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  app.use('/api', createAnchorsRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/docs`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

const headers = { 'x-test-user': '1' };
function change(body: object, user = 1, preview = false) {
  return fetch(base + (preview ? '/delete-preview' : ''), {
    method: preview ? 'POST' : 'DELETE',
    headers: { 'x-test-user': String(user), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const documentIds = [1, 2];
async function preview() {
  const res = await change({ documentIds }, 1, true);
  expect(res.status).toBe(200);
  return (await res.json()) as { revision: string };
}

it('삭제 전에는 모든 연도의 연결을 세고 삭제 후에는 문항, 점수, 별도 첨부와 판본 이력을 보존한다', async () => {
  const seen = await preview();
  expect(seen).toMatchObject({ documentCount: 2, versionCount: 3, sourceCount: 1, evidenceCount: 3, questionCount: 2 });
  expect(getEvidenceItems(db, 1)).toHaveLength(3);
  expect((await change({ documentIds, revision: seen.revision })).status).toBe(200);
  expect(getEvidenceItems(db, 1)).toMatchObject([{ documentId: 3 }]);
  expect(getEvidenceItems(db, 2)).toHaveLength(0);
  const stale = { type: 'passage' as const, passageId: 1, sort: 1, noteProvided: true, note: '뒤늦은 저장' };
  expect(updateEvidence(db, 1, [stale], 1).kind).toBe('invalid');
  expect(db.prepare('SELECT note FROM question_passage WHERE question_id=1 AND passage_id=1').pluck().get()).toBe('메모');
  expect(db.prepare('SELECT score FROM question WHERE deleted_at IS NULL ORDER BY id').pluck().all()).toEqual([5, 2]);
  expect(db.prepare('SELECT orig_name FROM question_attachment WHERE deleted_at IS NULL').pluck().get()).toBe('지침.pdf');
  expect(db.prepare('SELECT COUNT(*) FROM document_version').pluck().get()).toBe(4);
  expect(db.prepare('SELECT COUNT(*) FROM passage_anchor').pluck().get()).toBe(4);
  expect(db.prepare('SELECT COUNT(*) FROM page_text').pluck().get()).toBe(2);
  expect(db.prepare("SELECT content FROM fts WHERE kind IN ('page_text','passage') ORDER BY kind").pluck().all())
    .toEqual(['규정 본문', '규정']);
  for (const entity of ['document', 'passage']) {
    expect(db.prepare(`SELECT id FROM ${entity} WHERE deleted_at IS NOT NULL ORDER BY id`).pluck().all()).toEqual([1, 2]);
    expect(db.prepare("SELECT entity_id FROM change_log WHERE entity=? AND action='delete' AND actor_id=1 ORDER BY entity_id")
      .pluck().all(entity)).toEqual([1, 2]);
  }
  expect(db.prepare('SELECT COUNT(*) FROM question_passage WHERE deleted_at IS NOT NULL').pluck().get()).toBe(3);
  expect(db.prepare("SELECT COUNT(*) FROM change_log WHERE entity='question' AND action='unlink' AND actor_id=1")
    .pluck().get()).toBe(3);
  expect(await (await fetch(base, { headers })).json()).toMatchObject({ docs: [{ id: 3 }] });
  for (const url of ['/1', '/versions/1/page-text', '/versions/2/anchors', '/versions/3/meta']) {
    expect((await fetch(base + url, { headers })).status).toBe(404);
  }
  expect((await change({ documentIds, revision: seen.revision })).status).toBe(409);
});

it('문항과 함께 숨긴 하이라이트는 다시 세지 않고 문항을 복원해도 지운 자료에는 연결하지 않는다', async () => {
  const upload = () => {
    const dry = dryRunFromParsed(db, [{ fileName: '가상.pdf', parse: {
      categoryCode: '60', categoryName: '가상', editionYear: 2026, warnings: [], revisionSummary: [],
      questions: [{ questionNo: '60.060.010', body: '고친 문항', maxScore: 5, allowNa: false }],
    } }], 1);
    return commitBatch(db, dry.batchId, 'overwrite', 1);
  };
  const { cycleId } = await upload();
  const { files } = listQuestionPdfs(db, 2026);
  expect(deleteQuestionPdfs(db, 1, { year: 2026, cycleId, files })).toBe('deleted');
  // 지침의 공용 하이라이트만 보이고, 점검표의 하이라이트는 문항과 함께 숨겼다.
  const seen = await preview();
  expect(seen).toMatchObject({ passageCount: 1, questionCount: 1, evidenceCount: 1 });
  expect((await change({ documentIds, revision: seen.revision })).status).toBe(200);
  await upload();
  expect(db.prepare('SELECT passage_id FROM question_passage WHERE deleted_at IS NULL').pluck().all()).toEqual([3]);
  expect(getEvidenceItems(db, 1)).toMatchObject([{ documentId: 3 }]);
});

it('관리자만 미리 확인하고 지울 수 있으며 선택과 확인 정보는 필수다', async () => {
  const { revision } = await preview();
  for (const user of [0, 2, 3]) {
    const status = user ? 403 : 401;
    expect((await change({ documentIds }, user, true)).status).toBe(status);
    expect((await change({ documentIds, revision }, user)).status).toBe(status);
  }
  for (const body of [{ documentIds }, { documentIds: [], revision }, { documentIds: [1, 1], revision }]) {
    expect((await change(body)).status).toBe(400);
  }
  expect((await change({ documentIds: [1, 3], revision })).status).toBe(409);
  expect(db.prepare('SELECT COUNT(*) FROM document WHERE deleted_at IS NULL').pluck().get()).toBe(3);
});

it('확인 중 같은 수의 연결이라도 문항이 바뀌거나 새 버전이 올라오면 하나도 지우지 않는다', async () => {
  const first = await preview();
  db.exec('UPDATE question_passage SET question_id=2 WHERE passage_id=2');
  expect((await change({ documentIds, revision: first.revision })).status).toBe(409);
  const next = await preview();
  db.exec(`UPDATE document_version SET is_current=0, status='superseded' WHERE id=3;
           INSERT INTO document_version(document_id, version_label, file_sha256, file_name, file_size, status,
                                        is_current, uploaded_at, year)
             VALUES (2,'변경','5','점검표.pdf',1,'active',1,'c',2027)`);
  expect((await change({ documentIds, revision: next.revision })).status).toBe(409);
  expect(db.prepare('SELECT COUNT(*) FROM document WHERE deleted_at IS NULL').pluck().get()).toBe(3);
  expect(getEvidenceItems(db, 1)).toHaveLength(2);
});

it('동결된 연도에 연결된 자료를 지울 수 없다', async () => {
  const { revision } = await preview();
  db.exec("UPDATE cycle SET status='frozen' WHERE id=2");
  expect((await change({ documentIds, revision })).status).toBe(403);
  expect(db.prepare('SELECT COUNT(*) FROM document WHERE deleted_at IS NULL').pluck().get()).toBe(3);
});

it('연습 자료에는 새 버전과 원본을 붙일 수 없고 같은 이름으로 올린 자료는 따로 등록한다', async () => {
  db.exec('UPDATE document SET is_practice=1 WHERE id=1');
  db.exec('UPDATE cycle SET is_practice=1, year=NULL WHERE id=2');
  const list = await (await fetch(base + '?year=2027', { headers })).json();
  expect(list).toMatchObject({ docs: [{ id: 1, isPractice: true, mappedQuestionCount: 1 }] });
  const post = (url: string, body: FormData) => fetch(base + url, { method: 'POST', headers, body });
  const fd = new FormData();
  fd.append('file', new Blob([buildTestPdf([['Sample policy.']]).slice().buffer]), '지침.pdf');
  fd.append('documentId', '1');
  fd.append('versionLabel', '추가');
  expect((await post('', fd)).status).toBe(409);
  const source = new FormData();
  source.append('file', new Blob(['source']), '지침.docx');
  expect((await post('/versions/2/source-file', source)).status).toBe(409);
  const auto = await post('/auto', fd);
  expect(auto.status).toBe(201);
  expect(await auto.json()).toMatchObject({ documentId: 4, newVersion: false });
  expect(db.prepare('SELECT COUNT(*) FROM document_version WHERE document_id=1').pluck().get()).toBe(2);
}, 30000);
