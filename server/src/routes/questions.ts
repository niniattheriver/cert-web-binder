/**
 * 문항·분야 라우트 (API 계약)
 * - GET  /api/bootstrap                 → user·settings·activeCycle·분야 카드 집계
 * - GET  /api/categories/:id/questions  → 분야 문항 목록 (sort_key 순)
 * - GET  /api/questions/:id             → 문항 전 필드 + category + rowVersion
 * - PATCH /api/questions/:id            → 낙관적 잠금(409) + 채점 검증 + change_log
 * - GET  /api/questions/:id/evidence    → 근거 칩 통합 목록 (passage ∪ richdoc, sort 정렬)
 * - PATCH /api/questions/:id/evidence   → 근거 칩 순서/메모 갱신
 * GET류는 viewer 가능, PATCH는 editor 이상.
 */
import type Database from 'better-sqlite3';
import { Router } from 'express';
import { z } from 'zod';
import { getEvidenceItems, updateEvidence } from '../anchors/evidence.js';
import { logChange } from '../db/change-log.js';
import { getActiveCycle, type ActiveCycle } from '../db/cycles.js';
import { getSettings } from '../db/settings.js';
import { countedMaxSql, countedScoreSql, gradedSql, gradingOf, gradingStateSql, leafSumMismatchSql } from '../domain/completion.js';
import { createSaveOrder, sentOrderFields } from '../domain/save-order.js';
import { validateScoring } from '../domain/scoring.js';
import { questionHash, sawScore, scoringHash, seenScoreFields } from '../domain/seen-question.js';
import { requireAuth, requireEditor } from '../middleware/auth.js';

// ---------- 공용 조회 ----------

// 현재 주기 해석은 db/cycles.ts 가 단일 원천 — 기존 import 경로 호환을 위해 재수출한다.
export { getActiveCycle, type ActiveCycle } from '../db/cycles.js';

/**
 * ?cycle= 파라미터 해석 — 미지정이면 현재 주기, 지정 시 존재하는 주기 id만 허용.
 * ok=false 는 라우트가 400 {error:'잘못된 주기입니다.'} 로 응답한다.
 */
export function resolveCycleParam(
  db: Database.Database,
  raw: unknown,
): { ok: true; cycle: ActiveCycle | null } | { ok: false } {
  if (raw === undefined) return { ok: true, cycle: getActiveCycle(db) };
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return { ok: false };
  const cycle = db
    .prepare('SELECT id, name, status, year FROM cycle WHERE id = ? AND deleted_at IS NULL')
    .get(id) as ActiveCycle | undefined;
  if (!cycle) return { ok: false };
  return { ok: true, cycle };
}

interface QuestionRow {
  id: number;
  category_id: number;
  question_no: string;
  sort_key: number;
  body: string;
  answer_json: string | null;
  answer_plain: string | null;
  max_score: number | null;
  allow_na: number;
  answer_choice: 'yes' | 'no' | 'na' | null;
  score: number | null;
  score_autofilled: number;
  scoring_mode: 'simple' | 'composite' | 'auto';
  score_overridden: number;
  chapter_major: string | null;
  chapter_minor: string | null;
  findings_text: string | null;
  question_type: 'core' | 'required' | 'basic' | null;
  grade_symbol: string | null;
  revision_status: string | null;
  revision_note: string | null;
  needs_recheck: number;
  auto_candidate: number;
  carried_from_id: number | null;
  reviewed: number;
  row_version: number;
  updated_at: string;
  updated_by: number | null;
  deleted_at: string | null;
}

interface CategoryRow {
  id: number;
  code: string;
  name: string;
}

/** 문항 상세 페이로드 (GET·PATCH 갱신본·409 server 공용) */
function fullQuestionPayload(db: Database.Database, id: number): Record<string, unknown> | null {
  const row = db
    .prepare('SELECT * FROM question WHERE id = ? AND deleted_at IS NULL')
    .get(id) as QuestionRow | undefined;
  if (!row) return null;
  const cat = db
    .prepare('SELECT id, code, name, cycle_id FROM category WHERE id = ?')
    .get(row.category_id) as CategoryRow & { cycle_id: number };
  // breadcrumb 이 연도 대시보드(/y/연도)로 링크할 수 있게 주기 정보를 함께 내려준다 (v1.5.4)
  const cycle =
    (db.prepare('SELECT id, name, year FROM cycle WHERE id = ?').get(cat.cycle_id) as
      | { id: number; name: string; year: number | null }
      | undefined) ?? null;
  const updatedByName = row.updated_by
    ? ((db.prepare('SELECT display_name FROM user WHERE id = ?').get(row.updated_by) as
        | { display_name: string }
        | undefined)?.display_name ?? null)
    : null;
  // 연차 이월 왕복 링크: 전년도 문항(carried_from)과, 이 문항을 물려받은 이후 연도 문항(최신 1건)
  const carriedFrom = row.carried_from_id
    ? ((db
        .prepare(
          `SELECT cy.year FROM question q2
           JOIN category c2 ON c2.id = q2.category_id
           JOIN cycle cy ON cy.id = c2.cycle_id
           WHERE q2.id = ? AND q2.deleted_at IS NULL`,
        )
        .get(row.carried_from_id) as { year: number | null } | undefined) ?? null)
    : null;
  const carriedTo =
    (db
      .prepare(
        `SELECT q2.id, cy.year FROM question q2
         JOIN category c2 ON c2.id = q2.category_id
         JOIN cycle cy ON cy.id = c2.cycle_id
         WHERE q2.carried_from_id = ? AND q2.deleted_at IS NULL
         ORDER BY cy.year DESC, q2.id DESC LIMIT 1`,
      )
      .get(row.id) as { id: number; year: number | null } | undefined) ?? null;
  return {
    id: row.id,
    questionNo: row.question_no,
    sortKey: row.sort_key,
    body: row.body,
    answerJson: row.answer_json,
    answerPlain: row.answer_plain,
    maxScore: row.max_score,
    allowNa: row.allow_na === 1,
    answerChoice: row.answer_choice,
    score: row.score,
    scoreAutofilled: row.score_autofilled === 1,
    scoringMode: row.scoring_mode,
    scoreOverridden: row.score_overridden === 1,
    // 채점 상태(none, partial, done): 목록, 레일, 대시보드와 같은 정의(domain/completion.ts, CS-09)
    grading: gradingOf(db, row.id),
    // 화면이 본 문항과 채점의 확인값: 점수, 검토완료 저장에 되돌려 보내고, 채점 패널이 제 내용과 견준다
    questionHash: questionHash(row),
    scoringHash: scoringHash(db, row),
    chapterMajor: row.chapter_major,
    chapterMinor: row.chapter_minor,
    findingsText: row.findings_text,
    questionType: row.question_type,
    gradeSymbol: row.grade_symbol,
    revisionStatus: row.revision_status,
    revisionNote: row.revision_note,
    needsRecheck: row.needs_recheck === 1,
    autoCandidate: row.auto_candidate === 1,
    carriedFromId: carriedFrom ? row.carried_from_id : null,
    carriedFromYear: carriedFrom?.year ?? null,
    carriedToId: carriedTo?.id ?? null,
    carriedToYear: carriedTo?.year ?? null,
    reviewed: row.reviewed === 1,
    rowVersion: row.row_version,
    updatedAt: row.updated_at,
    updatedByName,
    category: { id: cat.id, code: cat.code, name: cat.name },
    cycle,
  };
}

