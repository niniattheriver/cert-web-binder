/**
 * 자유양식 근거문서(rich_doc) + 첨부(attachment) 라우트 (설계서 §2, §4 #8)
 * - POST   /api/richdocs                       생성 (editor) {title, contentJson?, contentPlain?, questionId?}
 * - GET    /api/richdocs                        목록 (auth, 피커용)
 * - GET    /api/richdocs/:id                     상세 + 연결 문항 (auth)
 * - PATCH  /api/richdocs/:id                     수정 (editor): rowVersion 낙관적 잠금(409). cycleId: 여러 연도가 함께 쓰는
 *                                                문서에서 고친 내용을 받을 연도(다른 연도 연결은 고치기 전 내용의 사본으로 옮긴다).
 *                                                그 연도 문항이 이 문서를 더는 쓰지 않으면 409 reason 'edit_year_not_linked'.
 *                                                응답의 split: 이번 저장으로 다른 연도 연결을 옮긴 사본(없으면 null)
 * - DELETE /api/richdocs/:id                     soft delete (editor). 본문 {rowVersion, questionIds, cycleId}(필수): 화면이 본
 *                                                값과 지금 값이 다르면 409(그사이 바뀐 제목, 연결 문항을 지우지 않는다), 값이
 *                                                없으면 400(화면을 새로 고치라는 안내)
 * - POST   /api/richdocs/:id/links               문항 링크 추가 (editor) {questionId}
 * - DELETE /api/richdocs/:id/links/:questionId   문항 링크 해제 (editor)
 * - POST   /api/attachments                      이미지 업로드(내용주소) → {sha256,url,mime,size} (editor)
 * - GET    /api/attachments/:sha256              첨부 스트림 (auth)
 * GET류는 viewer 가능, 변경류는 editor 이상. 오류 형식은 기존과 동일. index.ts 마운트 1줄.
 */
import type Database from 'better-sqlite3';
import { Router } from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { z } from 'zod';
import { dataDir } from '../config.js';
import { createSaveOrder, sentOrderFields } from '../domain/save-order.js';
import { requireAuth, requireEditor } from '../middleware/auth.js';
import { sendIfCannotStore } from '../middleware/storage-error.js';
import {
  ALLOWED_ATTACHMENT_MIME,
  attachmentPath,
  createRichDoc,
  deleteRichDoc,
  findDisallowedImageSrc,
  frozenRichDocMessage,
  fullRichDocPayload,
  getAttachment,
  linkRichDocToQuestion,
  listRichDocs,
  missingEditYearMessage,
  storeAttachment,
  unlinkRichDocFromQuestion,
  updateRichDoc,
  type RichDocFull,
} from '../richdocs/service.js';

const FILES_DIR = path.join(dataDir, 'files');
const MAX_ATTACHMENT_MB = 20;

