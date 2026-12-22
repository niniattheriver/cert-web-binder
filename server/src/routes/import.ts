/**
 * 문항 PDF 인입 라우트 — API 계약:
 *   GET /api/import/question-pdfs?year=          → 연도별 인증문항 파일
 *   DELETE /api/import/question-pdfs             → 확인한 파일과 문항 숨기기
 *   POST /api/import/question-pdfs               (multipart files[]) → 드라이런
 *   POST /api/import/question-pdfs/:batchId/commit {mode}            → 커밋
 *     (미리보기 뒤 같은 분야가 바뀌었으면 409 stale_preview, 취소/만료한 미리보기는 400 preview_discarded,
 *      표지와 이름이 다른 분야로 가져오는데 확인하지 않은 미리보기는 400 category_unconfirmed)
 *   DELETE /api/import/question-pdfs/:batchId                       → 실행하지 않은 미리보기 취소
 *   서버 PC 저장 공간이 부족하면 셋 다 507 storage_full (다른 저장 라우트와 같은 문장)
 *
 * 마운트: index.ts 가 이 라우터를 requireEditor 아래 /api/import 에 마운트한다.
 * 여기서는 세션 유무만 확인하는 자체 가드 1줄(이중 안전망) — 권한(403)은 마운트 측 책임.
 */
import { Router } from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import { z } from 'zod';
import { db } from '../db/index.js';
import { dataDir } from '../config.js';
import { capContentLength } from '../middleware/body-cap.js';
import { sendIfStorageFull } from '../middleware/storage-error.js';
import { EncryptedPdfError, InvalidPdfError } from '../pdf/extract.js';
import { EDITION_YEAR_MAX, EDITION_YEAR_MIN } from '../pdf/question-parser/patterns.js';
import { deleteQuestionPdfs, listQuestionPdfs } from '../import/question-pdf-files.js';
import {
  BatchNotFoundError,
  CategoryUnconfirmedError,
  ImportInputError,
  PreviewDiscardedError,
  StalePreviewError,
  commitBatch,
  discardPreview,
  dryRunFromFiles,
} from '../import/question-pdf-service.js';

const router = Router();

/** 세션 사용자 id: 인증 미들웨어와 타입을 엮지 않고 안전하게 읽는다. */
function sessionUserId(req: Request): number | null {
  const s = (req as Request & { session?: { userId?: unknown } }).session;
  return typeof s?.userId === 'number' ? s.userId : null;
}

// 미인증 401 가드 (계약: 미인증 401 {error:'unauthorized'})
router.use((req, res, next) => {
  if (sessionUserId(req) === null) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
});

const yearSchema = z.number().int().min(EDITION_YEAR_MIN).max(EDITION_YEAR_MAX);
router.get('/question-pdfs', (req, res) => {
  const year = z.string().regex(/^\d{4}$/).transform(Number).pipe(yearSchema)
    .or(z.literal('practice')).safeParse(req.query.year);
  if (!year.success) {
    res.status(400).json({ error: 'validation', details: '연도를 다시 선택해 주세요.' });
    return;
  }
  res.json(listQuestionPdfs(db, year.data));
});

const deleteSchema = z.object({
  year: yearSchema.or(z.literal('practice')),
  cycleId: z.number().int().positive(),
  files: z.array(z.object({ id: z.number().int().positive(), version: z.string().length(64) })).min(1),
});
router.delete('/question-pdfs', (req, res) => {
  const selection = deleteSchema.safeParse(req.body);
  if (!selection.success) {
    res.status(400).json({ error: 'validation', details: '목록을 새로 고친 뒤 삭제할 파일을 다시 선택해 주세요.' });
    return;
  }
  const outcome = deleteQuestionPdfs(db, sessionUserId(req)!, selection.data);
  if (outcome === 'frozen') {
    res.status(403).json({ error: 'frozen', details: '동결된 연도의 문항 파일은 삭제할 수 없습니다.' });
    return;
  }
  if (outcome === 'changed') {
    res.status(409).json({ error: 'changed', details: '목록을 연 뒤 자료가 바뀌어 삭제하지 않았습니다. 새로 확인해 주세요.' });
    return;
  }
  res.json({ deleted: selection.data.files.length });
});

// multer: 메모리 저장, 파일당 32MB·최대 16파일(실물 분야 PDF는 0.7~1.5MB×연 14부 — 여유 20배).
// 파일당×파일수 최악 합(512MB)이 곧 메모리 상한이 되도록 잡았고, Content-Length 선검사는
// 그 이전에 과대 요청을 거절하는 1차 방어선이다(Content-Length 없는 청크 전송도 multer 한도로 상한).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024, files: 16 },
});
const IMPORT_REQUEST_CAP = 512 * 1024 * 1024;

