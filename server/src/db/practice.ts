// 첫 설치 연습용 예시. 실제 연도와 섞이지 않게 연도가 없는 별도 주기에 넣는다.
import type Database from 'better-sqlite3';
import { createAnchorMapping } from '../anchors/service.js';
import { CANON_NORM, EXTRACTOR_LABEL } from '../docs/service.js';
import { saveContentAddressed, sha256Hex } from '../docs/store.js';
import { logChange } from './change-log.js';
import { loadPracticeMaterials } from './practice-materials.js';

type DB = Database.Database;

// 지운 자료도 사용 이력이다. 부트스트랩이 만든 빈 현재 주기 하나만 허용한다.
function emptyInstallation(db: DB) {
  return db.prepare(`
    SELECT year FROM cycle
    WHERE id = (SELECT value FROM app_setting WHERE key = 'activeCycleId')
      AND status = 'active' AND is_practice = 0 AND year IS NOT NULL
      AND (SELECT COUNT(*) FROM cycle) = 1
      AND NOT EXISTS (SELECT 1 FROM category)
      AND NOT EXISTS (SELECT 1 FROM question)
      AND NOT EXISTS (SELECT 1 FROM document)
      AND NOT EXISTS (SELECT 1 FROM rich_doc)
      AND NOT EXISTS (SELECT 1 FROM attachment)
      AND NOT EXISTS (SELECT 1 FROM org_metric)
      AND NOT EXISTS (SELECT 1 FROM import_batch)
  `).get() as { year: number } | undefined;
}

export async function ensurePracticeData(db: DB, filesDir: string, fresh: boolean): Promise<void> {
  if (!fresh || !emptyInstallation(db)) return;
  const { categories, documents, scores } = await loadPracticeMaterials();
  db.transaction(() => {
    // 자료를 읽는 사이 다른 서버가 먼저 넣었거나 실제 자료가 생겼으면 중단한다.
    const current = emptyInstallation(db);
    if (!current) return;
    const now = new Date().toISOString();
    const created = (entity: string, info: Database.RunResult, after: unknown, batchId?: number) => {
      const entityId = Number(info.lastInsertRowid);
      logChange(db, { actorKind: 'system', entity, entityId, batchId, action: batchId ? 'import' : 'create', after });
      return entityId;
    };
    const name = '연습용 예시';
    const cycleId = created('cycle', db.prepare(
      'INSERT INTO cycle (name, created_at, is_practice) VALUES (?, ?, 1)',
    ).run(name, now), { name, isPractice: true });
    // 출처만 기록한다. 실행할 미리보기(summary_json)를 두지 않아 기관 연도에 다시 반영할 수 없다.
    const batchId = created('import_batch', db.prepare(
      "INSERT INTO import_batch (kind, file_name, uploaded_at, dry_run) VALUES ('question_pdf', ?, ?, 0)",
    ).run(name, now), { cycleId });
    const ids = new Map<string, number>();
    const insertQuestion = db.prepare(`
      INSERT INTO question (category_id, question_no, sort_key, body, topic, chapter_major, chapter_minor,
        max_score, allow_na, question_type, grade_symbol, answer_choice, score, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const cat of categories) {
      const categoryId = created('category', db.prepare(
        'INSERT INTO category (cycle_id, code, name) VALUES (?, ?, ?)',
      ).run(cycleId, cat.code, cat.name), { cycleId, code: cat.code, name: cat.name });
      created('question_pdf', db.prepare(
        'INSERT INTO question_pdf (batch_id, category_id, file_name) VALUES (?, ?, ?)',
      ).run(batchId, categoryId, cat.fileName), { categoryId, fileName: cat.fileName }, batchId);
      for (const [sort, q] of cat.questions.entries()) {
        const score = scores.find((s) => s.questionNo === q.questionNo);
        const info = insertQuestion.run(
          categoryId, q.questionNo, sort, q.body, q.topic, q.chapterMajor ?? null, q.chapterMinor ?? null,
          q.maxScore, Number(q.allowNa), q.questionType ?? null, q.gradeSymbol ?? null,
          score?.answerChoice ?? null, score?.score ?? null, now,
        );
        ids.set(q.questionNo, created('question', info, { categoryId, questionNo: q.questionNo, ...score }, batchId));
      }
    }

    // 근거자료 목록은 설치 연도로 열린다. 판본에만 그 연도를 붙이고 실제 문항 주기는 그대로 둔다.
    const page = db.prepare('INSERT INTO page_text (document_version_id, page_no, start_offset, text) VALUES (?, ?, ?, ?)');
    const fts = db.prepare("INSERT INTO fts (kind, ref_id, content) VALUES ('page_text', ?, ?)");
    for (const doc of documents) {
      const hash = sha256Hex(doc.buffer);
      saveContentAddressed(filesDir, hash, doc.buffer);
      const documentId = created('document', db.prepare(
        'INSERT INTO document (title, is_practice) VALUES (?, 1)',
      ).run(doc.title), { title: doc.title, isPractice: true });
      const version = db.prepare(`
        INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size,
          page_count, extractor, canon_norm, status, is_current, uploaded_at, year)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`
      ).run(documentId, name, hash, doc.fileName, doc.buffer.length, doc.pages.length,
        EXTRACTOR_LABEL, CANON_NORM, now, current.year);
      const documentVersionId = created('document_version', version, { documentId, fileName: doc.fileName, hash });
      for (const p of doc.pages) {
        const row = page.run(documentVersionId, p.pageNo, p.startOffset, p.text);
        fts.run(row.lastInsertRowid, p.text);
      }
      for (const { questionNos, ...anchor } of doc.anchors) {
        const questionIds = questionNos.map((no) => ids.get(no)!);
        const result = createAnchorMapping(db, { ...anchor, documentVersionId, questionIds }, null);
        if (result.kind !== 'created') throw new Error('연습용 예시의 근거 위치를 확인할 수 없습니다.');
      }
    }
  }).immediate();
}
