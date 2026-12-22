// 근거자료 삭제는 연도별 판본 하나가 아니라 논리 문서 단위다. 판본, 앵커, 원본 파일은 그대로 둔다.
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { logChange } from '../db/change-log.js';

// 전체 선택도 SQL 변수 개수 제한에 걸리지 않게 목록을 한 번에 넘긴다.
const selectedDocs = 'SELECT id FROM document WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))';
const selectedPassages = `SELECT id FROM passage WHERE deleted_at IS NULL AND document_id IN (${selectedDocs})`;

function deletionRows(db: Database.Database, ids: string) {
  const docs = db.prepare(`SELECT id, title FROM document WHERE id IN (${selectedDocs}) ORDER BY id`)
    .all(ids) as { id: number; title: string }[];
  const passages = db.prepare(
    `SELECT id, document_id, row_version FROM passage WHERE id IN (${selectedPassages}) ORDER BY id`,
  ).all(ids) as { id: number; document_id: number; row_version: number }[];
  const links = db.prepare(
    `SELECT qp.question_id, qp.passage_id, qp.sort, qp.note, qp.created_at, cy.status, q.deleted_at
     FROM question_passage qp
     JOIN question q ON q.id = qp.question_id
     JOIN category c ON c.id = q.category_id
     JOIN cycle cy ON cy.id = c.cycle_id
     WHERE qp.deleted_at IS NULL AND qp.passage_id IN (${selectedPassages})
     ORDER BY qp.question_id, qp.passage_id`,
  ).all(ids) as {
    question_id: number; passage_id: number; sort: number; note: string | null;
    created_at: string; status: string; deleted_at: string | null;
  }[];
  return { docs, passages, links };
}

/** 같은 수의 다른 연결로 바뀐 경우도 확인할 수 있게, 확인 창의 대상과 연결을 함께 대조한다. */
export function readDocumentDeletion(db: Database.Database, documentIds: number[]) {
  const ids = JSON.stringify(documentIds);
  const rows = deletionRows(db, ids);
  const versions = db.prepare(
    `SELECT id, source_sha256, source_name FROM document_version WHERE document_id IN (${selectedDocs}) ORDER BY id`,
  ).all(ids) as { id: number; source_sha256: string | null; source_name: string | null }[];
  // 문항 PDF와 함께 숨긴 발췌도 지우되, 확인 창에서는 화면에 남은 것만 센다.
  const passageCount = db.prepare(`SELECT COUNT(*) FROM visible_passage WHERE document_id IN (${selectedDocs})`)
    .pluck().get(ids) as number;
  const visible = rows.links.filter((l) => l.deleted_at == null);
  return {
    documentCount: rows.docs.length,
    versionCount: versions.length,
    sourceCount: versions.filter((v) => v.source_sha256 != null).length,
    passageCount,
    evidenceCount: visible.length,
    questionCount: new Set(visible.map((l) => l.question_id)).size,
    frozen: visible.some((l) => l.status === 'frozen'),
    revision: createHash('sha256').update(JSON.stringify({ ...rows, versions })).digest('hex'),
  };
}

/** 확인한 대상과 동결 여부를 검사한 쓰기 트랜잭션 안에서만 호출한다. */
export function softDeleteDocuments(db: Database.Database, documentIds: number[], actorId: number, now: string): void {
  if (!documentIds.length) return;
  const ids = JSON.stringify(documentIds);
  const { docs, passages, links } = deletionRows(db, ids);

  // 검색용 사본만 지우고 판본의 본문과 앵커는 보존한다.
  db.prepare(
    `DELETE FROM fts WHERE (kind = 'passage' AND ref_id IN (${selectedPassages}))
        OR (kind = 'page_text' AND ref_id IN (
          SELECT pt.rowid FROM page_text pt JOIN document_version dv ON dv.id = pt.document_version_id
          WHERE dv.document_id IN (${selectedDocs})))`,
  ).run(ids, ids);
  db.prepare(`UPDATE question_passage SET deleted_at = ? WHERE deleted_at IS NULL AND passage_id IN (${selectedPassages})`)
    .run(now, ids);
  db.prepare(`UPDATE passage SET deleted_at = ?, row_version = row_version + 1 WHERE id IN (${selectedPassages})`)
    .run(now, ids);
  db.prepare(`UPDATE document SET deleted_at = ? WHERE id IN (${selectedDocs})`).run(now, ids);

  for (const link of links) {
    logChange(db, {
      actorId, entity: 'question', entityId: link.question_id, action: 'unlink',
      before: { passageId: link.passage_id, sort: link.sort, note: link.note, reason: 'document_deleted' },
    });
  }
  for (const p of passages) {
    logChange(db, {
      actorId, entity: 'passage', entityId: p.id, action: 'delete',
      before: { documentId: p.document_id }, after: { softDeleted: true, reason: 'document_deleted' },
    });
  }
  for (const doc of docs) {
    logChange(db, {
      actorId, entity: 'document', entityId: doc.id, action: 'delete',
      before: { title: doc.title }, after: { softDeleted: true },
    });
  }
}
