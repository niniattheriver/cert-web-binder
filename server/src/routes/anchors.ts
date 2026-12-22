/**
 * 앵커/매핑 라우트 (Day 2 API 계약, 설계서 §3.2·§3.3)
 * - POST   /api/anchors                          → 하이라이트 생성 (겹침 60% 제안·force·nudge·트랜잭션)
 * - POST   /api/anchors/image                    → 그림 판본: 그림 전체를 근거로 연결 (있던 근거가 있으면 문항만 더함)
 * - POST   /api/anchors/:id/confirm-image        → 그림 판본: 확인 필요로 넘어온 근거를 그림 전체로 확정
 * - POST   /api/anchors/:id/relocate             → 확인 필요 근거의 새 위치 지정 (같은 발췌, 문항 연결 유지).
 *   위치를 고른 버전(documentVersionId)이 있어야 하고(없으면 400), 근거의 버전과 다르면 409
 * - POST   /api/passages/:id/links               → 기존 passage에 문항 추가 (중복 무시)
 * - DELETE /api/passages/:id/links/:questionId   → 연결 해제 (마지막 링크 409 → ?confirm=1 soft-delete)
 *   두 요청 모두 화면이 본 버전(versionId: 본문 또는 ?versionId=)이 있어야 하고(없으면 400: 화면을 새로 고치라는 안내),
 *   그 버전이 현재 버전일 때만 바꾼다(아니면 409)
 * - GET    /api/docs/versions/:vid/anchors       → 판본 앵커 전체 + 연결 문항(연도 포함) + 현재 버전 여부
 * - GET    /api/passages/:id/target              → 검색 결과의 발췌를 열 자리(문서, 버전, 앵커). 지워졌으면 404
 * GET는 viewer 가능, 변경류는 editor 이상. docs 라우트와 독립 — /api에 단독 마운트 가능.
 */
import type Database from 'better-sqlite3';
import { Router } from 'express';
import { z } from 'zod';
import {
  confirmImageAnchor,
  createAnchorMapping,
  createWholeImageMapping,
  linkQuestionToPassage,
  relocateAnchor,
  STALE_LINK_MESSAGE,
  unlinkQuestionFromPassage,
} from '../anchors/service.js';
import { requireAuth, requireEditor } from '../middleware/auth.js';

const rectTuple = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const rectsSchema = z
  .array(
    z.object({
      page: z.number().int().min(1),
      rects: z.array(rectTuple).min(1),
    }),
  )
  .min(1);

const createAnchorSchema = z
  .object({
    documentVersionId: z.number().int().positive(),
    questionIds: z.array(z.number().int().positive()).min(1),
    quoteExact: z.string().min(1),
    quotePrefix: z.string().nullable().optional(),
    quoteSuffix: z.string().nullable().optional(),
    startOffset: z.number().int().min(0),
    endOffset: z.number().int().min(0),
    pageStart: z.number().int().min(1),
    pageEnd: z.number().int().min(1),
    // PDF 판본에만 필수(서비스가 판본 형식을 보고 검사한다). Word, Excel 같은 판본은 보내지 않는다
    rects: rectsSchema.nullable().optional(),
    label: z.string().nullable().optional(),
    color: z.string().min(1).optional(),
    geometryPrimary: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
    force: z.boolean().optional(),
  })
  .refine((v) => v.endOffset > v.startOffset, {
    message: 'endOffset은 startOffset보다 커야 합니다.',
  })
  .refine((v) => v.pageEnd >= v.pageStart, {
    message: 'pageEnd는 pageStart 이상이어야 합니다.',
  });

const relocateSchema = z
  .object({
    /** 화면에서 위치를 고른 버전 (다른 문서나 버전에서 고른 위치로 확정하는 것을 막는다) */
    documentVersionId: z.number().int().positive(),
    quoteExact: z.string().min(1),
    quotePrefix: z.string().nullable().optional(),
    quoteSuffix: z.string().nullable().optional(),
    startOffset: z.number().int().min(0),
    endOffset: z.number().int().min(0),
    pageStart: z.number().int().min(1),
    pageEnd: z.number().int().min(1),
    rects: rectsSchema.nullable().optional(),
  })
  .refine((v) => v.endOffset > v.startOffset, { message: 'endOffset은 startOffset보다 커야 합니다.' })
  .refine((v) => v.pageEnd >= v.pageStart, { message: 'pageEnd는 pageStart 이상이어야 합니다.' });

