/**
 * 자유양식 근거문서(rich_doc) 서비스 (설계서 §2 rich_doc/question_richdoc, §4 #8)
 * - CRUD: soft delete(deleted_at) + row_version 낙관적 잠금(409) + change_log 추가.
 * - content_plain은 클라이언트가 보낸 평문 투영(FTS는 001_init.sql 트리거가 title+content_plain 동기화).
 * - 문항 링크(question_richdoc): sort는 (question_passage ∪ question_richdoc) 통합 max+1
 *   (anchors/service.nextEvidenceSort 재사용) — 근거 칩 통합 정렬과 일관.
 * - 이미지 등 첨부는 내용주소(sha256) 저장 — base64 금지. 저장 경로는 data/files/attachments/.
 * - 하드삭제 없음: 문서 soft delete 시 question_richdoc 링크 행은 제거(question_passage 해제와 동일 방식)
 *   + change_log 보존. rich_doc 행/이력은 잔존.
 */
import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import path from 'node:path';
import { nextEvidenceSort } from '../anchors/service.js';
import { logChange } from '../db/change-log.js';
import { getActiveCycle } from '../db/cycles.js';
import { logFileRestored, placeBuffer, type Placed } from '../files/stored-file.js';

// ── 내용주소 첨부 저장 (data/files/attachments/<앞2>/<나머지>) ─────────────────

/** 허용 이미지 MIME (SVG는 스크립트 위험으로 제외 — 래스터만) */
export const ALLOWED_ATTACHMENT_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** filesDir(= data/files) 기준 첨부 절대 경로 */
export function attachmentPath(filesDir: string, sha256: string): string {
  return path.join(filesDir, 'attachments', sha256.slice(0, 2), sha256.slice(2));
}

/** 없으면 저장(내용주소라 재작성 불필요), 있는데 손상됐으면 옮겨 두고 되살린다(V7-OPS-01). tmp+rename 원자적 쓰기. */
export function saveAttachmentFile(filesDir: string, sha256: string, buf: Uint8Array): Placed {
  return placeBuffer(attachmentPath(filesDir, sha256), buf, sha256);
}

export interface AttachmentInfo {
  sha256: string;
  mime: string;
  size: number;
  url: string;
}

/** 첨부 저장(파일 + attachment 행 upsert). 동일 sha256 재업로드는 무동작(중복 제거), 저장본이 없거나 손상됐으면 되살린다. */
export function storeAttachment(
  db: Database.Database,
  filesDir: string,
  buf: Uint8Array,
  mime: string,
  origName: string | null,
  actorId: number | null = null,
): AttachmentInfo {
  const sha256 = sha256Hex(buf);
  const placed = saveAttachmentFile(filesDir, sha256, buf);
  const existing = db
    .prepare('SELECT id FROM attachment WHERE sha256 = ?')
    .get(sha256) as { id: number } | undefined;
  const id =
    existing?.id ??
    Number(
      db
        .prepare('INSERT INTO attachment (sha256, mime, orig_name, size) VALUES (?, ?, ?, ?)')
        .run(sha256, mime, origName, buf.byteLength).lastInsertRowid,
    );
  if (placed.state === 'corrupt' || (placed.state === 'missing' && existing)) {
    logFileRestored(db, { actorId, entity: 'attachment', entityId: id, filesDir, sha256, placed });
  }
  return { sha256, mime, size: buf.byteLength, url: `/api/attachments/${sha256}` };
}

export function getAttachment(
  db: Database.Database,
  sha256: string,
): { sha256: string; mime: string; size: number } | null {
  const row = db
    .prepare('SELECT sha256, mime, size FROM attachment WHERE sha256 = ?')
    .get(sha256) as { sha256: string; mime: string; size: number } | undefined;
  return row ?? null;
}

// ── rich_doc 조회/투영 ────────────────────────────────────────────────────────

interface RichDocRow {
  id: number;
  title: string;
  content_json: string;
  content_plain: string | null;
  row_version: number;
  updated_at: string;
  updated_by: number | null;
  deleted_at: string | null;
}

export interface LinkedQuestion {
  questionId: number;
  questionNo: string;
  categoryId: number;
  categoryCode: string;
  sort: number;
  note: string | null;
  /** 문항이 속한 주기(연도). 이월 뒤에는 같은 번호의 문항이 연도마다 있어 연도 없이는 구별되지 않는다 */
  cycleId: number;
  year: number | null;
  cycleName: string;
}

export interface RichDocFull {
  id: number;
  title: string;
  /** ProseMirror JSON (TEXT 원본 문자열) */
  contentJson: string;
  contentPlain: string | null;
  rowVersion: number;
  updatedAt: string;
  updatedByName: string | null;
  questions: LinkedQuestion[];
  /**
   * 고치거나 지울 때 이 문서를 그대로 쓰는 연도(주기 id). 여러 연도 문항이 함께 쓰는 문서면 다른 연도의 연결은 고치기 전
   * 내용의 사본으로 옮긴다(splitOtherCycles). 기본은 현재 연도, 현재 연도 문항이 쓰지 않으면 연결된 가장 최근 연도
   * (defaultEditCycle). 연결이 없으면 null
   */
  editCycleId: number | null;
}

