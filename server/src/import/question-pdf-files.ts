// 문항 PDF 한 묶음 안에서는 분야마다 파일이 하나다. 문항을 마지막으로 바꾼 묶음과 그 분야가 지금의 출처다.
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { logChange } from '../db/change-log.js';
import { cycleOfYear } from '../db/cycles.js';

/** 개정판 비교와 파일 삭제가 같은 변경 이력을 보도록 한다. 미리보기 순서와 실제 반영 순서는 다를 수 있다. */
export const lastQuestionBatchSql = (questionId: '?' | 'q.id') =>
  `SELECT batch_id AS id FROM change_log
    WHERE entity = 'question' AND entity_id = ${questionId} AND actor_kind IN ('import','system') AND action = 'import'
      AND batch_id IS NOT NULL
    ORDER BY change_log.id DESC LIMIT 1`;

interface FileInfo {
  id: number;
  fileName: string;
  categoryName: string;
  uploadedAt: string | null;
  uploadedBy: string | null;
}

interface QuestionInfo {
  questionId: number;
  rowVersion: number;
  score: number | null;
  passages: string;
  richDocs: string;
  links: string;
  attachments: string;
}

/** 연결이 바뀌어도 문항 판이 오르지 않을 수 있다. 문항과 연결의 번호도 삭제 확인값에 포함한다. */
function currentFiles(db: Database.Database, cycleId: number) {
  const rows = db.prepare(
    `SELECT f.id, f.file_name AS fileName, c.id AS categoryId, c.name AS categoryName,
            b.uploaded_at AS uploadedAt, u.display_name AS uploadedBy,
            q.id AS questionId, q.row_version AS rowVersion, q.score,
            (SELECT json_group_array(p.id ORDER BY p.id) FROM question_passage qp
              JOIN passage p ON p.id = qp.passage_id AND p.deleted_at IS NULL
             WHERE qp.question_id = q.id AND qp.deleted_at IS NULL) AS passages,
            (SELECT json_group_array(r.id ORDER BY r.id) FROM question_richdoc qr
              JOIN rich_doc r ON r.id = qr.rich_doc_id AND r.deleted_at IS NULL
             WHERE qr.question_id = q.id AND qr.deleted_at IS NULL) AS richDocs,
            (SELECT json_group_array(id ORDER BY id) FROM question_link
             WHERE question_id = q.id AND deleted_at IS NULL) AS links,
            (SELECT json_group_array(id ORDER BY id) FROM question_attachment
             WHERE question_id = q.id AND deleted_at IS NULL) AS attachments
       FROM category c
       JOIN question q ON q.category_id = c.id AND q.deleted_at IS NULL
       JOIN question_pdf f ON f.category_id = c.id AND f.batch_id = (${lastQuestionBatchSql('q.id')})
       JOIN import_batch b ON b.id = f.batch_id
       LEFT JOIN user u ON u.id = b.uploaded_by
      WHERE c.cycle_id = ? AND c.deleted_at IS NULL AND f.deleted_at IS NULL
      ORDER BY b.uploaded_at DESC, f.id DESC, q.id`,
  ).all(cycleId) as Array<FileInfo & { categoryId: number } & QuestionInfo>;
  const byFile = new Map<number, { file: FileInfo; categoryId: number; questions: QuestionInfo[] }>();
  for (const { id, fileName, categoryId, categoryName, uploadedAt, uploadedBy, ...question } of rows) {
    if (!byFile.has(id)) {
      byFile.set(id, { file: { id, fileName, categoryName, uploadedAt, uploadedBy }, categoryId, questions: [] });
    }
    byFile.get(id)!.questions.push(question);
  }
  const count = (ids: string) => (JSON.parse(ids) as number[]).length;
  return [...byFile.values()].map(({ file, categoryId, questions }) => ({
    categoryId,
    questions,
    summary: {
      ...file,
      questionCount: questions.length,
      evidenceCount: questions.reduce((n, q) => n + count(q.passages) + count(q.richDocs) + count(q.links), 0),
      attachmentCount: questions.reduce((n, q) => n + count(q.attachments), 0),
      scoreCount: questions.filter((q) => q.score !== null).length,
      version: createHash('sha256').update(JSON.stringify([file, questions])).digest('hex'),
    },
  }));
}