// ---------- PATCH 입력 ----------

/** 화면이 보냈지만 답을 받지 못한 글과, 보낼 때 화면이 알던 판 */
const sentTextsSchema = z.array(z.object({ text: z.string().nullable(), rowVersion: z.number().int().min(1) })).max(10);

const answerChoiceSchema = z.enum(['yes', 'no', 'na']);

const patchSchema = z.object({
  rowVersion: z.number().int().min(1),
  answerChoice: answerChoiceSchema.nullable().optional(),
  score: z.number().nullable().optional(),
  scoreAutofilled: z.boolean().optional(), // 예→만점 자동 채움 후 미확인 (Phase 2 — UI 액션 전용)
  findingsText: z.string().nullable().optional(),
  answerJson: z.unknown().optional(),
  answerPlain: z.string().nullable().optional(),
  reviewed: z.boolean().optional(),
  // 글 칸 기준값(v1.7.2): 화면의 초안이 기준으로 삼은 서버 값. 보내면 판이 맞아도 지금 값과 다를 때 409
  baseFindingsText: z.string().nullable().optional(),
  baseAnswerPlain: z.string().nullable().optional(),
  // 답을 받지 못한 앞 저장(보내는 중에 탭을 닫거나 새로 고침, 연결 끊김). 들어갔으면 그 값이 기준값이다(compareField)
  sentFindingsText: sentTextsSchema.optional(),
  sentAnswerPlain: sentTextsSchema.optional(),
  // 점수, 검토완료의 기준값: 앞 저장의 답(새 판)을 받지 못한 채 보낼 때 싣는다
  baseAnswerChoice: answerChoiceSchema.nullable().optional(),
  baseScore: z.number().nullable().optional(),
  baseScoreAutofilled: z.boolean().optional(),
  baseReviewed: z.boolean().optional(),
  sentScores: z
    .array(
      z.object({
        answerChoice: answerChoiceSchema.nullable(),
        score: z.number().nullable(),
        scoreAutofilled: z.boolean().optional(),
        rowVersion: z.number().int().min(1),
      }),
    )
    .max(10)
    .optional(),
  sentReviewed: z.array(z.object({ reviewed: z.boolean(), rowVersion: z.number().int().min(1) })).max(10).optional(),
  // 점수, 검토완료를 고를 때 화면이 본 문항 내용의 확인값과, 검토완료를 켤 때 본 점수(domain/seen-question.ts)
  questionHash: z.string().optional(),
  ...seenScoreFields,
  ...sentOrderFields,
});
type QuestionPatchBody = z.infer<typeof patchSchema>;

/** 저장 한 번이 바꾸는 칸. 점수는 선택, 점수, 확정 여부를 한 칸으로 본다 */
type SavedField = 'score' | 'reviewed' | 'findingsText' | 'answerPlain';

function savedFieldsOf(body: QuestionPatchBody): SavedField[] {
  const scored = 'answerChoice' in body || 'score' in body || 'scoreAutofilled' in body;
  return [...(scored ? (['score'] as const) : []), ...(['reviewed', 'findingsText', 'answerPlain'] as const).filter((f) => f in body)];
}

type Value = string | number | null;

/** 저장이 바꾸는 칸 하나를 견줄 값들. 값의 차례는 keys 와 같다 */
interface FieldSave {
  field: SavedField;
  /** 변경 기록(change_log)에서 이 칸을 이루는 이름 */
  keys: string[];
  now: Value[];
  next: Value[];
  /** 화면의 초안이 기준으로 삼은 서버 값. 보내지 않은 것은 undefined */
  base: (Value | undefined)[];
  /** 화면이 보냈지만 답을 받지 못한 앞 저장과, 보낼 때 화면이 알던 판 */
  sent: { value: (Value | undefined)[]; rowVersion: number }[];
}