/** 문항 링크 목록 (soft-delete 문항 제외, sort 순) */
export function linkedQuestions(db: Database.Database, richDocId: number): LinkedQuestion[] {
  return db
    .prepare(
      `SELECT q.id AS questionId, q.question_no AS questionNo,
              c.id AS categoryId, c.code AS categoryCode,
              qr.sort AS sort, qr.note AS note,
              cy.id AS cycleId, cy.year AS year, cy.name AS cycleName
       FROM question_richdoc qr
       JOIN question q ON q.id = qr.question_id AND q.deleted_at IS NULL
       JOIN category c ON c.id = q.category_id
       JOIN cycle cy ON cy.id = c.cycle_id
       WHERE qr.rich_doc_id = ? AND qr.deleted_at IS NULL
       ORDER BY qr.sort, q.question_no`,
    )
    .all(richDocId) as LinkedQuestion[];
}

interface LinkCycleRow {
  question_id: number;
  sort: number;
  cycle_id: number;
  year: number | null;
  cycle_name: string;
  cycle_status: string;
  /** 문항을 지우지 않았으면 1 */
  live: number;
}

/** 문항 PDF를 다시 올리면 되살아날 연결도 사본에 보존한다. 지운 연습 문항은 복원하지 않는다. */
function linkCycles(db: Database.Database, richDocId: number): LinkCycleRow[] {
  return db
    .prepare(
      `SELECT qr.question_id, qr.sort, c.cycle_id, cy.year, cy.name AS cycle_name, cy.status AS cycle_status,
              q.deleted_at IS NULL AS live
       FROM question_richdoc qr
       JOIN question q ON q.id = qr.question_id
       JOIN category c ON c.id = q.category_id
       JOIN cycle cy ON cy.id = c.cycle_id
       WHERE qr.rich_doc_id = ?
         AND (qr.deleted_at IS NULL OR (cy.is_practice = 0 AND qr.deleted_at = q.deleted_at))`,
    )
    .all(richDocId) as LinkCycleRow[];
}

/** 살아 있는 연결이 있으면 지운 문항에만 연결된 연도에서 저장하거나 삭제하지 않는다. */
function editLinks(rows: LinkCycleRow[]): LinkCycleRow[] {
  const live = rows.filter((r) => r.live);
  return live.length > 0 ? live : rows;
}

/**
 * 고칠 연도의 기본값: 현재 연도의 문항이 이 문서를 쓰면 현재 연도, 아니면 연결된 가장 최근 연도(V6-VIEWER-01). 화면은 문서를 연
 * 문항의 연도를 먼저 쓰고, 어느 문항에서 왔는지 모를 때만 이 값을 쓴다. 새해 문항을 가져온 뒤에도 현재 연도(심사 준비 중인
 * 해)에서 고친 내용이 그 해의 근거에 들어간다. 지운 문항의 연결뿐인 연도와 고칠 수 없는 동결된 연도는 다른 연도가 있으면
 * 고르지 않는다
 */
function defaultEditCycle(db: Database.Database, rows: LinkCycleRow[]): number | null {
  if (rows.length === 0) return null;
  const seen = editLinks(rows);
  const open = seen.filter((r) => r.cycle_status !== 'frozen');
  const pool = open.length > 0 ? open : seen;
  const active = getActiveCycle(db)?.id;
  if (active != null && pool.some((r) => r.cycle_id === active)) return active;
  const newest = [...pool].sort((a, b) => (b.year ?? -1) - (a.year ?? -1) || b.cycle_id - a.cycle_id)[0];
  return newest?.cycle_id ?? null;
}

/**
 * 고치거나 지울 연도가 동결된 주기면 그 연도 표시('2026년')를 돌려준다. 동결은 제출본을 읽기 전용으로 고정한다(설계서 §2
 * cycle.status). 다른 연도 문항과 함께 쓰는 문서는 사본으로 나뉘므로 동결된 연도의 근거는 그대로 남는다
 */
function frozenEditYear(db: Database.Database, richDocId: number, keepCycleId: number | null | undefined): string | null {
  const rows = linkCycles(db, richDocId);
  if (rows.length === 0) return null;
  const keep = keepCycleId ?? defaultEditCycle(db, rows);
  const r = rows.find((x) => x.cycle_id === keep);
  if (!r || r.cycle_status !== 'frozen') return null;
  return r.year != null ? `${r.year}년` : r.cycle_name;
}

