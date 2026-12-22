// 인증문항 파일 목록, 선택 삭제. 실제 미리보기와 실행을 거친 뒤 화면이 본 파일만 지운다.
import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unlinkQuestionFromPassage } from '../anchors/service.js';
import { listMigrations, runMigrations } from '../db/migrate.js';
import { listQuestionPdfs } from '../import/question-pdf-files.js';
import { commitBatch, dryRunFromParsed, StalePreviewError, type ParsedFileInput } from '../import/question-pdf-service.js';
import { runIntegrityCheck } from '../jobs/integrity.js';
import { requireEditor } from '../middleware/auth.js';
import { unlinkRichDocFromQuestion, updateRichDoc } from '../richdocs/service.js';
import { createQuestionsRouter } from './questions.js';
import { computeReadiness } from './readiness.js';
import { createReviewRouter } from './review.js';

let db: Database.Database;
vi.mock('../db/index.js', () => ({ get db() { return db; } }));
vi.mock('../config.js', () => ({ dataDir: '.' }));

let server: Server;
let api: string;
let actor: number | undefined;
const url = '/import/question-pdfs';

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.exec(`INSERT INTO user (username, pw_hash, display_name, role)
           VALUES ('writer', 'x', '담당자', 'editor'), ('boss', 'x', '관리자', 'admin'), ('reader', 'x', '열람자', 'viewer')`);
  actor = 1;
  const { default: importRouter } = await import('./import.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { session: { userId: actor } });
    next();
  });
  app.use('/api/import', requireEditor(db), importRouter);
  app.use('/api', createQuestionsRouter(db), createReviewRouter(db));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

function file(code: string, year = 2026): ParsedFileInput {
  return {
    fileName: `가상문항-${code}.pdf`,
    parse: {
      categoryCode: code, categoryName: `가상 분야 ${code}`, editionYear: year, warnings: [], revisionSummary: [],
      questions: ['010', '020'].map((no) => ({
        questionNo: `${code}.010.${no}`, body: '자료를 확인했나요?', maxScore: 5, allowNa: false,
      })),
    },
  };
}