function fieldSaveOf(field: SavedField, body: QuestionPatchBody, row: QuestionRow): FieldSave {
  const flag = (v: boolean) => (v ? 1 : 0);
  const flagIfSent = (v: boolean | undefined) => (v === undefined ? undefined : flag(v));
  if (field === 'score') {
    return {
      field,
      keys: ['answerChoice', 'score', 'scoreAutofilled'],
      now: [row.answer_choice, row.score, row.score_autofilled],
      next: [
        body.answerChoice === undefined ? row.answer_choice : body.answerChoice,
        body.score === undefined ? row.score : body.score,
        flagIfSent(body.scoreAutofilled) ?? row.score_autofilled,
      ],
      base: [body.baseAnswerChoice, body.baseScore, flagIfSent(body.baseScoreAutofilled)],
      sent: (body.sentScores ?? []).map((x) => ({
        value: [x.answerChoice, x.score, flagIfSent(x.scoreAutofilled)],
        rowVersion: x.rowVersion,
      })),
    };
  }
  if (field === 'reviewed') {
    return {
      field,
      keys: ['reviewed'],
      now: [row.reviewed],
      next: [flag(body.reviewed!)],
      base: [flagIfSent(body.baseReviewed)],
      sent: (body.sentReviewed ?? []).map((x) => ({ value: [flag(x.reviewed)], rowVersion: x.rowVersion })),
    };
  }
  const findings = field === 'findingsText';
  return {
    field,
    keys: [field],
    now: [findings ? row.findings_text : row.answer_plain],
    next: [body[field] ?? null],
    base: [findings ? body.baseFindingsText : body.baseAnswerPlain],
    sent: ((findings ? body.sentFindingsText : body.sentAnswerPlain) ?? []).map((x) => ({ value: [x.text], rowVersion: x.rowVersion })),
  };
}

const evidencePatchSchema = z.object({
  items: z
    .array(
      z.object({
        type: z.enum(['passage', 'richdoc']),
        passageId: z.number().int().positive().optional(),
        richDocId: z.number().int().positive().optional(),
        // 메모만 고칠 때는 보내지 않는다: 없으면 지금 순번을 그대로 둔다(v1.7.2)
        sort: z.number().int().optional(),
        note: z.string().nullable().optional(),
      }),
    )
    .min(1),
});

/** 보내지 않은 기준값(undefined)은 보지 않고, null 과 빈 글은 같은 값으로 본다(화면은 null 을 빈 칸으로 보여 준다) */
function sameValue(a: (Value | undefined)[], b: Value[]): boolean {
  return a.every((v, i) => v === undefined || (v ?? '') === (b[i] ?? ''));
}

interface LoggedSave {
  actorId: number | null;
  name: string | null;
  at: string;
  rowVersion: number;
  value: Value[];
}

/** 이 칸(keys)을 바꾼 저장(최근 것부터). sinceVersion 뒤의 것만, limit 건까지(음수면 모두). 변경 기록에서 읽는다 */
function loggedSaves(
  db: Database.Database,
  questionId: number,
  keys: string[],
  sinceVersion: number,
  limit: number,
): LoggedSave[] {
  const valueIn = (doc: string) => `json_array(${keys.map((k) => `json_extract(l.${doc}, '$.${k}')`).join(', ')})`;
  const rows = db
    .prepare(
      `SELECT l.actor_id AS actorId, u.display_name AS name, l.ts AS at,
              json_extract(l.after_json, '$.rowVersion') AS rowVersion, ${valueIn('after_json')} AS value
       FROM change_log l LEFT JOIN user u ON u.id = l.actor_id
       WHERE l.entity = 'question' AND l.entity_id = @questionId AND l.action = 'update'
         AND ${valueIn('before_json')} <> ${valueIn('after_json')}
         AND json_extract(l.after_json, '$.rowVersion') > @sinceVersion
       ORDER BY l.ts DESC, l.id DESC LIMIT @limit`,
    )
    .all({ questionId, sinceVersion, limit }) as (Omit<LoggedSave, 'value'> & { value: string })[];
  return rows.map((r) => ({ ...r, value: JSON.parse(r.value) as Value[] }));
}

/**
 * 이 글 칸을 마지막으로 바꾼 사람과 때(비교 창이 '누가 먼저 저장했는지' 적는 데 쓴다, V1-EDIT-01). question.updated_by 는 그 뒤
 * 점수나 검토완료만 바꾼 사람일 수 있다. 기록이 없으면 null
 */
function lastTextSave(
  db: Database.Database,
  questionId: number,
  field: SavedField,
): { id: number | null; name: string | null; at: string } | null {
  const last = loggedSaves(db, questionId, [field], 0, 1)[0];
  return last ? { id: last.actorId, name: last.name, at: last.at } : null;
}

/**
 * 칸 하나의 저장을 지금 값과 견준다(CS-01/PRE-11, V1-EDIT-02).
 *  - stale: 지금 값이 이 초안의 기준값과 다르다. 다른 사람이 바꿨으니 409
 *  - stored: 보내려는 값이 앞서 보낸 저장으로 이미 들어갔었다(닫은 탭을 되살려 다시 보낸 경우). 그 뒤 다른 사람이 고치거나
 *    지웠으면 되살리지 않는다: 이 칸은 그대로 두고 지금 값을 돌려준다
 *    같은 점수를 다른 사람이 먼저 확정해 둔 것에 자동으로 채운 만점을 보낸 경우도 같다: 확정을 되돌리지 않는다
 *  - ok: 써도 된다(기준값을 보내지 않은 저장은 판으로만 확인한다)
 * 화면이 답을 받지 못한 앞 저장이 실제로 들어갔으면 그 값이 이 초안의 기준값이다. 들어갔는지는 변경 기록으로 확인한다: 지금
 * 값만 보면, 내 저장이 들어간 뒤 다른 사람이 옛 값으로 되돌려 놓은 것을 알 수 없다.
 */
