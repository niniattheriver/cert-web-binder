/**
 * 앵커/매핑 서비스 (설계서 §3.2 무대화상자 매핑 루프, §2 무결성)
 * - 하이라이트 생성 = 한 트랜잭션: passage + 현재판본 passage_anchor(status='resolved',
 *   method='manual') + question_passage(문항별 sort=기존 max+1) + FTS(kind='passage') + change_log.
 * - 겹침 판정: 같은 document_version 내 앵커의 [start,end)와 교집합/min(길이) ≥ 0.6
 *   → force 없으면 아무것도 만들지 않고 기존 하이라이트 정보를 돌려준다("이 문항 추가" 제안용).
 * - 마지막 문항 연결 해제는 확인(confirm) 후 passage soft-delete — 앵커·change_log는 잔존.
 * - FTS(kind='passage')는 트리거가 없으므로 이 서비스가 유일한 기록 경로다.
 */
import type Database from 'better-sqlite3';
import { logChange } from '../db/change-log.js';
import { FORMULA_NO_RESULT, touchesNoResult } from '../office/no-result.js';
import { buildPageOffsets, fullTextOf, rangeToPageRanges } from '../pdf/offsets.js';

export const OVERLAP_THRESHOLD = 0.6;
export const SHORT_QUOTE_WORDS = 3;
/** 계약 고정 문자열 — "quote 3단어 미만이면 응답에 nudge:'짧은 선택' 포함" */
export const SHORT_QUOTE_NUDGE = '짧은 선택';
export const STALE_LINK_MESSAGE =
  '새 버전이 올라와 근거를 연결하지 않았습니다. 현재 버전을 열거나 문항의 [근거 추천]에서 다시 찾아 주세요.';

export type Rect = [number, number, number, number];
export interface RectGroup {
  page: number;
  rects: Rect[];
}

export interface CreateAnchorInput {
  documentVersionId: number;
  questionIds: number[];
  quoteExact: string;
  quotePrefix?: string | null;
  quoteSuffix?: string | null;
  startOffset: number;
  endOffset: number;
  pageStart: number;
  pageEnd: number;
  /** PDF 판본에만 필수. Word, Excel 같은 판본은 좌표가 없다(화면이 오프셋으로 위치를 찾는다) */
  rects?: RectGroup[] | null;
  label?: string | null;
  color?: string;
  geometryPrimary?: boolean | number;
  force?: boolean;
}

export interface OverlapInfo {
  passageId: number;
  anchorId: number;
  quote: string;
  questions: { id: number; questionNo: string }[];
}

export type CreateAnchorResult =
  | { kind: 'version_not_found' }
  | { kind: 'questions_not_found'; missing: number[] }
  | { kind: 'overlap'; overlap: OverlapInfo }
  | { kind: 'invalid'; message: string }
  | { kind: 'created'; passageId: number; anchorId: number; nudge?: string };

/** 공백(개행 포함), 제로폭 문자를 뺀 그림자 문자열 (web/src/pdf/pageText.ts 의 buildShadow 와 같은 규칙) */
function shadowOf(s: string): string {
  return s.normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF]/g, '');
}

/** 앵커의 위치 부분 (새로 만들기, 새 위치 지정이 같은 검사를 쓴다) */
export type AnchorPositionInput = Pick<
  CreateAnchorInput,
  'documentVersionId' | 'quoteExact' | 'startOffset' | 'endOffset' | 'pageStart' | 'pageEnd' | 'rects' | 'geometryPrimary'
>;

/**
 * 앵커 검증: 오프셋 구간의 정본 글자가 인용과 같고(공백 무시), 쪽 범위가 맞는지. PDF 도 같은 정본(page_text)으로
 * 검사한다(ANC-06: 예전에는 PDF 는 좌표가 있는지만 봐서 문서에 없는 쪽, 범위, 인용도 확인된 근거로 저장됐다).
 * 화면은 정본 글자에서 인용을 잘라 보내므로 정상이면 언제나 맞는다. 틀리면 화면 결함이니 만들지 않는다
 * (조용한 오앵커 금지, 설계서 §3.4). 계산 결과 없는 수식 칸의 표시 글자는 근거로 받지 않는다(R2-11).
 */
