/**
 * 문항 첨부·하이퍼링크 라우트 (v1.5 Phase 2 — 설계서 §4 #4 보조 자료, A-7 안전장치)
 * - GET    /api/questions/:id/files            → { attachments, links } (viewer 가능)
 * - POST   /api/questions/:id/attachments      → 파일 업로드 (editor)
 * - GET    /api/questions/attachments/:aid/file → 다운로드 — inline은 pdf/png/jpg만, 나머지 attachment 강제
 * - GET    /api/questions/attachments/:aid/preview → 미리보기 payload (docx, xlsx, pptx, hwpx, 텍스트는 렌더 모델)
 * - GET    /api/questions/attachments/:aid/media/:n → 렌더 모델 그림 (png, jpeg, gif, bmp, webp 만)
 * - DELETE /api/questions/attachments/:aid     → soft delete (editor)
 * - POST   /api/questions/:id/links            → 링크 추가 (editor, http(s)만)
 * - DELETE /api/questions/links/:lid           → soft delete (editor)
 *
 * 안전장치:
 * - 디스크 스트리밍 저장(multer.diskStorage 임시파일 → 스트림 해시 → 내용주소로 rename. 메모리 버퍼 금지)
 * - 파일당 상한은 app_setting 'attachmentMaxMB' (요청 시점 조회 — 재기동 없이 변경 가능)
 * - 저장명은 서버 통제(내용주소 sha256) — 클라이언트 파일명은 표시용 orig_name으로만
 * - MIME은 클라이언트 신고값을 버리고 확장자에서 서버가 재판정
 * - inline 미리보기는 pdf/png/jpg 화이트리스트만, 나머지는 Content-Disposition: attachment
 *   (HTML/SVG 저장형 XSS 차단) + X-Content-Type-Options: nosniff
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type Database from 'better-sqlite3';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { logChange } from '../db/change-log.js';
import {
  INLINE_MIME,
  decodeFileName,
  dispositionFor,
  mimeFromName,
  sha256OfFile,
  uploadTmpDestination,
} from '../files/upload-util.js';
import { logFileRestored, placeUploadedFile } from '../files/stored-file.js';
import { requireAuth, requireEditor } from '../middleware/auth.js';
import { sendIfCannotStore } from '../middleware/storage-error.js';
import { attachmentPath } from '../richdocs/service.js';
import { attachmentMedia, buildPreview, modelPreviewBody } from '../files/preview.js';

const DEFAULT_MAX_MB = 200; // 시드 기본값(bootstrap)과 동일 유지 — 설정 행이 없을 때의 폴백
/** 이보다 큰 JSON 본문은 브라우저가 받으면 gzip 으로 보낸다 (렌더 모델은 수 MB 가 될 수 있다) */
const GZIP_MIN_BYTES = 32 * 1024;

/** JSON 본문 바이트를 보낸다. 크고 브라우저가 gzip 을 받으면 압축한다(이벤트 루프를 막지 않게 비동기) */
function sendJsonBytes(req: Request, res: Response, body: Buffer): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  if (body.byteLength < GZIP_MIN_BYTES || !req.acceptsEncodings('gzip')) {
    res.setHeader('Content-Length', String(body.byteLength));
    res.end(body);
    return;
  }
  zlib.gzip(body, (err, gz) => {
    if (err) {
      res.setHeader('Content-Length', String(body.byteLength));
      res.end(body);
      return;
    }
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(gz.byteLength));
    res.end(gz);
  });
}

function attachmentMaxBytes(db: Database.Database): number {
  const row = db
    .prepare("SELECT value FROM app_setting WHERE key = 'attachmentMaxMB'")
    .get() as { value: string } | undefined;
  const mb = row ? Number(row.value) : NaN;
  // 반드시 정수 — multer는 소수 fileSize 상한이면 거부 대신 조용히 잘라 저장한다(실측)
  return Math.floor((Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_MB) * 1024 * 1024);
}

interface AttachmentRow {
  id: number;
  question_id: number;
  sha256: string;
  orig_name: string;
  mime: string;
  size: number;
  sort: number;
  uploaded_by: number | null;
  uploaded_at: string;
  deleted_at: string | null;
}

interface LinkRow {
  id: number;
  question_id: number;
  url: string;
  label: string | null;
  sort: number;
  created_by: number | null;
  created_at: string;
  deleted_at: string | null;
}