function compareField(db: Database.Database, questionId: number, userId: number, f: FieldSave): 'ok' | 'stale' | 'stored' {
  if (f.base.every((v) => v === undefined) || sameValue(f.next, f.now)) return 'ok';
  const landed =
    f.sent.length === 0
      ? undefined
      : loggedSaves(db, questionId, f.keys, Math.min(...f.sent.map((x) => x.rowVersion)), -1).find(
          (t) => t.actorId === userId && f.sent.some((x) => t.rowVersion > x.rowVersion && sameValue(x.value, t.value)),
        );
  if (landed && sameValue(f.next, landed.value)) return 'stored';
  if (sameValue(landed ? landed.value : f.base, f.now)) return 'ok';
  // 선택과 점수는 같고 확정 여부만 다르다: 덮을 점수가 없으니 충돌이 아니다
  if (f.field === 'score' && sameValue(f.next.slice(0, 2), f.now.slice(0, 2))) return f.next[2] === 1 ? 'stored' : 'ok';
  return 'stale';
}

/** 순번이 같은 근거 쌍의 수(근거 칩은 발췌와 자유형식을 한 순번 공간에서 정렬한다) */
function tiedSortPairs(items: { sort: number }[]): number {
  const counts = new Map<number, number>();
  for (const it of items) counts.set(it.sort, (counts.get(it.sort) ?? 0) + 1);
  let pairs = 0;
  for (const n of counts.values()) pairs += (n * (n - 1)) / 2;
  return pairs;
}

/** 옛 화면이 보낸 순번이 다른 근거와 겹칠 때 트랜잭션을 되돌리려고 던진다 */
class EvidenceOrderConflict extends Error {}

/** answerJson은 문자열(이미 직렬화) 또는 JSON 객체 모두 허용 → TEXT 저장값으로 정규화 */
function normalizeAnswerJson(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

/** 근거 추천용 불용어 — 질문문 관용구·형식어(검색 변별력 없음) */
const SUGGEST_STOPWORDS = new Set([
  '있는가', '있는지', '하는가', '하는지', '되는가', '적절한가', '수행하는가', '시행하는가',
  '관리하는가', '문서화되어', '문서화하고', '있으며', '있고', '위한', '대한', '대해', '관한',
  '관련', '여부', '경우', '해당', '모든', '각각', '통해', '따라', '기준으로', '이를', '이에',
  '또는', '그리고', '등을', '등이', '등의', '수립하고', '유지하는가', '기록하는가',
]);

/**
 * 문항 주제/본문 → 검색 키워드 추출 (형태소 분석기 없이 보수적 휴리스틱):
 * 특수문자 제거 → 공백 분리 → 불용어·2자 이하 제외(trigram 은 3자부터 매치) →
 * 끝 조사 1자 제거(4자 이상일 때만 — 어근 손상 방지) → 등장 순 상위 5개.
 */
export function extractKeywords(text: string): string[] {
  const tokens = text
    .slice(0, 400)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !SUGGEST_STOPWORDS.has(t));
  const out: string[] = [];
  for (const raw of tokens) {
    const t = raw.length >= 4 && /[을를이가은는의에로]$/.test(raw) ? raw.slice(0, -1) : raw;
    if (t.length < 3 || SUGGEST_STOPWORDS.has(t)) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= 5) break;
  }
  return out;
}