function verifyTextAnchor(
  db: Database.Database,
  fileKind: string,
  input: AnchorPositionInput,
): string | null {
  const rows = db
    .prepare(
      `SELECT page_no AS pageNo, text FROM page_text WHERE document_version_id = ? ORDER BY page_no`,
    )
    .all(input.documentVersionId) as { pageNo: number; text: string }[];
  if (rows.length === 0) return '이 버전에는 글자가 없어 근거를 연결할 수 없습니다.';
  // 공백, 개행뿐인 인용은 그림자가 빈 문자열이라 아래 비교를 그대로 통과한다: 글자 없는 근거를 만들지 않는다
  if (shadowOf(input.quoteExact) === '') {
    return '선택한 부분에 글자가 없습니다. 글자를 포함해 다시 선택해 주세요.';
  }
  const entries = buildPageOffsets(rows);
  const full = fullTextOf(entries);
  if (input.startOffset < 0 || input.endOffset > full.length || input.endOffset <= input.startOffset) {
    return '선택 위치가 문서 범위를 벗어났습니다. 다시 선택해 주세요.';
  }
  if (shadowOf(full.slice(input.startOffset, input.endOffset)) !== shadowOf(input.quoteExact)) {
    return '선택한 문구가 문서 글자와 일치하지 않습니다. 다시 선택해 주세요.';
  }
  if (fileKind === 'xlsx' && touchesNoResult(full, input.startOffset, input.endOffset)) {
    return (
      `선택한 부분에 계산 결과가 저장되지 않은 수식 칸이 있습니다. '${FORMULA_NO_RESULT}'은 문서의 글자가 아니라 근거로 연결할 수 없습니다. ` +
      'Excel에서 다시 계산해 저장한 파일을 새 버전으로 올리거나, 그 칸을 빼고 선택해 주세요.'
    );
  }
  const ranges = rangeToPageRanges(entries, input.startOffset, input.endOffset);
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  if (!first || !last || first.pageNo !== input.pageStart || last.pageNo !== input.pageEnd) {
    return '선택한 쪽 범위가 문서와 맞지 않습니다. 다시 선택해 주세요.';
  }
  return null;
}

/**
 * PDF 좌표 검증: 쪽은 1..쪽 수이면서 인용 글자가 있는 쪽(pageStart..pageEnd), 좌표는 0..1 안의 [x0, y0, x1, y1] 이고
 * x0 <= x1, y0 <= y1. 화면은 pdf.js 선택 영역을 쪽 크기로 나눠 0..1 로, 글자가 있는 쪽의 것만 보내므로 정상이면 언제나 맞는다
 */
function verifyPdfRects(
  rects: RectGroup[],
  pageCount: number | null,
  text: Pick<AnchorPositionInput, 'pageStart' | 'pageEnd'>,
): string | null {
  for (const g of rects) {
    if (!Number.isInteger(g.page) || g.page < 1 || (pageCount != null && g.page > pageCount)) {
      return '선택 영역이 문서의 쪽 범위를 벗어났습니다. 다시 선택해 주세요.';
    }
    if (g.page < text.pageStart || g.page > text.pageEnd) {
      return '선택 영역의 쪽이 선택한 글자의 쪽과 맞지 않습니다. 다시 선택해 주세요.';
    }
    for (const r of g.rects) {
      const [x0, y0, x1, y1] = r;
      const inUnit = [x0, y0, x1, y1].every((v) => Number.isFinite(v) && v >= 0 && v <= 1);
      if (!inUnit || x0 > x1 || y0 > y1) return '선택 영역의 좌표가 올바르지 않습니다. 다시 선택해 주세요.';
    }
  }
  return null;
}

/** 판본 형식별 위치 검사 (새로 만들기, 새 위치 지정 공용). 문제가 없으면 null */
function verifyAnchorPosition(
  db: Database.Database,
  version: { file_kind: string; page_count: number | null },
  input: AnchorPositionInput,
): string | null {
  const isPdf = version.file_kind === 'pdf';
  const hasRects = Array.isArray(input.rects) && input.rects.length > 0;
  if (isPdf) {
    if (!hasRects) return 'PDF 버전에는 선택한 위치 정보가 필요합니다. 다시 선택해 주세요.';
    if (version.page_count != null && input.pageEnd > version.page_count) {
      return '선택 위치가 문서의 쪽 범위를 벗어났습니다. 다시 선택해 주세요.';
    }
    const rectProblem = verifyPdfRects(input.rects!, version.page_count, input);
    if (rectProblem) return rectProblem;
  } else if (hasRects || input.geometryPrimary) {
    return '이 형식(Word, Excel 등)의 버전에는 좌표나 영역으로 위치를 지정할 수 없습니다.';
  }
  return verifyTextAnchor(db, version.file_kind, input);
}

/** 공백 기준 단어 수 (한국어 어절) — 초단문 선택 넛지 판정용 */
export function countWords(s: string): number {
  return s.trim().split(/\s+/).filter((w) => w.length > 0).length;
}

interface OverlapRow {
  anchor_id: number;
  passage_id: number;
  quote_exact: string;
  start_offset: number;
  end_offset: number;
}

/** passage에 연결된 문항 목록 (soft-delete 문항 제외, 칩 순서) */
export function passageQuestions(
  db: Database.Database,
  passageId: number,
): { id: number; questionNo: string }[] {
  return db
    .prepare(
      `SELECT q.id, q.question_no AS questionNo
       FROM question_passage qp
       JOIN question q ON q.id = qp.question_id AND q.deleted_at IS NULL
       WHERE qp.passage_id = ? AND qp.deleted_at IS NULL
       ORDER BY qp.sort, q.question_no`,
    )
    .all(passageId) as { id: number; questionNo: string }[];
}