const linkSchema = z.object({
  questionId: z.number().int().positive(),
  /** 화면이 보고 있던 버전 (이전 버전 화면의 변경을 막는다) */
  versionId: z.number().int().positive(),
});

const VERSION_NOT_CURRENT_DETAILS =
  '이전 버전은 보기만 할 수 있어 근거 연결을 바꾸지 않았습니다. 현재 버전을 열어 다시 하세요.';

/** 어느 버전을 보고 바꾸는지 알 수 없는 요청(업데이트하기 전부터 열려 있던 화면)의 안내. 화면이 이 문장을 그대로 보인다 */
const VERSION_REQUIRED_DETAILS =
  '이 화면에서 본 문서 버전을 확인할 수 없어 근거 연결을 바꾸지 않았습니다. 화면을 새로 고친 뒤 다시 하세요.';

const wholeImageSchema = z.object({
  documentVersionId: z.number().int().positive(),
  questionIds: z.array(z.number().int().positive()).min(1),
  color: z.string().min(1).optional(),
});

/** ≤maxChars 자 미리보기 (초과 시 말줄임 포함 총 maxChars 자) */
function preview(s: string | null, maxChars: number): string | null {
  if (s === null) return null;
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars - 1) + '…';
}

interface AnchorListRow {
  anchor_id: number;
  passage_id: number;
  status: string;
  method: string | null;
  page_start: number | null;
  page_end: number | null;
  rects_json: string | null;
  quote_exact: string;
  quote_prefix: string | null;
  quote_suffix: string | null;
  start_offset: number | null;
  end_offset: number | null;
  page_label: string | null;
  geometry_primary: number;
  label: string | null;
  color: string;
}

interface AnchorQuestionRow {
  id: number;
  question_no: string;
  body: string;
  answer_plain: string | null;
  cycle_id: number | null;
  cycle_year: number | null;
  cycle_name: string | null;
}

