/**
 * 지침서 문서/판본/검색 라우트 — Day 2 API 계약 (설계서 §3.1, §3.5, §4 #6·#7)
 * - POST /api/docs                          업로드 파이프라인 (editor 이상). PDF, docx, xlsx, pptx, hwpx, txt/csv, 그림
 * - GET  /api/docs                          라이브러리 목록 (?year=N 연도 필터 → yearVersion 포함)
 * - POST /api/docs/delete-preview           선택한 자료의 모든 연도 버전, 근거 연결 수 확인(관리자)
 * - DELETE /api/docs                        확인한 자료 선택 삭제(관리자)
 * - GET  /api/docs/search?q=                통합 지침서 전문 검색 (FTS page_text, 3자 미만 LIKE 폴백, ?year=)
 * - GET  /api/docs/:id                      문서 + 판본 목록 + needsReviewCount
 * - GET  /api/docs/versions/:vid/file       원본 스트림 (PDF 는 inline, 그 외 형식은 언제나 attachment, ?dl=1 강제 내려받기)
 * - GET  /api/docs/versions/:vid/render     PDF 외 형식의 렌더 모델 JSON (화면은 원본 대신 이것만 그린다)
 * - GET  /api/docs/versions/:vid/media/:n   렌더 모델이 가리키는 그림 (png, jpeg, gif, bmp, webp 만. 그림 판본은 원본 그대로)
 * - GET  /api/docs/versions/:vid/meta       판본 형식·쪽 수 (판본 ID 만 아는 화면이 뷰어를 고를 때)
 * (판본 앵커 목록 GET /api/docs/versions/:vid/anchors 은 routes/anchors.ts 가 단독 소유)
 * - GET  /api/docs/versions/:vid/page-text  페이지 텍스트+start_offset (뷰어 검색·오프셋 계산용)
 * GET류 = 로그인 필수(viewer 가능), 변경 = editor 이상. 오류 형식은 Day 1과 동일.
 */
import type Database from 'better-sqlite3';
import { Router } from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import multer from 'multer';
import { z } from 'zod';
import { config, dataDir } from '../config.js';
import { requireAdmin, requireAuth, requireEditor } from '../middleware/auth.js';
import { sendIfCannotStore } from '../middleware/storage-error.js';
import { capContentLength } from '../middleware/body-cap.js';
import { detectFileKind, downloadMime, stripDocExtension, UnsupportedFormatError } from '../office/detect.js';
import { OfficeParseError } from '../office/errors.js';
import { sniffImage } from '../office/image-sniff.js';
import { readModelMedia } from '../office/media.js';
import type { FileKind, MediaRef } from '../office/model.js';
import { XmlParseError } from '../office/xml.js';
import { EncryptedPdfError, InvalidPdfError } from '../pdf/extract.js';
import { readDocumentDeletion, softDeleteDocuments } from '../docs/delete.js';
import {
  ConcurrentRevisionError,
  DocumentNotFoundError,
  DuplicateCodeError,
  DuplicateVersionLabelError,
  PracticeDocumentError,
  restoreVersionFile,
  uploadGuideline,
  versionFilePath,
} from '../docs/service.js';
import crypto from 'node:crypto';
import { logChange } from '../db/change-log.js';
import { logFileRestored, placeUploadedFile } from '../files/stored-file.js';
import { dispositionFor, mimeFromName, sha256OfFile, uploadTmpDestination } from '../files/upload-util.js';
import { attachmentPath } from '../richdocs/service.js';

const FILES_DIR = path.join(dataDir, 'files');
/** document_version.file_kind 값 (010 CHECK 와 같다) */
const FILE_KINDS: Readonly<Record<string, true>> = {
  pdf: true,
  docx: true,
  xlsx: true,
  pptx: true,
  hwpx: true,
  text: true,
  image: true,
};
const LIMIT = 20;
const SNIPPET_RADIUS = 40;

/** multer(busboy)는 파일명을 latin1로 디코드한다 — 한글 파일명 UTF-8 복원 */
function decodeFileName(name: string): string {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => '\\' + ch);
}

/** LIKE 폴백용 스니펫: 첫 일치 주변을 잘라 반환 */
function makeSnippet(text: string, q: string): string {
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) {
    // 표(엑셀) 글자의 칸 사이 탭, 줄바꿈은 빈칸으로 (일치한 경우와 같게)
    const head = text.slice(0, SNIPPET_RADIUS * 2).replace(/[\n\t]/g, ' ');
    return head + (text.length > SNIPPET_RADIUS * 2 ? '…' : '');
  }
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(text.length, idx + q.length + SNIPPET_RADIUS);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/[\n\t]/g, ' ') + (end < text.length ? '…' : '');
}

const yearSchema = z.coerce.number().int().min(2000).max(2100).optional();

const uploadFieldsSchema = z.object({
  title: z.string().trim().max(300).optional(),
  versionLabel: z.string().trim().min(1, '버전 이름(versionLabel)은 필수입니다.').max(100),
  code: z.string().trim().max(100).optional(),
  documentId: z.coerce.number().int().positive().optional(),
  kind: z.enum(['manual', 'question_source']).optional(),
  year: yearSchema, // 판본 연도 태그(④) — 미지정 시 업로드한 해
});

/**
 * 업로드 오류 → HTTP 응답. 처리했으면 true.
 * PDF: encrypted_pdf / invalid_pdf (기존 계약). 그 외 형식: unsupported_format(형식 미지원, 구형·암호 Office),
 * invalid_office(형식은 맞는데 내용을 읽지 못함). details 는 사용자에게 그대로 보여줄 한국어 문장이다.
 */
function sendUploadError(res: Response, err: unknown): boolean {
  if (sendIfCannotStore(res, err, '근거자료 업로드')) return true;
  if (err instanceof EncryptedPdfError) {
    res.status(400).json({ error: 'encrypted_pdf', details: err.message });
    return true;
  }
  if (err instanceof InvalidPdfError) {
    res.status(400).json({ error: 'invalid_pdf', details: err.message });
    return true;
  }
  if (err instanceof UnsupportedFormatError) {
    res.status(400).json({ error: 'unsupported_format', details: err.message });
    return true;
  }
  if (err instanceof OfficeParseError) {
    res.status(400).json({ error: 'invalid_office', details: err.message });
    return true;
  }
  if (err instanceof XmlParseError) {
    res.status(400).json({
      error: 'invalid_office',
      details: '문서 내부 구조(XML)가 손상되어 읽을 수 없습니다. 원래 프로그램에서 다시 저장해 올려 주세요.',
    });
    return true;
  }
  if (err instanceof DocumentNotFoundError) {
    res.status(404).json({ error: 'not_found', details: err.message });
    return true;
  }
  if (err instanceof PracticeDocumentError) {
    res.status(409).json({ error: 'practice_document', details: err.message });
    return true;
  }
  if (err instanceof DuplicateVersionLabelError) {
    res.status(409).json({ error: 'duplicate_version_label', details: err.message });
    return true;
  }
  if (err instanceof DuplicateCodeError) {
    res.status(409).json({ error: 'duplicate_code', details: err.message });
    return true;
  }
  if (err instanceof ConcurrentRevisionError) {
    res.status(409).json({ error: 'concurrent_revision', details: err.message });
    return true;
  }
  return false;
}