/**
 * 같은 판본 내 기존 앵커와의 겹침 검사.
 * 겹침율 = 교집합 길이 / min(두 구간 길이) ≥ OVERLAP_THRESHOLD 인 것 중 최대 겹침율 1건.
 * soft-delete·obsolete passage의 앵커는 제외.
 */
export function findOverlappingAnchor(
  db: Database.Database,
  documentVersionId: number,
  startOffset: number,
  endOffset: number,
): OverlapInfo | null {
  const rows = db
    .prepare(
      `SELECT pa.id AS anchor_id, pa.passage_id, pa.quote_exact, pa.start_offset, pa.end_offset
       FROM passage_anchor pa
       JOIN visible_passage p ON p.id = pa.passage_id AND p.obsolete = 0
       WHERE pa.document_version_id = ?
         AND pa.start_offset IS NOT NULL AND pa.end_offset IS NOT NULL
         AND pa.end_offset > ? AND pa.start_offset < ?`,
    )
    .all(documentVersionId, startOffset, endOffset) as OverlapRow[];

  const newLen = endOffset - startOffset;
  let best: OverlapRow | null = null;
  let bestRatio = 0;
  for (const r of rows) {
    const existingLen = r.end_offset - r.start_offset;
    const denom = Math.min(newLen, existingLen);
    if (denom <= 0) continue;
    const inter = Math.min(endOffset, r.end_offset) - Math.max(startOffset, r.start_offset);
    const ratio = inter / denom;
    if (ratio >= OVERLAP_THRESHOLD && ratio > bestRatio) {
      best = r;
      bestRatio = ratio;
    }
  }
  if (!best) return null;
  return {
    passageId: best.passage_id,
    anchorId: best.anchor_id,
    quote: best.quote_exact,
    questions: passageQuestions(db, best.passage_id),
  };
}

/**
 * 문항별 다음 근거 칩 sort = (question_passage ∪ question_richdoc) 통합 max + 1.
 * (근거 칩 순서는 두 조인의 sort를 통합 정렬해 계산하므로 max도 통합으로 잡아야 끝에 붙는다.)
 */
export function nextEvidenceSort(db: Database.Database, questionId: number): number {
  const row = db
    .prepare(
      `SELECT MAX(s) AS m FROM (
         SELECT MAX(sort) AS s FROM question_passage WHERE question_id = ? AND deleted_at IS NULL
         UNION ALL
         SELECT MAX(sort) AS s FROM question_richdoc WHERE question_id = ? AND deleted_at IS NULL
       )`,
    )
    .get(questionId, questionId) as { m: number | null };
  return (row.m ?? 0) + 1;
}

/** FTS(kind='passage') 갱신 — 기록 경로가 통제된 서비스 코드 (001_init.sql 주석 참조) */
export function upsertPassageFts(db: Database.Database, passageId: number, quote: string): void {
  db.prepare(`DELETE FROM fts WHERE kind = 'passage' AND ref_id = ?`).run(passageId);
  db.prepare(`INSERT INTO fts (kind, ref_id, content) VALUES ('passage', ?, ?)`).run(
    passageId,
    quote,
  );
}

export function removePassageFts(db: Database.Database, passageId: number): void {
  db.prepare(`DELETE FROM fts WHERE kind = 'passage' AND ref_id = ?`).run(passageId);
}