const preview = (files: ParsedFileInput[]) => dryRunFromParsed(db, files, 1, { carry: false });
const save = (files: ParsedFileInput[]) => commitBatch(db, preview(files).batchId, 'overwrite', 1);
type Selection = { cycleId: number; files: { id: number; fileName: string; version: string }[] };
async function list(year = 2026) {
  const res = await fetch(`${api}${url}?year=${year}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Selection;
}
const remove = (body: object) => fetch(api + url, {
  method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year: 2026, ...body }),
});

describe('인증문항 파일', () => {
  it('연도별로 실행한 파일만 보인다. 한 번에 올려도 분야별 파일명, 문항 수, 올린 날짜와 사람은 따로 보인다', async () => {
    const empty = file('70');
    empty.parse.questions = [];
    const dry = preview([file('50'), file('60'), empty]);
    expect(await list()).toEqual({ files: [], frozen: false, cycleId: null, untrackedCount: 0 });
    await commitBatch(db, dry.batchId, 'keep_existing', 1);
    await save([file('50', 2027)]);
    const { files } = await list();
    expect(files).toHaveLength(2);
    expect(files).toContainEqual(expect.objectContaining({
      fileName: '가상문항-50.pdf', categoryName: '가상 분야 50', questionCount: 2,
      uploadedBy: '담당자', uploadedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    }));
    expect(files).toContainEqual(expect.objectContaining({ fileName: '가상문항-60.pdf', questionCount: 2 }));
    expect((await list(2027)).files).toHaveLength(1);
    expect((await fetch(api + url + '?year=bad')).status).toBe(400);
  });

  it('고른 파일과 문항, 빈 분야만 숨긴다. 0점과 첨부까지 세고 다른 파일과 공용 근거를 보존한다', async () => {
    await save([file('50'), file('60')]);
    db.exec(`
      UPDATE question SET answer_choice = 'no', score = 0 WHERE id = 1;
      INSERT INTO question_attachment (question_id, sha256, orig_name, mime, size, uploaded_at, deleted_at)
        VALUES (1, 'abc', '첨부', 'text/plain', 7, '2026', NULL), (1, 'def', '지운 첨부', 'text/plain', 7, '2026', '2026');
      INSERT INTO question_link (question_id, url, created_at) VALUES (1, 'https://example.test', '2026');
      INSERT INTO rich_doc (title, content_json, updated_at) VALUES ('기록', '{}', '2026');
      INSERT INTO question_richdoc (question_id, rich_doc_id) VALUES (1, 1), (3, 1);
      INSERT INTO document (title) VALUES ('검사 지침');
      INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, is_current, uploaded_at)
        VALUES (1, '초판', 'a', '지침.pdf', 8, 1, '2026');
      INSERT INTO passage (document_id) VALUES (1), (1);
      INSERT INTO passage_anchor (passage_id, document_version_id, quote_exact, status)
        VALUES (1, 1, '발췌', 'unresolved'), (2, 1, '공유', 'needs_review');
      INSERT INTO question_passage (question_id, passage_id, created_at) VALUES (1, 1, '2026'), (1, 2, '2026'), (3, 2, '2026');
    `);
    const { cycleId, files } = await list();
    const chosen = files.find((f) => f.fileName === '가상문항-50.pdf')!;
    expect(chosen).toMatchObject({ questionCount: 2, evidenceCount: 4, attachmentCount: 1, scoreCount: 1 });
    expect(computeReadiness(db).totals.anchorOpen).toBe(2);
    expect((await remove({ cycleId, files: [chosen] })).status).toBe(200);
    expect((await list()).files.map((f) => f.fileName)).toEqual(['가상문항-60.pdf']);
    expect(db.prepare('SELECT deleted_at, score, row_version FROM question WHERE id = 1').get())
      .toEqual({ deleted_at: expect.any(String), score: 0, row_version: 2 });
    expect(db.prepare('SELECT deleted_at FROM question_pdf WHERE id = ?').get(chosen.id))
      .toEqual({ deleted_at: expect.any(String) });
    expect(db.prepare('SELECT code FROM category WHERE deleted_at IS NULL').all()).toEqual([{ code: '60' }]);
    expect(db.prepare("SELECT entity, COUNT(*) AS n FROM change_log WHERE actor_id=1 AND action='delete' GROUP BY entity").all())
      .toEqual(expect.arrayContaining([{ entity: 'question', n: 2 }, { entity: 'question_pdf', n: 1 }, { entity: 'category', n: 1 }]));
    expect((await fetch(api + '/questions/1')).status).toBe(404);
    expect((await fetch(api + '/questions/3')).status).toBe(200);
    expect(computeReadiness(db).totals.anchorOpen).toBe(1);
    expect(await (await fetch(api + '/review/summary')).json()).toMatchObject({ total: 1 });
    expect(runIntegrityCheck(db, '.').checks[3]?.ok).toBe(true);
    expect(db.prepare('SELECT id FROM visible_passage').all()).toEqual([{ id: 2 }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM passage_anchor').get()).toEqual({ n: 2 });
    expect(unlinkRichDocFromQuestion(db, 1, 1, 1).kind).toBe('link_not_found');
    expect(unlinkQuestionFromPassage(db, 2, 1, 1, true, { versionId: 1 }).kind).toBe('link_not_found');
    expect(unlinkQuestionFromPassage(db, 2, 3, 1, false, { versionId: 1 }).kind).toBe('last_link');
    expect(unlinkQuestionFromPassage(db, 2, 3, 1, true, { versionId: 1 }).kind).toBe('unlinked');
    expect(computeReadiness(db).totals.anchorOpen).toBe(0);

    // 다른 분야를 잘못 올렸을 때는 복원될 답변이나 점수가 있어도 경고한다.
    const conflict = file('50');
    conflict.fileName = '가상 분야 50.pdf';
    conflict.parse.categoryCode = null;
    conflict.parse.categoryName = '다른 분야';
    conflict.parse.questions[0]!.body = '누구에게 알렸나요?';
    expect(preview([conflict]).files[0]!.nameConflict?.target?.changed).toBe(1);

    // 분야 코드가 표지와 다른 예전 파일도, 같은 연도 표지를 보고 맞춘다.
    const again = file('50');
    again.parse.categoryCode = null;
    const dry = preview([again]);
    expect(dry.files[0]!.diff.deletedCount).toBe(2);
    await commitBatch(db, dry.batchId, 'keep_existing', 1);
    expect(db.prepare('SELECT code FROM category WHERE deleted_at IS NULL').all()).toEqual([{ code: '60' }]);
    await save([again]);
    expect((await list()).files).toContainEqual(expect.objectContaining({
      fileName: again.fileName, questionCount: 2, evidenceCount: 4, attachmentCount: 1, scoreCount: 1,
    }));
    expect(computeReadiness(db).totals.anchorOpen).toBe(2);
    expect(runIntegrityCheck(db, '.').checks[3]?.ok).toBe(true);
  });

  it('지난 연도 파일을 모두 지워도 물려받은 답변과 그해 지표는 남는다. 지운 배치로는 다시 실행할 수 없다', async () => {
    const dry = preview([file('50')]);
    await commitBatch(db, dry.batchId, 'overwrite', 1);
    db.exec(`UPDATE question SET answer_plain = '이월 답변' WHERE id = 1;
             INSERT INTO org_metric (cycle_id, metric_key, label, value, updated_at)
             VALUES (1, 'annual', '검사 수', '30', '2026')`);
    const next = dryRunFromParsed(db, [file('50', 2027)], 1, { carry: true });
    await commitBatch(db, next.batchId, 'overwrite', 1);
    const carried = async () => (await fetch(api + '/questions/3')).json();
    expect(await carried()).toMatchObject({ carriedFromId: 1, carriedFromYear: 2026, answerPlain: '이월 답변' });
    const previous = preview([file('50')]);
    expect((await remove(await list())).status).toBe(200);
    expect(await carried()).toMatchObject({ carriedFromId: null, carriedFromYear: null, answerPlain: '이월 답변' });
    for (const id of [dry.batchId, previous.batchId]) {
      db.prepare("UPDATE import_batch SET summary_json=json_remove(summary_json,'$.previewSignature','$.lastSignature') WHERE id=?")
        .run(id);
      await expect(commitBatch(db, id, 'overwrite', 1)).rejects.toBeInstanceOf(StalePreviewError);
    }
    expect((await save([file('50', 2028)])).currentMoved).toBeNull();
    expect(db.prepare('SELECT cycle_id, value FROM org_metric').get()).toEqual({ cycle_id: 1, value: '30' });
  });

  it('이전 파일을 지워도 정정한 문항은 남는다. 같은 파일 재실행과 기존 값 유지는 출처를 바꾸지 않는다', async () => {
    await save([file('50')]);
    const revised = file('50');
    revised.fileName = '정정본.pdf';
    revised.parse.questions[0]!.body = '정정 후 확인했나요?';
    await commitBatch(db, preview([revised]).batchId, 'keep_existing', 1);
    expect((await list()).files).toHaveLength(1);
    await save([revised]);
    await save([revised]);
    const { cycleId, files } = await list();
    expect(files).toHaveLength(2);
    expect(files).toContainEqual(expect.objectContaining({ fileName: '정정본.pdf', questionCount: 1 }));
    expect((await remove({ cycleId, files: files.filter((f) => f.fileName !== '정정본.pdf') })).status).toBe(200);
    expect(db.prepare('SELECT body FROM question WHERE deleted_at IS NULL').all()).toEqual([{ body: '정정 후 확인했나요?' }]);
    expect(db.prepare('SELECT code FROM category WHERE deleted_at IS NULL').all()).toEqual([{ code: '50' }]);
  });

  it('삭제한 연도에서 열어 둔 자유형식 문서를 저장해도 다른 연도의 연결이 나뉘지 않는다', async () => {
    await save([file('50')]);
    await save([file('50', 2027)]);
    db.exec(`
      INSERT INTO rich_doc (title, content_json, updated_at) VALUES ('기록', '{}', '2026');
      INSERT INTO question_richdoc (question_id, rich_doc_id) VALUES (1, 1), (3, 1);
    `);
    const selection = await list();
    expect((await remove(selection)).status).toBe(200);
    const edit = { cycleId: selection.cycleId, rowVersion: 1, contentPlain: '수정' };
    expect(updateRichDoc(db, 1, edit, 1).kind).toBe('year_gone');
    expect(db.prepare('SELECT id FROM rich_doc').all()).toEqual([{ id: 1 }]);
  });

  it('문항 PDF를 지운 사이 다른 연도에서 자유형식 문서를 고쳐도 복원한 문항은 예전 내용을 유지한다', async () => {
    await save([file('50')]);
    const next = await save([file('50', 2027)]);
    db.exec(`
      INSERT INTO rich_doc (title, content_json, content_plain, updated_at) VALUES ('기록', '{}', '제출본', '2026');
      INSERT INTO question_richdoc (question_id, rich_doc_id) VALUES (1, 1), (3, 1);
    `);
    expect((await remove(await list())).status).toBe(200);
    const edit = { cycleId: next.cycleId, rowVersion: 1, contentPlain: '새 내용' };
    expect(updateRichDoc(db, 1, edit, 1).kind).toBe('ok');
    await save([file('50')]);
    expect(db.prepare(`
      SELECT qr.question_id, r.content_plain FROM question_richdoc qr JOIN rich_doc r ON r.id = qr.rich_doc_id
      WHERE qr.deleted_at IS NULL AND r.deleted_at IS NULL ORDER BY qr.question_id
    `).all()).toEqual([{ question_id: 1, content_plain: '제출본' }, { question_id: 3, content_plain: '새 내용' }]);
  });

  it('열람자와 비로그인, 동결 연도는 거절한다. 관리자도 본 주기와 파일의 확인값이 모두 맞아야 삭제한다', async () => {
    await save([file('50'), file('60')]);
    const selection = await list();
    actor = undefined;
    expect((await remove(selection)).status).toBe(401);
    actor = 3;
    expect((await remove(selection)).status).toBe(403);
    actor = 2;
    db.exec("UPDATE cycle SET status = 'frozen'");
    expect((await remove(selection)).status).toBe(403);
    db.exec("UPDATE cycle SET status = 'active'");
    expect((await remove({ ...selection, year: 2027 })).status).toBe(409);
    expect((await remove({ ...selection, files: [{ id: selection.files[0]!.id }] })).status).toBe(400);
    db.exec("INSERT INTO question_link (question_id, url, created_at) VALUES (3, 'https://example.test', '2026')");
    expect((await remove(selection)).status).toBe(409);
    expect((await list()).files).toHaveLength(2);
    expect(db.prepare("SELECT COUNT(*) AS n FROM change_log WHERE action = 'delete'").get()).toEqual({ n: 0 });
    const current = await list();
    expect(await (await remove(current)).json()).toEqual({ deleted: 2 });
    expect((await list()).files).toEqual([]);
    expect((await remove(current)).status).toBe(409);
  });

  it('010 자료는 실행 기록과 파일이 하나로 맞을 때만 묶는다. 출처를 모르는 문항은 건드리지 않는다', () => {
    const old = new Database(':memory:');
    try {
      for (const m of listMigrations().filter((m) => m.version <= 10)) old.exec(fs.readFileSync(m.fullPath, 'utf8'));
      old.pragma('user_version = 10');
      old.pragma('foreign_keys = ON');
      old.exec(`
        INSERT INTO cycle (name, year, created_at) VALUES ('심사', 2026, '2026');
        INSERT INTO category (cycle_id, code, name) VALUES (1, '50', '가상'), (1, '60', '검사'), (1, '검수', '검수');
        INSERT INTO question (category_id, question_no, body, updated_at)
          VALUES (1, '50.010.010', '가', '2026'), (2, '60.010.010', '나', '2026'), (3, '70.010.010', '다', '2026');
        INSERT INTO question (category_id, question_no, body, updated_at, deleted_at)
          VALUES (1, '50.010.020', '예전에 지운 문항', '2026', '2026-02-01');
        INSERT INTO document (title) VALUES ('근거');
        INSERT INTO passage (document_id) VALUES (1);
        INSERT INTO question_passage (question_id, passage_id, created_at) VALUES (4, 1, '2026');
        INSERT INTO rich_doc (title, content_json, updated_at) VALUES ('기록', '{}', '2026');
        INSERT INTO question_richdoc (question_id, rich_doc_id) VALUES (4, 1);
        INSERT INTO import_batch (kind, dry_run, summary_json) VALUES
          ('question_pdf', 0, '{"files":[{"fileName":"가상.pdf","resolvedCategoryCode":"50"},{"fileName":"검사.pdf","resolvedCategoryCode":"60"},{"fileName":"재검사.pdf","resolvedCategoryCode":"60"},{"fileName":"2026_검수.pdf"}]}'),
          ('question_pdf', 0, '잘못된 기록');
        INSERT INTO change_log (ts, actor_kind, batch_id, entity, entity_id, action)
          VALUES ('2026', 'import', 1, 'question', 1, 'import'), ('2026', 'import', 1, 'question', 2, 'import'),
                 ('2026', 'import', 1, 'question', 3, 'import');
      `);
      expect(runMigrations(old)).toEqual(['011_question_pdf.sql', '012_practice.sql']);
      expect(old.pragma('user_version', { simple: true })).toBe(12);
      expect(old.prepare('SELECT is_practice FROM cycle').pluck().get()).toBe(0);
      expect(old.prepare('SELECT is_practice FROM document').pluck().get()).toBe(0);
      expect(old.prepare('SELECT file_name FROM question_pdf ORDER BY category_id').all())
        .toEqual([{ file_name: '가상.pdf' }, { file_name: '2026_검수.pdf' }]);
      const list = listQuestionPdfs(old, 2026);
      expect(list.untrackedCount).toBe(1);
      expect(list.files.map((f) => f.questionCount)).toEqual([1, 1]);
      expect(old.prepare('SELECT id FROM visible_passage').all()).toEqual([]);
      expect(old.prepare('SELECT deleted_at FROM question_richdoc').get()).toEqual({ deleted_at: '2026-02-01' });
      expect(old.pragma('foreign_key_check')).toEqual([]);
      expect(runMigrations(old)).toEqual([]);
    } finally {
      old.close();
    }
  });
});
