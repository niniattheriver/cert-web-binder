/**
 * 지침서 업로드 파이프라인 + 재앵커링 v1 적용 — 설계서 §3.1, §3.4(v1 최소), API 계약 POST /api/docs
 *
 * 순서: 검증(암호화/손상은 extract.ts 예외) → 추출(기존 extract.ts) → NFC(추출기 내장) →
 *       page_text(+start_offset 누적) → 저밀도 페이지 text_warning → FTS(kind='page_text').
 * 파일은 내용주소 저장(data/files/sha256/..). 동일 (documentId, sha256, 연도) 재업로드는
 * 무동작(중복 안내) — 같은 파일이라도 다른 연도로 올리면 그 연도 판본을 새로 만든다
 * (연도 탭에 문서가 보여야 하므로. 내용이 같으니 재앵커링은 전건 정확 일치 → resolved_auto).
 * documentId 지정 시 새 판본: 직전 판본 supersede + 재앵커링 v1(정확 1건만 auto, 나머지 needs_review).
 * 구판 앵커 행은 그대로 보존(historical) — 아무것도 버리지 않고, 조용히 넘어가지 않는다(§3.4).
 *
 * 비동기 작업(추출·geometry)은 전부 트랜잭션 밖에서 끝내고, DB 쓰기는 단일 동기 트랜잭션.
 *
 * PDF 외 형식(설계서 §3.5): 파일 내용으로 형식을 정해(office/detect.ts) Word, Excel,
 * PowerPoint, 한글(hwpx), 텍스트는 형식별 추출기(office/index.ts)가 논리 쪽 글자와 렌더 모델을 함께
 * 만든다. 그 뒤 page_text, FTS, 재앵커링은 PDF 와 같은 길을 탄다. 좌표(rects)는 PDF 판본에만 있다.
 * 그림 파일(png, jpg 등)은 글자를 읽지 않는다(OCR 없음): 빈 1쪽과 그림 모델만 남기고, 근거는 그림 전체로 잇는다
 * (anchors/service.ts createWholeImageMapping). 그림 전체 근거(박스 앵커)는 개정 때 늘 확인 필요로 넘어간다.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import { logChange } from '../db/change-log.js';
import { logFileRestored } from '../files/stored-file.js';
import { detectFileKind } from '../office/detect.js';
import { OfficeLimitError } from '../office/errors.js';
import { extractOffice, extractOfficeIsolated, gzipRender, RENDER_MODEL_VERSION } from '../office/index.js';
import type { FileKind, RenderModel } from '../office/model.js';
import { extractPdfPagesIsolated, PdfLimitError } from '../pdf/extract.js';
import {
  buildPageOffsets,
  fullTextOf,
  rangeToPageRanges,
  type PageOffsetEntry,
} from '../pdf/offsets.js';
import { computePageGeometries, rectsForLocalRange, type PageGeometry } from './geometry.js';
import { buildCellIndex, quoteCells } from './cells.js';
import { planReanchor, type OldAnchorInput, type ReanchorPlanItem, type VersionText } from './reanchor.js';
import { contentPath, extForKind, saveContentAddressed, sha256Hex } from './store.js';

type DB = Database.Database;

const require = createRequire(import.meta.url);
const PDFJS_VERSION = (require('pdfjs-dist/package.json') as { version: string }).version;
/** 추출기 라벨 — pdfjs 메이저 갱신 시 재추출·재검증 트리거의 기준 (§3.4) */
export const EXTRACTOR_LABEL = `pdfjs-${PDFJS_VERSION}`;
export const CANON_NORM = 'nfc-v1';
/** §3.1-5 저밀도 판정: 공백 제외 문자수가 이 값 미만이면 스캔 혼입 의심 페이지 */
export const LOW_DENSITY_MIN_CHARS = 40;
/** 앵커 문맥(prefix/suffix) 길이 (§2 passage_anchor) */
const CONTEXT_LEN = 64;

export class DocumentNotFoundError extends Error {
  constructor(documentId: number) {
    super(`문서를 찾을 수 없습니다: ${documentId}`);
    this.name = 'DocumentNotFoundError';
  }
}

export class PracticeDocumentError extends Error {
  constructor() {
    super('연습용 예시에는 새 버전이나 편집용 원본을 붙일 수 없습니다. 근거자료에서 새 자료로 올려 주세요.');
    this.name = 'PracticeDocumentError';
  }
}

function checkRevisionTarget(db: DB, documentId: number): void {
  const doc = db.prepare('SELECT is_practice FROM document WHERE id = ? AND deleted_at IS NULL')
    .get(documentId) as { is_practice: number } | undefined;
  if (!doc) throw new DocumentNotFoundError(documentId);
  if (doc.is_practice) throw new PracticeDocumentError();
}

export class DuplicateVersionLabelError extends Error {
  constructor(label: string) {
    super(`이미 있는 버전 이름입니다: ${label}`);
    this.name = 'DuplicateVersionLabelError';
  }
}

export class DuplicateCodeError extends Error {
  constructor(code: string) {
    super(`이미 존재하는 문서 코드입니다: ${code}`);
    this.name = 'DuplicateCodeError';
  }
}