/**
 * 화면이 고른 연도(cycleId)의 문항이 이 문서를 더는 쓰지 않으면 그 연도 표시('2026년'), 쓰고 있거나 고른 연도가 없으면 null.
 * 화면을 연 뒤 다른 사용자가 다른 연도로 저장해 문서가 나뉘었거나(splitOtherCycles) 그 연도 문항의 연결을 푼 경우다. 이때
 * 기본 연도로 바꿔 쓰면 고르지 않은 연도의 근거가 바뀌므로 저장도 삭제도 하지 않고 409 로 알린다(R2-05).
 * 어느 문항에도 이어지지 않은 문서는 고쳐도 바뀌는 근거가 없어 막지 않는다. unlinkedToo 면 그런 문서도 연도 표시를 준다
 */
function missingEditYear(
  db: Database.Database,
  richDocId: number,
  cycleId: number | null | undefined,
  unlinkedToo = false,
): string | null {
  if (cycleId == null) return null;
  const rows = editLinks(linkCycles(db, richDocId));
  if ((rows.length === 0 && !unlinkedToo) || rows.some((r) => r.cycle_id === cycleId)) return null;
  const c = db.prepare('SELECT year, name FROM cycle WHERE id = ?').get(cycleId) as
    | { year: number | null; name: string }
    | undefined;
  if (!c) return '고른 연도';
  return c.year != null ? `${c.year}년` : c.name;
}

/** 고른 연도의 연결이 사라져 저장하거나 지우지 않았을 때의 안내 */
export function missingEditYearMessage(yearLabel: string, action: 'update' | 'delete'): string {
  return (
    `${yearLabel} 문항은 이제 이 문서를 근거로 쓰지 않습니다(그사이 다른 연도로 저장되어 문서가 나뉘었거나 연결이 풀렸습니다). ` +
    `다른 연도의 근거가 바뀌지 않도록 ${action === 'delete' ? '지우지' : '저장하지'} 않았습니다.`
  );
}

/** 동결된 연도의 근거 문서를 고치거나 지우려 할 때의 안내 */
export function frozenRichDocMessage(yearLabel: string): string {
  return `동결된 연도(${yearLabel})의 문항 근거 문서는 고치거나 지울 수 없습니다.`;
}

/**
 * 여러 연도 문항이 함께 쓰는 문서를 고치거나 지우기 직전에, keepCycleId 가 아닌 연도의 연결을 지금 내용의 사본으로 옮긴다.
 * 이월(전년도 근거 연결 복사)은 같은 문서 행을 두 연도 문항에 잇기 때문에, 그대로 고치면 다른 연도 근거의 내용도 바뀌고
 * 지우면 다른 연도 근거에서도 사라진다(PRE-23, cycle-scope-3). 사본은 고치기 전 제목, 본문, 마지막 수정자를 그대로 갖는다.
 * keepCycleId 가 없으면 기본 연도(defaultEditCycle)를 쓴다. 고른 연도가 연결되어 있지 않으면 부르기 전에 멈춘다(missingEditYear).
 * 트랜잭션 안에서 부른다.
 */
function splitOtherCycles(
  db: Database.Database,
  row: RichDocRow,
  keepCycleId: number | null | undefined,
  userId: number,
  reason: 'update' | 'delete',
): { copyId: number; questionIds: number[] } | null {
  const rows = linkCycles(db, row.id);
  const cycleIds = new Set(rows.map((r) => r.cycle_id));
  if (cycleIds.size < 2) return null;
  const keep = keepCycleId ?? defaultEditCycle(db, rows);
  const moved = rows.filter((r) => r.cycle_id !== keep);
  const info = db
    .prepare(
      `INSERT INTO rich_doc (title, content_json, content_plain, row_version, updated_at, updated_by)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .run(row.title, row.content_json, row.content_plain, row.updated_at, row.updated_by);
  const copyId = Number(info.lastInsertRowid);
  const relink = db.prepare('UPDATE question_richdoc SET rich_doc_id = ? WHERE rich_doc_id = ? AND question_id = ?');
  for (const m of moved) {
    relink.run(copyId, row.id, m.question_id);
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: m.question_id,
      action: 'relink',
      before: { richDocId: row.id, sort: m.sort },
      after: { richDocId: copyId, sort: m.sort, reason: 'rich_doc_cycle_split' },
    });
  }
  const questionIds = moved.map((m) => m.question_id).sort((a, b) => a - b);
  const movedCycles = [...new Set(moved.map((m) => m.cycle_id))];
  logChange(db, {
    actorId: userId,
    entity: 'rich_doc',
    entityId: copyId,
    action: 'split',
    after: { copiedFrom: row.id, rowVersion: row.row_version, questionIds, cycleIds: movedCycles, reason },
  });
  logChange(db, {
    actorId: userId,
    entity: 'rich_doc',
    entityId: row.id,
    action: 'split',
    before: { questionIds },
    after: { copyId, keptCycleId: keep, reason },
  });
  return { copyId, questionIds };
}

/** 상세 페이로드 (없거나 soft-delete면 null) */
export function fullRichDocPayload(db: Database.Database, id: number): RichDocFull | null {
  const row = db
    .prepare('SELECT * FROM rich_doc WHERE id = ? AND deleted_at IS NULL')
    .get(id) as RichDocRow | undefined;
  if (!row) return null;
  const updatedByName = row.updated_by
    ? ((db.prepare('SELECT display_name FROM user WHERE id = ?').get(row.updated_by) as
        | { display_name: string }
        | undefined)?.display_name ?? null)
    : null;
  return {
    id: row.id,
    title: row.title,
    contentJson: row.content_json,
    contentPlain: row.content_plain,
    rowVersion: row.row_version,
    updatedAt: row.updated_at,
    updatedByName,
    questions: linkedQuestions(db, row.id),
    editCycleId: defaultEditCycle(db, linkCycles(db, row.id)),
  };
}

export interface RichDocListItem {
  id: number;
  title: string;
  updatedAt: string;
  updatedByName: string | null;
  plainPreview: string;
  questionCount: number;
}

/** 목록(피커용) — soft-delete 제외, 최근 수정 순 */
export function listRichDocs(db: Database.Database): RichDocListItem[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.title, r.content_plain, r.updated_at, u.display_name AS updated_by_name,
              (SELECT COUNT(*) FROM question_richdoc qr
                 JOIN question q ON q.id = qr.question_id AND q.deleted_at IS NULL
               WHERE qr.rich_doc_id = r.id) AS question_count
       FROM rich_doc r
       LEFT JOIN user u ON u.id = r.updated_by
       WHERE r.deleted_at IS NULL
       ORDER BY r.updated_at DESC, r.id DESC`,
    )
    .all() as {
    id: number;
    title: string;
    content_plain: string | null;
    updated_at: string;
    updated_by_name: string | null;
    question_count: number;
  }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    updatedAt: r.updated_at,
    updatedByName: r.updated_by_name,
    plainPreview: (r.content_plain ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
    questionCount: r.question_count,
  }));
}