/** 하이라이트 생성 트랜잭션 (§3.2) */
export function createAnchorMapping(
  db: Database.Database,
  input: CreateAnchorInput,
  userId: number | null,
): CreateAnchorResult {
  const run = db.transaction((): CreateAnchorResult => {
    const version = db
      .prepare(
        `SELECT dv.id, dv.document_id, dv.file_kind, dv.is_current, dv.page_count
         FROM document_version dv
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         WHERE dv.id = ?`,
      )
      .get(input.documentVersionId) as
      | { id: number; document_id: number; file_kind: string; is_current: number; page_count: number | null }
      | undefined;
    if (!version) return { kind: 'version_not_found' };
    // 근거는 현재 판본에만 연결한다. 과거 판본에 만든 앵커는 현재 판본에 앵커가 없는 passage 가 되어
    // (§2 첫 불변식 위반, 무결성 점검 5) 근거 카드의 인용이 비고 다음 개정의 재앵커링에서도 빠진다.
    // 화면은 과거 판본의 매핑을 막지만, 뷰어를 연 사이 새 판본이 올라오면 옛 판본 ID 로 요청이 온다
    if (version.is_current !== 1) {
      return { kind: 'invalid', message: STALE_LINK_MESSAGE };
    }

    // 그림 판본은 글자가 없다(OCR 없음): 그림 전체 연결(createWholeImageMapping)로만 잇는다
    if (version.file_kind === 'image') {
      return {
        kind: 'invalid',
        message: '그림 버전에는 글자가 없어 문장을 고를 수 없습니다. [이 그림 연결]로 그림 전체를 근거로 연결하세요.',
      };
    }

    // 형식별 계약: PDF 는 좌표(rects) 필수, 그 외 형식은 좌표, 박스 앵커 없이 오프셋만 (설계서 §3.5).
    // 인용, 오프셋, 쪽 범위는 모든 형식에서 정본 글자와 대조한다(ANC-06)
    const isPdf = version.file_kind === 'pdf';
    const problem = verifyAnchorPosition(db, version, input);
    if (problem) return { kind: 'invalid', message: problem };

    const questionIds = [...new Set(input.questionIds)];
    const missing = questionIds.filter(
      (qid) =>
        !db.prepare('SELECT id FROM question WHERE id = ? AND deleted_at IS NULL').get(qid),
    );
    if (missing.length > 0) return { kind: 'questions_not_found', missing };

    if (!input.force) {
      const overlap = findOverlappingAnchor(
        db,
        input.documentVersionId,
        input.startOffset,
        input.endOffset,
      );
      if (overlap) return { kind: 'overlap', overlap };
    }

    const now = new Date().toISOString();
    const color = input.color ?? 'yellow';
    const label = input.label ?? null;
    const geometryPrimary = isPdf && input.geometryPrimary ? 1 : 0;

    const passageInfo = db
      .prepare('INSERT INTO passage (document_id, label, color) VALUES (?, ?, ?)')
      .run(version.document_id, label, color);
    const passageId = Number(passageInfo.lastInsertRowid);

    const anchorInfo = db
      .prepare(
        `INSERT INTO passage_anchor
           (passage_id, document_version_id, quote_exact, quote_prefix, quote_suffix,
            start_offset, end_offset, page_start, page_end, rects_json, geometry_primary,
            status, method, confidence, resolved_by, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolved', 'manual', NULL, ?, ?)`,
      )
      .run(
        passageId,
        input.documentVersionId,
        input.quoteExact,
        input.quotePrefix ?? null,
        input.quoteSuffix ?? null,
        input.startOffset,
        input.endOffset,
        input.pageStart,
        input.pageEnd,
        isPdf ? JSON.stringify(input.rects) : null, // 좌표 캐시는 PDF 만 (NULL 이면 화면이 오프셋으로 그린다)
        geometryPrimary,
        userId,
        now,
      );
    const anchorId = Number(anchorInfo.lastInsertRowid);

    for (const qid of questionIds) {
      const sort = nextEvidenceSort(db, qid);
      db.prepare(
        `INSERT INTO question_passage (question_id, passage_id, sort, created_by, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(qid, passageId, sort, userId, now);
      logChange(db, {
        actorId: userId,
        actorKind: userId == null ? 'system' : 'user',
        entity: 'question',
        entityId: qid,
        action: 'link',
        after: { passageId, anchorId, sort },
      });
    }

    upsertPassageFts(db, passageId, input.quoteExact);

    logChange(db, {
      actorId: userId,
      actorKind: userId == null ? 'system' : 'user',
      entity: 'passage',
      entityId: passageId,
      action: 'create',
      after: { documentId: version.document_id, label, color, questionIds },
    });
    logChange(db, {
      actorId: userId,
      actorKind: userId == null ? 'system' : 'user',
      entity: 'passage_anchor',
      entityId: anchorId,
      action: 'create',
      after: {
        passageId,
        documentVersionId: input.documentVersionId,
        quoteExact: input.quoteExact,
        startOffset: input.startOffset,
        endOffset: input.endOffset,
        pageStart: input.pageStart,
        pageEnd: input.pageEnd,
        geometryPrimary,
        status: 'resolved',
        method: 'manual',
      },
    });

    const result: CreateAnchorResult = { kind: 'created', passageId, anchorId };
    if (countWords(input.quoteExact) < SHORT_QUOTE_WORDS) result.nudge = SHORT_QUOTE_NUDGE;
    return result;
  });
  return run();
}

export type LinkResult =
  | { kind: 'passage_not_found' }
  | { kind: 'question_not_found' }
  | { kind: 'version_not_current' }
  | { kind: 'anchor_needs_review' }
  | { kind: 'duplicate' }
  | { kind: 'linked'; sort: number };

/** 연결을 바꾸는 요청이 함께 보내는 값: 화면이 보고 있던 버전 (필수, ANC-03) */
export interface LinkChangeOptions {
  versionId: number;
}

/**
 * 화면이 본 버전이 발췌가 속한 문서의 현재 버전인가. 이전 버전 화면(보기만 가능)에서 온 연결 변경은 받지 않는다
 * (ANC-03: 발췌의 문항 연결은 모든 버전이 함께 쓰므로 이전 버전에서 바꾸면 현재 근거가 바뀐다)
 */
function viewedVersionIsCurrent(db: Database.Database, documentId: number, versionId: number): boolean {
  return !!db
    .prepare('SELECT 1 FROM document_version WHERE id = ? AND document_id = ? AND is_current = 1')
    .get(versionId, documentId);
}

/** 기존 passage에 문항 추가 (중복은 무동작) — §3.2 "기존 하이라이트에 이 문항 추가" */
export function linkQuestionToPassage(
  db: Database.Database,
  passageId: number,
  questionId: number,
  userId: number,
  opts: LinkChangeOptions,
): LinkResult {
  const run = db.transaction((): LinkResult => {
    const passage = db
      .prepare('SELECT id, document_id FROM visible_passage WHERE id = ?')
      .get(passageId) as { id: number; document_id: number } | undefined;
    if (!passage) return { kind: 'passage_not_found' };
    const question = db
      .prepare('SELECT id FROM question WHERE id = ? AND deleted_at IS NULL')
      .get(questionId);
    if (!question) return { kind: 'question_not_found' };
    if (!viewedVersionIsCurrent(db, passage.document_id, opts.versionId)) {
      return { kind: 'version_not_current' };
    }
    const existing = db
      .prepare('SELECT sort FROM question_passage WHERE question_id = ? AND passage_id = ?')
      .get(questionId, passageId);
    if (existing) return { kind: 'duplicate' };
    // 현재 버전에서 위치를 다시 확인해야 하는 근거(확인 필요, 위치 못 찾음, 현재 버전에 앵커 없음)에는 새 문항을
    // 잇지 않는다: 이으면 그 문항의 근거가 처음부터 옛 버전 문구의 확인 필요 근거가 된다(ANC-03)
    const currentAnchor = db
      .prepare(
        `SELECT pa.status FROM passage_anchor pa
         JOIN document_version dv ON dv.id = pa.document_version_id AND dv.is_current = 1
         WHERE pa.passage_id = ? AND dv.document_id = ?
         ORDER BY pa.id DESC LIMIT 1`,
      )
      .get(passageId, passage.document_id) as { status: string } | undefined;
    if (!currentAnchor || currentAnchor.status === 'needs_review' || currentAnchor.status === 'unresolved') {
      return { kind: 'anchor_needs_review' };
    }

    const sort = nextEvidenceSort(db, questionId);
    db.prepare(
      `INSERT INTO question_passage (question_id, passage_id, sort, created_by, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(questionId, passageId, sort, userId, new Date().toISOString());
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: questionId,
      action: 'link',
      after: { passageId, sort },
    });
    return { kind: 'linked', sort };
  });
  return run();
}

export type UnlinkResult =
  | { kind: 'passage_not_found' }
  | { kind: 'link_not_found' }
  | { kind: 'version_not_current' }
  | { kind: 'last_link' } // 마지막 연결 — confirm 없이는 아무것도 하지 않음 (409)
  | { kind: 'unlinked'; passageDeleted: boolean };

/**
 * 문항 연결 해제 — 마지막 링크면 확인(confirm) 요구, 확인 시 passage soft-delete.
 * 앵커 행과 change_log 이력은 그대로 잔존한다(하드삭제 금지).
 */
export function unlinkQuestionFromPassage(
  db: Database.Database,
  passageId: number,
  questionId: number,
  userId: number,
  confirm: boolean,
  opts: LinkChangeOptions,
): UnlinkResult {
  const run = db.transaction((): UnlinkResult => {
    const passage = db
      .prepare('SELECT id, label, color, document_id FROM visible_passage WHERE id = ?')
      .get(passageId) as
      | { id: number; label: string | null; color: string; document_id: number }
      | undefined;
    if (!passage) return { kind: 'passage_not_found' };
    if (!viewedVersionIsCurrent(db, passage.document_id, opts.versionId)) {
      return { kind: 'version_not_current' };
    }

    const link = db
      .prepare('SELECT sort, note FROM question_passage WHERE question_id = ? AND passage_id = ? AND deleted_at IS NULL')
      .get(questionId, passageId) as { sort: number; note: string | null } | undefined;
    if (!link) return { kind: 'link_not_found' };

    const links = db
      .prepare('SELECT COUNT(*) AS total, COUNT(deleted_at) AS hidden FROM question_passage WHERE passage_id = ?')
      .get(passageId) as { total: number; hidden: number };
    const isLast = links.total - links.hidden <= 1;
    if (isLast && !confirm) return { kind: 'last_link' };

    db.prepare('DELETE FROM question_passage WHERE question_id = ? AND passage_id = ?').run(
      questionId,
      passageId,
    );
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: questionId,
      action: 'unlink',
      before: { passageId, sort: link.sort, note: link.note },
    });

    // 지운 문항의 연결이 남아 있으면 화면에서만 사라진다. 복원에 필요한 발췌와 판본별 위치는 지우지 않는다.
    if (isLast && !links.hidden) {
      db.prepare(
        `UPDATE passage SET deleted_at = ?, row_version = row_version + 1 WHERE id = ?`,
      ).run(new Date().toISOString(), passageId);
      removePassageFts(db, passageId);
      logChange(db, {
        actorId: userId,
        entity: 'passage',
        entityId: passageId,
        action: 'delete',
        before: { documentId: passage.document_id, label: passage.label, color: passage.color },
        after: { softDeleted: true, reason: 'last_link_unlinked' },
      });
    }
    return { kind: 'unlinked', passageDeleted: isLast };
  });
  return run();
}

