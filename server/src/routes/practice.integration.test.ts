import type Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getEvidenceItems } from '../anchors/evidence.js';
import { ensureBootstrapData } from '../db/bootstrap.js';
import { getActiveCycle } from '../db/cycles.js';
import { openDatabaseWithStatus } from '../db/migrate.js';
import { ensurePracticeData } from '../db/practice.js';
import { softDeleteDocuments } from '../docs/delete.js';
import { sha256Hex } from '../docs/store.js';
import * as storedFile from '../files/stored-file.js';
import { deleteQuestionPdfs, listQuestionPdfs } from '../import/question-pdf-files.js';
import { commitBatch, dryRunFromParsed } from '../import/question-pdf-service.js';
import { runIntegrityCheck } from '../jobs/integrity.js';
import { fullRichDocPayload, saveAttachmentFile } from '../richdocs/service.js';
import { createOrgRouter } from './org.js';
import { createPracticeRouter } from './practice.js';
import { createQuestionFilesRouter } from './question-files.js';
import { createQuestionsRouter } from './questions.js';
import { createSearchRouter } from './search.js';

let db: Database.Database;
let server: Server;
let dir: string;
let files: string;
let base: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-remove-practice-'));
  files = path.join(dir, 'files');
  const opened = openDatabaseWithStatus(path.join(dir, 'app.db'));
  db = opened.db;
  db.exec(`INSERT INTO user (username, pw_hash, display_name, role) VALUES
    ('admin','x','관리자','admin'),('editor','x','편집자','editor'),('viewer','x','열람자','viewer')`);
  ensureBootstrapData(db, dir);
  await ensurePracticeData(db, files, opened.fresh);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { session: { userId: Number(req.headers['x-user']) } });
    next();
  });
  app.use('/practice', createPracticeRouter(db));
  app.use('/search', createSearchRouter(db));
  app.use(createOrgRouter(db));
  app.use(createQuestionFilesRouter(db, { filesDir: files }));
  app.use(createQuestionsRouter(db));
  await new Promise<void>((ready) => { server = app.listen(0, '127.0.0.1', ready); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterEach(async () => {
  vi.restoreAllMocks();
  if (server?.listening) await new Promise<void>((done) => server.close(() => done()));
  if (db?.open) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function request(url: string, user = 1, body?: object) {
  return fetch(base + url, {
    method: body ? 'DELETE' : 'GET',
    headers: { 'x-user': String(user), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function preview() {
  const response = await request('/practice');
  expect(response.status).toBe(200);
  return (await response.json()) as { revision: string };
}

it('연습용 문항 파일을 따로 조회하고 먼저 지운 파일은 전체 정리에서 다시 지우지 않는다', async () => {
  const year = getActiveCycle(db)!.year!;
  expect(listQuestionPdfs(db, year)).toMatchObject({ files: [], untrackedCount: 0 });
  const list = listQuestionPdfs(db, 'practice');
  expect(list.untrackedCount).toBe(0);
  expect(list.files).toHaveLength(2);
  const first = list.files.find((f) => f.fileName.includes('50-'))!;
  expect(first).toMatchObject({ questionCount: 30, scoreCount: 1, evidenceCount: 3 });
  expect(list.files.find((f) => f.id !== first.id)).toMatchObject({ questionCount: 25, scoreCount: 1, evidenceCount: 1 });
  const seen = await preview();
  expect(seen).toMatchObject({ fileCount: 2 });
  const selection = { cycleId: list.cycleId!, files: [first] };
  expect(deleteQuestionPdfs(db, 2, { ...selection, year })).toBe('changed');
  expect(deleteQuestionPdfs(db, 2, { ...selection, year: 'practice' })).toBe('deleted');
  expect((await request('/practice', 1, seen)).status).toBe(409);
  const remaining = await preview();
  expect(remaining).toMatchObject({ fileCount: 1, questionCount: 25, evidenceCount: 1, documentCount: 2 });
  expect(listQuestionPdfs(db, 'practice').files).toHaveLength(1);
  expect((await request('/practice', 1, remaining)).status).toBe(200);
  expect(listQuestionPdfs(db, 'practice')).toMatchObject({ files: [], cycleId: null });
  expect(db.prepare('SELECT id FROM question_pdf WHERE deleted_at IS NOT NULL').all()).toHaveLength(2);
  expect(db.prepare("SELECT actor_id FROM change_log WHERE entity = 'question_pdf' AND action = 'delete' ORDER BY id")
    .pluck().all()).toEqual([2, 1]);
  expect(runIntegrityCheck(db, files).ok).toBe(true);
});

it('전부 지운 연습 문항은 다시 만들지 않고 남은 예시 문서만 정리할 수 있다', async () => {
  const list = listQuestionPdfs(db, 'practice');
  expect(deleteQuestionPdfs(db, 2, { year: 'practice', cycleId: list.cycleId!, files: list.files })).toBe('deleted');
  expect(await (await request('/bootstrap')).json()).toMatchObject({ practice: { categories: [] } });
  const remaining = await preview();
  expect(remaining).toMatchObject({ fileCount: 0, questionCount: 0, scoreCount: 0, evidenceCount: 0, documentCount: 2 });
  expect((await request('/practice', 1, remaining)).status).toBe(200);
  expect(runIntegrityCheck(db, files).ok).toBe(true);
});

it('관리자만 확인하고 지울 수 있고, 확인 후 연습 점수가 바뀌면 다시 묻는다', async () => {
  const seen = await preview();
  expect(seen).toMatchObject({ questionCount: 55, documentCount: 2, scoreCount: 2, evidenceCount: 4 });
  for (const user of [2, 3]) {
    expect((await request('/practice', user)).status).toBe(403);
    expect((await request('/practice', user, seen)).status).toBe(403);
    expect(await (await request('/bootstrap', user)).json()).not.toHaveProperty('practice');
  }
  expect((await request('/practice', 1, {})).status).toBe(400);
  db.exec("UPDATE question SET score = 2 WHERE score = 2.5");
  expect((await request('/practice', 1, seen)).status).toBe(409);
  expect(db.prepare('SELECT * FROM question WHERE deleted_at IS NULL').all()).toHaveLength(55);
  // 근거자료에서 먼저 지운 예시는 다시 세거나 다시 기록하지 않는다.
  db.transaction(() => softDeleteDocuments(db, [1, 2], 1, 'before'))();
  const updated = await preview();
  expect(updated).toMatchObject({ documentCount: 0, evidenceCount: 0 });
  expect((await request('/practice', 1, updated)).status).toBe(200);
  expect(db.prepare("SELECT * FROM document WHERE deleted_at = 'before'").all()).toHaveLength(2);
  expect(runIntegrityCheck(db, files).ok).toBe(true);
  db.close();
  const next = openDatabaseWithStatus(path.join(dir, 'app.db'));
  db = next.db;
  ensureBootstrapData(db, dir);
  await ensurePracticeData(db, files, next.fresh);
  expect(db.prepare('SELECT * FROM question WHERE deleted_at IS NULL').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM document WHERE deleted_at IS NULL').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM cycle WHERE deleted_at IS NULL').all()).toHaveLength(1);
});

it('다른 연도의 첫 실제 문항을 들이면 그 연도에서만 번호를 찾고 예시 근거와 점수를 물려받지 않는다', async () => {
  const editionYear = getActiveCycle(db)!.year! - 1;
  const dry = dryRunFromParsed(db, [{ fileName: '기관.pdf', parse: {
    categoryCode: null, categoryName: '개인정보 보호', editionYear, revisionSummary: [], warnings: [],
    questions: [{ questionNo: '50.030.010', body: '기관 문항', maxScore: 3, allowNa: false }],
  } }], 1);
  const result = await commitBatch(db, dry.batchId, 'overwrite', 1, {});
  expect(getActiveCycle(db)).toMatchObject({ id: result.cycleId, year: editionYear });
  const real = db.prepare("SELECT id, score, carried_from_id FROM question WHERE body = '기관 문항'")
    .get() as { id: number };
  expect(real).toMatchObject({ score: null, carried_from_id: null });
  expect(getEvidenceItems(db, real.id)).toHaveLength(0);
  const number = '/search?q=50.030.010';
  expect(await (await request(number)).json()).toMatchObject({ fastpath: { questionId: real.id } });
  expect((await request('/practice', 1, await preview())).status).toBe(200);
  expect(await (await request(number)).json()).toMatchObject({ fastpath: { questionId: real.id } });
});

it('첨부 파일을 올리는 사이 연습 자료를 지우면 없어진 문항에 첨부를 만들지 않는다', async () => {
  const seen = await preview();
  const place = storedFile.placeUploadedFile;
  vi.spyOn(storedFile, 'placeUploadedFile').mockImplementationOnce(async (...args) => {
    const result = await place(...args);
    expect((await request('/practice', 1, seen)).status).toBe(200);
    return result;
  });
  const body = new FormData();
  body.append('file', new Blob(['test']), 'test.txt');
  const upload = await fetch(base + '/questions/1/attachments', { method: 'POST', headers: { 'x-user': '1' }, body });
  expect(upload.status).toBe(404);
  expect(db.prepare('SELECT * FROM question_attachment').all()).toHaveLength(0);
});

it('기관과 연습 자료 사이의 연결만 끊고 같은 번호의 실제 문항과 같은 이름의 기관 자료를 보존한다', async () => {
  const current = getActiveCycle(db)!;
  const home = await (await request('/bootstrap')).json() as { cycles: unknown[]; practice: { categories: unknown[] } };
  expect(home.cycles).toHaveLength(1);
  expect(home.practice.categories).toHaveLength(2);
  const number = '/search?q=50.010.010';
  expect(await (await request(number)).json()).toMatchObject({ fastpath: null });
  expect(await (await request(number + '&cycle=2')).json()).toMatchObject({ fastpath: { cycleId: 2 } });
  const metric = await fetch(base + '/org/metrics?question=1', {
    method: 'POST', headers: { 'x-user': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ metricKey: 'count', label: '건수', value: 1 }),
  });
  expect(metric.status).toBe(400);
  expect(await metric.json()).toMatchObject({ details: expect.stringContaining('실제 심사 연도') });
  const data = Buffer.from('첨부 파일');
  const hash = sha256Hex(data);
  saveAttachmentFile(files, hash, data);
  db.exec(`
    INSERT INTO category(id, cycle_id, code, name) VALUES (100, 1, '50', '기관 분야');
    INSERT INTO question(id, category_id, question_no, body, answer_choice, score, max_score, updated_at)
      VALUES (100, 100, '50.010.010', '기관 문항', 'yes', 3, 3, 'a');
    INSERT INTO document(id, title) SELECT 100, title FROM document WHERE id = 1;
    INSERT INTO document_version(id, document_id, file_sha256, file_size, file_name, version_label, status, is_current, uploaded_at)
      SELECT 100, 100, file_sha256, file_size, file_name, '기관 판본', 'active', 1, 'a' FROM document_version WHERE id = 1;
    INSERT INTO passage(id, document_id) VALUES (100, 100), (101, 100);
    INSERT INTO passage_anchor(passage_id, document_version_id, quote_exact, status)
      VALUES (100, 100, '본문', 'resolved'), (101, 100, '원문', 'resolved');
    INSERT INTO question_passage(question_id, passage_id, created_at)
      VALUES (100, 1, 'a'), (1, 100, 'a'), (1, 101, 'a'), (100, 100, 'a');
    INSERT INTO rich_doc(title, content_json, updated_at) VALUES ('기관 문서', '{}', 'a');
    INSERT INTO question_richdoc(question_id, rich_doc_id) VALUES (1, 1), (100, 1);
    INSERT INTO question_attachment(question_id, sha256, orig_name, mime, size, uploaded_at)
      VALUES (1, '${hash}', '기록', 'text/plain', ${data.length}, 'a'), (100, '${hash}', '기록', 'text/plain', ${data.length}, 'a');
    INSERT INTO question_link(question_id, url, created_at) VALUES (1, 'https://example.test', 'a');
  `);
  expect(await (await request(number)).json()).toMatchObject({ fastpath: { questionId: 100 } });
  const seen = await preview();
  expect(seen).toMatchObject({ evidenceCount: 8, realQuestionCount: 1, realEvidenceCount: 1, attachmentCount: 1, linkCount: 1 });
  db.exec("UPDATE question_passage SET note = '새 메모' WHERE question_id = 100 AND passage_id = 1");
  expect((await request('/practice', 1, seen)).status).toBe(409);
  expect((await request('/practice', 1, await preview())).status).toBe(200);
  expect(await (await request('/bootstrap')).json()).not.toHaveProperty('practice');
  expect((await request('/practice')).status).toBe(404);
  expect((await request('/questions/1')).status).toBe(404);
  expect(getActiveCycle(db)).toEqual(current);
  expect(getEvidenceItems(db, 100)).toHaveLength(2);
  expect(fullRichDocPayload(db, 1)?.editCycleId).toBe(1);
  expect(db.prepare('SELECT score FROM question WHERE deleted_at IS NULL').pluck().all()).toEqual([3]);
  expect(db.prepare('SELECT id FROM document WHERE deleted_at IS NULL').pluck().all()).toEqual([100]);
  expect(db.prepare('SELECT id FROM passage WHERE deleted_at IS NULL ORDER BY id').pluck().all()).toEqual([100, 101]);
  expect(db.prepare('SELECT question_id FROM question_attachment WHERE deleted_at IS NULL').pluck().all()).toEqual([100]);
  expect(db.prepare('SELECT * FROM question_passage WHERE deleted_at IS NOT NULL').all()).toHaveLength(7);
  expect(db.prepare('SELECT * FROM question_richdoc WHERE deleted_at IS NOT NULL').all()).toHaveLength(1);
  for (const [entity, count] of Object.entries({ cycle: 1, category: 2, question: 55, document: 2,
    passage: 3, question_link: 1, question_attachment: 1 })) {
    expect(db.prepare(`SELECT id FROM ${entity} WHERE deleted_at IS NOT NULL`).all()).toHaveLength(count);
    expect(db.prepare("SELECT * FROM change_log WHERE entity = ? AND actor_id = 1 AND action = 'delete'").all(entity))
      .toHaveLength(count);
  }
  expect(db.prepare("SELECT * FROM change_log WHERE action = 'unlink' AND actor_id = 1").all()).toHaveLength(8);
  expect(db.prepare('SELECT * FROM passage_anchor').all()).toHaveLength(5);
  expect(runIntegrityCheck(db, files).ok).toBe(true);
  db.close();
  const next = openDatabaseWithStatus(path.join(dir, 'app.db'));
  db = next.db;
  ensureBootstrapData(db, dir);
  await ensurePracticeData(db, files, next.fresh);
  expect(db.prepare('SELECT id FROM question WHERE deleted_at IS NULL').pluck().all()).toEqual([100]);
  expect(db.prepare('SELECT * FROM cycle').all()).toHaveLength(2);
});