// ── content_json 정규화 ───────────────────────────────────────────────────────

const EMPTY_DOC = '{"type":"doc","content":[{"type":"paragraph"}]}';

/**
 * 객체/문자열 모두 TEXT 저장값으로 정규화 (미전송이면 빈 문서).
 * 화면이 HTML 로 그리는 속성은 허용 목록에 맞춰 고쳐 담는다(sanitizeRichDocContent). 고칠 것이 없는 문자열은 그대로 둔다.
 */
export function normalizeContentJson(v: unknown): string {
  if (v === undefined || v === null) return EMPTY_DOC;
  if (typeof v === 'string') {
    if (v.trim() === '') return EMPTY_DOC;
    let root: unknown;
    try {
      root = JSON.parse(v);
    } catch {
      return v; // JSON 이 아닌 문자열: 화면은 빈 문서로 연다(그릴 속성이 없다)
    }
    return sanitizeRichDocContent(root) ? JSON.stringify(root) : v;
  }
  const root: unknown = JSON.parse(JSON.stringify(v)); // 요청 본문 객체를 바꾸지 않도록 사본에서 고친다
  sanitizeRichDocContent(root);
  return JSON.stringify(root);
}

// ── 화면이 HTML 로 그리는 속성의 허용 목록 (AS-07, AS-08, AS-09) ──────────────────

/** 표 칸 정렬로 받을 값. 편집기(Tiptap)는 이 값을 style 의 text-align 에 그대로 이어 붙이므로 목록 밖 값은 버린다 */
const CELL_ALIGNS = new Set(['left', 'center', 'right', 'justify']);
/** 표 칸 병합 수 상한: 편집기는 병합 수만큼 열을 만들므로, 큰 값 하나로 문서를 여는 사람의 탭이 멈추지 않게 한다 */
export const MAX_CELL_SPAN = 100;
/** 열 너비(px) 상한 */
const MAX_COL_WIDTH = 10000;
/** 링크 rel: 문서가 정하지 않고 늘 이 값이다(편집기 기본값과 같다. 새 탭이 이 창을 건드리지 못한다) */
export const RICH_LINK_REL = 'noopener noreferrer nofollow';
/** 링크로 받을 주소: http(s), mailto 만 */
export const RICH_LINK_HREF_RE = /^(?:https?:\/\/|mailto:)/i;
/** 코드 블록 language 는 class 이름으로 그려지므로 짧은 이름만 받는다 */
const CODE_LANGUAGE_RE = /^[A-Za-z0-9_+#.-]{1,40}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v != null && typeof v === 'object' && !Array.isArray(v);

/** 병합 수: 1..MAX_CELL_SPAN 정수로 */
function cellSpan(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), MAX_CELL_SPAN);
}