// ─────────────────────────────── 확인 필요 근거의 새 위치 지정 ───────────────────────────────

/** 새 위치: 앵커의 위치 부분. documentVersionId 는 화면에서 위치를 고른 판본이고, 앵커의 판본과 같아야 한다 */
export type RelocateAnchorInput = AnchorPositionInput & {
  quotePrefix?: string | null;
  quoteSuffix?: string | null;
};

export type RelocateAnchorResult =
  | { kind: 'not_found' }
  | { kind: 'version_mismatch' }
  | { kind: 'not_current' }
  | { kind: 'not_pending' }
  | { kind: 'invalid'; message: string }
  | { kind: 'relocated'; passageId: number; anchorId: number; questions: { id: number; questionNo: string }[] };

/**
 * 확인 필요(needs_review, unresolved) 근거의 새 위치 지정 (ANC-02).
 * 근거자료 개정으로 자동으로 옮기지 못한 근거를, 사람이 현재 버전에서 고른 위치로 확정한다. 새 발췌를 만들지 않고
 * 같은 발췌(passageId)의 현재 버전 앵커 행만 바꾸므로 그 근거를 쓰는 모든 문항(이월된 연도 포함)의 연결이 그대로
 * 이어지고, 확인 필요 목록과 발췌 검색 색인(FTS)의 옛 인용도 한 트랜잭션에서 바뀐다.
 * 옛 위치와 상태는 change_log 의 before 와 이전 버전의 앵커 행에 그대로 남는다.
 */
