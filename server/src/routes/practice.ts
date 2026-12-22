// 연습 자료 지우기. 제목이나 문항번호가 같아도 설치 때 표시한 주기와 문서만 지운다.
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { logChange } from '../db/change-log.js';
import { readDocumentDeletion, softDeleteDocuments } from '../docs/delete.js';
import { requireAdmin } from '../middleware/auth.js';

type DB = Database.Database;
const categories = 'SELECT id FROM category WHERE cycle_id = ? AND deleted_at IS NULL';
const questions = `SELECT id FROM question WHERE category_id IN (${categories}) AND deleted_at IS NULL`;

function readPractice(db: DB) {
  const cycle = db.prepare('SELECT id, status FROM cycle WHERE is_practice = 1 AND deleted_at IS NULL')
    .get() as { id: number; status: string } | undefined;
  if (!cycle) return null;
  const documentIds = db.prepare('SELECT id FROM document WHERE is_practice = 1 AND deleted_at IS NULL ORDER BY id')
    .pluck().all() as number[];
  const docs = readDocumentDeletion(db, documentIds);
  const pdfs = db.prepare(`SELECT id FROM question_pdf WHERE deleted_at IS NULL
    AND category_id IN (${categories}) ORDER BY id`).all(cycle.id);
  const rows = db.prepare(`SELECT id, row_version, score FROM question WHERE id IN (${questions}) ORDER BY id`)
    .all(cycle.id) as { id: number; row_version: number; score: number | null }[];
  // 예시 문서에 연결된 근거는 docs에서 이미 세었다. 예시 문항에 연결한 기관 자료만 더한다.
  const passages = db.prepare(`
    SELECT qp.question_id, qp.passage_id, qp.sort, qp.note FROM question_passage qp
    JOIN passage p ON p.id = qp.passage_id AND p.deleted_at IS NULL
    JOIN document d ON d.id = p.document_id AND d.is_practice = 0 AND d.deleted_at IS NULL
    WHERE qp.question_id IN (${questions}) AND qp.deleted_at IS NULL ORDER BY qp.question_id, qp.passage_id`
  ).all(cycle.id);
  const richDocs = db.prepare(`SELECT * FROM question_richdoc WHERE question_id IN (${questions})
    AND deleted_at IS NULL ORDER BY question_id, rich_doc_id`).all(cycle.id);
  const attachments = db.prepare(`SELECT id FROM question_attachment WHERE question_id IN (${questions})
    AND deleted_at IS NULL ORDER BY id`).all(cycle.id);
  const links = db.prepare(`SELECT id FROM question_link WHERE question_id IN (${questions})
    AND deleted_at IS NULL ORDER BY id`).all(cycle.id);
  const real = db.prepare(`
    SELECT COUNT(DISTINCT q.id) AS questions, COUNT(*) AS evidence
    FROM question_passage qp
    JOIN question q ON q.id = qp.question_id AND q.deleted_at IS NULL
    JOIN category c ON c.id = q.category_id AND c.cycle_id <> ?
    JOIN passage p ON p.id = qp.passage_id AND p.deleted_at IS NULL
    JOIN document d ON d.id = p.document_id AND d.is_practice = 1 AND d.deleted_at IS NULL
    WHERE qp.deleted_at IS NULL`).get(cycle.id) as { questions: number; evidence: number };
  const revision = createHash('sha256')
    .update(JSON.stringify({ cycle, docs, pdfs, rows, passages, richDocs, attachments, links, real })).digest('hex');
  return {
    cycleId: cycle.id, documentIds, frozen: docs.frozen || cycle.status === 'frozen',
    preview: {
      revision, fileCount: pdfs.length, questionCount: rows.length, documentCount: docs.documentCount,
      scoreCount: rows.filter((q) => q.score != null).length,
      evidenceCount: docs.evidenceCount + passages.length + richDocs.length,
      realQuestionCount: real.questions, realEvidenceCount: real.evidence,
      attachmentCount: attachments.length, linkCount: links.length,
    },
  };
}

function removePractice(db: DB, actorId: number, cycleId: number, documentIds: number[]) {
  const now = new Date().toISOString();
  softDeleteDocuments(db, documentIds, actorId, now);

  // 기관 자료의 발췌와 자유형식 문서는 마지막 연결이라도 그대로 두고 연결만 끊는다.
  for (const table of ['question_passage', 'question_richdoc']) {
    const rows = db.prepare(`UPDATE ${table} SET deleted_at = ?
      WHERE question_id IN (${questions}) AND deleted_at IS NULL RETURNING *`)
      .all(now, cycleId) as { question_id: number }[];
    for (const row of rows) {
      logChange(db, { actorId, entity: 'question', entityId: row.question_id, action: 'unlink',
        before: { ...row, deleted_at: null }, after: { reason: 'practice_deleted' } });
    }
  }
  // 자식부터 지운다. 점수와 답변, 첨부 파일 자체는 보관한다.
  for (const entity of ['question_attachment', 'question_link', 'question_criterion', 'question', 'question_pdf', 'category', 'cycle']) {
    const scope = entity === 'cycle' ? 'id = ?' : entity === 'category' ? 'cycle_id = ?'
      : entity === 'question' || entity === 'question_pdf' ? `category_id IN (${categories})` : `question_id IN (${questions})`;
    const bump = entity === 'question' ? ', row_version = row_version + 1' : '';
    const deleted = db.prepare(`UPDATE ${entity} SET deleted_at = ?${bump}
      WHERE ${scope} AND deleted_at IS NULL RETURNING id`).pluck().all(now, cycleId) as number[];
    for (const entityId of deleted) {
      logChange(db, { actorId, entity, entityId, action: 'delete', after: { deletedAt: now, reason: 'practice_deleted' } });
    }
  }
}

export function createPracticeRouter(db: DB) {
  const router = Router();
  router.use(requireAdmin(db));
  router.get('/', (_req, res) => {
    const plan = db.transaction(() => readPractice(db))();
    if (!plan) return res.status(404).json({ error: 'not_found', details: '이미 연습 자료를 지웠습니다.' });
    if (plan.frozen) return res.status(403).json({ error: 'frozen', details: '동결된 문항과 연결된 연습 자료는 지울 수 없습니다.' });
    res.json(plan.preview);
  });
  router.delete('/', (req, res) => {
    if (typeof req.body?.revision !== 'string') {
      res.status(400).json({ error: 'validation', details: '지울 연습 자료를 먼저 확인해 주세요.' });
      return;
    }
    const removed = db.transaction(() => {
      const plan = readPractice(db);
      if (!plan || plan.frozen || plan.preview.revision !== req.body.revision) return false;
      removePractice(db, req.user!.id, plan.cycleId, plan.documentIds);
      return true;
    }).immediate();
    if (!removed) {
      res.status(409).json({ error: 'practice_changed', details: '자료나 근거 연결이 바뀌어 지우지 않았습니다. 다시 확인해 주세요.' });
      return;
    }
    res.json({ ok: true });
  });
  return router;
}