/** 표 칸(tableCell, tableHeader) 속성. 고쳤으면 true */
function sanitizeCellAttrs(a: Obj): boolean {
  let changed = false;
  if ('align' in a && a.align !== null && !(typeof a.align === 'string' && CELL_ALIGNS.has(a.align))) {
    a.align = null;
    changed = true;
  }
  for (const k of ['colspan', 'rowspan'] as const) {
    if (!(k in a)) continue;
    const v = cellSpan(a[k]);
    if (v !== a[k]) {
      a[k] = v;
      changed = true;
    }
  }
  if ('colwidth' in a && a.colwidth !== null) {
    const w = a.colwidth;
    const ok =
      Array.isArray(w) &&
      w.length <= MAX_CELL_SPAN &&
      w.every((x) => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= MAX_COL_WIDTH);
    if (!ok) {
      a.colwidth = null;
      changed = true;
    }
  }
  return changed;
}

/** 링크 표시 하나. 받을 수 없는 주소면 keep=false(표시를 떼고 글자만 남긴다) */
function sanitizeLinkMark(m: Obj): { keep: boolean; changed: boolean } {
  const a = isObj(m.attrs) ? m.attrs : null;
  if (!a || typeof a.href !== 'string' || !RICH_LINK_HREF_RE.test(a.href)) return { keep: false, changed: true };
  let changed = false;
  if ('target' in a && a.target !== null && a.target !== '_blank') {
    a.target = '_blank';
    changed = true;
  }
  if ('rel' in a && a.rel !== RICH_LINK_REL) {
    a.rel = RICH_LINK_REL;
    changed = true;
  }
  if ('class' in a && a.class !== null) {
    a.class = null;
    changed = true;
  }
  if ('title' in a && a.title !== null && !(typeof a.title === 'string' && a.title.length <= 500)) {
    a.title = null;
    changed = true;
  }
  return { keep: true, changed };
}

/**
 * 문서 JSON(파싱한 객체)의 속성을 제자리에서 허용 목록에 맞춘다. 고친 것이 있으면 true.
 * - 표 칸 align: left, center, right, justify 만 (AS-07). colspan, rowspan: 1..100 정수, colwidth: 숫자 배열 (AS-08)
 * - 링크: http(s), mailto 주소만. rel 은 늘 RICH_LINK_REL, class 는 없음, target 은 _blank 또는 없음 (AS-09)
 * - 코드 블록 language: 짧은 이름만
 * 화면(web/src/components/RichEditor/sanitize.ts)도 예전에 저장된 문서를 열 때 같은 규칙으로 고친다.
 */
export function sanitizeRichDocContent(root: unknown): boolean {
  let changed = false;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!isObj(n)) continue;
    const attrs = isObj(n.attrs) ? n.attrs : null;
    if (attrs && (n.type === 'tableCell' || n.type === 'tableHeader')) {
      if (sanitizeCellAttrs(attrs)) changed = true;
    }
    if (attrs && n.type === 'codeBlock' && 'language' in attrs && attrs.language !== null) {
      if (!(typeof attrs.language === 'string' && CODE_LANGUAGE_RE.test(attrs.language))) {
        attrs.language = null;
        changed = true;
      }
    }
    if (Array.isArray(n.marks)) {
      const kept: unknown[] = [];
      for (const m of n.marks) {
        if (isObj(m)) {
          // ProseMirror 는 표시 type 을 이름으로 찾을 때 문자열로 바꾼다(['link'] 도 링크가 된다)
          if (m.type !== undefined && typeof m.type !== 'string') {
            m.type = String(m.type);
            changed = true;
          }
          if (m.type === 'link') {
            const r = sanitizeLinkMark(m);
            if (r.changed) changed = true;
            if (!r.keep) continue;
          }
        }
        kept.push(m);
      }
      if (kept.length !== n.marks.length) n.marks = kept;
    }
    if (Array.isArray(n.content)) for (const c of n.content) stack.push(c);
  }
  return changed;
}

/** 문서에 넣을 수 있는 그림 주소: 이 앱에 올린 내용주소 첨부(POST /api/attachments 가 돌려준 url)뿐 */
export const RICH_IMAGE_SRC_RE = /^\/api\/attachments\/[0-9a-f]{64}$/;

/**
 * 문서 JSON(객체 또는 그 문자열)의 그림 노드 가운데 허용하지 않는 주소(바깥 주소, data: 등)를 하나 찾는다. 없으면 null.
 * 서버는 인터넷 없는 내부망 전제라(설계서 §1) 문서를 열 때 바깥 주소로 요청이 나가면 안 되고, 백업으로 옮긴 뒤에도
 * 그림이 바깥 서버에 기대지 않아야 한다. JSON 이 아닌 문자열은 그림이 없는 것으로 본다.
 */
export function findDisallowedImageSrc(v: unknown): string | null {
  let root = v;
  if (typeof v === 'string') {
    try {
      root = JSON.parse(v);
    } catch {
      return null;
    }
  }
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (n == null || typeof n !== 'object') continue;
    const node = n as { type?: unknown; attrs?: { src?: unknown } | null; content?: unknown };
    // ProseMirror 는 type 을 이름으로 찾을 때 문자열로 바꾼다. ['image'] 같은 배열도 그림이 되므로, 문자열 비교를 비켜 가는
    // 문자열이 아닌 type 은 그 자체로 거부한다(편집기가 만드는 JSON 의 type 은 언제나 문자열이다).
    if (node.type !== undefined && typeof node.type !== 'string') return String(node.type);
    if (node.type === 'image') {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
      if (!RICH_IMAGE_SRC_RE.test(src)) return src;
    }
    if (Array.isArray(node.content)) for (const c of node.content) stack.push(c);
  }
  return null;
}