/** 같은 자료에 다른 버전이 잇달아 들어와 이번 버전을 저장하지 못했다 (라우트에서 409) */
export class ConcurrentRevisionError extends Error {
  constructor() {
    super('같은 자료에 다른 버전이 동시에 올라오고 있어 이번 버전을 저장하지 못했습니다. 잠시 뒤 다시 올려 주세요.');
    this.name = 'ConcurrentRevisionError';
  }
}

/** 이관 계획을 세운 뒤 저장 직전까지 같은 문서의 현재 버전이나 그 근거가 바뀌었다: 처음부터 다시 한다(안에서만 쓴다) */
class StaleRevisionPlanError extends Error {}

/** 계획이 낡아 처음부터 다시 하는 최대 횟수 (그래도 어긋나면 ConcurrentRevisionError) */
const REVISION_ATTEMPTS = 3;

export interface UploadGuidelineInput {
  buffer: Uint8Array;
  fileName: string;
  title?: string | null;
  versionLabel: string;
  code?: string | null;
  documentId?: number | null;
  kind?: 'manual' | 'question_source';
  /** 판본 연도 태그(④) — 미지정 시 업로드한 해(로컬). 판본 사슬은 연도와 무관하게 유지 */
  year?: number | null;
  userId: number | null;
  /** data/files 절대 경로 */
  filesDir: string;
  /**
   * documentId 가 없을 때 같은 제목(title), 같은 형식의 살아있는 문서를 쓴다(자동 등록 경로). 준비(추출)하는 사이 다른
   * 요청이 그 문서를 만들었으면 저장 직전에 알아채고 처음부터 다시 한다(ANC-04). 'version': 그 문서의 새 버전으로 올린다
   * (같은 내용이면 중복). 'skip': 같은 내용이면 중복, 다르면 아무것도 만들지 않고 skipped 로 답한다.
   */
  sameTitle?: 'version' | 'skip';
  /** versionLabel 이 기본값(업로드 날짜)이다: 그 문서에 이미 있으면 '-2', '-3' 을 붙인다. 명시 라벨은 그대로 409 */
  autoLabel?: boolean;
}

/** 업로드 결과 안내: PDF 외 형식에서 상한에 걸렸거나 글자가 없을 때 */
const EMPTY_TEXT_WARNING =
  '문서에서 글자를 찾지 못했습니다(그림 위주 문서일 수 있습니다). 미리보기는 되지만 검색과 근거 연결은 할 수 없습니다.';

export interface ReanchorSummary {
  auto: number;
  needsReview: number;
}

export type UploadGuidelineResult =
  | {
      duplicate: true;
      documentId: number;
      versionId: number;
      /** sameTitle 'skip': 같은 제목의 문서가 (그사이) 있어 아무것도 만들지 않았다. versionId 는 그 문서의 현재 버전 */
      skipped?: true;
    }
  | {
      duplicate: false;
      documentId: number;
      versionId: number;
      /** 새 문서를 만들었다(false 면 기존 문서의 새 버전) */
      newDocument: boolean;
      pageCount: number;
      year: number;
      textWarning: string | null;
      reanchor: ReanchorSummary | null;
      /** 판본 원본 형식 */
      fileKind: FileKind;
      /** 첫 쪽의 이름표. 화면이 쪽 수의 단위를 고르는 데 쓴다 (쪽 정보가 없는 docx 는 '구간 1', csv 는 시트 이름) */
      firstPageLabel: string | null;
    };

interface PrevVersionRow {
  id: number;
  version_label: string;
  file_kind: string;
  file_name: string;
}

interface OldAnchorRow {
  id: number;
  passage_id: number;
  quote_exact: string;
  quote_prefix: string | null;
  quote_suffix: string | null;
  /** 이관 대상 조회에서만 읽는다 (확인 필요로 옮겨진 앵커는 NULL) */
  start_offset?: number | null;
  end_offset?: number | null;
  geometry_primary: number;
  status: string;
}

/**
 * 새 판본이 박스 앵커(geometry_primary)를 이어받는 형식인가: PDF(표 박스)와 그림(그림 전체). 그 밖의 형식은 좌표가
 * 없어 확인 필요로 넘어가는 앵커의 박스 표시를 지운다.
 */
function keepsBoxAnchor(fileKind: FileKind): boolean {
  return fileKind === 'pdf' || fileKind === 'image';
}

/** 시트 판본(xlsx, xls, csv, tsv)인가: 재앵커링에서 줄바꿈도 행 경계로 지키고 칸 단위로 맞춘다 (reanchor.ts) */
function isSheetVersion(fileKind: string, fileName: string): boolean {
  return fileKind === 'xlsx' || (fileKind === 'text' && /\.(csv|tsv)$/i.test(fileName));
}

/** 쪽 번호 → 그 쪽의 전문 시작 오프셋 */
function pageStartOf(entries: { pageNo: number; startOffset: number }[]): (pageNo: number) => number | undefined {
  const m = new Map(entries.map((e) => [e.pageNo, e.startOffset]));
  return (pageNo) => m.get(pageNo);
}

/**
 * 판본 id → 그 판본의 전문, 표 칸 색인, 잘림 여부(재연결 대조용, 한 업로드 안에서 판본마다 한 번만 읽는다).
 * PDF 는 칸 구조가 없어 cells null. PDF 외 판본인데 렌더 모델을 읽지 못하면 null(그 판본 자리는 자동으로 정하지 않는다).
 * 잘림은 렌더 모델의 truncated(추출기가 상한에 걸렸을 때 남긴 안내)로 안다.
 */