export function relocateAnchor(
  db: Database.Database,
  anchorId: number,
  input: RelocateAnchorInput,
  userId: number,
): RelocateAnchorResult {
  const run = db.transaction((): RelocateAnchorResult => {
    const row = db
      .prepare(
        `SELECT pa.id, pa.passage_id, pa.status, pa.quote_exact, pa.start_offset, pa.end_offset,
                pa.page_start, pa.page_end, pa.document_version_id,
                dv.file_kind, dv.is_current, dv.page_count
         FROM passage_anchor pa
         JOIN visible_passage p ON p.id = pa.passage_id
         JOIN document_version dv ON dv.id = pa.document_version_id
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         WHERE pa.id = ?`,
      )
      .get(anchorId) as
      | {
          id: number;
          passage_id: number;
          status: string;
          quote_exact: string;
          start_offset: number | null;
          end_offset: number | null;
          page_start: number | null;
          page_end: number | null;
          document_version_id: number;
          file_kind: string;
          is_current: number;
          page_count: number | null;
        }
      | undefined;
    if (!row) return { kind: 'not_found' };
    // 다른 문서에서 고른 위치라도 글자와 오프셋이 우연히 맞을 수 있다(같은 양식의 표). 고른 판본을 먼저 대조한다
    if (input.documentVersionId !== row.document_version_id) return { kind: 'version_mismatch' };
    if (row.is_current !== 1) return { kind: 'not_current' };
    if (row.status !== 'needs_review' && row.status !== 'unresolved') return { kind: 'not_pending' };
    if (row.file_kind === 'image') {
      return { kind: 'invalid', message: '그림 버전의 근거는 [이 그림으로 확인]으로 확정합니다.' };
    }
    const problem = verifyAnchorPosition(db, row, input);
    if (problem) return { kind: 'invalid', message: problem };

    const isPdf = row.file_kind === 'pdf';
    const now = new Date().toISOString();
    const updated = db
      .prepare(
        `UPDATE passage_anchor
         SET quote_exact = ?, quote_prefix = ?, quote_suffix = ?, start_offset = ?, end_offset = ?,
             page_start = ?, page_end = ?, rects_json = ?, geometry_primary = 0,
             status = 'resolved', method = 'manual', confidence = NULL, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND status = ?`,
      )
      .run(
        input.quoteExact,
        input.quotePrefix ?? null,
        input.quoteSuffix ?? null,
        input.startOffset,
        input.endOffset,
        input.pageStart,
        input.pageEnd,
        isPdf ? JSON.stringify(input.rects) : null,
        userId,
        now,
        row.id,
        row.status,
      );
    if (updated.changes !== 1) return { kind: 'not_pending' };
    upsertPassageFts(db, row.passage_id, input.quoteExact);
    logChange(db, {
      actorId: userId,
      entity: 'passage_anchor',
      entityId: row.id,
      action: 'relocate',
      before: {
        status: row.status,
        quoteExact: row.quote_exact,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        pageStart: row.page_start,
        pageEnd: row.page_end,
      },
      after: {
        status: 'resolved',
        method: 'manual',
        documentVersionId: row.document_version_id,
        quoteExact: input.quoteExact,
        startOffset: input.startOffset,
        endOffset: input.endOffset,
        pageStart: input.pageStart,
        pageEnd: input.pageEnd,
      },
    });
    return {
      kind: 'relocated',
      passageId: row.passage_id,
      anchorId: row.id,
      questions: passageQuestions(db, row.passage_id),
    };
  });
  return run();
}