/** multer(busboy)는 파일명을 latin1로 디코드한다 — 한글 파일명 UTF-8 복원 */
function decodeFileName(name: string): string {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

function isPdf(f: Express.Multer.File): boolean {
  return (
    f.mimetype === 'application/pdf' ||
    decodeFileName(f.originalname).toLowerCase().endsWith('.pdf')
  );
}

// -- 드라이런 ---------------------------------------------------------------
router.post('/question-pdfs', capContentLength(IMPORT_REQUEST_CAP), (req, res) => {
  upload.array('files', 16)(req, res, (err?: unknown) => {
    if (err) {
      res.status(400).json({
        error: 'upload_error',
        details: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    void handleDryRun(req, res);
  });
});

// multipart 텍스트 필드: year(대상 연도, 선택) + carry(전년도 이월 여부, 기본 켬)
//   + confirm(표지와 이름이 다르지만 같은 분야가 맞다고 확인한 것: 앞 미리보기의 nameConflict.key, 여러 번 줄 수 있음)
const confirmKey = z.string().max(200);
const dryRunFieldsSchema = z.object({
  year: z.coerce.number().int().min(EDITION_YEAR_MIN).max(EDITION_YEAR_MAX).optional(),
  carry: z.enum(['1', '0']).default('1'),
  confirm: z.union([confirmKey.transform((v) => [v]), z.array(confirmKey).max(16)]).default([]),
});

async function handleDryRun(req: Request, res: Response): Promise<void> {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      res.status(400).json({ error: 'validation', details: 'files[]에 PDF 파일을 1개 이상 첨부하세요.' });
      return;
    }
    const notPdf = files.filter((f) => !isPdf(f));
    if (notPdf.length > 0) {
      res.status(400).json({
        error: 'invalid_file_type',
        details: `PDF가 아닌 파일: ${notPdf.map((f) => decodeFileName(f.originalname)).join(', ')}`,
      });
      return;
    }
    const fields = dryRunFieldsSchema.safeParse(req.body ?? {});
    if (!fields.success) {
      res.status(400).json({
        error: 'validation',
        details: 'year는 2000~2100 사이 연도, carry는 1 또는 0, confirm은 미리보기가 준 확인 값이어야 합니다.',
      });
      return;
    }
    const result = await dryRunFromFiles(
      db,
      files.map((f) => ({ name: decodeFileName(f.originalname), buffer: f.buffer })),
      sessionUserId(req),
      { year: fields.data.year, carry: fields.data.carry === '1', confirmed: fields.data.confirm },
    );
    res.json(result);
  } catch (err) {
    if (err instanceof EncryptedPdfError || err instanceof InvalidPdfError) {
      res.status(400).json({ error: 'invalid_pdf', details: err.message });
      return;
    }
    // 연도가 다른 파일이 섞임, 같은 분야 파일이 둘 등: 사람이 고칠 수 있는 입력 문제
    if (err instanceof ImportInputError) {
      res.status(400).json({ error: 'invalid_input', details: err.message });
      return;
    }
    if (sendIfStorageFull(res, err, '문항 PDF 미리보기')) return;
    console.error('[import] 드라이런 실패:', err);
    res.status(500).json({ error: 'internal' });
  }
}

// -- 커밋 -------------------------------------------------------------------
const commitBodySchema = z.object({
  mode: z.enum(['overwrite', 'keep_existing', 'reingest']),
});

router.post('/question-pdfs/:batchId/commit', async (req, res) => {
  try {
    const batchId = Number(req.params.batchId);
    if (!Number.isInteger(batchId) || batchId <= 0) {
      res.status(400).json({ error: 'validation', details: 'batchId가 올바르지 않습니다.' });
      return;
    }
    const parsed = commitBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'validation',
        details: "mode는 'overwrite' / 'keep_existing' / 'reingest' 중 하나여야 합니다.",
      });
      return;
    }
    const result = await commitBatch(db, batchId, parsed.data.mode, sessionUserId(req), {
      backupDir: path.join(dataDir, 'backups'),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof BatchNotFoundError) {
      res.status(400).json({ error: 'batch_not_found', details: err.message });
      return;
    }
    // 취소했거나 하루가 지난 미리보기: 다시 올려야 한다
    if (err instanceof PreviewDiscardedError) {
      res.status(400).json({ error: 'preview_discarded', details: err.message });
      return;
    }
    if (err instanceof CategoryUnconfirmedError) {
      res.status(400).json({ error: 'category_unconfirmed', details: err.message });
      return;
    }
    // 미리보기 뒤에 다른 가져오기가 같은 분야를 바꿨다: 아무것도 쓰지 않았다
    if (err instanceof StalePreviewError) {
      res.status(409).json({ error: 'stale_preview', details: err.message });
      return;
    }
    if (sendIfStorageFull(res, err, '문항 PDF 가져오기 실행')) return;
    console.error('[import] 커밋 실패:', err);
    res.status(500).json({ error: 'internal' });
  }
});

// -- 미리보기 취소: 실행하지 않은 미리보기의 문항 전문을 지운다(이미 실행한 배치는 그대로) ----------------
router.delete('/question-pdfs/:batchId', (req, res) => {
  const batchId = Number(req.params.batchId);
  if (!Number.isInteger(batchId) || batchId <= 0) {
    res.status(400).json({ error: 'validation', details: 'batchId가 올바르지 않습니다.' });
    return;
  }
  try {
    res.json({ discarded: discardPreview(db, batchId, sessionUserId(req)) });
  } catch (err) {
    if (sendIfStorageFull(res, err, '문항 PDF 미리보기 취소')) return;
    console.error('[import] 미리보기 취소 실패:', err);
    res.status(500).json({ error: 'internal' });
  }
});

export default router;