const linkSchema = z.object({
  url: z
    .string()
    .trim()
    .max(2000)
    .regex(/^https?:\/\/\S+$/i, 'http:// 또는 https://로 시작하는 주소만 등록할 수 있습니다.'),
  label: z.string().trim().max(300).nullable().optional(),
});

function attachmentPayload(r: AttachmentRow, uploadedByName: string | null): Record<string, unknown> {
  return {
    id: r.id,
    origName: r.orig_name,
    mime: r.mime,
    size: r.size,
    sort: r.sort,
    inlinePreview: INLINE_MIME.has(r.mime),
    uploadedAt: r.uploaded_at,
    uploadedByName,
  };
}

function linkPayload(r: LinkRow): Record<string, unknown> {
  return { id: r.id, url: r.url, label: r.label, sort: r.sort, createdAt: r.created_at };
}

/** 첨부와 같은 내용의 근거자료: 문서와 그 내용을 담은 버전 */
interface LibraryCopy {
  documentId: number;
  title: string;
  versionId: number;
  versionLabel: string | null;
  isCurrent: boolean;
}

export function createQuestionFilesRouter(
  db: Database.Database,
  opts: { filesDir: string },
): Router {
  const router = Router();
  const auth = requireAuth(db);
  const editor = requireEditor(db);
  const filesDir = opts.filesDir;
  const tmpDir = path.join(filesDir, 'tmp');

  const userName = (id: number | null): string | null =>
    id
      ? ((db.prepare('SELECT display_name FROM user WHERE id = ?').get(id) as
          | { display_name: string }
          | undefined)?.display_name ?? null)
      : null;

  const questionExists = (id: number): boolean =>
    db.prepare('SELECT 1 FROM question WHERE id = ? AND deleted_at IS NULL').get(id) !== undefined;

  // 문항 PDF를 지워도 첨부는 보존한다. 문항이 다시 보일 때까지 예전 주소로도 열거나 지울 수 없다.
  const attachmentById = db.prepare(
    `SELECT a.* FROM question_attachment a JOIN question q ON q.id = a.question_id
     WHERE a.id = ? AND a.deleted_at IS NULL AND q.deleted_at IS NULL`,
  );

  /**
   * 첨부와 같은 내용(sha256)의 판본을 가진 근거자료 (PRE-25, IMPDOC-02).
   * 첨부한 파일은 근거자료 메뉴에도 올라가고 첨부를 지워도 그 사본은 남는다(설계서 2026-10-14).
   * 화면은 이것으로 지우기 전에 사본이 남는다는 것과 그 위치를 알린다. 문서마다 그 내용을 담은 버전 하나를 준다: 그 뒤
   * 개정한 문서는 현재 버전의 내용이 다르다(V6-VIEWER-03). 현재 버전이 같으면 현재 버전, 아니면 같은 내용의 가장 최근 버전
   */
  const libraryDocsStmt = db.prepare(
    `SELECT d.id AS document_id, d.title, dv.id AS version_id, dv.version_label, dv.is_current
     FROM document_version dv
     JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
     WHERE dv.file_sha256 = ?
     ORDER BY d.id, dv.is_current DESC, dv.id DESC`,
  );
  const libraryDocsOf = (sha256: string): LibraryCopy[] => {
    const rows = libraryDocsStmt.all(sha256) as {
      document_id: number;
      title: string;
      version_id: number;
      version_label: string | null;
      is_current: number;
    }[];
    return rows
      .filter((r, i) => r.document_id !== rows[i - 1]?.document_id) // 문서마다 앞의 하나
      .map((r) => ({
        documentId: r.document_id,
        title: r.title,
        versionId: r.version_id,
        versionLabel: r.version_label,
        isCurrent: r.is_current === 1,
      }));
  };

  const nextSort = (questionId: number): number => {
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM (
           SELECT sort FROM question_attachment WHERE question_id = ? AND deleted_at IS NULL
           UNION ALL
           SELECT sort FROM question_link WHERE question_id = ? AND deleted_at IS NULL
         )`,
      )
      .get(questionId, questionId) as { s: number };
    return row.s;
  };

  // 디스크 스트리밍: 임시 디렉토리에 서버 난수명으로 기록 (A-7 — memoryStorage 금지)
  const diskStorage = multer.diskStorage({
    destination: uploadTmpDestination(tmpDir),
    filename: (_req, _file, cb) => {
      cb(null, `up-${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`);
    },
  });

  // ---------- GET /api/questions/:id/files ----------
  router.get('/questions/:id/files', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    if (!questionExists(id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const attachments = db
      .prepare(
        `SELECT * FROM question_attachment
         WHERE question_id = ? AND deleted_at IS NULL ORDER BY sort, id`,
      )
      .all(id) as AttachmentRow[];
    const links = db
      .prepare(
        `SELECT * FROM question_link
         WHERE question_id = ? AND deleted_at IS NULL ORDER BY sort, id`,
      )
      .all(id) as LinkRow[];
    res.json({
      attachments: attachments.map((a) => ({
        ...attachmentPayload(a, userName(a.uploaded_by)),
        libraryDocs: libraryDocsOf(a.sha256),
      })),
      links: links.map(linkPayload),
    });
  });

  // ---------- POST /api/questions/:id/attachments ----------
  router.post('/questions/:id/attachments', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    if (!questionExists(id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const maxBytes = attachmentMaxBytes(db); // 요청 시점 조회 — 재기동 없이 상한 변경 반영
    const upload = multer({ storage: diskStorage, limits: { fileSize: maxBytes, files: 1 } }).single(
      'file',
    );
    upload(req, res, (err: unknown) => {
      const tmpFile = req.file?.path;
      const cleanup = (): void => {
        if (tmpFile) fs.rm(tmpFile, { force: true }, () => {});
      };
      if (err) {
        cleanup();
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'file_too_large',
            details: `파일 최대 크기 ${Math.round(maxBytes / 1024 / 1024)}MB를 초과했습니다.`,
          });
          return;
        }
        if (sendIfCannotStore(res, err, '문항 첨부 업로드')) return;
        console.error('[첨부] 업로드 실패:', err);
        res.status(400).json({ error: 'upload_error', details: '업로드에 실패했습니다.' });
        return;
      }
      if (!req.file || !tmpFile) {
        res.status(400).json({ error: 'validation', details: '파일이 없습니다.' });
        return;
      }
      const origName = decodeFileName(req.file.originalname);
      const mime = mimeFromName(origName); // 클라이언트 신고 mimetype 불신 — 확장자 재판정
      void sha256OfFile(tmpFile)
        .then(async (sha256) => {
          // 내용주소 저장(서버 통제 저장명). 같은 내용이 이미 있으면 그대로 두고, 손상됐으면 되살린다(V7-OPS-01)
          const placed = await placeUploadedFile(tmpFile, attachmentPath(filesDir, sha256), sha256);
          const now = new Date().toISOString();
          const result = db.transaction(() => {
            if (!questionExists(id)) return null; // 첨부를 올리는 동안 문항 PDF나 연습 자료를 지웠을 수 있다
            // 이 문항에 같은 내용의 첨부가 있으면 한 줄 더 만들지 않는다: 손상된 첨부를 되살리려고 다시 올렸거나 같은 파일을
            // 두 번 고른 것이다. 저장본이 멀쩡한데 다른 이름으로 붙인 것은 새 첨부로 둔다
            const same = db
              .prepare(
                `SELECT * FROM question_attachment WHERE question_id = ? AND sha256 = ? AND deleted_at IS NULL
                 ORDER BY orig_name <> ?, sort, id LIMIT 1`,
              )
              .get(id, sha256, origName) as AttachmentRow | undefined;
            const restored = placed.state === 'corrupt' || (placed.state === 'missing' && same !== undefined);
            const logRestored = (entityId: number): void => {
              if (!restored) return;
              logFileRestored(db, { actorId: req.user!.id, entity: 'question_attachment', entityId, filesDir, sha256, placed });
            };
            if (same && (restored || same.orig_name === origName)) {
              logRestored(same.id);
              return { row: same, existing: true, repaired: restored };
            }
            const info = db
              .prepare(
                `INSERT INTO question_attachment
                   (question_id, sha256, orig_name, mime, size, sort, uploaded_by, uploaded_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(id, sha256, origName, mime, req.file!.size, nextSort(id), req.user!.id, now);
            const inserted = db
              .prepare('SELECT * FROM question_attachment WHERE id = ?')
              .get(Number(info.lastInsertRowid)) as AttachmentRow;
            logChange(db, {
              actorId: req.user!.id,
              entity: 'question_attachment',
              entityId: inserted.id,
              action: 'create',
              after: { questionId: id, sha256, origName, mime, size: inserted.size },
            });
            logRestored(inserted.id);
            return { row: inserted, existing: false, repaired: restored };
          })();
          if (!result) {
            res.status(404).json({ error: 'not_found' });
            return;
          }
          // existing: 새 줄을 만들지 않고 있던 첨부를 돌려줌, repaired: 없어졌거나 손상된 저장본을 되살림
          const { row, existing, repaired } = result;
          res
            .status(existing ? 200 : 201)
            .json({ ...attachmentPayload(row, userName(row.uploaded_by)), existing, repaired });
        })
        .catch((err: unknown) => {
          cleanup();
          if (sendIfCannotStore(res, err, '문항 첨부 저장')) return;
          console.error('[첨부] 저장 실패:', err);
          res.status(500).json({ error: 'internal', details: '파일 저장에 실패했습니다.' });
        });
    });
  });

  // ---------- GET /api/questions/attachments/:aid/file ----------
  router.get('/questions/attachments/:aid/file', auth, (req, res) => {
    const aid = Number(req.params.aid);
    if (!Number.isInteger(aid)) {
      res.status(400).json({ error: 'validation', details: '첨부 ID가 올바르지 않습니다.' });
      return;
    }
    const row = attachmentById.get(aid) as AttachmentRow | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = attachmentPath(filesDir, row.sha256);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'file_missing', details: '저장 파일이 없습니다.' });
      return;
    }
    // inline은 화이트리스트(pdf/png/jpg/gif/webp)만 — HTML/SVG 등 저장형 XSS 차단 (A-7).
    // ?dl=1 은 미리보기 창의 [내려받기] 버튼 — 형식과 무관하게 언제나 다운로드시킨다.
    const forceDownload = req.query.dl === '1';
    const kind = !forceDownload && INLINE_MIME.has(row.mime) ? 'inline' : 'attachment';
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Content-Length', String(row.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', dispositionFor(kind, row.orig_name));
    if (kind === 'inline') {
      // 미리보기 창은 PDF 를 같은 출처 iframe 으로 연다. 전역 'X-Frame-Options: DENY'(index.ts)는 같은 출처
      // frame 도 막아 창이 비므로(Chrome 실측), inline 응답에만 같은 출처 허용으로 낮춘다. 다른 사이트의
      // frame 은 계속 막힌다. 다운로드(attachment) 응답은 전역값 그대로 둔다.
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
      else res.destroy();
    });
    stream.pipe(res);
  });

  // ---------- GET /api/questions/attachments/:aid/preview ----------
  // 미리보기 payload(JSON). 원본 바이트를 그대로 넘기지 않는다. docx, xlsx, pptx, hwpx, 텍스트는 지침서 뷰어와
  // 같은 렌더 모델(preview.kind 'model')을, 그 밖의 형식이나 추출 실패는 텍스트, 표, 문단으로 뽑아서 준다.
  router.get('/questions/attachments/:aid/preview', auth, (req, res) => {
    const aid = Number(req.params.aid);
    if (!Number.isInteger(aid)) {
      res.status(400).json({ error: 'validation', details: '첨부 ID가 올바르지 않습니다.' });
      return;
    }
    const row = attachmentById.get(aid) as AttachmentRow | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = attachmentPath(filesDir, row.sha256);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'file_missing', details: '저장 파일이 없습니다.' });
      return;
    }
    buildPreview(filePath, row.orig_name, { sha256: row.sha256 })
      .then((preview) => {
        const meta = { id: row.id, origName: row.orig_name, size: row.size, mime: row.mime };
        if (preview.kind === 'model') {
          sendJsonBytes(req, res, modelPreviewBody(meta, preview));
          return;
        }
        res.json({ ...meta, preview });
      })
      .catch((err: unknown) => {
        console.error('[첨부] 미리보기 생성 실패:', err);
        res.json({
          id: row.id,
          origName: row.orig_name,
          size: row.size,
          mime: row.mime,
          preview: { kind: 'none', reason: '미리보기를 만들지 못했습니다.' },
        });
      });
  });

  // ---------- GET /api/questions/attachments/:aid/media/:n ----------
  // 렌더 모델이 가리키는 그림 n 번. 모델의 media[n].path 를 첨부 ZIP 안에서 꺼낸다(요청에서 경로를 받지 않는다).
  // 래스터 형식(png, jpeg, gif, bmp, webp)만 준다. svg 는 스크립트를 품을 수 있어 모델에도 들어오지 않는다.
  router.get('/questions/attachments/:aid/media/:n', auth, (req, res) => {
    const aid = Number(req.params.aid);
    const n = /^\d{1,6}$/.test(req.params.n ?? '') ? Number(req.params.n) : NaN;
    if (!Number.isInteger(aid) || !Number.isInteger(n)) {
      res.status(400).json({ error: 'validation', details: '요청이 올바르지 않습니다.' });
      return;
    }
    const row = attachmentById.get(aid) as AttachmentRow | undefined;
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = attachmentPath(filesDir, row.sha256);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'file_missing', details: '저장 파일이 없습니다.' });
      return;
    }
    attachmentMedia(filePath, row.orig_name, row.sha256, n)
      .then((media) => {
        if (!media) {
          res.status(404).json({ error: 'not_found' });
          return;
        }
        res.setHeader('Content-Type', media.mime);
        res.setHeader('Content-Length', String(media.bytes.byteLength));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // 로그인해야 받는 그림: 공용 PC 캐시에 남기지 않는다
        res.setHeader('Cache-Control', 'private, no-store');
        res.end(media.bytes);
      })
      .catch((err: unknown) => {
        console.error('[첨부] 미리보기 그림 실패:', err);
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
      });
  });

  // ---------- DELETE /api/questions/attachments/:aid ----------
  router.delete('/questions/attachments/:aid', editor, (req, res) => {
    const aid = Number(req.params.aid);
    if (!Number.isInteger(aid)) {
      res.status(400).json({ error: 'validation', details: '첨부 ID가 올바르지 않습니다.' });
      return;
    }
    const now = new Date().toISOString();
    let sha256 = '';
    const outcome = db.transaction((): 'not_found' | 'ok' => {
      const row = attachmentById.get(aid) as AttachmentRow | undefined;
      if (!row) return 'not_found';
      sha256 = row.sha256;
      // soft delete만 — 파일 본문은 내용주소 특성상 유지 (하드삭제 금지 가드레일)
      db.prepare('UPDATE question_attachment SET deleted_at = ? WHERE id = ?').run(now, aid);
      logChange(db, {
        actorId: req.user!.id,
        entity: 'question_attachment',
        entityId: aid,
        action: 'delete',
        before: row,
      });
      return 'ok';
    })();
    if (outcome === 'not_found') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    // 첨부만 지웠다: 근거자료 메뉴의 같은 내용 사본은 남는다. 화면이 그 위치를 안내한다(PRE-25, IMPDOC-02)
    res.json({ ok: true, libraryDocs: libraryDocsOf(sha256) });
  });

  // ---------- POST /api/questions/:id/links ----------
  router.post('/questions/:id/links', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    if (!questionExists(id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const parsed = linkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const now = new Date().toISOString();
    const row = db.transaction(() => {
      if (!questionExists(id)) return null;
      const info = db
        .prepare(
          `INSERT INTO question_link (question_id, url, label, sort, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, parsed.data.url, parsed.data.label ?? null, nextSort(id), req.user!.id, now);
      const inserted = db
        .prepare('SELECT * FROM question_link WHERE id = ?')
        .get(Number(info.lastInsertRowid)) as LinkRow;
      logChange(db, {
        actorId: req.user!.id,
        entity: 'question_link',
        entityId: inserted.id,
        action: 'create',
        after: { questionId: id, url: inserted.url, label: inserted.label },
      });
      return inserted;
    })();
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(201).json(linkPayload(row));
  });

  // ---------- DELETE /api/questions/links/:lid ----------
  router.delete('/questions/links/:lid', editor, (req, res) => {
    const lid = Number(req.params.lid);
    if (!Number.isInteger(lid)) {
      res.status(400).json({ error: 'validation', details: '링크 ID가 올바르지 않습니다.' });
      return;
    }
    const now = new Date().toISOString();
    const outcome = db.transaction((): 'not_found' | 'ok' => {
      const row = db
        .prepare('SELECT * FROM question_link WHERE id = ? AND deleted_at IS NULL')
        .get(lid) as LinkRow | undefined;
      if (!row || !questionExists(row.question_id)) return 'not_found';
      db.prepare('UPDATE question_link SET deleted_at = ? WHERE id = ?').run(now, lid);
      logChange(db, {
        actorId: req.user!.id,
        entity: 'question_link',
        entityId: lid,
        action: 'delete',
        before: row,
      });
      return 'ok';
    })();
    if (outcome === 'not_found') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ ok: true });
  });

  return router;
}