export function createAnchorsRouter(db: Database.Database): Router {
  const router = Router();
  const auth = requireAuth(db);
  const editor = requireEditor(db);

  // ---------- POST /api/anchors ----------
  router.post('/anchors', editor, (req, res) => {
    const parsed = createAnchorSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const result = createAnchorMapping(db, parsed.data, req.user!.id);
    switch (result.kind) {
      case 'version_not_found':
        res.status(404).json({ error: 'not_found', details: '근거자료 버전이 존재하지 않습니다.' });
        return;
      case 'questions_not_found':
        res.status(400).json({
          error: 'validation',
          details: `존재하지 않는 문항입니다: ${result.missing.join(', ')}`,
        });
        return;
      case 'overlap':
        // 생성하지 않고 기존 하이라이트 제안 (§3.2 중복 방지 — "기존 하이라이트에 이 문항 추가")
        res.status(200).json({ overlap: result.overlap });
        return;
      case 'invalid':
        res.status(400).json({ error: 'validation', details: result.message });
        return;
      case 'created': {
        const body: Record<string, unknown> = {
          passageId: result.passageId,
          anchorId: result.anchorId,
        };
        if (result.nudge) body.nudge = result.nudge;
        res.status(201).json(body);
        return;
      }
      default:
        // 새 결과 종류를 추가하고 여기 처리를 빠뜨리면 요청이 응답 없이 멈춘다: 500 으로 끝낸다
        res.status(500).json({ error: 'internal' });
    }
  });

  // ---------- POST /api/anchors/image: 그림 전체를 근거로 ----------
  router.post('/anchors/image', editor, (req, res) => {
    const parsed = wholeImageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const result = createWholeImageMapping(db, parsed.data, req.user!.id);
    switch (result.kind) {
      case 'version_not_found':
        res.status(404).json({ error: 'not_found', details: '근거자료 버전이 존재하지 않습니다.' });
        return;
      case 'questions_not_found':
        res.status(400).json({
          error: 'validation',
          details: `존재하지 않는 문항입니다: ${result.missing.join(', ')}`,
        });
        return;
      case 'invalid':
        res.status(400).json({ error: 'validation', details: result.message });
        return;
      case 'created':
        res.status(201).json({ passageId: result.passageId, anchorId: result.anchorId, created: true });
        return;
      case 'linked':
        res.status(200).json({
          passageId: result.passageId,
          anchorId: result.anchorId,
          created: false,
          added: result.added,
        });
        return;
      default:
        res.status(500).json({ error: 'internal' });
    }
  });

  // ---------- POST /api/anchors/:id/confirm-image: 확인 필요 근거를 그림 전체로 확정 ----------
  router.post('/anchors/:id/confirm-image', editor, (req, res) => {
    const anchorId = Number(req.params.id);
    if (!Number.isInteger(anchorId) || anchorId <= 0) {
      res.status(400).json({ error: 'validation', details: '근거 ID가 올바르지 않습니다.' });
      return;
    }
    const result = confirmImageAnchor(db, anchorId, req.user!.id);
    switch (result.kind) {
      case 'not_found':
        res.status(404).json({ error: 'not_found', details: '근거가 존재하지 않습니다.' });
        return;
      case 'invalid':
        res.status(400).json({ error: 'validation', details: result.message });
        return;
      case 'confirmed':
        res.status(200).json({ ok: true, passageId: result.passageId, anchorId: result.anchorId });
        return;
      default:
        res.status(500).json({ error: 'internal' });
    }
  });

  // ---------- POST /api/anchors/:id/relocate: 확인 필요 근거의 새 위치 지정 (ANC-02) ----------
  router.post('/anchors/:id/relocate', editor, (req, res) => {
    const anchorId = Number(req.params.id);
    if (!Number.isInteger(anchorId) || anchorId <= 0) {
      res.status(400).json({ error: 'validation', details: '근거 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = relocateSchema.safeParse(req.body);
    if (!parsed.success) {
      const noVersion = parsed.error.issues.some((i) => i.path[0] === 'documentVersionId');
      res.status(400).json({ error: 'validation', details: noVersion ? VERSION_REQUIRED_DETAILS : parsed.error.issues });
      return;
    }
    const result = relocateAnchor(db, anchorId, parsed.data, req.user!.id);
    switch (result.kind) {
      case 'not_found':
        res.status(404).json({ error: 'not_found', details: '근거가 존재하지 않습니다.' });
        return;
      case 'version_mismatch':
        res.status(409).json({
          error: 'version_mismatch',
          details:
            '위치를 고른 문서 버전이 이 근거의 문서 버전과 달라 저장하지 않았습니다. 그 근거의 문서를 열어 새 위치를 다시 지정하세요.',
        });
        return;
      case 'not_current':
        res.status(409).json({ error: 'version_not_current', details: VERSION_NOT_CURRENT_DETAILS });
        return;
      case 'not_pending':
        res.status(409).json({
          error: 'not_pending',
          details: '이미 위치가 확인된 근거입니다. 화면을 새로 고쳐 지금 상태를 확인하세요.',
        });
        return;
      case 'invalid':
        res.status(400).json({ error: 'validation', details: result.message });
        return;
      case 'relocated':
        res.status(200).json({
          ok: true,
          passageId: result.passageId,
          anchorId: result.anchorId,
          questions: result.questions,
        });
        return;
      default:
        res.status(500).json({ error: 'internal' });
    }
  });

  // ---------- POST /api/passages/:id/links ----------
  router.post('/passages/:id/links', editor, (req, res) => {
    const passageId = Number(req.params.id);
    if (!Number.isInteger(passageId)) {
      res.status(400).json({ error: 'validation', details: '하이라이트 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = linkSchema.safeParse(req.body);
    if (!parsed.success) {
      const noVersion = parsed.error.issues.some((i) => i.path[0] === 'versionId');
      res.status(400).json({ error: 'validation', details: noVersion ? VERSION_REQUIRED_DETAILS : parsed.error.issues });
      return;
    }
    const result = linkQuestionToPassage(db, passageId, parsed.data.questionId, req.user!.id, {
      versionId: parsed.data.versionId,
    });
    switch (result.kind) {
      case 'passage_not_found':
        res.status(404).json({ error: 'not_found', details: '하이라이트가 존재하지 않습니다.' });
        return;
      case 'question_not_found':
        res.status(400).json({ error: 'validation', details: '문항이 존재하지 않습니다.' });
        return;
      case 'version_not_current':
        res.status(409).json({ error: 'version_not_current', details: STALE_LINK_MESSAGE });
        return;
      case 'anchor_needs_review':
        res.status(409).json({
          error: 'anchor_needs_review',
          details:
            '이 근거는 현재 버전에서 위치를 다시 확인해야 합니다. 문서 화면에서 위치를 먼저 확인한 뒤 문항을 이으세요.',
        });
        return;
      case 'duplicate':
        res.status(200).json({ ok: true, duplicate: true });
        return;
      case 'linked':
        res.status(201).json({ ok: true, sort: result.sort });
        return;
    }
  });

  // ---------- DELETE /api/passages/:id/links/:questionId ----------
  router.delete('/passages/:id/links/:questionId', editor, (req, res) => {
    const passageId = Number(req.params.id);
    const questionId = Number(req.params.questionId);
    if (!Number.isInteger(passageId) || !Number.isInteger(questionId)) {
      res.status(400).json({ error: 'validation', details: 'ID가 올바르지 않습니다.' });
      return;
    }
    const confirm = req.query.confirm === '1';
    const versionId = Number(req.query.versionId);
    if (!Number.isInteger(versionId) || versionId <= 0) {
      res.status(400).json({ error: 'validation', details: VERSION_REQUIRED_DETAILS });
      return;
    }
    const result = unlinkQuestionFromPassage(db, passageId, questionId, req.user!.id, confirm, { versionId });
    switch (result.kind) {
      case 'version_not_current':
        res.status(409).json({ error: 'version_not_current', details: VERSION_NOT_CURRENT_DETAILS });
        return;
      case 'passage_not_found':
        res.status(404).json({ error: 'not_found', details: '하이라이트가 존재하지 않습니다.' });
        return;
      case 'link_not_found':
        res.status(404).json({ error: 'not_found', details: '연결이 존재하지 않습니다.' });
        return;
      case 'last_link':
        res.status(409).json({ error: 'last_link', requiresConfirm: true });
        return;
      case 'unlinked':
        res.status(200).json({ ok: true, passageDeleted: result.passageDeleted });
        return;
    }
  });

  // ---------- GET /api/passages/:id/target ----------
  // 검색 결과의 하이라이트(발췌)를 열 자리 (ANC-10). 예전 화면은 모든 문서의 앵커를 차례로 훑고, 못 찾으면 제목이
  // 같은 다른 문서를 열었다. 발췌 번호로 한 번에 정하고, 발췌나 문서가 지워졌으면 404 로 다시 검색하라고 한다.
  // 현재 버전의 앵커를 먼저, 없으면 가장 최근 버전의 앵커(이전 버전 보기)를 준다
  router.get('/passages/:id/target', auth, (req, res) => {
    const passageId = Number(req.params.id);
    if (!Number.isInteger(passageId) || passageId <= 0) {
      res.status(400).json({ error: 'validation', details: '하이라이트 번호가 올바르지 않습니다.' });
      return;
    }
    const p = db
      .prepare(
        `SELECT p.document_id FROM visible_passage p
         JOIN document d ON d.id = p.document_id AND d.deleted_at IS NULL
         WHERE p.id = ?`,
      )
      .get(passageId) as { document_id: number } | undefined;
    if (!p) {
      res.status(404).json({
        error: 'not_found',
        details: '이 하이라이트는 그사이 지워졌거나 바뀌었습니다. 검색을 다시 해 주세요.',
      });
      return;
    }
    const a = db
      .prepare(
        `SELECT pa.id, pa.document_version_id, pa.status, dv.is_current
         FROM passage_anchor pa
         JOIN document_version dv ON dv.id = pa.document_version_id AND dv.document_id = ?
         WHERE pa.passage_id = ?
         ORDER BY dv.is_current DESC, dv.id DESC
         LIMIT 1`,
      )
      .get(p.document_id, passageId) as
      | { id: number; document_version_id: number; status: string; is_current: number }
      | undefined;
    res.json({
      documentId: p.document_id,
      versionId: a?.document_version_id ?? null,
      anchorId: a?.id ?? null,
      status: a?.status ?? null,
      isCurrent: a ? a.is_current === 1 : null,
    });
  });

  // ---------- GET /api/docs/versions/:vid/anchors ----------
  router.get('/docs/versions/:vid/anchors', auth, (req, res) => {
    const versionId = Number(req.params.vid);
    if (!Number.isInteger(versionId)) {
      res.status(400).json({ error: 'validation', details: '버전 ID가 올바르지 않습니다.' });
      return;
    }
    const version = db
      .prepare(`SELECT dv.id, dv.file_kind, dv.page_count, dv.is_current FROM document_version dv
                JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL WHERE dv.id = ?`)
      .get(versionId) as
      | { id: number; file_kind: string; page_count: number | null; is_current: number }
      | undefined;
    if (!version) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const rows = db
      .prepare(
        `SELECT pa.id AS anchor_id, pa.passage_id, pa.status, pa.method,
                pa.page_start, pa.page_end, pa.rects_json, pa.quote_exact, pa.geometry_primary,
                pa.quote_prefix, pa.quote_suffix, pa.start_offset, pa.end_offset,
                (SELECT pt.label FROM page_text pt
                  WHERE pt.document_version_id = pa.document_version_id AND pt.page_no = pa.page_start) AS page_label,
                p.label, p.color
         FROM passage_anchor pa
         JOIN visible_passage p ON p.id = pa.passage_id
         WHERE pa.document_version_id = ?
         ORDER BY COALESCE(pa.page_start, 1000000), COALESCE(pa.start_offset, 0), pa.id`,
      )
      .all(versionId) as AnchorListRow[];

    // 문항의 연도(주기)도 싣는다: 이월된 문항은 번호와 본문이 같아 연도 없이는 구별할 수 없다(UI-01)
    const questionsStmt = db.prepare(
      `SELECT q.id, q.question_no, q.body, q.answer_plain,
              cy.id AS cycle_id, cy.year AS cycle_year, cy.name AS cycle_name
       FROM question_passage qp
       JOIN question q ON q.id = qp.question_id AND q.deleted_at IS NULL
       LEFT JOIN category c ON c.id = q.category_id
       LEFT JOIN cycle cy ON cy.id = c.cycle_id
       WHERE qp.passage_id = ? AND qp.deleted_at IS NULL
       ORDER BY qp.sort, q.question_no`,
    );

    // PDF 외 판본은 rects 가 없다: 화면은 startOffset/endOffset(정본 글자 기준)으로 위치를 찾는다
    res.json({
      fileKind: version.file_kind,
      pageCount: version.page_count,
      isCurrent: version.is_current === 1, // 이전 버전 화면은 연결을 바꾸는 단추를 숨긴다(ANC-03)
      anchors: rows.map((r) => ({
        anchorId: r.anchor_id,
        passageId: r.passage_id,
        status: r.status,
        method: r.method,
        pageStart: r.page_start,
        pageEnd: r.page_end,
        rects: r.rects_json ? (JSON.parse(r.rects_json) as unknown) : null,
        quote: r.quote_exact,
        quotePrefix: r.quote_prefix,
        quoteSuffix: r.quote_suffix,
        startOffset: r.start_offset,
        endOffset: r.end_offset,
        pageLabel: r.page_label, // 시작 쪽 이름표: 엑셀 시트 이름, '슬라이드 N', '구간 N' (없으면 null)
        label: r.label,
        color: r.color,
        geometryPrimary: r.geometry_primary === 1,
        questions: (questionsStmt.all(r.passage_id) as AnchorQuestionRow[]).map((q) => ({
          id: q.id,
          questionNo: q.question_no,
          bodyPreview: preview(q.body, 60),
          answerPreview: preview(q.answer_plain, 60),
          cycleId: q.cycle_id,
          year: q.cycle_year,
          cycleName: q.cycle_name,
        })),
      })),
    });
  });

  return router;
}
