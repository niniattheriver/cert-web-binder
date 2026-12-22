/**
 * 저장 파일(내용주소)이 어디에 쓰이는지 찾는다 (V7-OPS-02). 자료 점검이 없는 파일, 손상된 파일을 '이상 N건'만이 아니라
 * 근거자료 제목과 버전, 문항 번호와 연도, 자유형식 문서 제목으로 알려 관리자가 무엇을 다시 올릴지 알게 한다.
 * 읽기 전용. 지운 자료, 지운 문항에서 쓰던 파일은 그렇다고 적고 열 수 없으므로 id 를 싣지 않는다.
 */
import type Database from 'better-sqlite3';

export interface FileUse {
  /** 화면에 그대로 보이는 글 */
  label: string;
  /** 열 수 있는 화면의 id (web 이 주소로 바꾼다) */
  documentId?: number;
  versionId?: number;
  questionId?: number;
  richDocId?: number;
}

export interface VersionUseRow {
  versionId: number;
  documentId: number;
  versionLabel: string;
  year: number | null;
  title: string;
  docDeletedAt: string | null;
}

const VERSION_COLUMNS = `dv.id AS versionId, dv.document_id AS documentId, dv.version_label AS versionLabel, dv.year AS year,
  d.title AS title, d.deleted_at AS docDeletedAt`;

/** 근거자료 버전 하나. suffix: 그 버전의 무엇인지('의 편집용 원본' 등) */
export function versionUse(r: VersionUseRow, suffix = ''): FileUse {
  const label = `근거자료 '${r.title}' ${r.year != null ? `${r.year}년 ` : ''}버전 '${r.versionLabel}'${suffix}`;
  return r.docDeletedAt ? { label: `${label}(지운 자료)` } : { label, documentId: r.documentId, versionId: r.versionId };
}

/** 근거자료 저장소(files/sha256/)의 파일을 원본으로 쓰는 버전 */
export function documentFileUses(db: Database.Database, sha256: string): FileUse[] {
  const rows = db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM document_version dv JOIN document d ON d.id = dv.document_id
       WHERE dv.file_sha256 = ? ORDER BY dv.id`,
    )
    .all(sha256) as VersionUseRow[];
  return rows.map((r) => versionUse(r));
}

/** 첨부 저장소(files/attachments/)의 파일을 쓰는 곳: 문항 첨부, 편집용 원본(바꾸기 전 것 포함), 자유형식 문서 그림 */
export function attachmentFileUses(db: Database.Database, sha256: string): FileUse[] {
  const uses: FileUse[] = [];
  const attachments = db
    .prepare(
      `SELECT qa.question_id AS questionId, qa.deleted_at AS deletedAt, q.question_no AS questionNo,
              q.deleted_at AS questionDeletedAt, cy.year AS year, cy.name AS cycleName
       FROM question_attachment qa
       JOIN question q ON q.id = qa.question_id
       JOIN category c ON c.id = q.category_id
       JOIN cycle cy ON cy.id = c.cycle_id
       WHERE qa.sha256 = ? ORDER BY qa.id`,
    )
    .all(sha256) as {
    questionId: number;
    deletedAt: string | null;
    questionNo: string;
    questionDeletedAt: string | null;
    year: number | null;
    cycleName: string;
  }[];
  for (const a of attachments) {
    const label = `${a.year != null ? `${a.year}년` : a.cycleName} 문항 ${a.questionNo} 첨부`;
    if (a.questionDeletedAt) uses.push({ label: `${label}(지운 문항)` });
    else uses.push({ label: a.deletedAt ? `${label}(지운 첨부)` : label, questionId: a.questionId });
  }
  const sources = db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM document_version dv JOIN document d ON d.id = dv.document_id
       WHERE dv.source_sha256 = ? ORDER BY dv.id`,
    )
    .all(sha256) as VersionUseRow[];
  uses.push(...sources.map((r) => versionUse(r, '의 편집용 원본')));
  // [원본 교체]로 버전에서 떨어진 이전 원본은 변경 이력에만 어느 버전의 것이었는지 남는다
  const replaced = db
    .prepare(
      `SELECT ${VERSION_COLUMNS} FROM document_version dv JOIN document d ON d.id = dv.document_id
       WHERE dv.source_sha256 IS NOT ? AND dv.id IN (
         SELECT entity_id FROM change_log
         WHERE entity = 'document_version' AND action = 'source_replace'
           AND json_extract(before_json, '$.sourceSha256') = ?)
       ORDER BY dv.id`,
    )
    .all(sha256, sha256) as VersionUseRow[];
  uses.push(...replaced.map((r) => versionUse(r, '의 바꾸기 전 원본')));
  const richDocs = db
    .prepare('SELECT id, title, deleted_at AS deletedAt FROM rich_doc WHERE instr(content_json, ?) > 0 ORDER BY id')
    .all(sha256) as { id: number; title: string; deletedAt: string | null }[];
  for (const r of richDocs) {
    const label = `자유형식 문서 '${r.title}'의 그림`;
    uses.push(r.deletedAt ? { label: `${label}(지운 문서)` } : { label, richDocId: r.id });
  }
  return uses;
}