function versionTextLoader(db: DB): (versionId: number) => VersionText | null {
  const cache = new Map<number, VersionText | null>();
  return (versionId) => {
    if (cache.has(versionId)) return cache.get(versionId)!;
    let out: VersionText | null = null;
    const v = db.prepare('SELECT file_kind, file_name FROM document_version WHERE id = ?').get(versionId) as
      | { file_kind: string; file_name: string }
      | undefined;
    const pages = (): { pageNo: number; text: string }[] =>
      db
        .prepare('SELECT page_no AS pageNo, text FROM page_text WHERE document_version_id = ? ORDER BY page_no')
        .all(versionId) as { pageNo: number; text: string }[];
    if (v?.file_kind === 'pdf') {
      const entries = buildPageOffsets(pages());
      out = { full: fullTextOf(entries), sheet: false, cells: null, incomplete: false, pages: entries.map((e) => e.startOffset) };
    } else if (v) {
      const row = db.prepare('SELECT json_gz FROM document_render WHERE document_version_id = ?').get(versionId) as
        | { json_gz: Buffer }
        | undefined;
      if (row) {
        try {
          const entries = buildPageOffsets(pages());
          const full = fullTextOf(entries);
          const model = JSON.parse(zlib.gunzipSync(row.json_gz).toString('utf8')) as RenderModel;
          out = {
            full,
            sheet: isSheetVersion(v.file_kind, v.file_name),
            cells: buildCellIndex(model, full, pageStartOf(entries), v.file_kind !== 'text'),
            incomplete: model.truncated != null,
          };
        } catch {
          out = null;
        }
      }
    }
    cache.set(versionId, out);
    return out;
  };
}

/** 직전 현재 버전에서 새 버전으로 옮길 앵커 (삭제, 폐기되지 않은 발췌의 앵커, 상태 불문) */
function carriedAnchors(db: DB, versionId: number): OldAnchorRow[] {
  return db
    .prepare(
      `SELECT pa.id, pa.passage_id, pa.quote_exact, pa.quote_prefix, pa.quote_suffix,
              pa.start_offset, pa.end_offset, pa.geometry_primary, pa.status
       FROM passage_anchor pa
       JOIN passage p ON p.id = pa.passage_id AND p.deleted_at IS NULL AND p.obsolete = 0
       WHERE pa.document_version_id = ?
         AND pa.status IN ('resolved','resolved_auto','resolved_fuzzy',
                           'needs_review','unresolved')
       ORDER BY pa.id`,
    )
    .all(versionId) as OldAnchorRow[];
}

/** 이관 계획이 읽은 앵커의 지문: 저장 직전에 다시 읽어 같으면 계획이 아직 맞다 */
function anchorsSignature(rows: OldAnchorRow[]): string {
  return JSON.stringify(
    rows.map((a) => [a.id, a.passage_id, a.status, a.start_offset, a.end_offset, a.geometry_primary, a.quote_exact]),
  );
}

/** 같은 제목, 같은 형식(현재 버전 기준, 버전이 없으면 PDF 로 본다)의 살아있는 문서. routes/docs.ts 자동 등록과 같은 규칙 */
function sameTitleDocument(db: DB, title: string, fileKind: FileKind): { id: number; currentId: number | null } | null {
  const row = db
    .prepare(
      `SELECT d.id AS id, dv.id AS currentId FROM document d
       LEFT JOIN document_version dv ON dv.document_id = d.id AND dv.is_current = 1
       WHERE d.title = ? AND d.deleted_at IS NULL AND d.is_practice = 0 AND COALESCE(dv.file_kind, 'pdf') = ?
       ORDER BY d.id LIMIT 1`,
    )
    .get(title, fileKind) as { id: number; currentId: number | null } | undefined;
  return row ?? null;
}

/**
 * 같은 파일이 이미 판본으로 있을 때(중복 업로드): 저장된 원본이 없거나 내용이 다르면(손상) 지금 받은 같은 바이트로
 * 되살린다(ANC-12). 받은 바이트의 sha256 이 판본의 것과 같을 때만 쓴다. 손상본은 지우지 않고 옆에
 * '<원래 이름>.corrupt-<시각>' 으로 옮겨 둔다. 되살렸으면 change_log(document_version, restore_file)에 남긴다.
 * 새 버전은 만들지 않는다. 'ok': 원본이 멀쩡하다, 'restored': 되살렸다, 'mismatch': 바이트가 판본과 달라 손대지 않았다.
 */
export function restoreVersionFile(
  db: DB,
  opts: { versionId: number; buffer: Uint8Array; filesDir: string; userId: number | null },
): 'ok' | 'restored' | 'mismatch' {
  const v = db
    .prepare('SELECT file_sha256 AS sha256, file_kind AS fileKind, extractor FROM document_version WHERE id = ?')
    .get(opts.versionId) as { sha256: string; fileKind: string; extractor: string | null } | undefined;
  const sha256 = sha256Hex(opts.buffer);
  if (!v || v.sha256 !== sha256) return 'mismatch';
  const ext = extForKind(v.fileKind, v.extractor);
  const placed = saveContentAddressed(opts.filesDir, sha256, opts.buffer, ext);
  if (placed.state === 'ok') return 'ok';
  logFileRestored(db, {
    actorId: opts.userId,
    entity: 'document_version',
    entityId: opts.versionId,
    filesDir: opts.filesDir,
    sha256,
    ext,
    placed,
  });
  return 'restored';
}