// 연습용 파일은 설치 연도와 무관하며 실제 심사 연도와 한꺼번에 지울 수 없다.
type PdfYear = number | 'practice';
function pdfCycle(db: Database.Database, year: PdfYear) {
  if (year !== 'practice') return cycleOfYear(db, year);
  return db.prepare('SELECT id, status FROM cycle WHERE is_practice = 1 AND deleted_at IS NULL')
    .get() as { id: number; status: string } | undefined;
}

export function listQuestionPdfs(db: Database.Database, year: PdfYear) {
  const cycle = pdfCycle(db, year);
  if (!cycle) return { cycleId: null, frozen: false, files: [], untrackedCount: 0 };
  const files = currentFiles(db, cycle.id).map((f) => f.summary);
  // 예전 자료에서 파일이 하나로 확인되지 않는 문항은 삭제 대상에 넣지 않고 수만 알린다.
  const { total } = db.prepare(
    `SELECT COUNT(*) AS total FROM question q JOIN category c ON c.id = q.category_id
      WHERE c.cycle_id = ? AND c.deleted_at IS NULL AND q.deleted_at IS NULL`,
  ).get(cycle.id) as { total: number };
  return {
    cycleId: cycle.id,
    frozen: cycle.status === 'frozen',
    files,
    untrackedCount: total - files.reduce((n, f) => n + f.questionCount, 0),
  };
}

export function deleteQuestionPdfs(
  db: Database.Database,
  actorId: number,
  selection: { year: PdfYear; cycleId: number; files: { id: number; version: string }[] },
): 'frozen' | 'changed' | 'deleted' {
  return db.transaction(() => {
    const cycle = pdfCycle(db, selection.year);
    if (cycle?.id !== selection.cycleId) return 'changed';
    if (cycle.status === 'frozen') return 'frozen';
    const selected = new Map(selection.files.map((f) => [f.id, f.version]));
    const files = currentFiles(db, cycle.id).filter((f) => selected.has(f.summary.id));
    if (files.length !== selection.files.length || files.some((f) => f.summary.version !== selected.get(f.summary.id))) {
      return 'changed';
    }
    const deletedAt = new Date().toISOString();
    const hideQuestion = db.prepare(
      'UPDATE question SET deleted_at = ?, updated_at = ?, updated_by = ?, row_version = row_version + 1 WHERE id = ?',
    );
    const hideCategory = db.prepare(
      `UPDATE category SET deleted_at = ? WHERE id = ? AND NOT EXISTS
       (SELECT 1 FROM question WHERE category_id = category.id AND deleted_at IS NULL)`,
    );
    for (const { summary, questions, categoryId } of files) {
      const change = { actorId, action: 'delete', after: { deletedAt, fileId: summary.id } };
      for (const q of questions) {
        // 연결도 같은 시각으로 숨긴다(011의 트리거). 점수, 첨부, 원본 문서와 앵커는 그대로 둔다.
        hideQuestion.run(deletedAt, deletedAt, actorId, q.questionId);
        logChange(db, { ...change, entity: 'question', entityId: q.questionId, before: q });
      }
      if (hideCategory.run(deletedAt, categoryId).changes) {
        logChange(db, { ...change, entity: 'category', entityId: categoryId, before: { name: summary.categoryName } });
      }
      db.prepare('UPDATE question_pdf SET deleted_at = ? WHERE id = ?').run(deletedAt, summary.id);
      logChange(db, { ...change, entity: 'question_pdf', entityId: summary.id, before: summary });
    }
    return 'deleted';
  }).immediate();
}