// ─────────────────────────────── 그림 판본: 그림 전체 근거 ───────────────────────────────

/** 그림 전체 근거의 좌표 캐시: 1쪽 전체 (정규화 0..1) */
const WHOLE_IMAGE_RECTS = JSON.stringify([{ page: 1, rects: [[0, 0, 1, 1]] }]);

export interface WholeImageInput {
  documentVersionId: number;
  questionIds: number[];
  color?: string;
}

export type WholeImageResult =
  | { kind: 'version_not_found' }
  | { kind: 'questions_not_found'; missing: number[] }
  | { kind: 'invalid'; message: string }
  | { kind: 'created'; passageId: number; anchorId: number }
  /** 그 그림에 이미 있던 근거에 문항을 더했다. added 는 새로 이은 문항(이미 이어진 문항은 빠진다) */
  | { kind: 'linked'; passageId: number; anchorId: number; added: number[] };

/** 그림 판본 행 (삭제된 문서 제외) */
function imageVersionRow(
  db: Database.Database,
  versionId: number,
): { id: number; document_id: number; file_kind: string; is_current: number } | undefined {
  return db
    .prepare(
      `SELECT dv.id, dv.document_id, dv.file_kind, dv.is_current
       FROM document_version dv
       JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
       WHERE dv.id = ?`,
    )
    .get(versionId) as { id: number; document_id: number; file_kind: string; is_current: number } | undefined;
}

/**
 * 그림 판본 근거 연결: 그림 전체를 문항의 근거로 잇는다. 그림 판본에는 글자가 없어(OCR 없음) 글자를 고르는
 * createAnchorMapping 대신 이 길을 쓴다.
 * - 그 판본에 이미 확인된(resolved*) 근거가 있으면 새 발췌를 만들지 않고 그 발췌에 문항을 더한다(그림 하나에 근거 하나).
 * - 없으면 발췌 + 앵커 + 문항 연결을 한 트랜잭션으로 만든다. 앵커는 인용 '', 오프셋 0, 1쪽, 좌표 1쪽 전체이고
 *   박스 앵커(geometry_primary = 1)라서 다음 개정 때 자동으로 옮기지 않고 확인 필요로 넘긴다(reanchor.ts).
 * - 발췌 전문 검색(FTS kind='passage')에는 넣지 않는다: 찾을 글자가 없다.
 */