/** 같은 내용(sha256)을 같은 저장 파일로 쓰는 마지막 판본 */
function versionSharingFile(db: DB, sha256: string, ext: string): number | null {
  const rows = db
    .prepare('SELECT id, file_kind AS fileKind, extractor FROM document_version WHERE file_sha256 = ? ORDER BY id DESC')
    .all(sha256) as { id: number; fileKind: string; extractor: string | null }[];
  return rows.find((r) => extForKind(r.fileKind, r.extractor) === ext)?.id ?? null;
}

/**
 * 근거자료 파일을 새 문서 또는 기존 문서의 새 버전으로 올린다.
 * 같은 문서에 버전이 동시에 올라오면(한쪽이 좌표 계산 같은 비동기 준비를 하는 사이 다른 쪽이 저장) 늦은 쪽의 이관
 * 계획이 낡는다. 그대로 저장하면 현재 버전이 둘이 되고 근거가 두 줄로 보인다. 그래서 저장
 * 트랜잭션 안에서 현재 버전과 옮길 앵커를 다시 읽어 계획과 다르면 저장하지 않고 처음부터(중복 확인, 추출, 계획) 다시
 * 한다. 추출을 다시 하는 비용은 이 드문 경우에만 든다.
 */
export async function uploadGuideline(db: DB, input: UploadGuidelineInput): Promise<UploadGuidelineResult> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await uploadGuidelineOnce(db, input);
    } catch (e) {
      if (!(e instanceof StaleRevisionPlanError)) throw e;
      if (attempt >= REVISION_ATTEMPTS) throw new ConcurrentRevisionError();
    }
  }
}