/** multer(busboy)는 파일명을 latin1로 디코드 — 한글 파일명 UTF-8 복원 */
function decodeFileName(name: string): string {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

const createSchema = z.object({
  title: z.string().trim().min(1, '제목은 필수입니다.').max(300),
  contentJson: z.unknown().optional(),
  contentPlain: z.string().nullable().optional(),
  questionId: z.coerce.number().int().positive().optional(),
});

const updateSchema = z
  .object({
    rowVersion: z.number().int().min(1),
    title: z.string().trim().min(1, '제목은 필수입니다.').max(300).optional(),
    contentJson: z.unknown().optional(),
    contentPlain: z.string().nullable().optional(),
    cycleId: z.number().int().positive().nullable().optional(),
    ...sentOrderFields,
  })
  .refine(
    (v) => 'title' in v || 'contentJson' in v || 'contentPlain' in v,
    { message: '수정할 필드가 없습니다.' },
  );

const linkSchema = z.object({ questionId: z.number().int().positive() });

/** 삭제 요청 본문: 화면이 본 rowVersion 과 연결 문항 목록, 지울 연도(연결이 없는 문서는 null). 셋 다 있어야 한다(ANC-07) */
const deleteSchema = z.object({
  rowVersion: z.number().int().min(1),
  questionIds: z.array(z.number().int().positive()).max(10000),
  cycleId: z.number().int().positive().nullable(),
});

/** 무엇을 보고 지우는지 알 수 없는 삭제 요청(업데이트하기 전부터 열려 있던 화면)의 안내. 화면이 이 문장을 그대로 보인다 */
const DELETE_NEEDS_RELOAD =
  '이 화면에서 본 내용, 연결 문항, 연도를 확인할 수 없어 삭제하지 않았습니다. 화면을 새로 고친 뒤 다시 삭제하세요.';

/** 바깥 주소 그림을 담은 문서 저장을 거절할 때의 안내 (화면이 이 문장을 그대로 보인다) */
const EXTERNAL_IMAGE_MESSAGE =
  '그림은 이 프로그램에 올린 파일만 넣을 수 있습니다. 바깥 주소의 그림은 파일로 내려받아 끌어다 놓아 주세요.';

/** contentJson 에 허용하지 않는 그림 주소가 있으면 400 을 보내고 true */
function rejectExternalImage(res: Response, body: { contentJson?: unknown }): boolean {
  if (!('contentJson' in body) || findDisallowedImageSrc(body.contentJson) == null) return false;
  res.status(400).json({ error: 'validation', details: EXTERNAL_IMAGE_MESSAGE });
  return true;
}

/** 고른 연도의 문항이 이 문서를 더는 쓰지 않을 때의 409 (R2-05). 화면은 reason 을 보고 덮어쓰기를 내놓지 않는다 */
function sendYearGone(res: Response, r: { yearLabel: string; server: RichDocFull }, action: 'update' | 'delete'): void {
  res.status(409).json({
    error: 'conflict',
    reason: 'edit_year_not_linked',
    details: missingEditYearMessage(r.yearLabel, action),
    server: r.server,
  });
}

export function createRichDocsRouter(
  db: Database.Database,
  opts?: { filesDir?: string }, // 테스트 주입용 — 기본 data/files
): Router {
  const router = Router();
  const filesDir = opts?.filesDir ?? FILES_DIR;
  const auth = requireAuth(db);
  const editor = requireEditor(db);
  const saveOrder = createSaveOrder();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ATTACHMENT_MB * 1024 * 1024, files: 1 },
  });

  // ---------- POST /api/richdocs ----------
  router.post('/richdocs', editor, (req, res) => {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    if (rejectExternalImage(res, parsed.data)) return;
    const result = createRichDoc(
      db,
      {
        title: parsed.data.title,
        contentJson: parsed.data.contentJson,
        contentPlain: parsed.data.contentPlain ?? null,
        questionId: parsed.data.questionId ?? null,
      },
      req.user!.id,
    );
    if (result.kind === 'question_not_found') {
      res.status(400).json({ error: 'validation', details: '연결할 문항이 존재하지 않습니다.' });
      return;
    }
    res.status(201).json(result.doc);
  });

  // ---------- GET /api/richdocs (목록) ----------
  router.get('/richdocs', auth, (_req, res) => {
    res.json({ docs: listRichDocs(db) });
  });

  // ---------- GET /api/richdocs/:id ----------
  router.get('/richdocs/:id', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문서 ID가 올바르지 않습니다.' });
      return;
    }
    const doc = fullRichDocPayload(db, id);
    if (!doc) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(doc);
  });

  // ---------- PATCH /api/richdocs/:id ----------
  router.patch('/richdocs/:id', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문서 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    if (rejectExternalImage(res, parsed.data)) return;
    const input = parsed.data;
    // 같은 화면이 같은 연도로 보낸 저장끼리 차례를 본다. 더 나중 저장을 이미 처리했으면 늦게 닿은 이 저장은 쓰지 않는다
    const saveKey = `${req.user!.id}:${id}:${input.cycleId ?? ''}`;
    const now = saveOrder.isLate(saveKey, input) ? fullRichDocPayload(db, id) : null;
    if (now) {
      res.json({ ...now, split: null });
      return;
    }
    // 화면이 아직 답을 듣지 못한 제 앞 저장이 올린 판은 다른 사람의 저장이 아니다(그 내용에 이어 쓴 것이다)
    const rowVersion = Math.max(input.rowVersion, saveOrder.versionLeft(saveKey, input));
    const result = updateRichDoc(db, id, { ...input, rowVersion }, req.user!.id);
    if (result.kind === 'ok') saveOrder.record(saveKey, input, result.doc.rowVersion);
    switch (result.kind) {
      case 'not_found':
        res.status(404).json({ error: 'not_found' });
        return;
      case 'conflict':
        res.status(409).json({ error: 'conflict', server: result.server });
        return;
      case 'year_gone':
        sendYearGone(res, result, 'update');
        return;
      case 'frozen':
        res.status(403).json({ error: 'frozen', details: frozenRichDocMessage(result.yearLabel) });
        return;
      case 'ok':
        res.json({ ...result.doc, split: result.split });
        return;
    }
  });

  // ---------- DELETE /api/richdocs/:id ----------
  router.delete('/richdocs/:id', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문서 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = deleteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: DELETE_NEEDS_RELOAD });
      return;
    }
    const result = deleteRichDoc(db, id, req.user!.id, parsed.data);
    if (result.kind === 'not_found') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (result.kind === 'year_required') {
      res.status(400).json({ error: 'validation', details: DELETE_NEEDS_RELOAD });
      return;
    }
    if (result.kind === 'frozen') {
      res.status(403).json({ error: 'frozen', details: frozenRichDocMessage(result.yearLabel) });
      return;
    }
    if (result.kind === 'year_gone') {
      sendYearGone(res, result, 'delete');
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({
        error: 'conflict',
        details: '그사이 다른 사용자가 문서 제목, 내용 또는 연결된 문항을 바꿨습니다. 바뀐 내용을 확인한 뒤 다시 삭제하세요.',
        server: result.server,
      });
      return;
    }
    res.json({ ok: true, keptCopyId: result.keptCopyId });
  });

  // ---------- POST /api/richdocs/:id/links ----------
  router.post('/richdocs/:id/links', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문서 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = linkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const result = linkRichDocToQuestion(db, id, parsed.data.questionId, req.user!.id);
    switch (result.kind) {
      case 'rich_doc_not_found':
        res.status(404).json({ error: 'not_found', details: '문서가 존재하지 않습니다.' });
        return;
      case 'question_not_found':
        res.status(400).json({ error: 'validation', details: '문항이 존재하지 않습니다.' });
        return;
      case 'duplicate':
        res.status(200).json({ ok: true, duplicate: true });
        return;
      case 'linked':
        res.status(201).json({ ok: true, sort: result.sort });
        return;
    }
  });

  // ---------- DELETE /api/richdocs/:id/links/:questionId ----------
  router.delete('/richdocs/:id/links/:questionId', editor, (req, res) => {
    const id = Number(req.params.id);
    const questionId = Number(req.params.questionId);
    if (!Number.isInteger(id) || !Number.isInteger(questionId)) {
      res.status(400).json({ error: 'validation', details: 'ID가 올바르지 않습니다.' });
      return;
    }
    const result = unlinkRichDocFromQuestion(db, id, questionId, req.user!.id);
    if (result.kind === 'link_not_found') {
      res.status(404).json({ error: 'not_found', details: '연결이 존재하지 않습니다.' });
      return;
    }
    res.json({ ok: true });
  });

  // ---------- POST /api/attachments (내용주소 이미지 업로드) ----------
  router.post('/attachments', editor, (req, res) => {
    upload.single('file')(req, res, (err?: unknown) => {
      if (err) {
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'file_too_large',
            details: `첨부 최대 크기 ${MAX_ATTACHMENT_MB}MB를 초과했습니다.`,
          });
          return;
        }
        res.status(400).json({
          error: 'upload_error',
          details: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      handleAttachment(req, res);
    });
  });

  function handleAttachment(req: Request, res: Response): void {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'validation', details: 'file 필드에 이미지를 첨부하세요.' });
      return;
    }
    const mime = file.mimetype;
    if (!ALLOWED_ATTACHMENT_MIME.has(mime)) {
      res.status(400).json({
        error: 'unsupported_media_type',
        details: 'PNG, JPEG, GIF, WebP 그림만 넣을 수 있습니다.',
      });
      return;
    }
    try {
      const info = storeAttachment(
        db,
        filesDir,
        file.buffer,
        mime,
        decodeFileName(file.originalname),
        req.user!.id,
      );
      res.status(201).json(info);
    } catch (err) {
      if (sendIfCannotStore(res, err, '편집기 그림 저장')) return; // 저장 공간 부족, 쓰기 권한 없음은 원인 문장으로(SR-05)
      console.error('[richdocs] 첨부 저장 실패:', err);
      res.status(500).json({ error: 'internal' });
    }
  }

  // ---------- GET /api/attachments/:sha256 ----------
  router.get('/attachments/:sha256', auth, (req, res) => {
    const sha256 = String(req.params.sha256);
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      res.status(400).json({ error: 'validation', details: '첨부 주소가 올바르지 않습니다.' });
      return;
    }
    const row = getAttachment(db, sha256);
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const filePath = attachmentPath(filesDir, sha256);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'file_missing', details: '저장된 첨부 파일을 찾을 수 없습니다.' });
      return;
    }
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Content-Length', String(row.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store'); // 로그인해야 받는 그림: 공용 PC 캐시에 남기지 않는다
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      console.error('[richdocs] 첨부 스트림 오류:', err);
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
      else res.destroy();
    });
    stream.pipe(res);
  });

  return router;
}