export function createWholeImageMapping(
  db: Database.Database,
  input: WholeImageInput,
  userId: number,
): WholeImageResult {
  const run = db.transaction((): WholeImageResult => {
    const version = imageVersionRow(db, input.documentVersionId);
    if (!version) return { kind: 'version_not_found' };
    if (version.file_kind !== 'image') {
      return { kind: 'invalid', message: '그림 버전에서만 그림 전체를 근거로 연결할 수 있습니다.' };
    }
    if (version.is_current !== 1) {
      return {
        kind: 'invalid',
        message: '이 버전은 현재 버전이 아니어서 근거를 연결할 수 없습니다. 문서를 다시 열어 현재 버전에서 연결해 주세요.',
      };
    }
    const questionIds = [...new Set(input.questionIds)];
    const missing = questionIds.filter(
      (qid) => !db.prepare('SELECT id FROM question WHERE id = ? AND deleted_at IS NULL').get(qid),
    );
    if (missing.length > 0) return { kind: 'questions_not_found', missing };

    const now = new Date().toISOString();
    const linkQuestions = (passageId: number, anchorId: number): number[] => {
      const added: number[] = [];
      for (const qid of questionIds) {
        if (db.prepare('SELECT 1 FROM question_passage WHERE question_id = ? AND passage_id = ?').get(qid, passageId)) {
          continue;
        }
        const sort = nextEvidenceSort(db, qid);
        db.prepare(
          `INSERT INTO question_passage (question_id, passage_id, sort, created_by, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(qid, passageId, sort, userId, now);
        logChange(db, {
          actorId: userId,
          entity: 'question',
          entityId: qid,
          action: 'link',
          after: { passageId, anchorId, sort, wholeImage: true },
        });
        added.push(qid);
      }
      return added;
    };

    const existing = db
      .prepare(
        `SELECT pa.id AS anchor_id, pa.passage_id
         FROM passage_anchor pa
         JOIN passage p ON p.id = pa.passage_id AND p.deleted_at IS NULL AND p.obsolete = 0
         WHERE pa.document_version_id = ? AND pa.status IN ('resolved','resolved_auto','resolved_fuzzy')
         ORDER BY pa.id LIMIT 1`,
      )
      .get(version.id) as { anchor_id: number; passage_id: number } | undefined;
    if (existing) {
      const added = linkQuestions(existing.passage_id, existing.anchor_id);
      return { kind: 'linked', passageId: existing.passage_id, anchorId: existing.anchor_id, added };
    }

    const color = input.color ?? 'yellow';
    const passageId = Number(
      db.prepare('INSERT INTO passage (document_id, label, color) VALUES (?, NULL, ?)').run(version.document_id, color)
        .lastInsertRowid,
    );
    const anchorId = Number(
      db
        .prepare(
          `INSERT INTO passage_anchor
             (passage_id, document_version_id, quote_exact, quote_prefix, quote_suffix,
              start_offset, end_offset, page_start, page_end, rects_json, geometry_primary,
              status, method, confidence, resolved_by, resolved_at)
           VALUES (?, ?, '', NULL, NULL, 0, 0, 1, 1, ?, 1, 'resolved', 'manual', NULL, ?, ?)`,
        )
        .run(passageId, version.id, WHOLE_IMAGE_RECTS, userId, now).lastInsertRowid,
    );
    linkQuestions(passageId, anchorId);
    logChange(db, {
      actorId: userId,
      entity: 'passage',
      entityId: passageId,
      action: 'create',
      after: { documentId: version.document_id, label: null, color, questionIds, wholeImage: true },
    });
    logChange(db, {
      actorId: userId,
      entity: 'passage_anchor',
      entityId: anchorId,
      action: 'create',
      after: {
        passageId,
        documentVersionId: version.id,
        wholeImage: true,
        pageStart: 1,
        pageEnd: 1,
        geometryPrimary: 1,
        status: 'resolved',
        method: 'manual',
      },
    });
    return { kind: 'created', passageId, anchorId };
  });
  return run();
}

export type ConfirmImageResult =
  | { kind: 'not_found' }
  | { kind: 'invalid'; message: string }
  | { kind: 'confirmed'; passageId: number; anchorId: number };

/**
 * 그림 판본에서 확인 필요(needs_review, unresolved)로 넘어온 근거를 '그림 전체'로 확정한다.
 * 그림이 새 버전으로 바뀌면 근거가 그대로 맞는지 사람이 봐야 하므로 자동으로 옮기지 않았다(박스 앵커). 화면에서
 * 새 그림을 보고 [이 그림으로 확인]을 누르면 이 함수가 그 판본의 앵커 행을 그림 전체 근거로 바꾼다.
 * 옛 인용과 상태는 change_log 의 before 와 옛 판본의 앵커 행에 그대로 남는다(아무것도 버리지 않는다).
 */
export function confirmImageAnchor(db: Database.Database, anchorId: number, userId: number): ConfirmImageResult {
  const run = db.transaction((): ConfirmImageResult => {
    const row = db
      .prepare(
        `SELECT pa.id, pa.passage_id, pa.status, pa.quote_exact, pa.document_version_id,
                dv.file_kind, dv.is_current
         FROM passage_anchor pa
         JOIN visible_passage p ON p.id = pa.passage_id
         JOIN document_version dv ON dv.id = pa.document_version_id
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         WHERE pa.id = ?`,
      )
      .get(anchorId) as
      | {
          id: number;
          passage_id: number;
          status: string;
          quote_exact: string;
          document_version_id: number;
          file_kind: string;
          is_current: number;
        }
      | undefined;
    if (!row) return { kind: 'not_found' };
    if (row.file_kind !== 'image') {
      return { kind: 'invalid', message: '그림 버전의 근거만 그림 전체로 확인할 수 있습니다.' };
    }
    if (row.is_current !== 1) {
      return { kind: 'invalid', message: '현재 버전의 근거만 확인할 수 있습니다. 문서를 다시 열어 주세요.' };
    }
    if (row.status !== 'needs_review' && row.status !== 'unresolved') {
      return { kind: 'invalid', message: '이미 확인된 근거입니다.' };
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE passage_anchor
       SET quote_exact = '', quote_prefix = NULL, quote_suffix = NULL, start_offset = 0, end_offset = 0,
           page_start = 1, page_end = 1, rects_json = ?, geometry_primary = 1,
           status = 'resolved', method = 'manual', confidence = NULL, resolved_by = ?, resolved_at = ?
       WHERE id = ?`,
    ).run(WHOLE_IMAGE_RECTS, userId, now, row.id);
    // 옛 판본 글자로 만든 발췌 검색 항목은 지운다: 지금 근거는 글자가 없는 그림이다
    removePassageFts(db, row.passage_id);
    logChange(db, {
      actorId: userId,
      entity: 'passage_anchor',
      entityId: row.id,
      action: 'confirm',
      before: { status: row.status, quoteExact: row.quote_exact },
      after: { status: 'resolved', method: 'manual', wholeImage: true, documentVersionId: row.document_version_id },
    });
    return { kind: 'confirmed', passageId: row.passage_id, anchorId: row.id };
  });
  return run();
}