export function createQuestionsRouter(db: Database.Database): Router {
  const router = Router();
  const auth = requireAuth(db);
  const editor = requireEditor(db);
  const saveOrder = createSaveOrder();

  // ---------- GET /api/bootstrap ----------
  // ?cycle=<id> 로 다른 연도(주기)의 분야 카드를 조회할 수 있다. 미지정이면 현재 주기.
  router.get('/bootstrap', auth, (req, res) => {
    const resolved = resolveCycleParam(db, req.query.cycle);
    if (!resolved.ok) {
      res.status(400).json({ error: '잘못된 주기입니다.' });
      return;
    }
    const scopeCycle = resolved.cycle;
    const activeCycle = getActiveCycle(db);
    const categories = scopeCycle
      ? (db
          .prepare(
            `SELECT c.id, c.code, c.name, c.sort,
                    COUNT(q.id)                                                        AS questionCount,
                    COALESCE(SUM(CASE WHEN ${gradedSql('q')} THEN 1 ELSE 0 END), 0) AS answeredCount,
                    COALESCE(SUM(${countedScoreSql('q')}), 0) AS scoreSum,
                    COALESCE(SUM(${countedMaxSql('q')}), 0)   AS maxSum
             FROM category c
             LEFT JOIN question q ON q.category_id = c.id AND q.deleted_at IS NULL
             WHERE c.cycle_id = ? AND c.deleted_at IS NULL
             GROUP BY c.id
             ORDER BY c.sort, c.code`,
          )
          .all(scopeCycle.id) as Record<string, unknown>[])
      : [];
    // 연도(주기) 리스트 — 홈 연도별 진입 버튼용.
    // 새해 문항 업로드로 새 주기가 생기면 자동으로 리스트에 추가된다.
    // 홈과 연도 화면은 그 연도의 첫 주기를 연다: 같은 연도의 주기가 여럿이면 cycleOfYear 와 같은 순서로 둔다.
    // answered 정의는 위 분야 카드 집계와 동일: 채점 끝(done, domain/completion.ts). 채점 중은 세지 않는다.
    const cycles = db
      .prepare(
        `SELECT cy.id, cy.name, cy.status, cy.year,
                COUNT(q.id) AS questionCount,
                COALESCE(SUM(CASE WHEN ${gradedSql('q')} THEN 1 ELSE 0 END), 0) AS answeredCount
         FROM cycle cy
         LEFT JOIN category c ON c.cycle_id = cy.id AND c.deleted_at IS NULL
         LEFT JOIN question q ON q.category_id = c.id AND q.deleted_at IS NULL
         WHERE cy.is_practice = 0
         GROUP BY cy.id
         ORDER BY cy.year DESC NULLS LAST, cy.id = ? DESC, cy.id DESC`,
      )
      .all(activeCycle?.id ?? null) as Record<string, unknown>[];
    const practice = req.user!.role !== 'viewer' ? db.prepare(
      'SELECT id FROM cycle WHERE is_practice = 1 AND deleted_at IS NULL',
    ).get() as { id: number } | undefined : undefined;
    res.json({
      user: req.user,
      settings: getSettings(db),
      activeCycle,
      cycle: scopeCycle, // 이번 응답의 분야 카드가 속한 주기 (?cycle= 미지정이면 activeCycle과 동일)
      cycles,
      categories,
      hasPracticePdfs: practice ? !!db.prepare(
        'SELECT 1 FROM category WHERE cycle_id = ? AND deleted_at IS NULL LIMIT 1',
      ).get(practice.id) : undefined,
      practice: practice && req.user!.role === 'admin' ? {
        categories: db.prepare('SELECT id, name FROM category WHERE cycle_id = ? AND deleted_at IS NULL ORDER BY id')
          .all(practice.id),
      } : undefined,
    });
  });

  // ---------- GET /api/categories/:id/questions ----------
  router.get('/categories/:id/questions', auth, (req, res) => {
    const categoryId = Number(req.params.id);
    if (!Number.isInteger(categoryId)) {
      res.status(400).json({ error: 'validation', details: '분야 ID가 올바르지 않습니다.' });
      return;
    }
    const category = db
      .prepare('SELECT id, code, name, cycle_id FROM category WHERE id = ? AND deleted_at IS NULL')
      .get(categoryId) as (CategoryRow & { cycle_id: number }) | undefined;
    if (!category) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const rows = db
      .prepare(
        `SELECT q.id, q.question_no, q.body, q.max_score, q.allow_na, q.answer_choice, q.score,
                q.scoring_mode, q.score_autofilled,
                q.chapter_major, q.chapter_minor,
                CASE WHEN q.scoring_mode = 'auto' AND (
                    NOT EXISTS (SELECT 1 FROM auto_rule ar
                                WHERE ar.question_id = q.id AND ar.source_metric_key IS NOT NULL)
                    OR NOT EXISTS (
                      SELECT 1 FROM auto_rule ar2
                        JOIN org_metric om ON om.metric_key = ar2.source_metric_key
                          AND om.cycle_id = ? AND om.deleted_at IS NULL AND om.value IS NOT NULL
                      WHERE ar2.question_id = q.id)
                  ) THEN 1 ELSE 0 END AS metric_missing,
                q.question_type, q.grade_symbol,
                q.reviewed, q.revision_status, q.needs_recheck, q.auto_candidate, q.findings_text, q.updated_at,
                ${gradingStateSql('q')} AS grading, ${leafSumMismatchSql('q')} AS leaf_sum_mismatch,
                CASE WHEN (q.answer_plain IS NOT NULL AND TRIM(q.answer_plain) <> '')
                       OR q.answer_json IS NOT NULL THEN 1 ELSE 0 END AS has_answer,
                (SELECT COUNT(*) FROM question_passage qp
                   JOIN passage p ON p.id = qp.passage_id AND p.deleted_at IS NULL
                 WHERE qp.question_id = q.id) AS evidence_passages,
                (SELECT COUNT(*) FROM question_richdoc qr
                   JOIN rich_doc r ON r.id = qr.rich_doc_id AND r.deleted_at IS NULL
                 WHERE qr.question_id = q.id) AS evidence_richdocs,
                (SELECT COUNT(*) FROM question_attachment qa
                 WHERE qa.question_id = q.id AND qa.deleted_at IS NULL) AS attachment_count,
                (SELECT COUNT(*) FROM question_link ql
                 WHERE ql.question_id = q.id AND ql.deleted_at IS NULL) AS link_count,
                u.display_name AS updated_by_name
         FROM question q
         LEFT JOIN user u ON u.id = q.updated_by
         WHERE q.category_id = ? AND q.deleted_at IS NULL
         ORDER BY q.sort_key, q.question_no`,
      )
      .all(category.cycle_id, categoryId) as Record<string, unknown>[];
    // 분야가 속한 주기 — 목록 헤더 '개정(연도)' 표기용 (연도 하드코딩 금지)
    const cycle =
      (db.prepare('SELECT id, name, year FROM cycle WHERE id = ?').get(category.cycle_id) as
        | { id: number; name: string; year: number | null }
        | undefined) ?? null;
    res.json({
      category,
      cycle,
      questions: rows.map((r) => ({
        id: r.id,
        questionNo: r.question_no,
        body: r.body,
        maxScore: r.max_score,
        allowNa: r.allow_na === 1,
        answerChoice: r.answer_choice,
        score: r.score,
        scoringMode: r.scoring_mode,
        // 채점 상태(none, partial, done): '미채점' 필터와 상태 글리프가 쓰는 공용 정의(CS-09, SCO-03)
        grading: r.grading,
        leafSumMismatch: r.leaf_sum_mismatch === 1,
        scoreAutofilled: r.score_autofilled === 1,
        chapterMajor: r.chapter_major,
        chapterMinor: r.chapter_minor,
        metricMissing: r.metric_missing === 1,
        questionType: r.question_type,
        gradeSymbol: r.grade_symbol,
        reviewed: r.reviewed === 1,
        revisionStatus: r.revision_status,
        needsRecheck: r.needs_recheck === 1,
        autoCandidate: r.auto_candidate === 1,
        hasAnswer: r.has_answer === 1,
        evidencePassages: r.evidence_passages,
        evidenceRichdocs: r.evidence_richdocs,
        attachmentCount: r.attachment_count,
        linkCount: r.link_count,
        findingsText: r.findings_text,
        updatedAt: r.updated_at,
        updatedByName: r.updated_by_name,
      })),
    });
  });

  // ---------- GET /api/questions/:id ----------
  router.get('/questions/:id', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    const payload = fullQuestionPayload(db, id);
    if (!payload) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(payload);
  });

  // ---------- GET /api/questions/:id/evidence-suggest — 근거 추천 (v1.5 Phase 5 C-1) ----------
  // 문항의 주제/본문에서 키워드를 추출해 현재판본 지침서 페이지를 FTS(trigram)로 검색,
  // 여러 키워드에 동시에 걸리는 페이지를 상위로 추천한다. 연결은 사람이 뷰어에서 직접
  // 수행한다(자동 매핑 아님 — 조용한 자동화 금지 원칙).
  router.get('/questions/:id/evidence-suggest', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    const q = db
      .prepare(`SELECT topic, body FROM question WHERE id = ? AND deleted_at IS NULL`)
      .get(id) as { topic: string | null; body: string } | undefined;
    if (!q) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const keywords = extractKeywords(q.topic ?? q.body);
    if (keywords.length === 0) {
      res.json({ keywords: [], hits: [] });
      return;
    }
    interface SuggestRow {
      documentId: number;
      versionId: number;
      docTitle: string;
      pageNo: number;
      fileKind: string;
      pageLabel: string | null;
      snippet: string;
      rank: number;
    }
    const stmt = db.prepare(
      `SELECT d.id AS documentId, pt.document_version_id AS versionId, d.title AS docTitle,
              pt.page_no AS pageNo, dv.file_kind AS fileKind, pt.label AS pageLabel,
              snippet(fts, 2, '', '', '…', 16) AS snippet, rank
       FROM fts
       JOIN page_text pt ON pt.rowid = fts.ref_id
       JOIN document_version dv ON dv.id = pt.document_version_id AND dv.is_current = 1
       JOIN document d ON d.id = dv.document_id AND d.deleted_at IS NULL
       WHERE fts.kind = 'page_text' AND fts MATCH ?
       ORDER BY rank
       LIMIT 30`,
    );
    // 키워드별 구문 검색 → (versionId,pageNo) 단위로 매치 키워드 수 집계
    const byPage = new Map<string, SuggestRow & { matched: number }>();
    for (const kw of keywords) {
      // content 컬럼 한정 — 비한정 MATCH는 색인된 kind 컬럼('page_text')과도 trigram 매치해
      // 'PAGE'·'age' 류 키워드가 전체 페이지를 가짜 히트시킨다 (실측 재현)
      const match = 'content:"' + kw.replaceAll('"', '""') + '"';
      let rows: SuggestRow[];
      try {
        rows = stmt.all(match) as SuggestRow[];
      } catch {
        continue; // FTS 질의 오류(특수문자 등)는 그 키워드만 건너뜀
      }
      for (const r of rows) {
        const key = `${r.versionId}:${r.pageNo}`;
        const prev = byPage.get(key);
        if (prev) {
          prev.matched += 1;
          prev.rank = Math.min(prev.rank, r.rank);
        } else {
          byPage.set(key, { ...r, snippet: (r.snippet ?? '').replace(/[\n\t]/g, ' '), matched: 1 });
        }
      }
    }
    const hits = [...byPage.values()]
      .sort((a, b) => b.matched - a.matched || a.rank - b.rank)
      .slice(0, 8)
      .map((h) => ({
        documentId: h.documentId,
        versionId: h.versionId,
        docTitle: h.docTitle,
        pageNo: h.pageNo,
        fileKind: h.fileKind,
        pageLabel: h.pageLabel,
        snippet: h.snippet,
        matched: h.matched,
      }));
    res.json({ keywords, hits });
  });

  // ---------- GET /api/questions/:id/evidence ----------
  router.get('/questions/:id/evidence', auth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    const exists = db
      .prepare('SELECT id FROM question WHERE id = ? AND deleted_at IS NULL')
      .get(id);
    if (!exists) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ items: getEvidenceItems(db, id) });
  });

  // ---------- PATCH /api/questions/:id/evidence ----------
  router.patch('/questions/:id/evidence', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = evidencePatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    // 순번을 보내지 않은 항목은 지금 순번을 그대로 쓴다(연결이 없으면 updateEvidence 가 400 으로 거절해 0 은 쓰이지 않는다).
    // 쓴 뒤 순번이 겹치는 근거가 늘면 옛 화면의 순번이라 보고 되돌린다: 다른 편집자가 바꾼 순서를 조용히 되돌리지 않게(CS-08)
    const currentSort = (it: { type: 'passage' | 'richdoc'; passageId?: number; richDocId?: number }): number => {
      const row =
        it.type === 'passage'
          ? db
              .prepare('SELECT sort FROM question_passage WHERE question_id = ? AND passage_id = ? AND deleted_at IS NULL')
              .get(id, it.passageId ?? 0)
          : db
              .prepare('SELECT sort FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ? AND deleted_at IS NULL')
              .get(id, it.richDocId ?? 0);
      return (row as { sort: number } | undefined)?.sort ?? 0;
    };
    let outcome: ReturnType<typeof updateEvidence>;
    try {
      outcome = db.transaction(() => {
        const tiesBefore = tiedSortPairs(getEvidenceItems(db, id));
        const items = parsed.data.items.map((it) => ({
          type: it.type,
          passageId: it.passageId,
          richDocId: it.richDocId,
          sort: it.sort ?? currentSort(it),
          note: it.note,
          noteProvided: 'note' in it, // zod는 미전송 optional 키를 결과에 넣지 않음: 미전송이면 기존 값 유지
        }));
        const result = updateEvidence(db, id, items, req.user!.id);
        if (result.kind === 'ok' && tiedSortPairs(result.items) > tiesBefore) throw new EvidenceOrderConflict();
        return result;
      })();
    } catch (e) {
      if (e instanceof EvidenceOrderConflict) {
        res.status(409).json({
          error: 'evidence_order_conflict',
          details: '근거 순서가 그사이 바뀌었습니다. 최신 순서를 확인한 뒤 다시 저장하세요.',
        });
        return;
      }
      throw e;
    }
    switch (outcome.kind) {
      case 'question_not_found':
        res.status(404).json({ error: 'not_found' });
        return;
      case 'invalid':
        res.status(400).json({ error: 'validation', details: outcome.message });
        return;
      case 'ok':
        res.json({ items: outcome.items });
        return;
    }
  });

  // ---------- PATCH /api/questions/:id ----------
  router.patch('/questions/:id', editor, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'validation', details: '문항 ID가 올바르지 않습니다.' });
      return;
    }
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const body = parsed.data;
    const userId = req.user!.id;
    const saveKey = (field: SavedField) => `${userId}:${id}:${field}`;
    const touched = savedFieldsOf(body);

    type Outcome =
      | { kind: 'not_found' }
      | { kind: 'conflict'; server: Record<string, unknown>; textSavedBy?: ReturnType<typeof lastTextSave> }
      | { kind: 'invalid'; message: string }
      | { kind: 'ok'; payload: Record<string, unknown> };

    const run = db.transaction((): Outcome => {
      const row = db
        .prepare('SELECT * FROM question WHERE id = ? AND deleted_at IS NULL')
        .get(id) as QuestionRow | undefined;
      if (!row) return { kind: 'not_found' };

      // 같은 화면이 더 나중에 보낸 저장이나 바로 이 요청을 이미 처리한 칸은 빼고 본다. 남는 칸이 없으면 쓸 것도 견줄 것도 없다
      const fresh = touched.filter((f) => !saveOrder.isLate(saveKey(f), body) && !saveOrder.isRepeat(saveKey(f), body));
      if (touched.length > 0 && fresh.length === 0 && !('answerJson' in body)) {
        return { kind: 'ok', payload: fullQuestionPayload(db, id)! };
      }

      // 기준값: 화면의 초안이 기준으로 삼은 값과 지금 값이 다르면 판이 맞아도 충돌이다. 점수 409, 채점 패널 변경 등으로
      // 판만 최신이 된 화면이 다른 편집자의 글을 비교 없이 덮지 않게 한다(CS-01/PRE-11, v1.7.2).
      // 보내려는 값이 이미 서버에 있으면 덮을 것이 없으니 충돌이 아니다
      const saves = fresh.map((f) => fieldSaveOf(f, body, row));
      const results = new Map(saves.map((f) => [f.field, compareField(db, id, userId, f)]));
      const writes = (field: SavedField) => results.get(field) === 'ok';
      // 바꾸는 칸마다 기준값을 보냈으면 판이 옛것이어도 된다: 그사이 다른 칸만 바뀌어 판이 오른 것은(다른 사람이 점수만 바꿈, 내 앞
      // 저장) 이 저장과 겹치지 않는다(V1-EDIT-01, V1-EDIT-02). 하나라도 빠졌거나 답변 서식(answerJson)을 담았으면 판으로 확인한다
      // 점수와 검토완료는 문항이 바뀌어도 기준값이 그대로일 수 있어, 화면이 본 문항의 확인값까지 있어야 한다
      const choosing = fresh.includes('score') || fresh.includes('reviewed');
      const checkedByBase =
        !('answerJson' in body) &&
        saves.length > 0 &&
        saves.every((f) => f.base.every((v, i) => v !== undefined || f.keys[i] === 'scoreAutofilled')) &&
        (!choosing || body.questionHash !== undefined);
      const questionMoved = choosing && body.questionHash !== undefined && body.questionHash !== questionHash(row);
      // 검토완료는 화면이 본 점수가 지금 저장된 점수(이 요청으로 저장되는 점수)일 때만 켠다. 함께 보낸 점수가 앞서 들어갔다가
      // 다른 사람이 바꾼 것(stored)이면 쓰지 않으므로, 검토완료도 켜지 않는다
      const scoreSeen = !touched.includes('score')
        ? (sawScore(db, row, body) ?? body.rowVersion === row.row_version)
        : writes('score') || sameValue([body.answerChoice, body.score], [row.answer_choice, row.score]);
      const reviewUnseen = writes('reviewed') && body.reviewed === true && !scoreSeen;

      // 낙관적 잠금: 불일치 → 지는 쪽(클라이언트) 페이로드도 change_log에 보존 (조용한 유실 금지)
      if (
        [...results.values()].includes('stale') ||
        questionMoved ||
        reviewUnseen ||
        (body.rowVersion !== row.row_version && !checkedByBase)
      ) {
        logChange(db, {
          actorId: userId,
          entity: 'question',
          entityId: id,
          action: 'conflict_lost',
          before: { rowVersion: row.row_version, note: '서버 최신본 유지' },
          after: { submitted: req.body as unknown, note: '409로 거부된 클라이언트 제출본' },
        });
        const text = fresh.find((f) => f === 'findingsText' || f === 'answerPlain');
        return {
          kind: 'conflict',
          server: fullQuestionPayload(db, id)!,
          ...(text ? { textSavedBy: lastTextSave(db, id, text) } : {}),
        };
      }

      // 합산/자동 모드의 점수·선택은 서버 파생값 — 이 경로로는 쓸 수 없다 (A-4. 세부항목/자동계산/override 전용)
      if (row.scoring_mode !== 'simple' && writes('score')) {
        return {
          kind: 'invalid',
          message:
            '합산/자동 채점 문항의 점수는 세부항목 입력 또는 자동 계산으로만 변경할 수 있습니다.',
        };
      }

      // 변경 병합 (미전송 필드는 기존 값 유지)
      const next = {
        answerChoice: writes('score') && 'answerChoice' in body ? (body.answerChoice ?? null) : row.answer_choice,
        score: writes('score') && 'score' in body ? (body.score ?? null) : row.score,
        scoreAutofilled:
          writes('score') && 'scoreAutofilled' in body ? (body.scoreAutofilled ? 1 : 0) : row.score_autofilled,
        findingsText: writes('findingsText') ? (body.findingsText ?? null) : row.findings_text,
        answerJson: 'answerJson' in body ? normalizeAnswerJson(body.answerJson) : row.answer_json,
        answerPlain: writes('answerPlain') ? (body.answerPlain ?? null) : row.answer_plain,
        reviewed: writes('reviewed') ? (body.reviewed ? 1 : 0) : row.reviewed,
      };

      // 서버 채점 검증 (§2 무결성 — simple 모드 전용. 합산/자동의 score 는 서버 파생값이라
      // 이 정규화(선택 없음→NULL 강제 등)를 태우면 지적사항만 저장해도 총점이 지워진다)
      if (row.scoring_mode === 'simple') {
        // 선택과 점수를 그대로 두는 저장(지적, 답변만)은 다시 검증하지 않는다(SCO-02: 배점이 바뀐 문항도 지적은 저장)
        const scoring = validateScoring(
          {
            answerChoice: next.answerChoice,
            score: next.score,
            maxScore: row.max_score,
            allowNa: row.allow_na === 1,
          },
          { answerChoice: row.answer_choice, score: row.score },
        );
        if (!scoring.ok) return { kind: 'invalid', message: scoring.message };
        next.score = scoring.score;
        // 자동 채움 비트는 '예'에서만 유의미 — 아니오/해당없음/미선택으로 바뀌면 소거
        if (next.answerChoice !== 'yes') next.scoreAutofilled = 0;
      }

      const before = {
        answerChoice: row.answer_choice,
        score: row.score,
        scoreAutofilled: row.score_autofilled,
        findingsText: row.findings_text,
        answerJson: row.answer_json,
        answerPlain: row.answer_plain,
        reviewed: row.reviewed,
        rowVersion: row.row_version,
      };
      const after = { ...next, rowVersion: row.row_version + 1 };

      const changed =
        before.answerChoice !== next.answerChoice ||
        before.score !== next.score ||
        before.scoreAutofilled !== next.scoreAutofilled ||
        before.findingsText !== next.findingsText ||
        before.answerJson !== next.answerJson ||
        before.answerPlain !== next.answerPlain ||
        before.reviewed !== next.reviewed;
      if (!changed) {
        // 실변경 없음 — 버전 증가·로그 없이 현재본 반환 (멱등)
        return { kind: 'ok', payload: fullQuestionPayload(db, id)! };
      }

      db.prepare(
        `UPDATE question
         SET answer_choice = ?, score = ?, score_autofilled = ?, findings_text = ?,
             answer_json = ?, answer_plain = ?,
             reviewed = ?, row_version = row_version + 1, updated_at = ?, updated_by = ?
         WHERE id = ?`,
      ).run(
        next.answerChoice,
        next.score,
        next.scoreAutofilled,
        next.findingsText,
        next.answerJson,
        next.answerPlain,
        next.reviewed,
        new Date().toISOString(),
        userId,
        id,
      );

      logChange(db, {
        actorId: userId,
        entity: 'question',
        entityId: id,
        action: 'update',
        before,
        after,
      });

      return { kind: 'ok', payload: fullQuestionPayload(db, id)! };
    });

    const outcome = run();
    // 바꿀 것이 없던 저장도 센다(글을 원래대로 되돌린 것). 거절한 저장은 세지 않는다: 같은 요청이 또 오면 또 거절한다
    if (outcome.kind === 'ok') for (const f of touched) saveOrder.record(saveKey(f), body);
    switch (outcome.kind) {
      case 'not_found':
        res.status(404).json({ error: 'not_found' });
        return;
      case 'conflict':
        res.status(409).json({ error: 'conflict', server: outcome.server, textSavedBy: outcome.textSavedBy });
        return;
      case 'invalid':
        res.status(400).json({ error: 'validation', details: outcome.message });
        return;
      case 'ok':
        res.json(outcome.payload);
        return;
    }
  });

  return router;
}