/** gzip 으로 저장한 렌더 모델을 응답한다 (gzip 을 받는 브라우저에는 그대로, 아니면 풀어서) */
function sendGzipJson(req: Request, res: Response, gz: Buffer): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // 로그인해야 받는 문서 내용이라 브라우저 캐시에 남기지 않는다(공용 PC 에서 로그아웃 뒤에도 열리지 않게)
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Accept-Encoding');
  if (req.acceptsEncodings('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(gz.byteLength));
    res.end(gz);
    return;
  }
  const raw = zlib.gunzipSync(gz);
  res.setHeader('Content-Length', String(raw.byteLength));
  res.end(raw);
}

export function createDocsRouter(
  db: Database.Database,
  opts?: { filesDir?: string }, // 테스트 주입용 — 기본 data/files
): Router {
  const router = Router();
  const filesDir = opts?.filesDir ?? FILES_DIR;
  const auth = requireAuth(db);
  const editor = requireEditor(db);
  const admin = requireAdmin(db);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxPdfMB * 1024 * 1024, files: 1 },
  });
  // 요청 전체 크기 선검사(파일 + 폼 필드 여유 32MB) — 과대 요청을 메모리 적재 전에 거절
  const uploadCap = capContentLength((config.maxPdfMB + 32) * 1024 * 1024);

  // ---------- POST /api/docs — 업로드 파이프라인 ----------
  router.post('/', editor, uploadCap, (req, res) => {
    upload.single('file')(req, res, (err?: unknown) => {
      if (err) {
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'file_too_large',
            details: `파일 최대 크기 ${config.maxPdfMB}MB를 초과했습니다.`,
          });
          return;
        }
        res.status(400).json({
          error: 'upload_error',
          details: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      void handleUpload(req, res);
    });
  });

  async function handleUpload(req: Request, res: Response): Promise<void> {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'validation', details: 'file 필드에 근거자료 파일을 첨부하세요.' });
        return;
      }
      const parsed = uploadFieldsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'validation', details: parsed.error.issues });
        return;
      }
      const fields = parsed.data;
      if (fields.documentId == null && !fields.title) {
        res.status(400).json({
          error: 'validation',
          details: '새 문서 업로드에는 title이 필수입니다(기존 문서 새 버전은 documentId 지정).',
        });
        return;
      }
      const result = await uploadGuideline(db, {
        buffer: file.buffer,
        fileName: decodeFileName(file.originalname),
        title: fields.title ?? null,
        versionLabel: fields.versionLabel,
        code: fields.code ?? null,
        documentId: fields.documentId ?? null,
        kind: fields.kind,
        year: fields.year ?? null,
        userId: req.user?.id ?? null,
        filesDir,
      });
      if (result.duplicate) {
        res.json({ duplicate: true, documentId: result.documentId, versionId: result.versionId });
        return;
      }
      res.status(201).json({
        documentId: result.documentId,
        versionId: result.versionId,
        pageCount: result.pageCount,
        fileKind: result.fileKind,
        firstPageLabel: result.firstPageLabel,
        ...(result.textWarning ? { textWarning: result.textWarning } : {}),
        ...(result.reanchor ? { reanchor: result.reanchor } : {}),
      });
    } catch (err) {
      if (sendUploadError(res, err)) return;
      console.error('[docs] 업로드 실패:', err);
      res.status(500).json({ error: 'internal' });
    }
  }

  // ---------- POST /api/docs/auto — 일괄 업로드용 자동 인입 (v1.5) ----------
  // 제목·판본라벨 입력 없이 파일명만으로 인입한다: 제목 = 파일명 stem(NFC),
  // 같은 제목의 문서가 이미 있으면 그 문서의 "새 판본"으로 업로드(동일 sha256+동일 연도
  // 재업로드는 duplicate 무동작 — 폴더째 재업로드가 멱등. 같은 파일도 다른 연도로 올리면
  // 그 연도의 새 판본이 된다). 클라이언트가 다중 선택 후 파일별로 순차
  // 호출한다(한 요청 다중 파일은 메모리·타임아웃 위험 + 파일별 실패 보고 불가).
  router.post('/auto', editor, uploadCap, (req, res) => {
    upload.single('file')(req, res, (err?: unknown) => {
      if (err) {
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'file_too_large',
            details: `파일 최대 크기 ${config.maxPdfMB}MB를 초과했습니다.`,
          });
          return;
        }
        res.status(400).json({
          error: 'upload_error',
          details: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      void handleAutoUpload(req, res);
    });
  });

  async function handleAutoUpload(req: Request, res: Response): Promise<void> {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'validation', details: 'file 필드에 근거자료 파일을 첨부하세요.' });
        return;
      }
      const fileName = decodeFileName(file.originalname).normalize('NFC');
      const title = stripDocExtension(fileName).trim().slice(0, 300);
      if (!title) {
        res.status(400).json({ error: 'validation', details: '파일명에서 제목을 만들 수 없습니다.' });
        return;
      }
      // 형식을 먼저 정한다: 같은 제목이라도 형식이 다른 문서(예: PDF 문서와 같은 이름의 Word 파일)는
      // 새 판본으로 잇지 않고 별도 문서로 등록한다. 형식이 바뀌면 근거 위치 대부분이 '확인 필요'로
      // 떨어지므로, 그 연결은 사용자가 문서 카드의 [새 판본 업로드]로 명시적으로 할 때만 한다.
      const fileKind = detectFileKind(file.buffer, fileName).kind;
      const rawLabel = typeof req.body?.versionLabel === 'string' ? req.body.versionLabel.trim() : '';
      const yearParsed = yearSchema.safeParse(
        typeof req.body?.year === 'string' && req.body.year.trim() !== '' ? req.body.year : undefined,
      );
      if (!yearParsed.success) {
        res.status(400).json({ error: 'validation', details: '연도(year)가 올바르지 않습니다.' });
        return;
      }
      // ifExists: 'version'(기본) 은 아래 규칙대로 새 판본, 'skip' 은 같은 제목, 같은 형식의 문서가 있으면 손대지 않는다
      const ifExistsRaw = typeof req.body?.ifExists === 'string' ? req.body.ifExists.trim() : '';
      if (ifExistsRaw !== '' && ifExistsRaw !== 'version' && ifExistsRaw !== 'skip') {
        res.status(400).json({ error: 'validation', details: 'ifExists는 version이나 skip이어야 합니다.' });
        return;
      }
      // 같은 제목, 같은 형식의 살아있는 문서 → 새 판본으로. (제목 중복 문서 양산 방지)
      // 판본이 하나도 없는 문서(전부 실패)는 형식을 알 수 없으므로 PDF 로 본다(008 이전 규칙).
      const existing = db
        .prepare(
          `SELECT d.id FROM document d
           LEFT JOIN document_version dv ON dv.document_id = d.id AND dv.is_current = 1
           WHERE d.title = ? AND d.deleted_at IS NULL AND d.is_practice = 0 AND COALESCE(dv.file_kind, 'pdf') = ?
           ORDER BY d.id LIMIT 1`,
        )
        .get(title, fileKind) as { id: number } | undefined;
      // 문항에서 [내 PC에서 선택]으로 첨부한 파일을 근거자료에도 올릴 때(ifExists=skip): 같은 제목의 문서에는 다른 문항의
      // 근거가 걸려 있을 수 있어 새 판본을 만들지 않는다(새 판본이면 근거 위치를 옮기고 '확인 필요'가 생긴다).
      // 그 문서의 어느 판본과 내용이 같으면 duplicate, 다르면 skipped 로 알리고 파일은 해석하지 않는다.
      if (ifExistsRaw === 'skip' && existing) {
        const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
        const same = db
          .prepare(
            `SELECT id FROM document_version WHERE document_id = ? AND file_sha256 = ? ORDER BY id DESC LIMIT 1`,
          )
          .get(existing.id, sha256) as { id: number } | undefined;
        if (same) {
          // 저장 원본이 빠졌거나 손상됐으면 같은 바이트로 되살린다(ANC-12)
          restoreVersionFile(db, { versionId: same.id, buffer: file.buffer, filesDir, userId: req.user?.id ?? null });
          res.json({ duplicate: true, documentId: existing.id, versionId: same.id, title });
          return;
        }
        const cur = db
          .prepare('SELECT id FROM document_version WHERE document_id = ? AND is_current = 1')
          .get(existing.id) as { id: number } | undefined;
        res.json({ skipped: 'exists', documentId: existing.id, versionId: cur?.id ?? null, title });
        return;
      }
      // 기본 판본라벨 = 로컬 오늘 날짜. 클라이언트가 라벨을 명시하지 않은 경우에 한해,
      // 같은 날 수정본 재업로드(내용 상이 → 라벨 충돌)가 409로 죽지 않도록 '-2','-3' 접미사로
      // 자동 회피한다(새 판본 생성 사실은 응답 newVersion으로 명시 — 조용한 자동화 아님).
      // 명시 라벨의 충돌은 기존대로 409(duplicate_version_label).
      let versionLabel: string;
      if (rawLabel !== '') {
        versionLabel = rawLabel.slice(0, 100);
      } else {
        const d = new Date();
        const p = (n: number) => String(n).padStart(2, '0');
        const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        versionLabel = today;
        if (existing) {
          const taken = new Set(
            (db
              .prepare(`SELECT version_label FROM document_version WHERE document_id = ?`)
              .all(existing.id) as Array<{ version_label: string }>).map((r) => r.version_label),
          );
          for (let n = 2; taken.has(versionLabel); n++) versionLabel = `${today}-${n}`;
        }
      }
      const result = await uploadGuideline(db, {
        buffer: file.buffer,
        fileName,
        title: existing ? null : title,
        versionLabel,
        code: null,
        documentId: existing?.id ?? null,
        year: yearParsed.data ?? null,
        userId: req.user?.id ?? null,
        filesDir,
        // 동시 업로드(ANC-04): 준비하는 사이 같은 제목, 같은 형식의 문서가 생기면 위 규칙대로 그 문서에 잇는다
        sameTitle: ifExistsRaw === 'skip' ? 'skip' : 'version',
        autoLabel: rawLabel === '',
      });
      if (result.duplicate) {
        if (result.skipped) {
          res.json({ skipped: 'exists', documentId: result.documentId, versionId: result.versionId, title });
          return;
        }
        res.json({ duplicate: true, documentId: result.documentId, versionId: result.versionId, title });
        return;
      }
      res.status(201).json({
        documentId: result.documentId,
        versionId: result.versionId,
        pageCount: result.pageCount,
        year: result.year,
        title,
        newVersion: !result.newDocument,
        fileKind: result.fileKind,
        firstPageLabel: result.firstPageLabel,
        ...(result.textWarning ? { textWarning: result.textWarning } : {}),
        ...(result.reanchor ? { reanchor: result.reanchor } : {}),
      });
    } catch (err) {
      if (sendUploadError(res, err)) return;
      console.error('[docs] 자동 업로드 실패:', err);
      res.status(500).json({ error: 'internal' });
    }
  }

  // 삭제 전 확인과 실제 삭제가 같은 범위를 사용한다. 사이에 자료나 연결이 바뀌면 전체 선택을 다시 확인한다.
  const selection = z.object({
    documentIds: z.array(z.number().int().positive()).min(1).refine((ids) => new Set(ids).size === ids.length),
  });
  const deletion = selection.extend({ revision: z.string().length(64) });
  function handleDeletion(req: Request, res: Response): void {
    const preview = req.method === 'POST';
    const parsed = (preview ? selection : deletion).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: '지울 근거자료를 선택하고 삭제 내용을 확인해 주세요.' });
      return;
    }
    const { documentIds } = parsed.data;
    const run = db.transaction(() => {
      const current = readDocumentDeletion(db, documentIds);
      if (current.frozen) return 'frozen';
      if (current.documentCount !== documentIds.length || (!preview && current.revision !== req.body.revision)) {
        return 'changed';
      }
      if (!preview) softDeleteDocuments(db, documentIds, req.user!.id, new Date().toISOString());
      return current;
    });
    const result = preview ? run() : run.immediate();
    if (result === 'frozen') {
      res.status(403).json({ error: 'frozen', details: '동결된 연도의 문항에 연결된 근거자료는 지울 수 없습니다.' });
    } else if (result === 'changed') {
      res.status(409).json({ error: 'documents_changed', details: '자료나 근거 연결이 바뀌어 지우지 않았습니다. 목록을 확인하고 다시 선택해 주세요.' });
    } else {
      res.json(preview ? result : { ok: true, documentCount: result.documentCount });
    }
  }
  router.post('/delete-preview', admin, handleDeletion);
  router.delete('/', admin, handleDeletion);

  // ---------- GET /api/docs — 라이브러리 목록 (?year=N 연도 필터 ④) ----------
  router.get('/', auth, (req, res) => {
    const yearRaw = String(req.query.year ?? '').trim();
    const yearFilter = yearRaw === '' ? null : Number(yearRaw);
    if (yearFilter != null && !Number.isInteger(yearFilter)) {
      res.status(400).json({ error: 'validation', details: '연도(year)가 올바르지 않습니다.' });
      return;
    }
    const commonCols = `d.id, d.code, d.title, d.kind, d.is_practice,
                dv.id AS version_id, dv.version_label, dv.page_count, dv.uploaded_at, dv.text_warning, dv.year,
                dv.file_kind, dv.file_name, dv.file_size,
                (SELECT pt.label FROM page_text pt
                  WHERE pt.document_version_id = dv.id AND pt.page_no = 1)          AS first_label`;
    // 전체 목록의 두 수: 문서 전체(모든 버전, 모든 연도)
    const allYearCounts = `(SELECT COUNT(*) FROM visible_passage p
                  WHERE p.document_id = d.id) AS passage_count,
                (SELECT COUNT(DISTINCT qp.question_id)
                   FROM question_passage qp
                   JOIN passage p2 ON p2.id = qp.passage_id
                        AND p2.document_id = d.id AND p2.deleted_at IS NULL
                   JOIN question q ON q.id = qp.question_id AND q.deleted_at IS NULL
                  WHERE qp.deleted_at IS NULL) AS mapped_question_count`;
    // 연도 목록의 두 수 (ANC-08): 화면에 보이는 그 연도 버전(yv)에 위치가 있는 근거, 그 근거에 걸린 그 연도 주기의 문항.
    // 예전에는 문서 전체를 세어, 근거가 하나도 없는 2026 버전 줄에 2027 문항의 연결 수가 보였다
    const yearCounts = `(SELECT COUNT(*) FROM visible_passage p
                  WHERE p.document_id = d.id
                    AND EXISTS (SELECT 1 FROM passage_anchor pa
                                 WHERE pa.passage_id = p.id AND pa.document_version_id = yv.id)) AS passage_count,
                (SELECT COUNT(DISTINCT qp.question_id)
                   FROM question_passage qp
                   JOIN passage p2 ON p2.id = qp.passage_id
                        AND p2.document_id = d.id AND p2.deleted_at IS NULL
                   JOIN question q ON q.id = qp.question_id AND q.deleted_at IS NULL
                   JOIN category qc ON qc.id = q.category_id
                   JOIN cycle qcy ON qcy.id = qc.cycle_id
                        AND (qcy.year = yv.year OR (qcy.is_practice = 1 AND d.is_practice = 1))
                  WHERE qp.deleted_at IS NULL AND EXISTS (SELECT 1 FROM passage_anchor pa2
                                 WHERE pa2.passage_id = p2.id AND pa2.document_version_id = yv.id)) AS mapped_question_count`;
    const rows = (
      yearFilter == null
        ? db.prepare(
            `SELECT ${commonCols}, ${allYearCounts}
             FROM document d
             LEFT JOIN document_version dv ON dv.document_id = d.id AND dv.is_current = 1
             WHERE d.deleted_at IS NULL
             ORDER BY (dv.uploaded_at IS NULL), dv.uploaded_at DESC, d.id DESC`,
          ).all()
        : // 해당 연도의 실패 아닌 버전이 1개 이상인 문서만 + 그중 최신 버전(yv)
          db.prepare(
            `SELECT ${commonCols}, ${yearCounts},
                    yv.id AS yv_id, yv.version_label AS yv_label, yv.year AS yv_year,
                    yv.uploaded_at AS yv_uploaded_at, yv.page_count AS yv_page_count,
                    yv.file_kind AS yv_file_kind, yv.file_name AS yv_file_name, yv.file_size AS yv_file_size,
                    (SELECT pt.label FROM page_text pt
                      WHERE pt.document_version_id = yv.id AND pt.page_no = 1) AS yv_first_label
             FROM document d
             LEFT JOIN document_version dv ON dv.document_id = d.id AND dv.is_current = 1
             JOIN document_version yv ON yv.id = (
               SELECT v2.id FROM document_version v2
               WHERE v2.document_id = d.id AND v2.year = ? AND v2.status <> 'failed'
               ORDER BY v2.id DESC LIMIT 1)
             WHERE d.deleted_at IS NULL
             ORDER BY (dv.uploaded_at IS NULL), dv.uploaded_at DESC, d.id DESC`,
          ).all(yearFilter)
    ) as Record<string, unknown>[];
    res.json({
      docs: rows.map((r) => ({
        id: r.id,
        code: r.code,
        title: r.title,
        kind: r.kind,
        isPractice: r.is_practice === 1,
        currentVersion:
          r.version_id == null
            ? null
            : {
                id: r.version_id,
                versionLabel: r.version_label,
                pageCount: r.page_count,
                uploadedAt: r.uploaded_at,
                textWarning: r.text_warning,
                year: r.year,
                fileKind: r.file_kind,
                firstPageLabel: r.first_label ?? null,
                // 목록 보기의 유형(원래 확장자)과 크기 열
                fileName: r.file_name ?? null,
                fileSize: r.file_size ?? null,
              },
        ...(yearFilter == null
          ? {}
          : {
              yearVersion: {
                id: r.yv_id,
                versionLabel: r.yv_label,
                year: r.yv_year,
                uploadedAt: r.yv_uploaded_at,
                pageCount: r.yv_page_count,
                fileKind: r.yv_file_kind,
                firstPageLabel: r.yv_first_label ?? null,
                fileName: r.yv_file_name ?? null,
                fileSize: r.yv_file_size ?? null,
              },
            }),
        passageCount: r.passage_count,
        mappedQuestionCount: r.mapped_question_count,
      })),
    });
  });

  // ---------- GET /api/docs/search — 통합 지침서 전문 검색 ----------
  // 주의: '/:id' 보다 먼저 등록해야 한다.
  router.get('/search', auth, (req, res) => {
    // NUL 은 뺀다: FTS5 구문 해석기가 NUL 에서 멈춰 500 이 나고, LIKE 는 NUL 앞까지만 본다
    const q = String(req.query.q ?? '')
      .split(String.fromCharCode(0))
      .join('')
      .trim();
    if (q.length === 0) {
      res.json({ hits: [] });
      return;
    }
    const yearRaw = String(req.query.year ?? '').trim();
    const yearFilter = yearRaw === '' ? null : Number(yearRaw);
    if (yearFilter != null && !Number.isInteger(yearFilter)) {
      res.status(400).json({ error: 'validation', details: '연도(year)가 올바르지 않습니다.' });
      return;
    }
    // 연도 필터: 그 연도의 최신(실패 아님) 판본을 문서별로 검색한다 — 라이브러리 목록의
    // yearVersion 과 동일한 판본. is_current 조인을 함께 걸면 문서에 이후 연도 판본이
    // 올라온 순간 그 연도의 페이지가 검색에서 통째로 사라진다(연도 탭과 모순).
    // 연도 미지정 검색은 종전대로 현재 판본(is_current)만 대상.
    const versionCond =
      yearFilter == null
        ? 'dv.is_current = 1'
        : `dv.id = (SELECT v2.id FROM document_version v2
                    WHERE v2.document_id = dv.document_id AND v2.year = ? AND v2.status <> 'failed'
                    ORDER BY v2.id DESC LIMIT 1)`;
    interface HitRow {
      versionId: number;
      docTitle: string;
      pageNo: number;
      year: number | null;
      fileKind: string;
      pageLabel: string | null;
      snippet?: string;
      text?: string;
    }
    let hits: HitRow[];
    if (q.length >= 3) {
      // 구문 인용(FTS 연산자 무력화) + content 컬럼 한정('page' 등 질의가 kind 값과 오매치 방지)
      const match = 'content:"' + q.replaceAll('"', '""') + '"';
      hits = db
        .prepare(
          `SELECT pt.document_version_id AS versionId, d.title AS docTitle, pt.page_no AS pageNo,
                  dv.year AS year, dv.file_kind AS fileKind, pt.label AS pageLabel,
                  snippet(fts, 2, '', '', '…', 16) AS snippet
           FROM fts
           JOIN page_text pt ON pt.rowid = fts.ref_id
           JOIN document_version dv ON dv.id = pt.document_version_id AND ${versionCond}
           JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
           WHERE fts.kind = 'page_text' AND fts MATCH ?
           ORDER BY rank
           LIMIT ?`,
        )
        .all(...(yearFilter == null ? [match, LIMIT] : [yearFilter, match, LIMIT])) as HitRow[];
      // 표(엑셀) 글자는 칸 사이가 탭이다: 스니펫에서는 줄바꿈과 함께 빈칸으로
      hits = hits.map((h) => ({ ...h, snippet: (h.snippet ?? '').replace(/[\n\t]/g, ' ') }));
    } else {
      const like = `%${escapeLike(q)}%`;
      const rows = db
        .prepare(
          `SELECT pt.document_version_id AS versionId, d.title AS docTitle, pt.page_no AS pageNo,
                  dv.year AS year, dv.file_kind AS fileKind, pt.label AS pageLabel, pt.text
           FROM page_text pt
           JOIN document_version dv ON dv.id = pt.document_version_id AND ${versionCond}
           JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
           WHERE pt.text LIKE ? ESCAPE '\\'
           ORDER BY d.id, pt.page_no
           LIMIT ?`,
        )
        .all(...(yearFilter == null ? [like, LIMIT] : [yearFilter, like, LIMIT])) as HitRow[];
      hits = rows.map((r) => ({
        versionId: r.versionId,
        docTitle: r.docTitle,
        pageNo: r.pageNo,
        year: r.year,
        fileKind: r.fileKind,
        pageLabel: r.pageLabel,
        snippet: makeSnippet(r.text ?? '', q),
      }));
    }
    res.json({
      hits: hits.map((h) => ({
        versionId: h.versionId,
        docTitle: h.docTitle,
        pageNo: h.pageNo,
        year: h.year,
        fileKind: h.fileKind,
        pageLabel: h.pageLabel,
        snippet: h.snippet,
      })),
    });
  });

  interface VersionFileRow {
    file_sha256: string;
    file_name: string;
    file_size: number;
    file_kind: string;
    /** 추출기 라벨: 구형 형식(doc, xls, hwp)의 내려받기 형식을 고를 때 쓴다 */
    extractor: string | null;
  }

  /** 판본 원본 파일 행 (삭제된 문서 제외) */
  function versionFileRow(vid: number): VersionFileRow | undefined {
    return db
      .prepare(
        `SELECT dv.file_sha256, dv.file_name, dv.file_size, dv.file_kind, dv.extractor
         FROM document_version dv
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         WHERE dv.id = ?`,
      )
      .get(vid) as VersionFileRow | undefined;
  }

  // ---------- GET /api/docs/versions/:vid/file — 원본 스트림 ----------
  // PDF 는 기존대로 inline(pdf.js 와 브라우저 내장 뷰어). 그 외 형식은 브라우저가 렌더하지 않도록 언제나
  // attachment + nosniff (설계서 A-7). ?dl=1 이면 PDF 도 내려받기.
  router.get('/versions/:vid/file', auth, (req, res) => {
    const vid = Number(req.params.vid);
    if (!Number.isInteger(vid)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const row = versionFileRow(vid);
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = versionFilePath(filesDir, row.file_sha256, row.file_kind, row.extractor);
    if (!filePath) {
      res.status(404).json({ error: 'file_missing', details: '저장된 원본 파일을 찾을 수 없습니다.' });
      return;
    }
    const isPdf = row.file_kind === 'pdf';
    const mime = isPdf
      ? 'application/pdf'
      : row.file_kind === 'text'
        ? mimeFromName(row.file_name)
        : row.file_kind in FILE_KINDS
          ? downloadMime(row.file_kind as FileKind, row.extractor)
          : 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', String(row.file_size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      dispositionFor(isPdf && req.query.dl !== '1' ? 'inline' : 'attachment', row.file_name),
    );
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      console.error('[docs] 파일 스트림 오류:', err);
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
      else res.destroy();
    });
    stream.pipe(res);
  });

  // ---------- GET /api/docs/versions/:vid/meta — 판본 형식 (판본 ID 만 아는 화면이 뷰어를 고를 때) ----------
  router.get('/versions/:vid/meta', auth, (req, res) => {
    const vid = Number(req.params.vid);
    if (!Number.isInteger(vid)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const row = db
      .prepare(
        `SELECT dv.id, dv.document_id, dv.version_label, dv.file_kind, dv.page_count, dv.is_current,
                dv.file_name, dv.file_size, dv.year, d.title
         FROM document_version dv
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         WHERE dv.id = ?`,
      )
      .get(vid) as
      | {
          id: number;
          document_id: number;
          version_label: string;
          file_kind: string;
          page_count: number | null;
          is_current: number;
          file_name: string;
          file_size: number;
          year: number | null;
          title: string;
        }
      | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({
      versionId: row.id,
      documentId: row.document_id,
      title: row.title,
      versionLabel: row.version_label,
      fileKind: row.file_kind,
      pageCount: row.page_count,
      isCurrent: row.is_current === 1,
      fileName: row.file_name,
      fileSize: row.file_size,
      year: row.year,
    });
  });

  // ---------- GET /api/docs/versions/:vid/render — PDF 외 형식의 렌더 모델 ----------
  router.get('/versions/:vid/render', auth, (req, res) => {
    const vid = Number(req.params.vid);
    if (!Number.isInteger(vid)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const row = db
      .prepare(
        `SELECT dv.file_kind, r.json_gz
         FROM document_version dv
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         LEFT JOIN document_render r ON r.document_version_id = dv.id
         WHERE dv.id = ?`,
      )
      .get(vid) as { file_kind: string; json_gz: Buffer | null } | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (row.file_kind === 'pdf') {
      res.status(404).json({ error: 'not_applicable', details: 'PDF 버전은 PDF 뷰어로 엽니다.' });
      return;
    }
    if (!row.json_gz) {
      res.status(404).json({
        error: 'render_missing',
        details: '이 버전의 화면용 데이터가 없습니다. 원본을 내려받아 확인하거나 같은 파일을 다시 올려 주세요.',
      });
      return;
    }
    sendGzipJson(req, res, row.json_gz);
  });

  // ---------- GET /api/docs/versions/:vid/media/:index — 렌더 모델 그림 ----------
  // 모델의 media[index].path 를 원본(ZIP 항목, hwp 는 복합 문서 스트림)에서 꺼내 준다. 경로를 요청에서 받지 않으므로
  // 임의 항목 접근이 없다.
  const MEDIA_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp']);
  const MEDIA_MAX_BYTES = 32 * 1024 * 1024;
  const mediaListCache = new Map<number, MediaRef[]>(); // versionId → media 목록 (판본 불변)

  /**
   * 그림 판본의 그림(색인 0): 원본 파일이 곧 그 그림이다(모델 media[0] 의 path 는 빈 문자열). 앞머리를 다시 판정해
   * 래스터 그림일 때만 판정한 형식으로 흘려 보낸다. 메모리에 다 올리지 않으므로 32MB 보다 큰 사진도 보인다.
   */
  function sendVersionImage(res: Response, row: VersionFileRow, index: number): void {
    if (index !== 0) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = versionFilePath(filesDir, row.file_sha256, row.file_kind, row.extractor);
    if (!filePath) {
      res.status(404).json({ error: 'file_missing' });
      return;
    }
    let sniffed: string | null = null;
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const head = Buffer.alloc(32);
        const n = fs.readSync(fd, head, 0, head.length, 0);
        sniffed = sniffImage(head.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      sniffed = null;
    }
    if (!sniffed) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.setHeader('Content-Type', sniffed);
    res.setHeader('Content-Length', String(row.file_size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store'); // 로그인해야 받는 그림: 공용 PC 캐시에 남기지 않는다
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      console.error('[docs] 그림 스트림 오류:', err);
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
      else res.destroy();
    });
    stream.pipe(res);
  }
  router.get('/versions/:vid/media/:index', auth, (req, res) => {
    const vid = Number(req.params.vid);
    const index = Number(req.params.index);
    if (!Number.isInteger(vid) || !Number.isInteger(index) || index < 0) {
      res.status(400).json({ error: 'validation', details: '요청이 올바르지 않습니다.' });
      return;
    }
    const row = versionFileRow(vid);
    if (!row || row.file_kind === 'pdf') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (row.file_kind === 'image') {
      sendVersionImage(res, row, index);
      return;
    }
    let media = mediaListCache.get(vid);
    if (!media) {
      const r = db
        .prepare('SELECT json_gz FROM document_render WHERE document_version_id = ?')
        .get(vid) as { json_gz: Buffer } | undefined;
      if (!r) {
        res.status(404).json({ error: 'render_missing' });
        return;
      }
      try {
        const model = JSON.parse(zlib.gunzipSync(r.json_gz).toString('utf8')) as { media?: MediaRef[] };
        media = Array.isArray(model.media) ? model.media : [];
      } catch {
        res.status(500).json({ error: 'internal' });
        return;
      }
      if (mediaListCache.size > 64) mediaListCache.clear();
      mediaListCache.set(vid, media);
    }
    const ref = media[index];
    if (!ref || !MEDIA_MIME.has(ref.mime)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = versionFilePath(filesDir, row.file_sha256, row.file_kind, row.extractor);
    if (!filePath) {
      res.status(404).json({ error: 'file_missing' });
      return;
    }
    let bytes: Buffer | null;
    try {
      bytes = readModelMedia(fs.readFileSync(filePath), ref.path, MEDIA_MAX_BYTES);
    } catch {
      bytes = null;
    }
    // 실제 바이트가 래스터 그림일 때만, 판정한 형식으로 내준다. docx, hwpx 는 확장자로 형식을 적으므로
    // 그림인 척한 다른 파일(.png 이름의 HTML 등)이 image/* 로 나가지 않게 한다(office/image-sniff.ts)
    const sniffed = bytes ? sniffImage(bytes.subarray(0, 32)) : null;
    if (!bytes || !sniffed) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.setHeader('Content-Type', sniffed);
    res.setHeader('Content-Length', String(bytes.byteLength));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store'); // 로그인해야 받는 그림: 공용 PC 캐시에 남기지 않는다
    res.end(bytes);
  });

  // ---------- POST /api/docs/versions/:vid/source-file — 원본 파일 첨부/교체 (B-2) ----------
  // 매핑(하이라이트)은 PDF 사본에, 편집·다운로드는 원본으로. 판본당 0..1개.
  // PDF 판본에만 붙인다: Word, Excel 같은 판본은 판본 파일 자체가 원본이다.
  // 디스크 스트리밍(임시파일 → 스트림 해시 → 내용주소 rename) — memoryStorage 금지 (A-7).
  // - 현재 버전에만 붙인다. 이전 버전은 보기만 한다(ANC-05: 중복 PDF 로 '새 버전 업로드'를 해도 이전 버전 원본이 바뀌지 않는다)
  // - 원본이 없는 버전에 붙이기는 편집자. 이미 있는 원본의 교체는 명시적인 교체 요청(replace=1)이고 관리자만 한다
  //   (설계서 §5 '판본 교체', ROLE-01). expectedSourceSha256 을 주면 지금 원본과 같을 때만 바꾼다
  // - 해시를 계산하는 사이 다른 요청이 원본을 바꿨으면 덮어쓰지 않고 409(IMPDOC-07, PRE-22). 교체된 이전 원본은
  //   attachment 목록에 올려 전체 백업과 무결성 점검이 계속 따라가게 한다(OB-6)
  const sourceTmpDir = path.join(filesDir, 'tmp');
  const sourceStorage = multer.diskStorage({
    destination: uploadTmpDestination(sourceTmpDir),
    filename: (_req, _file, cb) => {
      cb(null, `src-${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`);
    },
  });
  const SOURCE_EXT = new Set(['hwp', 'hwpx', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);
  const SOURCE_NOT_CURRENT_MESSAGE =
    '이전 버전은 보기만 할 수 있어 편집용 원본을 붙이거나 바꾸지 않습니다. 바뀐 원본은 새 PDF와 함께 새 버전으로 올리세요.';
  const SOURCE_CHANGED_MESSAGE =
    '그사이 다른 사용자가 이 버전의 편집용 원본을 바꿨습니다. 화면을 새로 고쳐 지금 원본을 확인한 뒤 다시 하세요.';

  router.post('/versions/:vid/source-file', editor, (req, res, next) => {
    const vid = Number(req.params.vid);
    if (!Number.isInteger(vid)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const sourceUpload = multer({
      storage: sourceStorage,
      limits: { fileSize: config.maxPdfMB * 1024 * 1024, files: 1 },
    }).single('file');
    sourceUpload(req, res, (err: unknown) => {
      const tmpFile = req.file?.path;
      const cleanup = (): void => {
        if (tmpFile) fs.rm(tmpFile, { force: true }, () => {});
      };
      if (err) {
        cleanup();
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'file_too_large',
            details: `원본 파일 최대 크기 ${config.maxPdfMB}MB를 초과했습니다.`,
          });
          return;
        }
        if (sendIfCannotStore(res, err, '편집용 원본 업로드')) return;
        console.error('[docs] 원본 업로드 실패:', err);
        res.status(400).json({ error: 'upload_error', details: '업로드에 실패했습니다.' });
        return;
      }
      if (!req.file || !tmpFile) {
        res.status(400).json({ error: 'validation', details: 'file 필드에 원본 파일을 첨부하세요.' });
        return;
      }
      const origName = decodeFileName(req.file.originalname);
      const ext = path.extname(origName).slice(1).toLowerCase();
      if (!SOURCE_EXT.has(ext)) {
        cleanup();
        res.status(400).json({
          error: 'validation',
          details: '원본 파일은 hwp/hwpx/doc/docx/xls/xlsx/ppt/pptx 형식만 첨부할 수 있습니다.',
        });
        return;
      }
      let version:
        | { id: number; source_sha256: string | null; source_name: string | null; file_kind: string; is_current: number; is_practice: number }
        | undefined;
      try {
        version = db
          .prepare(
            `SELECT dv.id, dv.source_sha256, dv.source_name, dv.file_kind, dv.is_current, d.is_practice
             FROM document_version dv
             JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
             WHERE dv.id = ?`,
          )
          .get(vid) as typeof version;
      } catch (dbErr) {
        // 이 콜백도 Express 의 오류 처리 밖에서 불린다: 던지면 이 요청이 아니라 서버가 통째로 꺼진다
        cleanup();
        next(dbErr);
        return;
      }
      if (!version) {
        cleanup();
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (version.is_practice) {
        cleanup();
        sendUploadError(res, new PracticeDocumentError());
        return;
      }
      if (version.file_kind !== 'pdf') {
        cleanup();
        res.status(409).json({
          error: 'source_not_applicable',
          details: '이 버전은 원본 형식(Word, Excel 등)으로 등록되어 있어 따로 원본 파일을 붙일 필요가 없습니다.',
        });
        return;
      }
      if (version.is_current !== 1) {
        cleanup();
        res.status(409).json({ error: 'version_not_current', details: SOURCE_NOT_CURRENT_MESSAGE });
        return;
      }
      const fields = (req.body ?? {}) as Record<string, unknown>;
      const replace = fields.replace === '1' || fields.replace === 'true';
      const expected =
        typeof fields.expectedSourceSha256 === 'string' && fields.expectedSourceSha256 !== ''
          ? fields.expectedSourceSha256
          : null;
      if (version.source_sha256) {
        if (!replace) {
          cleanup();
          res.status(409).json({
            error: 'source_exists',
            details: `이 버전에는 이미 편집용 원본 '${version.source_name ?? ''}'이(가) 있어 바꾸지 않았습니다. 원본 교체는 관리자가 문서 화면의 [원본 교체]로 합니다.`,
          });
          return;
        }
        if (req.user!.role !== 'admin') {
          cleanup();
          res.status(403).json({
            error: 'forbidden',
            details: '편집용 원본 교체는 관리자만 할 수 있습니다. 바뀐 원본은 새 PDF와 함께 새 버전으로 올리세요.',
          });
          return;
        }
      }
      if (expected != null && expected !== (version.source_sha256 ?? '')) {
        cleanup();
        res.status(409).json({ error: 'source_changed', details: SOURCE_CHANGED_MESSAGE });
        return;
      }
      const mime = mimeFromName(origName);
      const size = req.file.size;
      void sha256OfFile(tmpFile)
        .then(async (sha256) => {
          // 같은 내용이 이미 있으면 그대로 두고, 손상됐으면 되살린다(V7-OPS-01). 구 원본 파일도 내용주소라 삭제하지 않음
          const placed = await placeUploadedFile(tmpFile, attachmentPath(filesDir, sha256), sha256);
          const outcome = db.transaction((): 'ok' | 'changed' | 'not_current' => {
            // 해시를 계산하는 사이 다른 요청이 원본을 바꿨거나 새 버전이 올라왔으면 덮어쓰지 않는다.
            // 처음 읽은 행(version)으로 before 를 쓰면 그사이 들어온 교체가 이력에서 빠진다(IMPDOC-07)
            const cur = db
              .prepare(
                `SELECT source_sha256, source_name, source_mime, source_size, is_current
                 FROM document_version dv JOIN document d ON d.id = dv.document_id
                 WHERE dv.id = ? AND d.deleted_at IS NULL AND d.is_practice = 0`,
              )
              .get(vid) as
              | {
                  source_sha256: string | null;
                  source_name: string | null;
                  source_mime: string | null;
                  source_size: number | null;
                  is_current: number;
                }
              | undefined;
            if (!cur || cur.is_current !== 1) return 'not_current';
            if ((cur.source_sha256 ?? null) !== (version.source_sha256 ?? null)) return 'changed';
            db.prepare(
              `UPDATE document_version
               SET source_sha256 = ?, source_name = ?, source_mime = ?, source_size = ?
               WHERE id = ? AND source_sha256 IS ?`,
            ).run(sha256, origName, mime, size, vid, cur.source_sha256);
            if (cur.source_sha256 && cur.source_sha256 !== sha256) {
              // 교체된 이전 원본도 내용주소 파일 목록(attachment)에 올려 둔다. 전체 백업과 무결성 점검이 이 목록을
              // 따라가므로 버전에서 떨어진 이전 원본이 백업에서 빠지지 않는다(OB-6, PRE-22)
              db.prepare(
                `INSERT OR IGNORE INTO attachment (sha256, mime, orig_name, size) VALUES (?, ?, ?, ?)`,
              ).run(
                cur.source_sha256,
                cur.source_mime ?? 'application/octet-stream',
                cur.source_name,
                cur.source_size ?? 0,
              );
            }
            logChange(db, {
              actorId: req.user!.id,
              entity: 'document_version',
              entityId: vid,
              action: cur.source_sha256 ? 'source_replace' : 'source_attach',
              before: cur.source_sha256
                ? {
                    sourceSha256: cur.source_sha256,
                    sourceName: cur.source_name,
                    sourceMime: cur.source_mime,
                    sourceSize: cur.source_size,
                  }
                : undefined,
              after: { sourceSha256: sha256, sourceName: origName, sourceMime: mime, sourceSize: size },
            });
            if (placed.state === 'corrupt' || (placed.state === 'missing' && cur.source_sha256 === sha256)) {
              logFileRestored(db, {
                actorId: req.user!.id,
                entity: 'document_version',
                entityId: vid,
                filesDir,
                sha256,
                placed,
              });
            }
            return 'ok';
          })();
          if (outcome === 'not_current') {
            res.status(409).json({ error: 'version_not_current', details: SOURCE_NOT_CURRENT_MESSAGE });
            return;
          }
          if (outcome === 'changed') {
            res.status(409).json({ error: 'source_changed', details: SOURCE_CHANGED_MESSAGE });
            return;
          }
          res.status(201).json({ versionId: vid, sourceName: origName, sourceSize: size });
        })
        .catch((err: unknown) => {
          cleanup();
          if (sendIfCannotStore(res, err, '편집용 원본 저장')) return;
          console.error('[docs] 원본 저장 실패:', err);
          res.status(500).json({ error: 'internal', details: '파일 저장에 실패했습니다.' });
        });
    });
  });

  // ---------- GET /api/docs/versions/:vid/source-file — 원본 다운로드 (항상 attachment) ----------
  router.get('/versions/:vid/source-file', auth, (req, res) => {
    const vid = Number(req.params.vid);
    if (!Number.isInteger(vid)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const row = db
      .prepare(
        `SELECT dv.source_sha256, dv.source_name, dv.source_mime, dv.source_size
         FROM document_version dv
         JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
         WHERE dv.id = ?`,
      )
      .get(vid) as
      | { source_sha256: string | null; source_name: string | null; source_mime: string | null; source_size: number | null }
      | undefined;
    if (!row || !row.source_sha256 || !row.source_name) {
      res.status(404).json({ error: 'not_found', details: '이 버전에는 원본 파일이 없습니다.' });
      return;
    }
    const filePath = attachmentPath(filesDir, row.source_sha256);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'file_missing', details: '저장 파일이 없습니다.' });
      return;
    }
    // 원본(hwp/docx 등)은 브라우저 렌더 대상이 아님 — 항상 attachment + nosniff
    res.setHeader('Content-Type', row.source_mime ?? 'application/octet-stream');
    if (row.source_size != null) res.setHeader('Content-Length', String(row.source_size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', dispositionFor('attachment', row.source_name));
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      console.error('[docs] 원본 스트림 오류:', err);
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
      else res.destroy();
    });
    stream.pipe(res);
  });

  // ---------- GET /api/docs/versions/:vid/page-text ----------
  router.get('/versions/:vid/page-text', auth, (req, res) => {
    const vid = Number(req.params.vid);
    if (!Number.isInteger(vid)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const version = db
      .prepare(`SELECT dv.id, dv.file_kind FROM document_version dv
                JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL WHERE dv.id = ?`)
      .get(vid) as { id: number; file_kind: string } | undefined;
    if (!version) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    // label: xlsx 시트 이름, pptx '슬라이드 N', 쪽 정보가 없는 문서 '구간 N' (없으면 화면이 'p.N')
    const pages = db
      .prepare(
        `SELECT page_no AS pageNo, start_offset AS startOffset, text, label
         FROM page_text WHERE document_version_id = ? ORDER BY page_no`,
      )
      .all(vid) as { pageNo: number; startOffset: number; text: string; label: string | null }[];
    res.json({ fileKind: version.file_kind, pages });
  });

  // ---------- GET /api/docs/:id — 문서 상세 (판본 목록 + needsReviewCount) ----------
  router.get('/:id', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문서 ID가 올바르지 않습니다.' });
      return;
    }
    const doc = db
      .prepare('SELECT id, code, title, kind, is_practice FROM document WHERE id = ? AND deleted_at IS NULL')
      .get(id) as { id: number; code: string | null; title: string; kind: string; is_practice: number } | undefined;
    if (!doc) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const versions = db
      .prepare(
        `SELECT id, version_label, page_count, status, is_current, text_warning,
                file_name, file_size, uploaded_at, year, source_name, source_size, source_sha256, file_kind
         FROM document_version WHERE document_id = ? ORDER BY id DESC`,
      )
      .all(id) as Record<string, unknown>[];
    const current = versions.find((v) => v.is_current === 1);
    const needsReviewCount = current
      ? (
          db
            .prepare(
              `SELECT COUNT(*) AS n
               FROM passage_anchor pa
               JOIN visible_passage p ON p.id = pa.passage_id
               WHERE pa.document_version_id = ? AND pa.status IN ('needs_review','unresolved')`,
            )
            .get(current.id) as { n: number }
        ).n
      : 0;
    res.json({
      doc: { id: doc.id, code: doc.code, title: doc.title, kind: doc.kind, isPractice: doc.is_practice === 1 },
      versions: versions.map((v) => ({
        id: v.id,
        versionLabel: v.version_label,
        pageCount: v.page_count,
        status: v.status,
        isCurrent: v.is_current === 1,
        textWarning: v.text_warning,
        fileName: v.file_name,
        fileSize: v.file_size,
        uploadedAt: v.uploaded_at,
        year: v.year,
        sourceName: v.source_name, // 원본 파일(B-2) — 없으면 null
        sourceSize: v.source_size,
        sourceSha256: v.source_sha256, // 원본 교체 요청이 '화면이 본 원본'으로 싣는다(expectedSourceSha256)
        fileKind: v.file_kind, // 판본 원본 형식 — 판본마다 뷰어가 다르다
      })),
      needsReviewCount,
    });
  });

  return router;
}