async function uploadGuidelineOnce(
  db: DB,
  input: UploadGuidelineInput,
): Promise<UploadGuidelineResult> {
  const sha256 = sha256Hex(input.buffer);
  const now = new Date().toISOString();
  const year = input.year ?? new Date().getFullYear();

  // 대상 문서 확인 + (documentId, sha256, 연도) 중복 제거 — §3.1-1 "동일 sha256 재업로드는
  // 무동작"은 요청 연도까지 같을 때만이다. 같은 파일을 다른 연도로 올리면 새 판본을 만든다 —
  // 안 그러면 무변경 지침서를 새해 연도로 올려도 조용히 무동작되어 그 연도 탭에 영영 안 보인다.
  let existingDocId: number | null = null;
  // 자동 등록(sameTitle): 같은 제목, 같은 형식의 문서가 (그사이) 생겼으면 그 문서로. 형식 판별이 먼저 필요하다
  let early: ReturnType<typeof detectFileKind> | null = null;
  let targetDocId = input.documentId ?? null;
  if (targetDocId == null && input.sameTitle && input.title) {
    early = detectFileKind(input.buffer, input.fileName);
    const same = sameTitleDocument(db, input.title, early.kind);
    if (same && input.sameTitle === 'skip' && same.currentId != null) {
      // 같은 제목 문서에는 손대지 않는다: 어느 버전과 내용이 같으면 중복(원본 복구), 아니면 skipped
      const v = db
        .prepare('SELECT id FROM document_version WHERE document_id = ? AND file_sha256 = ? ORDER BY id DESC LIMIT 1')
        .get(same.id, sha256) as { id: number } | undefined;
      if (v) {
        restoreVersionFile(db, { versionId: v.id, buffer: input.buffer, filesDir: input.filesDir, userId: input.userId });
        return { duplicate: true, documentId: same.id, versionId: v.id };
      }
      return { duplicate: true, skipped: true, documentId: same.id, versionId: same.currentId };
    }
    if (same) targetDocId = same.id;
  }
  if (targetDocId != null) {
    checkRevisionTarget(db, targetDocId);
    existingDocId = targetDocId;
    const dup = db
      .prepare(
        `SELECT id FROM document_version
         WHERE document_id = ? AND file_sha256 = ? AND year = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(existingDocId, sha256, year) as { id: number } | undefined;
    if (dup) {
      // 저장 원본이 빠졌거나 손상됐으면 같은 바이트로 되살린다(ANC-12)
      restoreVersionFile(db, { versionId: dup.id, buffer: input.buffer, filesDir: input.filesDir, userId: input.userId });
      return { duplicate: true, documentId: existingDocId, versionId: dup.id };
    }
  }

  // 형식 판별(내용 기준). 지원하지 않는 형식은 UnsupportedFormatError (라우트에서 400 매핑)
  const detected = early ?? detectFileKind(input.buffer, input.fileName);
  const fileKind: FileKind = detected.kind;

  // 추출. PDF: 암호화 → EncryptedPdfError, 손상 → InvalidPdfError (라우트에서 400 매핑).
  //   작업 스레드로는 복사본을 옮긴다(pdfjs 가 버퍼 소유권을 가져가도 원본은 남는다).
  // 그 외 형식: 형식별 추출기가 논리 쪽 글자 + 렌더 모델을 함께 만든다. 못 읽으면 OfficeParseError.
  let pageInputs: { pageNo: number; text: string; label: string | null }[];
  let extractor: string;
  let textWarning: string | null;
  let renderGz: Buffer | null = null;
  let newRender: Buffer | null = null; // PDF 외 판본의 렌더 모델 JSON (재연결 칸 판정용)
  let newIncomplete = false; // 상한에 걸려 글자를 끝까지 색인하지 못했다 (재연결이 하나뿐인지 알 수 없다)
  if (fileKind === 'pdf') {
    // 작업 스레드에서(주 스레드를 막지 않게, Office 와 같은 시간, 메모리 상한). 상한 안내는 Office 와 같은 400 문장으로:
    // 화면은 invalid_pdf 에 정해진 손상 안내만 보이므로 상한 문장이 보이게 OfficeLimitError 로 바꾼다
    let pdfPages: Awaited<ReturnType<typeof extractPdfPagesIsolated>>;
    try {
      pdfPages = await extractPdfPagesIsolated(input.buffer);
    } catch (e) {
      if (e instanceof PdfLimitError) throw new OfficeLimitError(e.message, e.limit);
      throw e;
    }
    pageInputs = pdfPages.map((p) => ({ pageNo: p.pageNo, text: p.text, label: null }));
    extractor = EXTRACTOR_LABEL;
    // §3.1-5 위생 점검: 저밀도(스캔 혼입 의심) 페이지. 스캔 PDF 전용 규칙이라 다른 형식에는 쓰지 않는다
    const lowDensityPages = pdfPages
      .filter((p) => p.charCount < LOW_DENSITY_MIN_CHARS)
      .map((p) => p.pageNo);
    textWarning =
      lowDensityPages.length > 0
        ? `글자가 거의 없는 쪽(스캔한 쪽일 수 있음): ${lowDensityPages.join(', ')}`
        : null;
  } else {
    const buf = Buffer.isBuffer(input.buffer)
      ? input.buffer
      : Buffer.from(input.buffer.buffer, input.buffer.byteOffset, input.buffer.byteLength);
    // 그림은 해석할 것이 없어 바로, 나머지는 작업 스레드에서 (jobs/isolated.ts)
    const office =
      fileKind === 'image'
        ? await extractOffice(detected, buf, input.fileName)
        : await extractOfficeIsolated(detected, buf, input.fileName);
    pageInputs = office.pages;
    extractor = office.extractor;
    newRender = office.render;
    newIncomplete = office.truncated != null;
    renderGz = gzipRender(office.render);
    const hasText = office.pages.some((p) => p.text.trim().length > 0);
    // 그림은 글자를 읽지 않는 것이 정해진 동작이라 '글자를 찾지 못했다' 안내를 남기지 않는다.
    // 잘림 안내 뒤에 추출기의 다른 안내(계산 결과 없는 수식 등, office.notice)를 잇는다
    const notes = [office.truncated, office.notice].filter((s): s is string => typeof s === 'string' && s !== '');
    textWarning = notes.length > 0 ? notes.join(' ') : hasText || fileKind === 'image' ? null : EMPTY_TEXT_WARNING;
  }
  // 판본마다 page_text 는 최소 1행 (pdf/offsets.ts 계약: 빈 목록이면 오프셋 변환이 실패한다)
  if (pageInputs.length === 0) pageInputs = [{ pageNo: 1, text: '', label: null }];
  const entries = buildPageOffsets(pageInputs.map((p) => ({ pageNo: p.pageNo, text: p.text })));
  const labelByPage = new Map(pageInputs.map((p) => [p.pageNo, p.label]));
  const fullText = fullTextOf(entries);

  // 재앵커링 v1 준비 — 직전 현재판본의 이관 대상 앵커 분류 + auto건 rects 재계산(비동기, 트랜잭션 밖).
  // resolved* 뿐 아니라 needs_review/unresolved 도 포함 — 미해결 상태에서 연속 개정해도
  // 추적이 새 판본으로 이어져야 §2 첫 불변식("비-obsolete 연결 passage는 현재 판본에 앵커 존재,
  // 상태 불문")이 유지된다. 신판에서 정확 1건 일치하면 자동 복구(resolved_auto).
  let prev: PrevVersionRow | null = null;
  let plan: ReanchorPlanItem[] = [];
  let prevAnchorsSig = ''; // 계획이 읽은 옮길 앵커의 지문 (저장 직전 다시 확인)
  const autoRects = new Map<number, string | null>(); // anchorId → rects_json (재계산 실패 시 null)
  const autoPages = new Map<number, { pageStart: number; pageEnd: number }>();
  if (existingDocId != null) {
    prev =
      (db
        .prepare(
          'SELECT id, version_label, file_kind, file_name FROM document_version WHERE document_id = ? AND is_current = 1',
        )
        .get(existingDocId) as PrevVersionRow | undefined) ?? null;
    if (prev) {
      const oldAnchors = carriedAnchors(db, prev.id);
      prevAnchorsSig = anchorsSignature(oldAnchors);
      // 옛 인용과 표 칸의 관계(reanchor.ts 머리 주석): 그 인용의 위치가 있는 마지막 앵커의 판본 글자와 렌더 모델로 구한다.
      // 지금 판본에 위치가 있으면 그것을, 확인 필요로 옮겨져 위치가 없으면 같은 발췌가 위치를 가졌던 마지막 판본을 본다.
      // 위치를 찾지 못하거나 렌더 모델이 없으면 'unknown'(자동으로 정하지 않는다). PDF 는 칸 구조가 없다('none').
      // 그 옛 자리(판본 글자와 오프셋)도 함께 넘겨 새 자리가 같은 것인지(낱말 경계, 줄이나 칸, 옛 판본 중복) 견주게 한다.
      const versionText = versionTextLoader(db);
      const lastPlaced = db.prepare(
        `SELECT document_version_id AS versionId, start_offset AS s, end_offset AS e, geometry_primary AS box FROM passage_anchor
         WHERE passage_id = ? AND quote_exact = ? AND start_offset IS NOT NULL AND end_offset IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      );
      const planInputs: OldAnchorInput[] = oldAnchors.map((a) => {
        const placed =
          a.start_offset != null && a.end_offset != null
            ? { versionId: prev!.id, s: a.start_offset, e: a.end_offset, box: a.geometry_primary }
            : (lastPlaced.get(a.passage_id, a.quote_exact) as { versionId: number; s: number; e: number; box: number } | undefined);
        let cells: OldAnchorInput['cells'] = 'unknown';
        let old: OldAnchorInput['old'];
        if (placed) {
          const v = versionText(placed.versionId);
          if (v) {
            cells = v.cells ? quoteCells(v.cells, v.full, placed.s, placed.e) : 'none';
            old = { version: v, start: placed.s, end: placed.e };
          }
        }
        return {
          anchorId: a.id,
          passageId: a.passage_id,
          quoteExact: a.quote_exact,
          // 박스 앵커 표시는 PDF 와 그림의 앵커에만 남는다: txt 판본을 거친 근거는 위치를 가졌던 마지막 앵커의 표시를 본다
          geometryPrimary: a.geometry_primary === 1 || placed?.box === 1,
          cells,
          ...(old ? { old } : {}),
        };
      });
      const newCells =
        newRender != null && planInputs.length > 0
          ? buildCellIndex(JSON.parse(newRender.toString('utf8')) as RenderModel, fullText, pageStartOf(entries), fileKind !== 'text')
          : null;
      plan = planReanchor(planInputs, fullText, {
        sheet: isSheetVersion(fileKind, input.fileName),
        cells: newCells,
        incomplete: newIncomplete,
        ...(newRender == null ? { pages: entries.map((e) => e.startOffset) } : {}),
      });

      // auto 건들의 페이지 범위 → 필요한 페이지 geometry만 재추출
      const neededPages = new Set<number>();
      const autoRanges = new Map<number, ReturnType<typeof rangeToPageRanges>>();
      for (const item of plan) {
        if (item.decision.kind !== 'auto') continue;
        const ranges = rangeToPageRanges(entries, item.decision.startOffset, item.decision.endOffset);
        autoRanges.set(item.anchor.anchorId, ranges);
        for (const r of ranges) neededPages.add(r.pageNo);
      }
      let geoms = new Map<number, PageGeometry>();
      // 좌표(rects)는 PDF 판본에만 있다. 다른 형식은 오프셋으로 화면이 위치를 다시 찾는다
      if (fileKind === 'pdf' && neededPages.size > 0) {
        try {
          geoms = await computePageGeometries(input.buffer, [...neededPages]); // 작업 스레드(geometry.ts)
        } catch {
          geoms = new Map(); // rects는 파생 캐시 — 실패해도 앵커 자체는 성립
        }
      }
      const pageTextByNo = new Map<number, PageOffsetEntry>(entries.map((e) => [e.pageNo, e]));
      for (const item of plan) {
        if (item.decision.kind !== 'auto') continue;
        const ranges = autoRanges.get(item.anchor.anchorId) ?? [];
        if (ranges.length === 0) {
          autoRects.set(item.anchor.anchorId, null);
          continue;
        }
        autoPages.set(item.anchor.anchorId, {
          pageStart: ranges[0]!.pageNo,
          pageEnd: ranges[ranges.length - 1]!.pageNo,
        });
        if (fileKind !== 'pdf') {
          autoRects.set(item.anchor.anchorId, null);
          continue;
        }
        let ok = true;
        const rectsByPage: { page: number; rects: [number, number, number, number][] }[] = [];
        for (const r of ranges) {
          const geom = geoms.get(r.pageNo);
          // 아이템 단위 재현 텍스트가 저장 page_text와 다르면(경계 NFC 등) rects 포기 — 조용한 오표시 방지
          if (!geom || geom.text !== pageTextByNo.get(r.pageNo)?.text) {
            ok = false;
            break;
          }
          rectsByPage.push({ page: r.pageNo, rects: rectsForLocalRange(geom, r.start, r.end) });
        }
        autoRects.set(item.anchor.anchorId, ok ? JSON.stringify(rectsByPage) : null);
      }
    }
  }

  // 파일 저장(내용주소): 트랜잭션 밖(DB 실패 시 고아 파일은 무해: 내용주소라 재업로드가 재사용).
  // 같은 내용을 쓰던 다른 판본(지난 연도, 다른 자료)의 원본이 빠졌거나 손상돼 있었으면 이때 함께 되살아난다(V5-REANCHOR-06,
  // V7-OPS-01). 기록은 그 판본에 남기고, 그런 판본이 없는 손상본(등록하다 만 파일)을 옮겼으면 새 판본에 남긴다
  const ext = extForKind(fileKind, extractor);
  const placed = saveContentAddressed(input.filesDir, sha256, input.buffer, ext);
  const sharing = placed.state === 'ok' ? null : versionSharingFile(db, sha256, ext);
  const logRestored = (entityId: number): void =>
    logFileRestored(db, {
      actorId: input.userId,
      entity: 'document_version',
      entityId,
      filesDir: input.filesDir,
      sha256,
      ext,
      placed,
    });
  if (sharing != null) logRestored(sharing);

  // 단일 동기 트랜잭션: 문서/판본/page_text/FTS/재앵커링/change_log
  const run = db.transaction((): UploadGuidelineResult => {
    // 쓰기 전에: 준비(비동기)하는 사이 같은 파일이 같은 문서, 같은 연도로 먼저 저장됐으면 중복이다(ANC-04).
    // 앞의 중복 확인은 추출 전이라 동시에 올린 같은 파일을 둘 다 통과시킨다
    if (existingDocId != null) {
      checkRevisionTarget(db, existingDocId); // 추출하는 동안 지운 문서에는 새 버전을 붙이지 않는다.
      const dupNow = db
        .prepare('SELECT id FROM document_version WHERE document_id = ? AND file_sha256 = ? AND year = ? ORDER BY id DESC LIMIT 1')
        .get(existingDocId, sha256, year) as { id: number } | undefined;
      if (dupNow) return { duplicate: true, documentId: existingDocId, versionId: dupNow.id };
    } else if (input.sameTitle && input.title && sameTitleDocument(db, input.title, fileKind)) {
      // 같은 제목, 같은 형식의 문서가 그사이 생겼다: 그 문서 기준으로 처음부터 다시(중복 확인, 이관 계획)
      throw new StaleRevisionPlanError();
    }
    // 준비(비동기)하는 사이 같은 문서의 현재 버전이나 옮길 앵커가 바뀌었으면 이 계획으로는 저장하지 않는다
    if (existingDocId != null) {
      const current = db
        .prepare('SELECT id FROM document_version WHERE document_id = ? AND is_current = 1')
        .all(existingDocId) as { id: number }[];
      const stale = prev
        ? current.length !== 1 || current[0]!.id !== prev.id || anchorsSignature(carriedAnchors(db, prev.id)) !== prevAnchorsSig
        : current.length !== 0;
      if (stale) throw new StaleRevisionPlanError();
    }
    let documentId = existingDocId;
    if (documentId == null) {
      const code = input.code?.trim() || null;
      if (code) {
        const codeDup = db
          .prepare('SELECT id FROM document WHERE code = ?')
          .get(code) as { id: number } | undefined;
        if (codeDup) throw new DuplicateCodeError(code);
      }
      const info = db
        .prepare('INSERT INTO document (code, title, kind) VALUES (?, ?, ?)')
        .run(code, input.title ?? input.fileName, input.kind ?? 'manual');
      documentId = Number(info.lastInsertRowid);
      logChange(db, {
        actorId: input.userId,
        entity: 'document',
        entityId: documentId,
        action: 'create',
        after: { code, title: input.title ?? input.fileName, kind: input.kind ?? 'manual' },
      });
    }

    const labelTaken = db.prepare('SELECT id FROM document_version WHERE document_id = ? AND version_label = ?');
    let versionLabel = input.versionLabel;
    if (labelTaken.get(documentId, versionLabel)) {
      if (!input.autoLabel) throw new DuplicateVersionLabelError(input.versionLabel);
      // 기본 라벨(업로드 날짜)이 그사이 쓰였다: 접미사로 피한다(라우트의 같은 날 재업로드 규칙과 같다)
      for (let n = 2; labelTaken.get(documentId, versionLabel); n += 1) versionLabel = `${input.versionLabel}-${n}`;
    }

    // 직전 판본 supersede + is_current 이관
    if (prev) {
      db.prepare(
        "UPDATE document_version SET status = 'superseded', is_current = 0 WHERE id = ? AND is_current = 1",
      ).run(prev.id);
      logChange(db, {
        actorId: input.userId,
        entity: 'document_version',
        entityId: prev.id,
        action: 'supersede',
        before: { status: 'active', isCurrent: true },
        after: { status: 'superseded', isCurrent: false, supersededBy: versionLabel },
      });
    }

    const vInfo = db
      .prepare(
        `INSERT INTO document_version
           (document_id, version_label, file_sha256, file_name, file_size, page_count,
            extractor, canon_norm, status, is_current, text_warning, uploaded_by, uploaded_at, year,
            file_kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        documentId,
        versionLabel,
        sha256,
        input.fileName,
        input.buffer.byteLength,
        entries.length,
        extractor,
        CANON_NORM,
        textWarning,
        input.userId,
        now,
        year,
        fileKind,
      );
    const versionId = Number(vInfo.lastInsertRowid);

    // page_text + FTS(kind='page_text', ref_id=page_text rowid) — 트리거 아닌 서비스 코드 유지(§2)
    const insertPage = db.prepare(
      'INSERT INTO page_text (document_version_id, page_no, start_offset, text, label) VALUES (?, ?, ?, ?, ?)',
    );
    const insertFts = db.prepare("INSERT INTO fts (kind, ref_id, content) VALUES ('page_text', ?, ?)");
    for (const e of entries) {
      const pInfo = insertPage.run(versionId, e.pageNo, e.startOffset, e.text, labelByPage.get(e.pageNo) ?? null);
      insertFts.run(Number(pInfo.lastInsertRowid), e.text);
    }

    // PDF 외 형식: 같은 해석에서 만든 렌더 모델을 판본과 함께 불변 저장
    if (renderGz) {
      db.prepare(
        `INSERT INTO document_render (document_version_id, model_version, extractor, json_gz, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(versionId, RENDER_MODEL_VERSION, extractor, renderGz, now);
    }

    logChange(db, {
      actorId: input.userId,
      entity: 'document_version',
      entityId: versionId,
      action: 'create',
      after: {
        documentId,
        versionLabel,
        sha256,
        fileName: input.fileName,
        fileKind,
        pageCount: entries.length,
        year,
        textWarning,
      },
    });
    if (placed.state === 'corrupt' && sharing == null) logRestored(versionId);

    // 재앵커링 v1 적용 — 전이는 전부 새 앵커 행 + change_log (구판 행은 그대로 = historical 보존)
    let reanchor: ReanchorSummary | null = null;
    if (prev) {
      reanchor = { auto: 0, needsReview: 0 };
      const insertAnchor = db.prepare(
        `INSERT INTO passage_anchor
           (passage_id, document_version_id, quote_exact, quote_prefix, quote_suffix,
            start_offset, end_offset, page_start, page_end, rects_json, geometry_primary,
            status, method, confidence, resolved_by, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const oldById = new Map(
        (
          db
            .prepare(
              `SELECT id, quote_exact, quote_prefix, quote_suffix, geometry_primary, status
               FROM passage_anchor WHERE document_version_id = ?`,
            )
            .all(prev.id) as OldAnchorRow[]
        ).map((r) => [r.id, r]),
      );
      // 지운 문항에서만 쓰는 위치도 이관은 하되 화면의 확인 필요 건수에는 넣지 않는다.
      const visible = db.prepare('SELECT 1 FROM visible_passage WHERE id = ?');
      for (const item of plan) {
        const old = oldById.get(item.anchor.anchorId);
        if (!old) continue;
        let newId: number;
        if (item.decision.kind === 'auto') {
          const { startOffset, endOffset } = item.decision;
          const pagesOf = autoPages.get(item.anchor.anchorId);
          const info = insertAnchor.run(
            item.anchor.passageId,
            versionId,
            old.quote_exact,
            fullText.slice(Math.max(0, startOffset - CONTEXT_LEN), startOffset) || null,
            fullText.slice(endOffset, endOffset + CONTEXT_LEN) || null,
            startOffset,
            endOffset,
            pagesOf?.pageStart ?? null,
            pagesOf?.pageEnd ?? null,
            autoRects.get(item.anchor.anchorId) ?? null,
            keepsBoxAnchor(fileKind) ? old.geometry_primary : 0, // 박스 앵커는 PDF 와 그림에만 있다
            'resolved_auto',
            'exact',
            1.0,
            null, // 시스템 자동 해결 — 사람 확인자는 없음
            now,
          );
          newId = Number(info.lastInsertRowid);
          if (visible.get(item.anchor.passageId)) reanchor.auto++;
        } else {
          const info = insertAnchor.run(
            item.anchor.passageId,
            versionId,
            old.quote_exact,
            old.quote_prefix,
            old.quote_suffix,
            null,
            null,
            null,
            null,
            null, // rects NULL — 계약
            keepsBoxAnchor(fileKind) ? old.geometry_primary : 0,
            'needs_review',
            null,
            null,
            null,
            null,
          );
          newId = Number(info.lastInsertRowid);
          if (visible.get(item.anchor.passageId)) reanchor.needsReview++;
        }
        logChange(db, {
          actorId: input.userId,
          entity: 'passage_anchor',
          entityId: newId,
          action: 'reanchor',
          before: {
            fromAnchorId: item.anchor.anchorId,
            fromVersionId: prev.id,
            status: old.status,
          },
          after: {
            toVersionId: versionId,
            status: item.decision.kind === 'auto' ? 'resolved_auto' : 'needs_review',
            reason: item.decision.kind === 'auto' ? 'exact_unique' : item.decision.reason,
          },
        });
      }
    }

    return {
      duplicate: false,
      documentId: documentId!,
      versionId,
      newDocument: existingDocId == null,
      pageCount: entries.length,
      year,
      textWarning,
      reanchor,
      fileKind,
      firstPageLabel: pageInputs[0]?.label ?? null,
    };
  });

  return run();
}

/** 판본 원본 파일 절대 경로 (스트리밍용). 파일이 없으면 null. 그림은 추출기 라벨이 확장자를 정한다 */
export function versionFilePath(
  filesDir: string,
  sha256: string,
  fileKind: string | null = 'pdf',
  extractor: string | null = null,
): string | null {
  const p = contentPath(filesDir, sha256, extForKind(fileKind, extractor));
  return fs.existsSync(p) ? p : null;
}