// ── CRUD ──────────────────────────────────────────────────────────────────────

export interface CreateRichDocInput {
  title: string;
  contentJson?: unknown;
  contentPlain?: string | null;
  /** 지정 시 생성 직후 이 문항에 근거로 링크 */
  questionId?: number | null;
}

export type CreateRichDocResult =
  | { kind: 'question_not_found' }
  | { kind: 'ok'; doc: RichDocFull };

export function createRichDoc(
  db: Database.Database,
  input: CreateRichDocInput,
  userId: number,
): CreateRichDocResult {
  const run = db.transaction((): CreateRichDocResult => {
    const now = new Date().toISOString();
    const contentJson = normalizeContentJson(input.contentJson);
    const contentPlain = input.contentPlain ?? null;

    if (input.questionId != null) {
      const q = db
        .prepare('SELECT id FROM question WHERE id = ? AND deleted_at IS NULL')
        .get(input.questionId);
      if (!q) return { kind: 'question_not_found' };
    }

    const info = db
      .prepare(
        `INSERT INTO rich_doc (title, content_json, content_plain, row_version, updated_at, updated_by)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .run(input.title, contentJson, contentPlain, now, userId);
    const id = Number(info.lastInsertRowid);

    logChange(db, {
      actorId: userId,
      entity: 'rich_doc',
      entityId: id,
      action: 'create',
      after: { title: input.title, plainLen: (contentPlain ?? '').length },
    });

    if (input.questionId != null) {
      const sort = nextEvidenceSort(db, input.questionId);
      db.prepare(
        'INSERT INTO question_richdoc (question_id, rich_doc_id, sort) VALUES (?, ?, ?)',
      ).run(input.questionId, id, sort);
      logChange(db, {
        actorId: userId,
        entity: 'question',
        entityId: input.questionId,
        action: 'link',
        after: { richDocId: id, sort },
      });
    }

    return { kind: 'ok', doc: fullRichDocPayload(db, id)! };
  });
  return run();
}

export interface UpdateRichDocInput {
  rowVersion: number;
  title?: string;
  contentJson?: unknown;
  contentPlain?: string | null;
  /** 여러 연도가 함께 쓰는 문서에서 고친 내용을 받을 연도(주기 id). 없으면 RichDocFull.editCycleId 와 같은 기본값 */
  cycleId?: number | null;
}

/** 같은 사람이 이어서 고치는 자동 저장은 이 간격에 한 번만 고치기 전 본문을 change_log 에 남긴다 */
const BODY_HISTORY_GAP_MS = 10 * 60_000;

/** 이번 저장으로 다른 연도의 연결을 옮긴 사본(고치기 전 내용)과 그 사본을 쓰는 문항 */
export interface RichDocSplit {
  copyId: number;
  questions: LinkedQuestion[];
}

export type UpdateRichDocResult =
  | { kind: 'not_found' }
  | { kind: 'conflict'; server: RichDocFull }
  | { kind: 'year_gone'; yearLabel: string; server: RichDocFull }
  | { kind: 'frozen'; yearLabel: string }
  | { kind: 'ok'; doc: RichDocFull; split: RichDocSplit | null };

export function updateRichDoc(
  db: Database.Database,
  id: number,
  input: UpdateRichDocInput,
  userId: number,
): UpdateRichDocResult {
  const run = db.transaction((): UpdateRichDocResult => {
    const row = db
      .prepare('SELECT * FROM rich_doc WHERE id = ? AND deleted_at IS NULL')
      .get(id) as RichDocRow | undefined;
    if (!row) return { kind: 'not_found' };

    // 고른 연도의 연결이 그사이 사라졌는가: 남은 연도에 쓰지 않는다(R2-05)
    // 판도 어긋났으면 연결이 하나도 남지 않은 문서도 그렇게 알린다: 덮어써도 그 연도의 근거에는 들어가지 않는다(G2-13)
    const goneYear = missingEditYear(db, id, input.cycleId, input.rowVersion !== row.row_version);
    /** 409 로 거절한다. 지는 쪽 제출본도 change_log 에 남긴다(조용한 유실 금지) */
    const refuse = (): UpdateRichDocResult => {
      logChange(db, {
        actorId: userId,
        entity: 'rich_doc',
        entityId: id,
        action: 'conflict_lost',
        before: { rowVersion: row.row_version, note: goneYear ? '고른 연도의 연결 없음' : '서버 최신본 유지' },
        after: {
          submitted: {
            title: input.title,
            contentPlain: input.contentPlain ?? null, // 거절된 글도 되찾을 수 있게(설계서 §5)
            plainLen: (input.contentPlain ?? '').length,
            rowVersion: input.rowVersion,
            cycleId: input.cycleId ?? null,
          },
          note: '409로 거부된 클라이언트 제출본',
        },
      });
      const server = fullRichDocPayload(db, id)!;
      return goneYear ? { kind: 'year_gone', yearLabel: goneYear, server } : { kind: 'conflict', server };
    };

    // 낙관적 잠금: 화면이 본 버전과 다르면 거절. 문서가 나뉜 뒤면 첫 거절부터 까닭(year_gone)을 함께 알린다. 고른 연도의 연결이
    // 사라졌으면 내용이 같아도 거절한다: 다른 연도의 문서가 같을 뿐, 고른 연도의 근거에는 들어가지 않았다
    if (goneYear || input.rowVersion !== row.row_version) return refuse();

    const nextTitle = 'title' in input && input.title !== undefined ? input.title : row.title;
    const nextJson =
      'contentJson' in input && input.contentJson !== undefined
        ? normalizeContentJson(input.contentJson)
        : row.content_json;
    const nextPlain =
      'contentPlain' in input ? (input.contentPlain ?? null) : row.content_plain;

    const changed =
      nextTitle !== row.title || nextJson !== row.content_json || nextPlain !== row.content_plain;
    if (!changed) {
      // 실변경 없음 — 버전 증가·로그 없이 현재본 반환 (멱등)
      return { kind: 'ok', doc: fullRichDocPayload(db, id)!, split: null };
    }

    const frozen = frozenEditYear(db, id, input.cycleId);
    if (frozen) return { kind: 'frozen', yearLabel: frozen };

    // 다른 연도 문항이 함께 쓰면, 그 연도의 연결은 고치기 전 내용의 사본으로 옮긴 뒤 고친다
    const split = splitOtherCycles(db, row, input.cycleId, userId, 'update');

    // 본문 변경 이력: 다른 사람이 고치거나 마지막 저장 뒤 오래 지났으면 고치기 전 본문을 남긴다(복원용).
    // 같은 사람의 자동 저장마다 본문 전체를 남기면 이력이 지나치게 커진다
    const lastMs = Date.parse(row.updated_at);
    const keepBody =
      nextJson !== row.content_json &&
      (row.updated_by !== userId || !Number.isFinite(lastMs) || Date.now() - lastMs >= BODY_HISTORY_GAP_MS);

    db.prepare(
      `UPDATE rich_doc
       SET title = ?, content_json = ?, content_plain = ?, row_version = row_version + 1,
           updated_at = ?, updated_by = ?
       WHERE id = ?`,
    ).run(nextTitle, nextJson, nextPlain, new Date().toISOString(), userId, id);

    logChange(db, {
      actorId: userId,
      entity: 'rich_doc',
      entityId: id,
      action: 'update',
      before: {
        title: row.title,
        plainLen: (row.content_plain ?? '').length,
        rowVersion: row.row_version,
        ...(keepBody ? { contentJson: row.content_json, contentPlain: row.content_plain } : {}),
      },
      after: { title: nextTitle, plainLen: (nextPlain ?? '').length, rowVersion: row.row_version + 1 },
    });

    return {
      kind: 'ok',
      doc: fullRichDocPayload(db, id)!,
      split: split ? { copyId: split.copyId, questions: linkedQuestions(db, split.copyId) } : null,
    };
  });
  return run();
}

export type DeleteRichDocResult =
  | { kind: 'not_found' }
  | { kind: 'conflict'; server: RichDocFull }
  | { kind: 'year_gone'; yearLabel: string; server: RichDocFull }
  | { kind: 'year_required' }
  | { kind: 'frozen'; yearLabel: string }
  | { kind: 'ok'; keptCopyId: number | null };

/** 삭제 요청이 본 화면의 상태. 그사이 바뀌었으면 409 로 아무것도 지우지 않는다(ANC-07) */
export interface DeleteRichDocExpect {
  /** 화면이 본 rowVersion */
  rowVersion: number;
  /** 화면이 보여 준(삭제 확인에 나온) 연결 문항 id 목록 */
  questionIds: number[];
  /** 지울 연도(주기 id): 여러 연도가 함께 쓰는 문서면 이 연도에서만 지운다. 어느 문항에도 이어지지 않은 문서는 null */
  cycleId: number | null;
}

/**
 * soft delete: 링크 행 제거(question_passage 해제와 동일 방식) + change_log 보존.
 * 화면이 본 rowVersion, 연결 문항 목록과 지금 값이 다르면 아무것도 지우지 않고 conflict(ANC-07).
 * 다른 연도 문항이 함께 쓰는 문서면 그 연도의 연결은 지금 내용의 사본으로 옮기고 남긴다(PRE-23).
 * 문항에 이어진 문서인데 지울 연도가 없으면 서버가 연도를 짐작하지 않고 year_required
 */
export function deleteRichDoc(
  db: Database.Database,
  id: number,
  userId: number,
  expect: DeleteRichDocExpect,
): DeleteRichDocResult {
  const run = db.transaction((): DeleteRichDocResult => {
    const row = db
      .prepare('SELECT * FROM rich_doc WHERE id = ? AND deleted_at IS NULL')
      .get(id) as RichDocRow | undefined;
    if (!row) return { kind: 'not_found' };

    // 지울 연도의 연결이 그사이 사라졌으면 남은 연도의 근거를 지우지 않는다(R2-05)
    const goneYear = missingEditYear(db, id, expect.cycleId);
    if (goneYear) return { kind: 'year_gone', yearLabel: goneYear, server: fullRichDocPayload(db, id)! };

    const ids = (list: number[]): string => [...list].sort((a, b) => a - b).join(',');
    const sameLinks = ids(expect.questionIds) === ids(linkedQuestions(db, id).map((q) => q.questionId));
    if (expect.rowVersion !== row.row_version || !sameLinks) {
      return { kind: 'conflict', server: fullRichDocPayload(db, id)! };
    }
    if (expect.cycleId == null && linkCycles(db, id).length > 0) return { kind: 'year_required' };

    const frozen = frozenEditYear(db, id, expect.cycleId);
    if (frozen) return { kind: 'frozen', yearLabel: frozen };

    const split = splitOtherCycles(db, row, expect.cycleId, userId, 'delete');

    const links = db
      .prepare('SELECT question_id, sort, note FROM question_richdoc WHERE rich_doc_id = ? AND deleted_at IS NULL')
      .all(id) as { question_id: number; sort: number; note: string | null }[];
    for (const l of links) {
      db.prepare('DELETE FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ?').run(
        l.question_id,
        id,
      );
      logChange(db, {
        actorId: userId,
        entity: 'question',
        entityId: l.question_id,
        action: 'unlink',
        before: { richDocId: id, sort: l.sort, note: l.note, reason: 'rich_doc_deleted' },
      });
    }

    db.prepare(
      'UPDATE rich_doc SET deleted_at = ?, row_version = row_version + 1 WHERE id = ?',
    ).run(new Date().toISOString(), id);
    logChange(db, {
      actorId: userId,
      entity: 'rich_doc',
      entityId: id,
      action: 'delete',
      before: { title: row.title },
      after: { softDeleted: true, ...(split ? { keptCopyId: split.copyId, keptQuestionIds: split.questionIds } : {}) },
    });
    return { kind: 'ok', keptCopyId: split?.copyId ?? null };
  });
  return run();
}

// ── 문항 링크 ─────────────────────────────────────────────────────────────────

export type LinkRichDocResult =
  | { kind: 'rich_doc_not_found' }
  | { kind: 'question_not_found' }
  | { kind: 'duplicate' }
  | { kind: 'linked'; sort: number };

export function linkRichDocToQuestion(
  db: Database.Database,
  richDocId: number,
  questionId: number,
  userId: number,
): LinkRichDocResult {
  const run = db.transaction((): LinkRichDocResult => {
    const doc = db
      .prepare('SELECT id FROM rich_doc WHERE id = ? AND deleted_at IS NULL')
      .get(richDocId);
    if (!doc) return { kind: 'rich_doc_not_found' };
    const question = db
      .prepare('SELECT id FROM question WHERE id = ? AND deleted_at IS NULL')
      .get(questionId);
    if (!question) return { kind: 'question_not_found' };
    const existing = db
      .prepare('SELECT sort FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ?')
      .get(questionId, richDocId);
    if (existing) return { kind: 'duplicate' };

    const sort = nextEvidenceSort(db, questionId);
    db.prepare(
      'INSERT INTO question_richdoc (question_id, rich_doc_id, sort) VALUES (?, ?, ?)',
    ).run(questionId, richDocId, sort);
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: questionId,
      action: 'link',
      after: { richDocId, sort },
    });
    return { kind: 'linked', sort };
  });
  return run();
}

export type UnlinkRichDocResult =
  | { kind: 'link_not_found' }
  | { kind: 'unlinked' };

/** 문항-문서 링크 해제 (문서 자체는 삭제하지 않음 — 공유/독립 가능) */
export function unlinkRichDocFromQuestion(
  db: Database.Database,
  richDocId: number,
  questionId: number,
  userId: number,
): UnlinkRichDocResult {
  const run = db.transaction((): UnlinkRichDocResult => {
    const link = db
      .prepare('SELECT sort, note FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ? AND deleted_at IS NULL')
      .get(questionId, richDocId) as { sort: number; note: string | null } | undefined;
    if (!link) return { kind: 'link_not_found' };
    db.prepare('DELETE FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ?').run(
      questionId,
      richDocId,
    );
    logChange(db, {
      actorId: userId,
      entity: 'question',
      entityId: questionId,
      action: 'unlink',
      before: { richDocId, sort: link.sort, note: link.note },
    });
    return { kind: 'unlinked' };
  });
  return run();
}
