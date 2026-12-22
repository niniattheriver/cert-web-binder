/**
 * 문항 PDF 일괄 인입 서비스 — 설계서 §6.1(가져오기 원칙 공유), §6.2-1·3, §10 Day 1
 *
 * 드라이런: PDF 추출·파싱 결과를 import_batch(kind='question_pdf', dry_run=1)에 통째로 저장.
 *           DB 도메인 데이터는 절대 변경하지 않는다.
 * 커밋:     드라이런이 저장한 summary_json을 재사용(재파싱 없음) →
 *           커밋 직전 data/backups/pre-import-YYYYMMDD-HHmm.db 스냅샷(backup API) →
 *           전체 단일 트랜잭션으로 category/question 업서트.
 *           업서트 키 (분야코드, 문항번호). **가져오기는 절대 삭제하지 않는다** —
 *           개정표 '삭제' 행은 결과에 보고만 한다. 답변·채점·근거 링크는 어떤 모드에서도 불변.
 *           모든 변경은 change_log(actor_kind='import', batch_id, action='import')에 기록.
 * 멱등:     동일 내용 재커밋 → unchanged로 집계(행 변경·row_version 증가 없음).
 *
 * DB 핸들은 인자로 받는다(테스트 :memory: / CLI 임의 파일 / 라우트의 공용 db).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { cycleOfYear, getActiveCycle, pinActiveCycleIfEmpty, type ActiveCycle } from '../db/cycles.js';
import { extractPdfPagesIsolated } from '../pdf/extract.js';
import { parseQuestionPdf } from '../pdf/question-parser/index.js';
import { EDITION_YEAR_MAX, EDITION_YEAR_MIN, QUESTION_NO_RE } from '../pdf/question-parser/patterns.js';
import type { ParsedQuestion, ParseResult } from '../pdf/question-parser/types.js';
import { lastQuestionBatchSql } from './question-pdf-files.js';

type DB = Database.Database;

/**
 * 인입 모드 (§6.1 + v1.5 A-1):
 *  - overwrite:     본문·배점·유형을 파서 값으로 덮어씀 (연초 신규 인입/연차 개정 기본)
 *  - keep_existing: 기존 행은 그대로 두고 신규만 추가
 *  - reingest:      비파괴 재인입 — 파서 소유분(body·topic·챕터·sort)만 갱신,
 *                   배점/유형/해당없음이 저장값과 다르면 덮어쓰지 않고 needs_recheck + 차이 목록.
 *                   세부항목표는 계약 통과 시에만 인입(채점 존재 문항은 모드 자동 전환 금지).
 */
export type ImportMode = 'overwrite' | 'keep_existing' | 'reingest';

/**
 * 파일명 기반 분야코드 도출 (설계서 §6.2-1 계약: 파서는 분야코드를 추론하지 않고
 * 인입 계층이 파일명으로 주입한다 — 문항번호 첫 그룹 ≠ 분야이므로).
 * 확장자(.pdf)와 선행 "YYYY_"(4자리 연도 + 밑줄)를 제거한 stem 이 분야코드다.
 *   "2026_분자진단검사.pdf"       → "분자진단검사"
 *   "2026_임상화학_요경검학.pdf"  → "임상화학_요경검학"  (분야명 내부의 밑줄은 보존)
 */
export function categoryCodeFromFileName(fileName: string): string {
  const base = fileName.split(/[/\\]/).pop() ?? fileName; // 경로가 섞여 와도 방어
  return base
    .replace(/\.pdf$/i, '')
    .replace(/^\d{4}_/, '')
    .trim()
    .normalize('NFC'); // macOS 파일명은 NFD(자모 분해) — DB 코드(NFC)와 불일치 시 중복 분야 생성 사고 방지
}

/**
 * 커밋/드라이런 공용 분야코드 결정.
 * 파서가 명시적으로 코드를 주면(구 경로·테스트 픽스처의 명시 주입) 우선하고,
 * 없으면(실물 파서는 항상 null) 파일명에서 도출한다 — 설계서의 "파일명 우선" 계약.
 */
function resolveCategoryCode(fileName: string, parse: ParseResult): string {
  const fromParse = parse.categoryCode?.trim();
  return fromParse && fromParse.length > 0 ? fromParse : categoryCodeFromFileName(fileName);
}

// ---------------------------------------------------------------------------
// 연도와 분야를 파일 이름이 아닌 PDF 내용으로 맞추기 (2026-11-12, 설계서 §6.2)
//   연도: 개정표 제목 "YYYY 년 개정판"(파서 editionYear). 화면에서 고른 연도보다 우선한다.
//   분야: 표지 분야명으로 이미 있는 분야(대상 연도 → 이월 원본 연도 → 나머지 최신순)와 짝을 짓는다.
//         표지로 못 찾을 때만 파일 이름을 쓰고, 둘 다 없으면 표지 분야명으로 새 분야를 만든다.
//   드라이런이 정한 분야코드를 summary_json 에 적어 두고 커밋은 그 값을 그대로 쓴다(미리보기 = 실행).
// ---------------------------------------------------------------------------

/** 사람이 고칠 수 있는 입력 문제(연도가 다른 파일이 섞임, 같은 분야 파일이 둘 등). 라우트가 400 으로 알린다. */
export class ImportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportInputError';
  }
}

/**
 * 분야 이름 비교 열쇠: 한글 표기 통일(NFC) 뒤 공백과 구분 기호를 지우고 영문은 소문자로.
 *   "임상화학[요경검학]", "임상화학_요경검학", "임상화학 요경검학" → "임상화학요경검학"
 * 대괄호 안 글자는 남긴다(지우면 임상화학 두 분야가 같은 열쇠가 된다).
 */
export function categoryKey(s: string): string {
  return s
    .normalize('NFC')
    .replace(/[\s_\-[\]()（）【】·.,]/g, '')
    .toLowerCase();
}

/**
 * 파일 이름 비교 열쇠: 경로, 확장자, 끝의 내려받기 번호("(1)"), 연도("2027", "2027년")를 빼고 categoryKey.
 *   "2027_임상화학_요경검학.pdf", "임상화학 요경검학 2027.pdf", "2027-임상화학_요경검학 (1).pdf" → "임상화학요경검학"
 */
export function fileNameKey(fileName: string): string {
  const base = (fileName.split(/[/\\]/).pop() ?? fileName).normalize('NFC');
  const stem = base.replace(/\.pdf$/i, '').replace(/\s*\(\d{1,3}\)\s*$/, '');
  return categoryKey(stem.replace(/(?:19|20)\d{2}\s*년?/g, ' '));
}

/** 새 분야의 코드: 표지 분야명을 코드 모양으로. "임상화학[요경검학]" → "임상화학_요경검학", "개인정보 보호" → "개인정보_보호" */
export function codeFromCoverName(name: string): string {
  return name
    .normalize('NFC')
    .trim()
    .replace(/[[\]()（）【】\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

/** 드라이런이 정한 분야 (미리보기에 그대로 보이고 커밋이 그대로 쓴다) */
export interface CategoryMatch {
  code: string;
  /**
   * parser: 파서가 코드를 직접 줌(데모 시드, 시험 픽스처)
   * coverName: 표지 분야명으로 이미 있는 분야와 짝을 지음
   * code: 이름이 같은 분야는 없고 코드만 표지 분야명과 맞음(이름이 다른 분야. 분야 이름을 바꾸지 않는다)
   * fileName: 표지로는 못 찾아 파일 이름으로 이미 있는 분야와 짝을 지음
   * new: 이미 있는 분야와 짝이 없어 새 분야로 만듦
   * none: 문항을 한 건도 읽지 못해 이 파일은 가져오지 않음(분야를 정하지 않는다. code 는 빈 문자열)
   */
  by: 'parser' | 'coverName' | 'code' | 'fileName' | 'new' | 'none';
  /** 짝을 지은 분야가 있는 주기의 연도(by 가 coverName/code/fileName 일 때. 연도 없는 주기면 null) */
  matchedYear: number | null;
}

/**
 * 표지 분야명과 이름이 다른데 코드나 파일 이름만 맞은 분야. 코드는 예전 규칙(파일 이름)으로 정해지기도 하고 파일 이름은
 * 누구나 바꿀 수 있어서, 그것만으로 같은 분야로 볼 수 없다. 사람이 같은 분야라고 확인하기(DryRunOptions.confirmed)
 * 전에는 잇지 않는다.
 */
export interface CategoryNameConflict {
  /** 확인 값: 화면은 이 값을 돌려보내 확인한다. 보인 표지 분야명과 두 분야(이름, 연도)가 하나라도 달라지면 바뀐다 */
  key: string;
  /** PDF 표지의 분야명 */
  cover: string;
  code: string;
  /**
   * 가져올 연도에서 코드나 파일 이름만 맞은 분야. 확인 전에는 실행을 거부한다. 없으면 null.
   * changed: 답변, 예/아니오, 점수, 검토완료가 있는 기존 문항 중 이 파일과 본문이 다른 수('지금 그대로 두기'가 아니면 바뀐다)
   */
  target: { year: number | null; name: string; changed: number } | null;
  /** 물려받을 지난 연도에서 코드가 같은 분야와, 확인하면 물려받을 문항 수. 확인 전에는 물려받지 않는다. 없으면 null */
  carry: {
    year: number | null;
    name: string;
    matched: number;
    withAnswer: number;
    withEvidence: number;
  } | null;
  confirmed: boolean;
}

interface CategoryCandidate {
  cycleId: number;
  year: number | null;
  code: string;
  name: string;
}

/** 가져올 주기에서는 파일과 함께 지운 분야도 찾는다. 같은 표지로 다시 들일 때 원래 분야코드를 써야 한다. */
function loadCategoryCandidates(db: DB, preferred: Array<number | null | undefined>): CategoryCandidate[][] {
  const rows = db
    .prepare(
      `SELECT c.cycle_id AS cycleId, cy.year AS year, c.code AS code, c.name AS name
       FROM category c JOIN cycle cy ON cy.id = c.cycle_id
       WHERE cy.is_practice = 0 AND (c.deleted_at IS NULL OR (c.cycle_id = ? AND EXISTS (
         SELECT 1 FROM question_pdf f WHERE f.category_id = c.id AND f.deleted_at = c.deleted_at)))
       ORDER BY cy.year IS NULL, cy.year DESC, cy.id DESC, c.id`,
    )
    .all(preferred[0] ?? null) as CategoryCandidate[];
  const groups = new Map<number, CategoryCandidate[]>();
  for (const r of rows) {
    const g = groups.get(r.cycleId);
    if (g) g.push(r);
    else groups.set(r.cycleId, [r]);
  }
  const order: number[] = [];
  for (const id of preferred) if (id != null && groups.has(id) && !order.includes(id)) order.push(id);
  for (const id of groups.keys()) if (!order.includes(id)) order.push(id);
  return order.map((id) => groups.get(id)!);
}

/** 우선순위가 가장 높은, 조건에 맞는 분야가 있는 주기에서 분야가 하나뿐이면 그 분야. 둘 이상이면 ambiguous. */
function pickCategory(
  groups: CategoryCandidate[][],
  pred: (c: CategoryCandidate) => boolean,
): { hit: CategoryCandidate | null; ambiguous: boolean } {
  for (const g of groups) {
    const hits = g.filter(pred);
    if (hits.length === 0) continue;
    const codes = new Set(hits.map((h) => h.code));
    return codes.size === 1 ? { hit: hits[0]!, ambiguous: false } : { hit: null, ambiguous: true };
  }
  return { hit: null, ambiguous: false };
}

const collapseSpace = (s: string): string => s.normalize('NFC').trim().replace(/\s+/g, ' ');

/**
 * 두 분야 이름을 같은 분야의 다른 표기로 볼 수 있는가: 비교 열쇠가 같거나, 한쪽이 다른 쪽에서 끝의 대괄호 꼬리만
 * 뗀 이름("수혈의학[공통]"과 "수혈의학"). 대괄호 안이 서로 다르면 다른 분야다("임상화학[가]"와 "임상화학[나]").
 */
function namesCompatible(a: string, b: string): boolean {
  const bare = (s: string): string => categoryKey(s.normalize('NFC').replace(/\s*\[[^\]]*\]\s*$/, ''));
  const ka = categoryKey(a);
  const kb = categoryKey(b);
  return ka === kb || bare(a) === kb || ka === bare(b);
}

/**
 * 표지 분야명으로 분야를 찾는다. 주기마다 이름 그대로, 이름의 비교 열쇠, 코드의 비교 열쇠를 차례로 보고, 찾으면 다음
 * 주기로 넘어가지 않는다. (모든 주기의 정확 일치를 먼저 보면, 대상 연도에서 표기만 다른 분야를 두고 다른 연도 분야와
 * 짝을 지었다.) viaCode: 코드만 맞고 이름은 다른 분야
 */
function pickByCover(
  groups: CategoryCandidate[][],
  cover: string,
): { hit: CategoryCandidate | null; ambiguous: boolean; viaCode: boolean } {
  const exact = collapseSpace(cover);
  const k = categoryKey(cover);
  for (const g of groups) {
    for (const pred of [
      (c: CategoryCandidate) => collapseSpace(c.name) === exact,
      (c: CategoryCandidate) => categoryKey(c.name) === k,
      (c: CategoryCandidate) => categoryKey(c.code) === k,
    ]) {
      const found = pickCategory([g], pred);
      if (found.hit || found.ambiguous) {
        return { ...found, viaCode: found.hit !== null && !namesCompatible(found.hit.name, cover) };
      }
    }
  }
  return { hit: null, ambiguous: false, viaCode: false };
}

/**
 * 한 파일의 분야를 정한다. notes 에 미리보기 경고 문구를 더한다.
 * hit: 짝을 지은 기존 분야(그 분야가 있는 주기를 알아야 대상 연도와의 코드 충돌을 볼 수 있다)
 */
function matchCategory(
  groups: CategoryCandidate[][],
  fileName: string,
  parse: ParseResult,
  notes: string[],
): { match: CategoryMatch; hit: CategoryCandidate | null } {
  const explicit = parse.categoryCode?.trim();
  if (explicit) return { match: { code: explicit, by: 'parser', matchedYear: null }, hit: null };

  const cover = parse.categoryName?.trim() || null;
  const fKey = fileNameKey(fileName);
  const byFile =
    fKey.length > 0
      ? pickCategory(groups, (c) => categoryKey(c.code) === fKey || categoryKey(c.name) === fKey)
      : { hit: null, ambiguous: false };

  if (cover) {
    const byCover = pickByCover(groups, cover);
    if (byCover.hit) {
      if (byFile.hit && byFile.hit.code !== byCover.hit.code) {
        notes.push(
          `파일 이름은 '${byFile.hit.name}' 분야를 가리키지만 PDF 표지의 분야명 '${cover}'을(를) 따랐습니다.`,
        );
      }
      return {
        match: {
          code: byCover.hit.code,
          by: byCover.viaCode ? 'code' : 'coverName',
          matchedYear: byCover.hit.year,
        },
        hit: byCover.hit,
      };
    }
    if (byCover.ambiguous) {
      notes.push(`표지 분야명 '${cover}'과(와) 같은 분야가 여럿이라 표지로는 분야를 정하지 못했습니다.`);
    }
  }

  if (byFile.hit) {
    if (!cover) {
      notes.push(
        `표지에서 분야명을 읽지 못해 파일 이름으로 '${byFile.hit.name}' 분야에 맞췄습니다. 분야가 맞는지 확인하세요.`,
      );
    }
    return { match: { code: byFile.hit.code, by: 'fileName', matchedYear: byFile.hit.year }, hit: byFile.hit };
  }

  const code = cover ? codeFromCoverName(cover) : categoryCodeFromFileName(fileName);
  if (groups.length > 0) {
    notes.push(`이미 있는 분야 중 같은 분야를 찾지 못해 새 분야(코드 '${code}')로 만듭니다.`);
  }
  return { match: { code, by: 'new', matchedYear: null }, hit: null };
}

/** 가져오기 연도: PDF 의 개정판 연도 → 화면에서 고른 연도 → (둘 다 없으면) 현재 주기 */
function resolveTargetYear(
  files: ParsedFileInput[],
  requested: number | null,
): { targetYear: number | null; yearSource: 'pdf' | 'selected' | 'active' } {
  const byYear = new Map<number, string[]>();
  for (const f of files) {
    const y = f.parse.editionYear;
    if (y == null || y < EDITION_YEAR_MIN || y > EDITION_YEAR_MAX) continue;
    const list = byYear.get(y);
    if (list) list.push(f.fileName);
    else byYear.set(y, [f.fileName]);
  }
  if (byYear.size > 1) {
    const parts = [...byYear.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([y, names]) => `${y}년(${names.join(', ')})`);
    throw new ImportInputError(
      `개정판 연도가 다른 문항 PDF가 섞여 있습니다: ${parts.join(', ')}. 연도별로 나눠서 가져오세요.`,
    );
  }
  if (byYear.size === 1) return { targetYear: [...byYear.keys()][0]!, yearSource: 'pdf' };
  if (requested != null) return { targetYear: requested, yearSource: 'selected' };
  return { targetYear: null, yearSource: 'active' };
}

/**
 * 개정표 수정유형 원문이 채점 재확인(needs_recheck)을 유발하는지 (설계서 실물 서식 계약).
 * 트리거: "배점 변경", "해당없음 유무변경" (공백 변형 허용).
 */
const RECHECK_TRIGGER_RE = /배점\s*변경|해당\s*없음\s*유무\s*변경/;
function revisionTriggersRecheck(note: string | null): boolean {
  return note != null && RECHECK_TRIGGER_RE.test(note);
}

/** 개정표가 침묵했는데 물려받은 전년도 본문과 다를 때 붙이는 수정 사유(설계서 §6.2 이월 정책) */
const CARRY_BODY_CHANGED_NOTE = '전년도 대비 내용 변경(개정표 미기재)';

type TableRevision = { kind: 'new' | 'modified'; note: string };
interface EffectiveRevision {
  status: 'new' | 'modified' | 'same' | null;
  note: string | null;
}

/** 개정표의 신규/수정 행(삭제 행은 보고만 하므로 뺀다) */
function tableRevisions(parse: ParseResult): Map<string, TableRevision> {
  const m = new Map<string, TableRevision>();
  for (const r of parse.revisionSummary) {
    if (r.kind !== 'deleted') m.set(r.questionNo, { kind: r.kind, note: r.note });
  }
  return m;
}

/**
 * 문항의 개정 표시(revision_status, revision_note). 미리보기와 커밋이 같은 함수를 쓴다.
 * 개정표에 있으면 그 값, 개정표가 침묵하면 물려받은 전년도 본문(carriedBody)과 대조해 same/modified,
 * 물려받은 문항이 아니면 없음(null). 같은 PDF 를 다시 반영해도 같은 값이 나와야 개정 표시가 지워지지 않는다.
 */
function effectiveRevision(
  table: TableRevision | undefined,
  carriedBody: string | null,
  body: string,
): EffectiveRevision {
  if (table) return { status: table.kind, note: table.note };
  if (carriedBody == null) return { status: null, note: null };
  return normalizeBodyForCompare(body) === normalizeBodyForCompare(carriedBody)
    ? { status: 'same', note: null }
    : { status: 'modified', note: CARRY_BODY_CHANGED_NOTE };
}

/** 재확인(needs_recheck)을 켜는 개정 표시: 배점, 해당없음 유무 변경 사유, 또는 전년도 자료를 물려받은 수정 문항 */
function revisionNeedsRecheck(rev: EffectiveRevision, carried: boolean): boolean {
  return revisionTriggersRecheck(rev.note) || (carried && rev.status === 'modified');
}

/** 담당자가 문항에 넣은 것(재확인과 확인 창의 건수를 정할 때 본다) */
interface WorkRow {
  answer_choice: string | null;
  score: number | null;
  answer_json: string | null;
  answer_plain: string | null;
  findings_text: string | null;
  reviewed: number;
}

/** 담당자가 이미 손댄 문항인가: 예/아니오, 점수, 답변, 지적/권장사항, 검토완료 가운데 하나라도 있음 */
function hasWork(row: WorkRow): boolean {
  return (
    row.answer_choice !== null ||
    row.score !== null ||
    row.answer_json !== null ||
    [row.answer_plain, row.findings_text].some((t) => (t ?? '').trim() !== '') ||
    row.reviewed === 1
  );
}

/**
 * 새로 만드는 문항에 재확인을 붙일까: 개정 사유, 물려받은 수정 문항, 자동으로 넣지 못한 세부항목표, 만점을 줄 수 없는
 * 배점. 미리보기와 커밋이 같은 함수를 쓴다.
 */
function newQuestionNeedsRecheck(q: ParsedQuestion, rev: EffectiveRevision, carried: boolean): boolean {
  return (
    revisionNeedsRecheck(rev, carried) ||
    planNeedsRecheck(planCriteria(q.subItems, q.maxScore, [], false)) ||
    offScoreStep(q.maxScore)
  );
}

/**
 * 이미 있는 문항에 다시 반영한 PDF 가 재확인을 켜는가. 미리보기와 커밋이 같은 함수를 쓴다.
 *  - 개정 표시가 재확인을 켜는 값으로 실제로 바뀜
 *  - 물려받았거나 담당자가 손댄 문항의 본문이 저장된 것과 다름: 앞 본문을 보고 넣은 점수와 답변이 남는다(G3-5, G3-7)
 *  - 그런 문항이 신규로 바뀜: 번호만 같은 다른 문항인데 앞 답변과 근거가 남아 있다
 * 같은 원문을 다시 반영하면 모두 그대로라, 이미 마친 재확인을 되살리지 않는다(④).
 */
function revisionFiresRecheck(
  existing: { body: string; revision_status: string | null; revision_note: string | null } & WorkRow,
  rev: EffectiveRevision,
  carried: boolean,
  body: string,
): boolean {
  const sameMark = strEq(existing.revision_status, rev.status) && strEq(existing.revision_note, rev.note);
  if (!sameMark && revisionNeedsRecheck(rev, carried)) return true;
  if (!carried && !hasWork(existing)) return false;
  return (
    !sameBodyText(existing.body, body) ||
    (rev.status === 'new' && existing.revision_status !== 'new')
  );
}

/** 드라이런 입력(업로드 파일 또는 CLI가 읽은 파일) */
export interface DryRunFileInput {
  name: string;
  buffer: Uint8Array;
}

/**
 * 가져오기 대상 연도·전년도 이월 옵션.
 * year 미지정이면 종전과 동일하게 활성 주기로 인입한다.
 * carry(기본 켬): 새 연도 커밋 시 번호가 같은 문항의 답변·근거 연결을 전년도에서 복사.
 */
export interface DryRunOptions {
  year?: number;
  carry?: boolean;
  /** 표지와 이름이 다르지만 같은 분야가 맞다고 사람이 확인한 것(그때 보인 CategoryNameConflict.key) */
  confirmed?: string[];
}

/** 파싱 완료 입력 — summary_json에 이 형태 그대로 저장되어 커밋이 재사용한다. */
export interface ParsedFileInput {
  fileName: string;
  parse: ParseResult;
  /**
   * 드라이런이 PDF 내용으로 정한 분야코드(summary_json 에만 기록, 커밋이 그대로 쓴다).
   * 드라이런 입력으로 주어져도 무시하고 다시 정한다. 이 필드가 없는 예전 배치는 파일명 규칙으로 정한다.
   */
  resolvedCategoryCode?: string;
  /**
   * 드라이런이 분야를 정한 방법(summary_json 에만 기록). 커밋은 파일 이름으로 맞춘 분야의 이름을 표지 분야명으로
   * 바꾸지 않는다(표지가 그 분야를 가리키지 않으므로). 없으면(예전 배치) 종전처럼 본다.
   */
  categoryMatchBy?: CategoryMatch['by'];
  /** 가져올 연도에서 코드나 파일 이름만 맞은 이름 다른 분야인데 아직 확인하지 않음(summary_json 에만 기록): 커밋이 거부한다 */
  unconfirmedTarget?: { year: number | null; name: string };
  /** 물려받을 지난 연도 분야의 이름이 달라 물려받지 않음(summary_json 에만 기록): 커밋이 이 파일은 이월하지 않는다 */
  carryBlocked?: boolean;
}

/** 재인입 보호 필드 차이 (덮어쓰지 않고 보고 — A-1) */
export interface ProtectedDiff {
  questionNo: string;
  field: 'maxScore' | 'allowNa' | 'questionType' | 'gradeSymbol';
  current: unknown;
  parsed: unknown;
}

/** 세부항목표 예고 집계: 자동 등록(미채점 → 세부 채점 전환), 직접 전환 필요, 계약에 맞지 않아 넣지 않음(까닭) */
export interface CriteriaTally {
  eligible: number;
  manual: string[];
  violations: Array<{ questionNo: string; reason: string }>;
}

/** 드라이런 시점의 DB 대조 diff 리포트 (A-1 — 필드별 변경 건수. 커밋이 트랜잭션 안에서 재검증) */
export interface DryRunDiff {
  create: number;
  update: number;
  unchanged: number;
  /** 지운 뒤 다시 들이는 문항 수. 기존 값 유지 외의 방식은 답변, 점수, 근거도 다시 보인다. */
  deletedCount: number;
  /** DB에는 있으나 PDF에 없는 문항번호 — 삭제하지 않고 보고만 */
  missingInPdf: string[];
  /** 파서 소유 필드별 변경 문항 수 (재인입 모드 기준) */
  fieldChanges: Record<string, number>;
  /** 보호 필드(배점/유형/해당없음) 차이 — 재인입은 덮어쓰지 않고 needs_recheck */
  protectedDiffs: ProtectedDiff[];
  /** 세부항목표: 계약 통과 + 미채점 → 자동 인입 예정 건수('문항 설명만 새로 반영' 기준. 방식별 값은 criteriaByMode) */
  criteriaEligible: number;
  /** 세부항목표: 계약 통과 + 채점 존재 → 수동 전환 필요 문항번호 */
  criteriaManual: string[];
  /** 세부항목표 계약 위반 — 문항 전체 검수(부분 인입 금지) */
  criteriaViolations: Array<{ questionNo: string; reason: string }>;
  /**
   * 실행 방식별 세부항목표 예고. 합계를 대조하는 문항 배점이 방식마다 다르다: 새 문항과 '파일 내용으로 전부 바꾸기'는
   * PDF 배점, '문항 설명만 새로 반영'은 지켜 둔 기존 배점, '지금 그대로 두기'는 기존 문항을 건드리지 않는다.
   */
  criteriaByMode: Record<ImportMode, CriteriaTally>;
  /** criteriaByMode 의 manual 중, 저장된 세부항목이 PDF 와 달라 바꾸지 않는 문항번호(나머지는 채점이 있어 직접 전환할 것) */
  criteriaDifferByMode: Record<ImportMode, string[]>;
  /** 실행 방식별로, 재확인 표시를 새로 붙일 문항번호(새로 만들 문항 포함, 이미 붙어 있는 문항은 뺀다) */
  recheckByMode: Record<ImportMode, string[]>;
  /** 실행 방식별로, 이미 등록된 문항 중 갱신할 수와 그대로 둘 수(커밋 결과의 updated, unchanged 와 같은 기준) */
  countsByMode: Record<ImportMode, { update: number; unchanged: number }>;
  /** 자동배점 임계표 후보 문항번호 (활성화는 수동 — A-3) */
  autoCandidates: string[];
  /** 챕터 미배정 문항 수 (0이 아니면 목차 파싱 부분 실패 — UI 접두 폴백) */
  chapterMissing: number;
}

/** API 계약의 드라이런 파일 요약 */
export interface DryRunFileSummary {
  fileName: string;
  categoryCode: string | null;
  categoryName: string | null;
  /** 분야를 어떻게 정했는지 (표지 분야명, 파일 이름, 새 분야) */
  categoryMatch: CategoryMatch;
  /** 표지와 이름이 다른 분야라 사람이 확인할 것. 없으면 null */
  nameConflict: CategoryNameConflict | null;
  /** PDF 개정표에서 읽은 연도("YYYY 년 개정판"). 못 읽으면 null */
  editionYear: number | null;
  questionCount: number;
  revisionRows: number;
  /** 파서 경고 + 가져오기 확인 문구(분야를 파일 이름으로 맞춤, 새 분야, 연도를 못 읽음 등) */
  warnings: string[];
  questions: Array<{ questionNo: string; body: string; maxScore: number | null; allowNa: boolean }>;
  /** DB 대조 diff (대상 주기에 해당 분야가 있을 때. 없으면 전량 create) */
  diff: DryRunDiff;
  // ── 전년도 이월 미리보기 (연도 지정 + 이월 켬일 때만 0 초과) ──
  /** 업로드 문항 중 (분야코드, 문항번호)로 전년도 문항과 매칭된 수 */
  carryMatched: number;
  /** 매칭 중 전년도에 답변이 있는 문항 수 */
  carryWithAnswer: number;
  /** 매칭 중 전년도에 근거 연결(발췌·자유문서·첨부·링크)이 하나라도 있는 문항 수 */
  carryWithEvidence: number;
  /** 물려받을 문항 중 내용이 바뀌어(개정표 수정, 또는 개정표 침묵 + 본문 다름) '재확인' 표시를 붙일 수 */
  carryRecheck: number;
  /** 개정표가 신규라고 한 문항인데 전년도에 같은 번호가 있는 것: 물려받지 않는다 */
  carryNewCollisions: string[];
}

export interface DryRunResult {
  batchId: number;
  files: DryRunFileSummary[];
  /** 가져오기 대상 연도 (미지정이면 null = 활성 주기 인입) */
  targetYear: number | null;
  /** 화면(또는 호출자)이 고른 연도. PDF 연도와 다르면 PDF 연도를 따른다 */
  requestedYear: number | null;
  /** 대상 연도를 정한 근거: pdf = 개정판 연도, selected = 고른 연도(PDF 에서 못 읽음), active = 현재 주기 */
  yearSource: 'pdf' | 'selected' | 'active';
  /** 전년도 이월 여부 (연도 미지정이면 의미 없음) */
  carry: boolean;
  /** 이월 원본 주기 id: 대상 연도보다 작은 최신 연도 주기(없으면 null). 물려받기를 끄면 null */
  carrySourceCycleId: number | null;
  /** 물려받을 수 있는 지난 연도가 있는가(물려받기를 껐어도 알려 준다: 화면에서 다시 켤 수 있게) */
  carryAvailable: boolean;
  /** 물려받을 수 있는 지난 연도(없으면 null). 물려받기를 껐어도 알려 준다 */
  carrySourceYear: number | null;
  /** 전 파일 합계 (파일별 carry* 필드의 합) */
  carryMatched: number;
  carryWithAnswer: number;
  carryWithEvidence: number;
  carryRecheck: number;
  /** 파일별 carryNewCollisions 수의 합 */
  carryNewCollisions: number;
}

export interface CommitSkippedRow {
  fileName: string;
  questionNo: string;
  reason: string;
}

export interface CommitResult {
  created: number;
  updated: number;
  unchanged: number;
  categoriesCreated: number;
  /** 문항번호 형식 불일치·파일 내 중복 번호 등으로 건너뛴 행 */
  skipped: CommitSkippedRow[];
  /** 개정표 '삭제' 행 — 보고만 하고 절대 삭제하지 않는다 (§6.2) */
  revisionDeleted: Array<{ fileName: string; questionNo: string; note: string }>;
  snapshotFile: string | null;
  /** 문항이 들어간 주기. 들인 문항이 없는 묶음은 새 주기를 만들지 않으므로, 그 연도의 주기가 아직 없으면 0 */
  cycleId: number;
  /** 문항이 없던 현재 주기 대신 cycleId 를 현재로 정했으면 앞 현재 주기와 함께 옮긴 기관 지표 수(V3-CYCLE-01). 그대로 두었으면 null */
  currentMoved: { from: ActiveCycle; metrics: number } | null;
  // ── v1.5 A-1 (재인입) ──
  /** 보호 필드 차이 — 덮어쓰지 않고 needs_recheck 처리한 목록 */
  protectedDiffs: Array<ProtectedDiff & { fileName: string }>;
  /** 세부항목표 자동 인입(계약 통과 + 미채점 → composite 전환) 건수 */
  criteriaApplied: number;
  /** 세부항목표 계약 통과했으나 채점 존재 → 수동 전환 필요(needs_recheck) */
  criteriaManual: Array<{ fileName: string; questionNo: string }>;
  /** criteriaManual 중 저장된 세부항목이 PDF 와 달라 바꾸지 않은 문항 */
  criteriaDiffer: Array<{ fileName: string; questionNo: string }>;
  /** 세부항목표 계약 위반 — 부분 인입 금지, needs_recheck */
  criteriaViolations: Array<{ fileName: string; questionNo: string; reason: string }>;
  /** 이번 실행이 재확인 표시를 새로 붙인 문항(새로 만든 문항 포함) */
  rechecked: Array<{ fileName: string; questionNo: string }>;
  /** 자동배점 임계표 후보 (활성화는 수동 — A-3) */
  autoCandidates: Array<{ fileName: string; questionNo: string; rows: string[] }>;
  // ── 전년도 이월 (연도 지정 + 이월 켬 커밋에서만 0 초과) ──
  /** 답변·근거 연결을 전년도에서 복사한 신규 문항 수 (carried_from_id 설정) */
  carriedQuestions: number;
  /** 그중 답변(answer_json/answer_plain)이 복사된 문항 수 */
  carriedAnswers: number;
  /** 복사된 근거 연결 행 수 합계 (발췌 + 자유문서 + 첨부 + 링크) */
  carriedEvidence: number;
  /** 개정표가 신규라고 해서 전년도 같은 번호 문항을 물려받지 않은 문항 */
  carrySkippedNew: Array<{ fileName: string; questionNo: string }>;
}

export interface CommitOptions {
  /** 스냅샷 저장 디렉토리. null/미지정이면 스냅샷 생략(테스트 전용 — 운영 경로는 반드시 지정). */
  backupDir?: string | null;
}

/** 커밋 대상 배치가 없거나 드라이런 요약이 없을 때 */
export class BatchNotFoundError extends Error {
  constructor(batchId: number) {
    super(`가져오기 배치를 찾을 수 없습니다: ${batchId}`);
    this.name = 'BatchNotFoundError';
  }
}

/** 취소했거나 하루가 지나 문항 전문을 지운 미리보기를 실행하려 할 때 */
export class PreviewDiscardedError extends Error {
  constructor() {
    super('취소했거나 만든 지 하루가 지난 미리보기라 실행할 수 없습니다. 파일을 다시 올려 미리보기를 새로 만들어 주세요.');
    this.name = 'PreviewDiscardedError';
  }
}

/** 표지와 이름이 다른 분야로 가져오는 파일을 확인하지 않고 실행하려 할 때. 아무것도 쓰지 않는다. 라우트는 400 */
export class CategoryUnconfirmedError extends Error {
  constructor(files: ParsedFileInput[]) {
    super(
      '표지 분야명과 이름이 다른 분야로 가져오려는 파일이 있어 실행하지 않았습니다: ' +
        files
          .map((f) => `${f.fileName}(표지 '${f.parse.categoryName ?? ''}', 가져올 분야 '${f.unconfirmedTarget!.name}')`)
          .join(', ') +
        '. 같은 분야가 맞는지 미리보기에서 확인한 뒤 실행하세요.',
    );
    this.name = 'CategoryUnconfirmedError';
  }
}

/**
 * 미리보기를 만든 뒤 가져올 분야의 문항이 바뀌었거나(다른 가져오기가 먼저 실행됨), 현재 연도가 바뀌거나 처음 생겨 가져올
 * 주기가 달라졌을 때. 라우트는 409
 */
export class StalePreviewError extends Error {
  constructor(reason = '가져올 분야의 문항이 바뀌었습니다(다른 가져오기가 먼저 실행되었습니다)') {
    super(
      `미리보기를 만든 뒤 ${reason}. ` +
        '이 미리보기로는 실행하지 않았습니다. 같은 파일로 미리보기를 다시 만들어 바뀐 내용을 확인한 뒤 실행하세요.',
    );
    this.name = 'StalePreviewError';
  }
}

interface BatchSummaryJson {
  files: ParsedFileInput[];
  /** 커밋 이력(참고용) — files는 재커밋 멱등성을 위해 원본 그대로 유지한다. */
  commits?: Array<{ at: string; mode: ImportMode; created: number; updated: number; unchanged: number }>;
  // 연도 지정 드라이런이 기록 — 커밋은 클라이언트 입력을 믿지 않고 이 값을 쓴다.
  targetYear?: number;
  carry?: boolean;
  carrySourceCycleId?: number | null;
  /**
   * 미리보기가 대조한 주기. 커밋이 쓸 주기가 이와 다르면 거부한다: 연도를 정하지 않았는데 현재 연도가 바뀌었거나, 같은
   * 연도의 다른 주기가 현재 주기가 됐을 때. 연도 없이 만들 때 주기가 하나도 없었으면 null(커밋이 주기를 만든다). 그
   * 연도의 주기가 아직 없던 연도 배치와 예전 배치에는 없다
   */
  previewCycleId?: number | null;
  /** 미리보기 때 가져올 분야들의 상태 서명(questionStateSignature). 커밋이 다시 계산해 다르면 거부한다 */
  previewSignature?: string;
  /** 마지막 커밋 직후의 서명: 같은 배치를 다시 실행할 때는 이것과 비교한다(그 사이 바뀐 것이 없으면 통과) */
  lastSignature?: string;
  /** 실행하지 않은 미리보기를 취소했거나 만료되어 문항 전문을 지웠다(이때 files 는 없다) */
  discarded?: { at: string; reason: 'cancel' | 'expired' };
}

// ---------------------------------------------------------------------------
// 드라이런
// ---------------------------------------------------------------------------

/** PDF 버퍼들 → 추출·파싱 → 드라이런 기록. 암호화/손상 PDF는 extract.ts의 에러가 그대로 전파된다. */
export async function dryRunFromFiles(
  db: DB,
  files: DryRunFileInput[],
  userId: number | null,
  opts: DryRunOptions = {},
): Promise<DryRunResult> {
  const parsed: ParsedFileInput[] = [];
  for (const f of files) {
    // 작업 스레드에서(주 스레드를 막지 않게, SR-01). 복사본을 옮기고, 상한에 걸리면 InvalidPdfError 의 하위(400)
    const pages = await extractPdfPagesIsolated(f.buffer);
    const parse = parseQuestionPdf(pages.map((p) => ({ pageNo: p.pageNo, text: p.text })));
    parsed.push({ fileName: f.name, parse });
  }
  return dryRunFromParsed(db, parsed, userId, opts);
}

/** 대상 연도의 이월 원본 주기: 그보다 작은 최신 연도 중 살아 있는 분야가 있는 주기. 여럿이면 cycleOfYear 와 같은 순서 */
function findCarrySourceCycleId(db: DB, targetYear: number): number | null {
  const row = db
    .prepare(
      `SELECT cy.id FROM cycle cy
       WHERE cy.year IS NOT NULL AND cy.year < ?
         AND EXISTS (SELECT 1 FROM category c WHERE c.cycle_id = cy.id AND c.deleted_at IS NULL)
       ORDER BY cy.year DESC, cy.id = ? DESC, cy.id DESC LIMIT 1`,
    )
    .get(targetYear, getActiveCycle(db)?.id ?? null) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * 파일마다 분야를 정한다(드라이런이 쓰고, 커밋이 미리보기가 아직 맞는지 다시 볼 때도 쓴다).
 * 문항 0건 파일은 정하지 않는다(by 'none'). 다른 연도와 맞췄는데 가져올 주기에서 같은 코드가 다른 분야이거나,
 * 두 파일이 같은 분야로 읽히면 ImportInputError.
 */
function resolveCategories(
  db: DB,
  files: ParsedFileInput[],
  intoCycleId: number | null,
  carrySourceCycleId: number | null,
): {
  matches: CategoryMatch[];
  notesByFile: string[][];
  /** 이름은 표지와 다르고 코드나 파일 이름만 맞은(by 'code', 'fileName') 분야가 가져올 주기에 있으면 그 분야 */
  otherNamed: Array<{ year: number | null; name: string } | null>;
} {
  const empty = files.map((f) => f.parse.questions.length === 0);
  const otherNamed: Array<{ year: number | null; name: string } | null> = files.map(() => null);
  const groups = loadCategoryCandidates(db, [intoCycleId, carrySourceCycleId]);
  const notesByFile = files.map(() => [] as string[]);
  // 다른 연도 분야와 짝을 지었는데 가져올 주기에서 같은 코드가 다른 분야(비교 열쇠가 다른 이름)면, 그 코드로
  // 가져오면 남의 분야에 문항이 들어가고 이름까지 바뀐다. 어느 분야인지 정할 수 없으므로 거부한다.
  const intoCat = db.prepare(
    `SELECT name FROM category WHERE cycle_id = ? AND code = ? ORDER BY deleted_at IS NOT NULL, id LIMIT 1`,
  );
  const matches = files.map((f, i): CategoryMatch => {
    if (!empty[i]) {
      const { match, hit } = matchCategory(groups, f.fileName, f.parse, notesByFile[i]!);
      if (hit && intoCycleId != null && hit.cycleId !== intoCycleId) {
        const there = intoCat.get(intoCycleId, hit.code) as { name: string } | undefined;
        if (there && categoryKey(there.name) !== categoryKey(hit.name)) {
          throw new ImportInputError(
            `'${f.fileName}'을(를) ${hit.year != null ? `${hit.year}년` : '다른 연도'}의 '${hit.name}' 분야(코드 ${hit.code})와 ` +
              `맞췄지만, 가져올 연도에는 같은 코드(${hit.code})가 '${there.name}' 분야입니다. ` +
              '어느 분야로 가져올지 정할 수 없어 멈췄습니다. 두 분야의 이름과 PDF 표지를 확인해 주세요.',
          );
        }
      }
      const cover = f.parse.categoryName?.trim();
      if (hit && cover && (match.by === 'code' || match.by === 'fileName')) {
        if (hit.cycleId === intoCycleId && !namesCompatible(hit.name, cover)) {
          otherNamed[i] = { year: hit.year, name: hit.name };
        } else {
          notesByFile[i]!.push(
            match.by === 'code'
              ? `표지 분야명 '${cover}'과(와) 이름이 같은 분야가 없어, 코드(${hit.code})가 같은 ` +
                  `${hit.year != null ? `${hit.year}년 ` : ''}'${hit.name}' 분야와 맞췄습니다. 분야가 맞는지 확인하세요.`
              : `표지 분야명 '${cover}'과(와) 같은 분야를 찾지 못해 파일 이름으로 '${hit.name}' 분야에 맞췄습니다. 분야가 맞는지 확인하세요.`,
          );
        }
      }
      return match;
    }
    notesByFile[i]!.push(
      '문항을 한 건도 읽지 못해 이 파일은 가져오지 않습니다. 스캔한 PDF라면 글자를 고를 수 있는 PDF로 다시 받아 올려 주세요.',
    );
    return { code: '', by: 'none', matchedYear: null };
  });
  const byCode = new Map<string, string[]>();
  files.forEach((f, i) => {
    if (empty[i]) return;
    const list = byCode.get(matches[i]!.code);
    if (list) list.push(f.fileName);
    else byCode.set(matches[i]!.code, [f.fileName]);
  });
  for (const [code, names] of byCode) {
    if (names.length > 1) {
      throw new ImportInputError(
        `같은 분야('${code}')로 읽힌 파일이 ${names.length}개입니다: ${names.join(', ')}. 한 분야에 한 파일만 올려 주세요.`,
      );
    }
  }
  // 새 분야끼리 표지 분야명의 비교 열쇠가 같으면(띄어쓰기, 기호만 다름) 같은 분야로 본다. 다음 가져오기부터는
  // 비교 열쇠로 짝을 짓기 때문에, 따로 만들면 어느 쪽으로 가져올지 정할 수 없게 된다.
  const newByKey = new Map<string, number[]>();
  files.forEach((f, i) => {
    if (empty[i] || matches[i]!.by !== 'new') return;
    const k = categoryKey(f.parse.categoryName?.trim() || matches[i]!.code);
    const list = newByKey.get(k);
    if (list) list.push(i);
    else newByKey.set(k, [i]);
  });
  for (const idx of newByKey.values()) {
    if (idx.length > 1) {
      const list = idx.map((i) => `${files[i]!.fileName}('${files[i]!.parse.categoryName?.trim() || matches[i]!.code}')`);
      throw new ImportInputError(
        `표지 분야명이 띄어쓰기나 기호만 다른 파일이 ${idx.length}개입니다: ${list.join(', ')}. ` +
          '같은 분야로 보므로 한 분야에 한 파일만 올려 주세요.',
      );
    }
  }
  return { matches, notesByFile, otherNamed };
}

/** 그 분야에서 담당자가 이미 손댄 문항(hasWork) 중 PDF 에 같은 번호가 있고 본문이 다른 수. 재확인을 붙이는 기준과 같다 */
function countAnsweredBodyChanges(db: DB, cycleId: number, code: string, parse: ParseResult): number {
  // 지운 문항도 같은 번호를 다시 반영하면 입력해 둔 답변과 점수가 복원되므로 함께 센다.
  const rows = db
    .prepare(
      `SELECT q.question_no AS no, q.body, q.answer_choice, q.score, q.answer_json, q.answer_plain, q.findings_text, q.reviewed
         FROM question q JOIN category c ON c.id = q.category_id
        WHERE c.cycle_id = ? AND c.code = ?`,
    )
    .all(cycleId, code) as Array<{ no: string; body: string } & WorkRow>;
  return rows.filter((row) => {
    const q = parse.questions.find((p) => p.questionNo === row.no);
    return hasWork(row) && q !== undefined && !sameBodyText(q.body, row.body);
  }).length;
}

/**
 * 표지와 이름이 다른 분야를 가져오거나 물려받게 되는지 본다. 물려받을 지난 연도 분야는 코드로 찾으므로, 이름이 표지와
 * 다르면 남의 답변과 근거가 들어올 수 있다. 확인할 것이 있으면 conflict 와 미리보기 문구, 확인 전이면 막을 표시를 준다.
 * 확인(confirmed)은 그때 보인 것에만 듣는다: 물려받기를 켜는 등으로 보일 것이 달라지면 다시 묻는다(R3-11).
 */
function checkCategoryNames(
  db: DB,
  parse: ParseResult,
  match: CategoryMatch,
  otherNamed: { year: number | null; name: string } | null,
  intoCycleId: number | null,
  carrySourceCycleId: number | null,
  confirmedKeys: string[],
): { conflict: CategoryNameConflict | null; carryBlocked: boolean; notes: string[] } {
  const cover = parse.categoryName?.trim();
  const none = { conflict: null, carryBlocked: false, notes: [] };
  // 표지를 못 읽었거나 분야코드를 직접 준 경우(시드, 시험)는 견줄 이름이 없다
  if (!cover || match.by === 'none' || match.by === 'parser') return none;
  const src =
    carrySourceCycleId == null
      ? undefined
      : (db
          .prepare(
            `SELECT c.name, cy.year FROM category c JOIN cycle cy ON cy.id = c.cycle_id
              WHERE c.cycle_id = ? AND c.code = ? AND c.deleted_at IS NULL`,
          )
          .get(carrySourceCycleId, match.code) as { name: string; year: number | null } | undefined);
  const otherSrc = src !== undefined && !namesCompatible(src.name, cover) ? src : null;
  let carry: CategoryNameConflict['carry'] = null;
  if (otherSrc) {
    const s = computeCarryStats(db, carrySourceCycleId, intoCycleId, match.code, parse);
    if (s.carryMatched > 0) {
      carry = {
        year: otherSrc.year,
        name: otherSrc.name,
        matched: s.carryMatched,
        withAnswer: s.carryWithAnswer,
        withEvidence: s.carryWithEvidence,
      };
    }
  }
  if (!otherNamed && !carry) return { ...none, carryBlocked: otherSrc !== null };

  const target = otherNamed && {
    ...otherNamed,
    changed: countAnsweredBodyChanges(db, intoCycleId!, match.code, parse),
  };
  const shown = [cover, match.code, target && [intoCycleId, target.name], carry && [carrySourceCycleId, carry.name]];
  const key = crypto.createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16);
  const confirmed = confirmedKeys.includes(key);
  const yearOf = (y: number | null): string => (y != null ? `${y}년` : '현재 연도');
  const notes: string[] = [];
  if (target) {
    const there = `${yearOf(target.year)} '${target.name}' 분야`;
    const only =
      match.by === 'fileName'
        ? `파일 이름만 보고 ${there}에 맞췄습니다`
        : `이름이 같은 분야가 없고 코드(${match.code})만 같은 ${there}가 있습니다`;
    notes.push(
      confirmed
        ? `표지 분야명은 '${cover}'입니다. 확인한 대로 ${there}로 가져오고 분야 이름은 바꾸지 않습니다.`
        : `표지 분야명은 '${cover}'인데 ${only}. 같은 분야인지 확인하기 전에는 가져오지 않습니다(이미 입력한 내용이 있는 문항 중 이 파일과 본문이 다른 것 ${target.changed}건).`,
    );
  }
  if (carry) {
    notes.push(
      confirmed
        ? `표지 분야명은 '${cover}'입니다. 확인한 대로 코드(${match.code})가 같은 ${yearOf(carry.year)} '${carry.name}' 분야에서 물려받습니다.`
        : `물려받을 ${yearOf(carry.year)}의 같은 코드(${match.code}) 분야는 이름이 '${carry.name}'입니다. 표지 분야명 '${cover}'과(와) 달라, 같은 분야인지 확인하기 전에는 물려받지 않습니다(번호가 같은 문항 ${carry.matched}건).`,
    );
  }
  return {
    conflict: { key, cover, code: match.code, target, carry, confirmed },
    carryBlocked: otherSrc !== null && !(confirmed && carry !== null),
    notes,
  };
}

/** 파싱 결과 → import_batch(dry_run=1) 기록 + 계약 형태 응답. 도메인 테이블 무변경. */
export function dryRunFromParsed(
  db: DB,
  files: ParsedFileInput[],
  userId: number | null,
  opts: DryRunOptions = {},
): DryRunResult {
  const now = new Date().toISOString();
  expireOldPreviews(db, Date.now());
  const requestedYear = opts.year ?? null;
  // 문항을 한 건도 읽지 못한 파일(글자 없는 스캔본 등)은 커밋이 건너뛴다. 연도, 분야 짝짓기, 분야 중복 검사에서도
  // 빼야 미리보기와 커밋이 같은 말을 하고, 그 파일 하나 때문에 정상 파일까지 막히지 않는다.
  const empty = files.map((f) => f.parse.questions.length === 0);
  const { targetYear, yearSource } = resolveTargetYear(
    files.filter((_, i) => !empty[i]),
    requestedYear,
  );
  const carry = opts.carry ?? true;
  // 대상 주기 — 연도 지정 시 그 연도의 주기(없으면 diff는 빈 DB 대조 = 전량 create)
  const targetCycleId = targetYear != null ? (cycleOfYear(db, targetYear)?.id ?? null) : undefined;
  // 물려받을 수 있는 주기는 물려받기를 껐어도 찾아 둔다(미리보기에서 다시 켤 수 있게 알려 줌)
  const carryCandidateId = targetYear != null ? findCarrySourceCycleId(db, targetYear) : null;
  const carrySourceCycleId = carry ? carryCandidateId : null;

  // 분야: 대상 주기(연도 미지정이면 현재 주기) → 이월 원본 주기 → 나머지 순으로 이미 있는 분야와 짝을 짓는다
  const intoCycleId = targetCycleId !== undefined ? targetCycleId : (getActiveCycle(db)?.id ?? null);
  const { matches, notesByFile, otherNamed } = resolveCategories(db, files, intoCycleId, carrySourceCycleId);
  const names = files.map((f, i) =>
    checkCategoryNames(
      db,
      f.parse,
      matches[i]!,
      otherNamed[i]!,
      intoCycleId,
      carrySourceCycleId,
      opts.confirmed ?? [],
    ),
  );
  names.forEach((n, i) => notesByFile[i]!.push(...n.notes));
  files.forEach((f, i) => notesByFile[i]!.push(...offScoreStepNotes(f.parse)));
  if (yearSource === 'pdf') {
    files.forEach((f, i) => {
      if (!empty[i] && f.parse.editionYear == null) {
        notesByFile[i]!.push(`이 파일에서는 개정판 연도를 읽지 못해 다른 파일과 같은 ${targetYear}년으로 가져옵니다.`);
      }
    });
  }

  const summary: BatchSummaryJson = {
    files: files.map((f, i) => ({
      fileName: f.fileName,
      parse: f.parse,
      resolvedCategoryCode: matches[i]!.code,
      categoryMatchBy: matches[i]!.by,
      ...(names[i]!.conflict?.target && !names[i]!.conflict!.confirmed
        ? { unconfirmedTarget: names[i]!.conflict!.target! }
        : {}),
      ...(names[i]!.carryBlocked ? { carryBlocked: true } : {}),
    })),
    // 연도 미지정이면 키를 넣지 않는다(undefined 는 JSON 직렬화에서 탈락 — 종전과 동일 저장분)
    ...(targetYear != null ? { targetYear, carry, carrySourceCycleId } : {}),
    ...(targetYear == null || intoCycleId != null ? { previewCycleId: intoCycleId } : {}),
    previewSignature: questionStateSignature(
      db,
      [intoCycleId, carrySourceCycleId],
      matches.map((m) => m.code),
    ),
  };
  const info = db
    .prepare(
      `INSERT INTO import_batch (kind, file_name, uploaded_by, uploaded_at, dry_run, summary_json)
       VALUES ('question_pdf', ?, ?, ?, 1, ?)`,
    )
    .run(files.map((f) => f.fileName).join(', '), userId, now, JSON.stringify(summary));
  const fileSummaries = files.map((f, i) =>
    toFileSummary(
      db,
      f,
      matches[i]!,
      names[i]!.conflict,
      notesByFile[i]!,
      targetCycleId,
      names[i]!.carryBlocked ? null : carrySourceCycleId,
    ),
  );
  return {
    batchId: Number(info.lastInsertRowid),
    files: fileSummaries,
    targetYear,
    requestedYear,
    yearSource,
    carry,
    carrySourceCycleId,
    carryAvailable: carryCandidateId != null,
    carrySourceYear:
      carryCandidateId != null
        ? ((db.prepare(`SELECT year FROM cycle WHERE id = ?`).get(carryCandidateId) as { year: number | null }).year ??
          null)
        : null,
    carryMatched: fileSummaries.reduce((s, f) => s + f.carryMatched, 0),
    carryWithAnswer: fileSummaries.reduce((s, f) => s + f.carryWithAnswer, 0),
    carryWithEvidence: fileSummaries.reduce((s, f) => s + f.carryWithEvidence, 0),
    carryRecheck: fileSummaries.reduce((s, f) => s + f.carryRecheck, 0),
    carryNewCollisions: fileSummaries.reduce((s, f) => s + f.carryNewCollisions.length, 0),
  };
}

/** 배점이 채점 단위에 맞지 않는 문항을 번호와 까닭으로 알리는 미리보기 문구(없으면 빈 목록) */
function offScoreStepNotes(parse: ParseResult): string[] {
  const off = parse.questions.filter((q) => offScoreStep(q.maxScore));
  if (off.length === 0) return [];
  const list = off.slice(0, 20).map((q) => `${q.questionNo}(${q.maxScore}점)`);
  return [
    `배점이 0.5점 단위가 아닌 문항 ${off.length}건: ${list.join(', ')}${off.length > 20 ? ' …' : ''}. ` +
      '점수는 0.5점 단위로만 넣을 수 있어 이 배점으로는 만점을 줄 수 없습니다. PDF의 배점이 맞는지 확인해 주세요.',
  ];
}

function toFileSummary(
  db: DB,
  f: ParsedFileInput,
  match: CategoryMatch,
  nameConflict: CategoryNameConflict | null,
  notes: string[],
  targetCycleId: number | null | undefined,
  carrySourceCycleId: number | null,
): DryRunFileSummary {
  const categoryCode = match.by === 'none' ? null : match.code;
  const carryStats = computeCarryStats(
    db,
    carrySourceCycleId,
    targetCycleId ?? null,
    categoryCode,
    f.parse,
  );
  return {
    fileName: f.fileName,
    categoryCode,
    // 분야명은 표지 파서값 우선, 없으면 분야코드 (설계서 계약)
    categoryName: f.parse.categoryName ?? categoryCode,
    categoryMatch: match,
    nameConflict,
    editionYear: f.parse.editionYear ?? null,
    questionCount: f.parse.questions.length,
    revisionRows: f.parse.revisionSummary.length,
    warnings: [...f.parse.warnings, ...notes],
    questions: f.parse.questions.map((q) => ({
      questionNo: q.questionNo,
      body: q.body,
      maxScore: q.maxScore,
      allowNa: q.allowNa,
    })),
    diff: computeDryRunDiff(db, categoryCode, f.parse, targetCycleId, carrySourceCycleId),
    ...carryStats,
  };
}

/**
 * 전년도 이월 미리보기 집계 — (분야코드, 문항번호) 매칭 + 답변/근거 존재 여부.
 * 커밋은 신규 삽입 문항에만 이월하므로, 대상 주기(targetCycleId)에 이미 행이 있는 문항은
 * 예고에서 제외한다 — 안 그러면 이미 채워진 연도로 정정본을 재가져올 때 이월 N건을
 * 예고하고 실제로는 0건 이월하는 불일치가 난다. 존재 판정 술어는 커밋과 동일:
 * 분야는 (cycle_id, code) — 삭제 여부 불문(catSelect), 문항도 삭제 여부 불문(qSelect).
 */
function computeCarryStats(
  db: DB,
  sourceCycleId: number | null,
  targetCycleId: number | null,
  categoryCode: string | null,
  parse: ParseResult,
): {
  carryMatched: number;
  carryWithAnswer: number;
  carryWithEvidence: number;
  carryRecheck: number;
  carryNewCollisions: string[];
} {
  const stats = {
    carryMatched: 0,
    carryWithAnswer: 0,
    carryWithEvidence: 0,
    carryRecheck: 0,
    carryNewCollisions: [] as string[],
  };
  if (sourceCycleId == null || !categoryCode) return stats;
  const targetCat =
    targetCycleId != null
      ? (db
          .prepare(`SELECT id FROM category WHERE cycle_id = ? AND code = ?`)
          .get(targetCycleId, categoryCode) as { id: number } | undefined)
      : undefined;
  const targetExists = targetCat
    ? db.prepare(`SELECT 1 AS x FROM question WHERE category_id = ? AND question_no = ?`)
    : null;
  const stmt = db.prepare(
    `SELECT q.id, q.body,
            CASE WHEN q.answer_json IS NOT NULL
                   OR (q.answer_plain IS NOT NULL AND TRIM(q.answer_plain) <> '')
                 THEN 1 ELSE 0 END AS hasAnswer,
            CASE WHEN EXISTS (SELECT 1 FROM question_passage qp
                                JOIN passage p ON p.id = qp.passage_id AND p.deleted_at IS NULL
                              WHERE qp.question_id = q.id AND qp.deleted_at IS NULL)
                   OR EXISTS (SELECT 1 FROM question_richdoc qr
                                JOIN rich_doc r ON r.id = qr.rich_doc_id AND r.deleted_at IS NULL
                              WHERE qr.question_id = q.id AND qr.deleted_at IS NULL)
                   OR EXISTS (SELECT 1 FROM question_attachment qa
                              WHERE qa.question_id = q.id AND qa.deleted_at IS NULL)
                   OR EXISTS (SELECT 1 FROM question_link ql
                              WHERE ql.question_id = q.id AND ql.deleted_at IS NULL)
                 THEN 1 ELSE 0 END AS hasEvidence
     FROM question q
     JOIN category c ON c.id = q.category_id AND c.deleted_at IS NULL
     WHERE c.cycle_id = ? AND c.code = ? AND q.question_no = ? AND q.deleted_at IS NULL`,
  );
  const table = tableRevisions(parse);
  const seen = new Set<string>();
  for (const q of parse.questions) {
    if (!QUESTION_NO_RE.test(q.questionNo) || seen.has(q.questionNo)) continue;
    seen.add(q.questionNo);
    // 대상 주기에 이미 있는 문항(삭제 여부 불문) — 커밋이 이월하지 않으므로 예고 제외
    if (targetExists && targetExists.get(targetCat!.id, q.questionNo)) continue;
    const src = stmt.get(sourceCycleId, categoryCode, q.questionNo) as
      | { id: number; body: string; hasAnswer: number; hasEvidence: number }
      | undefined;
    if (!src) continue;
    const rev = table.get(q.questionNo);
    // 개정표의 신규 문항은 번호가 같아도 다른 문항이다: 물려받지 않고 겹친 번호만 알린다
    if (rev?.kind === 'new') {
      stats.carryNewCollisions.push(q.questionNo);
      continue;
    }
    stats.carryMatched += 1;
    if (revisionNeedsRecheck(effectiveRevision(rev, src.body, q.body), true)) stats.carryRecheck += 1;
    if (src.hasAnswer === 1) stats.carryWithAnswer += 1;
    if (src.hasEvidence === 1) stats.carryWithEvidence += 1;
  }
  return stats;
}

// ---------------------------------------------------------------------------
// 드라이런 DB 대조 diff (A-1 — 리포트 → 사람 승인 → 커밋. 커밋은 트랜잭션 안에서 재검증)
// ---------------------------------------------------------------------------

/** 물려받을 지난 연도 문항(주기, 분야코드, 문항번호 순). 미리보기와 커밋이 같은 문장을 쓴다 */
const CARRY_SOURCE_SQL = `
  SELECT q.id, q.body, q.answer_json, q.answer_plain
    FROM question q
    JOIN category c ON c.id = q.category_id AND c.deleted_at IS NULL
   WHERE c.cycle_id = ? AND c.code = ? AND q.question_no = ? AND q.deleted_at IS NULL`;
interface CarrySourceRow {
  id: number;
  body: string;
  answer_json: string | null;
  answer_plain: string | null;
}

interface DiffQuestionRow extends WorkRow {
  id: number;
  question_no: string;
  body: string;
  topic: string | null;
  chapter_major: string | null;
  chapter_minor: string | null;
  sort_key: number;
  max_score: number | null;
  allow_na: number;
  question_type: string | null;
  grade_symbol: string | null;
  scoring_mode: string;
  auto_candidate: number;
  deleted_at: string | null;
  revision_status: string | null;
  revision_note: string | null;
  needs_recheck: number;
  /** 물려받은 전년도 문항의 본문(물려받지 않았으면 null) */
  carried_body: string | null;
}

/**
 * @param targetCycleId 연도 지정 시 대상 주기(null=그 연도 주기 아직 없음 → 전량 create). undefined=종전대로 활성 주기 대조.
 * @param carrySourceCycleId 물려받을 주기(물려받지 않으면 null): 새로 만들 문항의 재확인을 커밋과 같게 예고한다
 */
function computeDryRunDiff(
  db: DB,
  categoryCode: string | null,
  parse: ParseResult,
  targetCycleId: number | null | undefined,
  carrySourceCycleId: number | null,
): DryRunDiff {
  const diff: DryRunDiff = {
    create: 0,
    update: 0,
    unchanged: 0,
    deletedCount: 0,
    missingInPdf: [],
    fieldChanges: {},
    protectedDiffs: [],
    criteriaEligible: 0,
    criteriaManual: [],
    criteriaViolations: [],
    criteriaByMode: {
      overwrite: { eligible: 0, manual: [], violations: [] },
      keep_existing: { eligible: 0, manual: [], violations: [] },
      reingest: { eligible: 0, manual: [], violations: [] },
    },
    criteriaDifferByMode: { overwrite: [], keep_existing: [], reingest: [] },
    recheckByMode: { overwrite: [], keep_existing: [], reingest: [] },
    countsByMode: {
      overwrite: { update: 0, unchanged: 0 },
      keep_existing: { update: 0, unchanged: 0 },
      reingest: { update: 0, unchanged: 0 },
    },
    autoCandidates: [],
    chapterMissing: 0,
  };
  const tally = (mode: ImportMode, questionNo: string, plan: CriteriaPlan): void => {
    const t = diff.criteriaByMode[mode];
    if (plan.kind === 'violation') t.violations.push({ questionNo, reason: plan.reason });
    else if (plan.kind === 'differ') {
      t.manual.push(questionNo);
      diff.criteriaDifferByMode[mode].push(questionNo);
    } else if (plan.kind === 'apply') {
      if (plan.composite) t.eligible += 1;
      else t.manual.push(questionNo);
    }
  };
  const judge = reimportJudge(db);
  const bump = (field: string): void => {
    diff.fieldChanges[field] = (diff.fieldChanges[field] ?? 0) + 1;
  };

  // 연도 미지정이면 현재 주기(app_setting 'activeCycleId' 핀) 대조 — 최신 id의 active 주기가
  // 아니다. 연도 지정 가져오기가 미래/과거 연도 주기(status='active')를 만들어도
  // 연도 미지정 드라이런은 UI가 보여주는 핀 고정 주기와 대조해야 한다.
  const cycleId =
    targetCycleId !== undefined ? targetCycleId : (getActiveCycle(db)?.id ?? null);
  // soft-delete 분야도 커밋이 부활시키므로(⑤) 드라이런도 필터하지 않는다 —
  // 안 그러면 부활 대상을 전량 create로 오보한다.
  const cat =
    cycleId != null && categoryCode
      ? (db
          .prepare(`SELECT id FROM category WHERE cycle_id = ? AND code = ?`)
          .get(cycleId, categoryCode) as { id: number } | undefined)
      : undefined;

  const existingByNo = new Map<string, DiffQuestionRow>();
  if (cat) {
    // soft-delete 문항도 포함 — 커밋 qReingest/qUpdate가 부활시키므로(①) 드라이런이
    // create로 오보하지 않도록 deleted_at 필터를 걸지 않는다.
    const rows = db
      .prepare(
        `SELECT id, question_no, body, topic, chapter_major, chapter_minor, sort_key,
                max_score, allow_na, question_type, grade_symbol, answer_choice, score,
                answer_json, answer_plain, findings_text, reviewed,
                scoring_mode, auto_candidate, deleted_at, revision_status, revision_note, needs_recheck,
                (SELECT s.body FROM question s WHERE s.id = question.carried_from_id) AS carried_body
         FROM question WHERE category_id = ?`,
      )
      .all(cat.id) as DiffQuestionRow[];
    for (const r of rows) existingByNo.set(r.question_no, r);
  }

  const table = tableRevisions(parse);
  const carrySrcSelect = db.prepare(CARRY_SOURCE_SQL);
  const pdfNos = new Set<string>();
  for (let idx = 0; idx < parse.questions.length; idx++) {
    const q = parse.questions[idx]!;
    if (!QUESTION_NO_RE.test(q.questionNo) || pdfNos.has(q.questionNo)) continue;
    pdfNos.add(q.questionNo);
    if ((q.chapterMajor ?? null) === null) diff.chapterMissing += 1;
    if (q.autoCandidate) diff.autoCandidates.push(q.questionNo);

    const existing = existingByNo.get(q.questionNo);

    if (!existing) {
      diff.create += 1;
      // 새 문항: 어느 방식이든 PDF 배점으로 대조하고 미채점이다
      const plan = planCriteria(q.subItems, q.maxScore, [], false);
      const tableRev = table.get(q.questionNo);
      const src =
        carrySourceCycleId != null && tableRev?.kind !== 'new' // 개정표 신규는 물려받지 않는다(커밋과 같게)
          ? (carrySrcSelect.get(carrySourceCycleId, categoryCode, q.questionNo) as CarrySourceRow | undefined)
          : undefined;
      const recheck = newQuestionNeedsRecheck(q, effectiveRevision(tableRev, src?.body ?? null, q.body), src != null);
      for (const m of ['overwrite', 'keep_existing', 'reingest'] as const) {
        tally(m, q.questionNo, plan);
        if (recheck) diff.recheckByMode[m].push(q.questionNo);
      }
      continue;
    }

    let changed = false;
    // soft-delete 문항을 PDF가 다시 담고 있으면 커밋이 부활시킨다(deleted_at=NULL) → 변경(①)
    if (existing.deleted_at !== null) {
      diff.deletedCount += 1;
      changed = true;
    }
    if (existing.body !== q.body) {
      bump('body');
      changed = true;
    }
    // topic/chapter는 파서 소유분. 단 구(3b 이전) 배치는 필드가 undefined —
    // 커밋이 기존값을 보존하므로(②) 드라이런도 변경으로 세지 않는다.
    if (q.topic !== undefined && (existing.topic ?? null) !== (q.topic ?? null)) {
      bump('topic');
      changed = true;
    }
    if (q.chapterMajor !== undefined && (existing.chapter_major ?? null) !== (q.chapterMajor ?? null)) {
      bump('chapterMajor');
      changed = true;
    }
    if (q.chapterMinor !== undefined && (existing.chapter_minor ?? null) !== (q.chapterMinor ?? null)) {
      bump('chapterMinor');
      changed = true;
    }
    if (existing.sort_key !== idx) {
      bump('sortKey');
      changed = true;
    }
    // 개정 표시: 커밋과 같은 규칙(개정표, 침묵하면 물려받은 전년도 본문과 대조)으로 정한 값과 비교
    const rev = effectiveRevision(table.get(q.questionNo), existing.carried_body, q.body);
    if (!strEq(existing.revision_status, rev.status) || !strEq(existing.revision_note, rev.note)) {
      bump('revision');
      changed = true;
    }
    // 자동배점 후보 표시(파서 소유) — 커밋 qReingest/qUpdate가 갱신하므로 드라이런도 동일 판정.
    // 구배치(undefined)는 커밋이 기존값을 보존하므로 변경으로 세지 않는다(② 관례)
    if (q.autoCandidate !== undefined && existing.auto_candidate !== (q.autoCandidate ? 1 : 0)) {
      bump('autoCandidate');
      changed = true;
    }
    // 보호 필드 — 재인입은 덮어쓰지 않고 needs_recheck + 차이 목록 (A-1)
    const protectedBefore = diff.protectedDiffs.length;
    if (!numEq(existing.max_score, q.maxScore)) {
      diff.protectedDiffs.push({
        questionNo: q.questionNo,
        field: 'maxScore',
        current: existing.max_score,
        parsed: q.maxScore,
      });
    }
    if (existing.allow_na !== (q.allowNa ? 1 : 0)) {
      diff.protectedDiffs.push({
        questionNo: q.questionNo,
        field: 'allowNa',
        current: existing.allow_na === 1,
        parsed: q.allowNa,
      });
    }
    if (!strEq(existing.question_type, q.questionType ?? null)) {
      diff.protectedDiffs.push({
        questionNo: q.questionNo,
        field: 'questionType',
        current: existing.question_type,
        parsed: q.questionType ?? null,
      });
    }
    if (!strEq(existing.grade_symbol, q.gradeSymbol ?? null)) {
      diff.protectedDiffs.push({
        questionNo: q.questionNo,
        field: 'gradeSymbol',
        current: existing.grade_symbol,
        parsed: q.gradeSymbol ?? null,
      });
    }

    // 재확인을 켤 이유: 커밋과 같은 조건을 방식별로 본다(지난번에 이미 알린 차이는 빼고)
    const prior = judge(existing, categoryCode!, q);
    const revFires = revisionFiresRecheck(existing, rev, existing.carried_body !== null, q.body);
    let reRecheck = revFires || diff.protectedDiffs.slice(protectedBefore).some((d) => !prior.told(d.field));
    let owRecheck = revFires || breaksGrading(existing, q);

    // 커밋 applyCriteria 와 같은 판단(세부항목표가 없어도 본다). 이미 같은 세부항목이 있으면(2회차) 다시 알리지 않는다(③)
    const ow = prior.criteria(q.maxScore);
    tally('overwrite', q.questionNo, ow.plan);
    const re = prior.criteria(existing.max_score);
    tally('reingest', q.questionNo, re.plan);
    if (ow.raises) owRecheck = true;
    if (re.raises) reRecheck = true;
    // 전부 바꾸기는 배점과 유형도 바꾼다. 재확인만 켤 때는 아직 꺼져 있어야 행을 갱신한다(커밋의 same 과 같은 조건)
    const owChanged =
      changed ||
      diff.protectedDiffs.length > protectedBefore ||
      ow.plan.kind === 'apply' ||
      ow.raises ||
      (owRecheck && existing.needs_recheck === 0);
    // 세부항목 행이 새로 들어갈 예정 → 커밋의 crit.changed 와 같게 변경으로 센다(⑥, 재인입 기준)
    if (re.plan.kind === 'apply') changed = true;
    // 재확인만 켜는 문항도 커밋이 행을 갱신한다(재인입 기준)
    if (reRecheck) changed = true;
    if (existing.needs_recheck === 0) {
      if (owRecheck) diff.recheckByMode.overwrite.push(q.questionNo);
      if (reRecheck) diff.recheckByMode.reingest.push(q.questionNo);
    }

    diff.countsByMode.keep_existing.unchanged += 1; // 이미 있는 문항은 건드리지 않는다
    diff.countsByMode.overwrite[owChanged ? 'update' : 'unchanged'] += 1;
    diff.countsByMode.reingest[changed ? 'update' : 'unchanged'] += 1;
  }

  // 예전 필드는 '문항 설명만 새로 반영' 기준(파서 소유 필드 비교와 같은 기준)
  diff.update = diff.countsByMode.reingest.update;
  diff.unchanged = diff.countsByMode.reingest.unchanged;
  diff.criteriaEligible = diff.criteriaByMode.reingest.eligible;
  diff.criteriaManual = diff.criteriaByMode.reingest.manual;
  diff.criteriaViolations = diff.criteriaByMode.reingest.violations;

  // 이미 soft-delete된 문항은 '누락'이 아니다 — 살아있는 행만 보고(①)
  for (const [no, row] of existingByNo) {
    if (!pdfNos.has(no) && row.deleted_at === null) diff.missingInPdf.push(no);
  }
  return diff;
}

/** 채점(domain/scoring.ts)은 0.5점 단위만 받는다: 배점이 그 단위가 아니면 만점을 저장할 수 없다 */
function offScoreStep(maxScore: number | null): boolean {
  return maxScore !== null && !Number.isInteger(maxScore * 2);
}

/** 세부항목표 계약 (Σ배점==문항배점 ∧ 항목명 유일 ∧ 배점 양수, 0.5점 단위 ∧ 항목 수 상한) */
export function validateSubItemContract(
  items: { label: string; maxScore: number }[],
  questionMaxScore: number | null,
): { ok: true } | { ok: false; reason: string } {
  if (items.length === 0) return { ok: false, reason: '세부항목 없음' };
  if (items.length > 30) return { ok: false, reason: `항목 수 상한 초과(${items.length} > 30)` };
  const labels = new Set<string>();
  let sum = 0;
  for (const it of items) {
    if (!(it.maxScore > 0)) return { ok: false, reason: `배점이 양수가 아님: "${it.label}"` };
    // 채점(routes/scoring.ts)과 같은 단위: 다른 배점의 항목을 넣으면 그 항목에는 0점도 저장할 수 없다
    if (offScoreStep(it.maxScore))
      return { ok: false, reason: `배점이 0.5점 단위가 아님: "${it.label}"(${it.maxScore})` };
    if (labels.has(it.label)) return { ok: false, reason: `항목명 중복: "${it.label}"` };
    labels.add(it.label);
    sum += it.maxScore;
  }
  if (questionMaxScore === null) return { ok: false, reason: '문항 배점을 찾지 못해 합계를 대조할 수 없음' };
  if (Math.abs(sum - questionMaxScore) > 1e-9)
    return { ok: false, reason: `Σ세부배점(${sum}) ≠ 문항배점(${questionMaxScore})` };
  return { ok: true };
}

/**
 * 세부항목표를 이 문항에 어떻게 넣을지. 미리보기(computeDryRunDiff)와 커밋(applyCriteria)이 같은 함수를 쓴다.
 * effectiveMax 는 커밋 뒤의 문항 배점이다: 새 문항과 덮어쓰기는 PDF 배점, '문항 설명만 새로 반영'은 지켜 둔 기존 배점.
 * 합계가 그 배점과 다르거나 표가 계약에 맞지 않으면 항목 생성과 세부 채점 전환을 모두 보류한다.
 * removed: 이 표로 넣었던 세부항목을 담당자가 모두 지웠다. 같은 표를 다시 넣어 지운 것을 되살리지 않는다.
 *  violation: 계약 위반, 넣지 않고 재확인 / same: 이미 같은 항목, 할 일 없음 / differ: 다른 항목이 있음, 덮어쓰지 않고 재확인
 *  apply: 항목을 넣는다. composite 면 미채점이라 세부 채점으로 바꾸고, 아니면 채점이 있어 직접 전환(재확인)
 */
type CriteriaPlan =
  | { kind: 'none' }
  | { kind: 'violation'; reason: string }
  | { kind: 'same' }
  | { kind: 'differ' }
  | { kind: 'apply'; composite: boolean };

function planCriteria(
  subItems: Array<{ label: string; maxScore: number }> | null | undefined,
  effectiveMax: number | null,
  existingCrit: Array<{ parent_id: number | null; label: string; max_score: number }>,
  graded: boolean,
  removed = false,
): CriteriaPlan {
  if (!subItems) return { kind: 'none' };
  const contract = validateSubItemContract(subItems, effectiveMax);
  if (!contract.ok) return { kind: 'violation', reason: contract.reason };
  if (existingCrit.length > 0) {
    // PDF 의 표는 한 단계다: 하위 항목이 있으면 이름과 배점이 같아도 합산하는 항목이 달라 같은 표가 아니다(G3-9)
    const sameSet =
      existingCrit.length === subItems.length &&
      existingCrit.every(
        (c, i) =>
          c.parent_id === null &&
          c.label === subItems[i]!.label &&
          Math.abs(c.max_score - subItems[i]!.maxScore) < 1e-9,
      );
    return sameSet ? { kind: 'same' } : { kind: 'differ' };
  }
  return removed ? { kind: 'differ' } : { kind: 'apply', composite: !graded };
}

/** 이 계획대로 하면 재확인이 필요한가: 넣지 못함, 다른 항목이 있음, 채점이 있어 직접 전환해야 함 */
function planNeedsRecheck(plan: CriteriaPlan): boolean {
  return plan.kind === 'violation' || plan.kind === 'differ' || (plan.kind === 'apply' && !plan.composite);
}

/**
 * 덮어쓰면 이미 한 채점이 PDF 값과 어긋나는가(§6.2-2): 점수가 새 배점을 넘거나, 배점이 없어졌는데 점수가 남았거나
 * (SCO-02: 고칠 길 없이 남던 점수), 해당없음을 골랐는데 고를 수 없게 됐다. 채점 전이라도 배점이 0.5점 단위가 아닌
 * 값으로 바뀌면 알린다(만점을 줄 수 없다).
 */
function breaksGrading(
  row: { score: number | null; answer_choice: string | null; max_score: number | null },
  q: { maxScore: number | null; allowNa: boolean },
): boolean {
  if (row.score !== null && (q.maxScore === null ? row.score > 0 : row.score > q.maxScore)) return true;
  if (row.score !== null && row.score > 0 && !numEq(row.max_score, q.maxScore)) return true;
  if (offScoreStep(q.maxScore) && !numEq(row.max_score, q.maxScore)) return true;
  return row.answer_choice === 'na' && !q.allowNa;
}

/** 채점이 이미 있는가(단순 채점이고 선택, 점수가 모두 비어 있지 않으면) */
function isGraded(row: { scoring_mode: string; score: number | null; answer_choice: string | null }): boolean {
  return !(row.scoring_mode === 'simple' && row.score === null && row.answer_choice === null);
}

// ---------------------------------------------------------------------------
// 이미 알린 차이: 저장된 값(지켜 둔 배점, 담당자가 고친 세부항목)이 PDF 와 달라도, 지난번에 반영한 PDF 도 같은 값이었으면
// 재확인을 다시 켜지 않는다. 같은 PDF 를 다시 반영해 이미 마친 재확인을 되살리거나 행 버전을 올리지 않게.
// ---------------------------------------------------------------------------

/**
 * 문항에 마지막으로 반영한 PDF 가 그 문항을 어떻게 적었는지 찾는 함수(못 찾으면 null). 가져오기가 문항을 바꿀 때마다 변경
 * 이력에 배치 번호가 남고, 실행한 배치는 읽어 낸 문항을 그대로 갖고 있다. 한 번 읽은 배치는 다시 읽지 않는다.
 */
function lastAppliedLookup(db: DB): (questionId: number, code: string, questionNo: string) => ParsedQuestion | null {
  const lastBatch = db.prepare(lastQuestionBatchSql('?'));
  const batchJson = db.prepare(`SELECT summary_json AS json FROM import_batch WHERE id = ?`);
  const batches = new Map<number, Map<string, ParsedQuestion>>();
  return (questionId, code, questionNo) => {
    const batch = lastBatch.get(questionId) as { id: number } | undefined;
    if (!batch) return null;
    let read = batches.get(batch.id);
    if (!read) {
      read = new Map();
      const json = (batchJson.get(batch.id) as { json: string | null } | undefined)?.json;
      for (const f of json ? ((JSON.parse(json) as Partial<BatchSummaryJson>).files ?? []) : []) {
        const c = f.resolvedCategoryCode ?? resolveCategoryCode(f.fileName, f.parse);
        for (const q of f.parse.questions) {
          const key = JSON.stringify([c, q.questionNo]);
          if (!read.has(key)) read.set(key, q); // 파일 안에서 번호가 겹치면 커밋처럼 첫 행
        }
      }
      batches.set(batch.id, read);
    }
    return read.get(JSON.stringify([code, questionNo])) ?? null;
  };
}

/** 두 PDF 의 세부항목표가 같은가(순서, 이름, 배점) */
function sameSubItems(a: ParsedQuestion['subItems'], b: ParsedQuestion['subItems']): boolean {
  const [x, y] = [a ?? [], b ?? []];
  return (
    x.length === y.length &&
    x.every((it, i) => it.label === y[i]!.label && Math.abs(it.maxScore - y[i]!.maxScore) < 1e-9)
  );
}

interface CriterionRow {
  id: number;
  parent_id: number | null;
  label: string;
  max_score: number;
}

/** 합산에 쓰는 세부항목(하위 항목이 없는 항목)의 배점 합: 채점(routes/scoring.ts)과 같은 셈 */
function leafMaxSum(rows: CriterionRow[]): number {
  const parents = new Set(rows.map((r) => r.parent_id));
  return rows.filter((r) => !parents.has(r.id)).reduce((s, r) => s + r.max_score, 0);
}

/** 이미 있는 문항에 PDF 를 다시 반영할 때, 무엇을 새로 알릴지(재확인을 켤지) 정한다. 미리보기와 커밋이 같은 것을 쓴다 */
function reimportJudge(db: DB) {
  const critSelect = db.prepare(
    `SELECT id, parent_id, label, max_score FROM question_criterion
      WHERE question_id = ? AND deleted_at IS NULL ORDER BY sort, id`,
  );
  const removedSelect = db.prepare(
    `SELECT 1 FROM question_criterion WHERE question_id = ? AND deleted_at IS NOT NULL LIMIT 1`,
  );
  const lastApplied = lastAppliedLookup(db);
  return (
    row: { id: number; max_score: number | null; scoring_mode: string; score: number | null; answer_choice: string | null },
    code: string,
    q: ParsedQuestion,
  ) => {
    let last: ParsedQuestion | null | undefined; // 다른 것이 있을 때만 찾는다
    const applied = (): ParsedQuestion | null => {
      if (last === undefined) last = lastApplied(row.id, code, q.questionNo);
      return last;
    };
    const sameTable = (): boolean => {
      const a = applied();
      return a !== null && sameSubItems(a.subItems, q.subItems);
    };
    return {
      /** 이 칸이 저장된 값과 다른 것을 이미 알렸는가 */
      told(field: ProtectedDiff['field']): boolean {
        const a = applied();
        return a !== null && (a[field] ?? null) === (q[field] ?? null);
      },
      /**
       * 세부항목표를 어떻게 할지와, 세부항목 때문에 재확인을 켤지. effectiveMax 는 커밋 뒤의 문항 배점(planCriteria 참고).
       * 같은 표라도 이번에 배점이 바뀌면 다시 알린다: 남는 세부항목의 합계가 새 배점과 어긋난다. 표가 없는 PDF 도
       * 합산 문항의 배점을 바꾸면 그 합계를 견준다(남은 항목에 모두 만점을 주어도 감점이 된다).
       */
      criteria(effectiveMax: number | null): { plan: CriteriaPlan; raises: boolean } {
        const existing = critSelect.all(row.id) as CriterionRow[];
        if (!q.subItems) {
          const off =
            row.scoring_mode === 'composite' &&
            existing.length > 0 &&
            !numEq(row.max_score, effectiveMax) &&
            (effectiveMax === null || Math.abs(leafMaxSum(existing) - effectiveMax) > 1e-9);
          return { plan: { kind: 'none' }, raises: off };
        }
        const removed = existing.length === 0 && removedSelect.get(row.id) !== undefined && sameTable();
        const plan = planCriteria(q.subItems, effectiveMax, existing, isGraded(row), removed);
        const told =
          (plan.kind === 'violation' || plan.kind === 'differ') && numEq(row.max_score, effectiveMax) && sameTable();
        return { plan, raises: planNeedsRecheck(plan) && !told };
      },
    };
  };
}

// ---------------------------------------------------------------------------
// 실행하지 않은 미리보기 정리: 취소하거나 하루가 지나면 문항 전문을 지운다
// ---------------------------------------------------------------------------

/** 실행하지 않은 미리보기를 이만큼 지나면 문항 전문을 지운다 */
export const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 가져오기 직전 스냅샷을 뜨고 있는 배치. 커밋에 다른 요청이 끼어들 수 있는 때는 스냅샷을 기다리는 동안뿐이라(나머지는
 * 한 번에 돈다) 그동안만 취소와 만료를 막는다. 서버는 프로세스 하나라 메모리에 두면 된다.
 */
const snapshotting = new Set<number>();

function discardedSummary(reason: 'cancel' | 'expired'): string {
  return JSON.stringify({ discarded: { at: new Date().toISOString(), reason } });
}

/**
 * 실행하지 않은 미리보기(dry_run=1) 하나를 취소한다: 문항 전문이 든 요약을 지우고 표시만 남긴다(행은 남김).
 * 이미 실행한 배치, 없는 배치, 이미 지운 배치는 그대로 두고 false. userId 를 주면 그 사람이 만든 미리보기만
 * 취소한다(다른 편집자가 진행 중인 미리보기를 지우지 않게). 실행 중인 배치도 false: 실행을 누르고 화면을 떠나면
 * 취소 요청이 오는데, 누른 실행은 그대로 마친다.
 */
export function discardPreview(db: DB, batchId: number, userId?: number | null): boolean {
  if (snapshotting.has(batchId)) return false;
  const r = db
    .prepare(
      `UPDATE import_batch SET summary_json = ?
        WHERE id = ? AND kind = 'question_pdf' AND dry_run = 1
          AND summary_json IS NOT NULL AND summary_json NOT LIKE '{"discarded":%'
          AND (? = 0 OR uploaded_by IS ?)`,
    )
    .run(discardedSummary('cancel'), batchId, userId === undefined ? 0 : 1, userId ?? null);
  return r.changes > 0;
}

/** 만든 지 PREVIEW_TTL_MS 가 지난, 실행하지 않은 미리보기의 문항 전문을 지운다(실행 중인 것은 뺀다). 지운 개수 */
export function expireOldPreviews(db: DB, nowMs: number): number {
  const cutoff = new Date(nowMs - PREVIEW_TTL_MS).toISOString();
  return db
    .prepare(
      `UPDATE import_batch SET summary_json = ?
        WHERE kind = 'question_pdf' AND dry_run = 1 AND uploaded_at < ?
          AND summary_json IS NOT NULL AND summary_json NOT LIKE '{"discarded":%'
          AND id NOT IN (SELECT value FROM json_each(?))`,
    )
    .run(discardedSummary('expired'), cutoff, JSON.stringify([...snapshotting])).changes;
}

// ---------------------------------------------------------------------------
// 오래된 미리보기 막기(설계서 §5 가져오기-편집 동시성)
// ---------------------------------------------------------------------------

/**
 * 가져올 분야들의 상태 서명: 가져올 주기와 물려받을 주기에 있는 그 코드의 분야(이름, 삭제)와, 그 문항 중
 * 가져오기가 쓰는 칸. 답변, 채점, 세부항목, 재확인 해제처럼 담당자가 쓰는 것은 넣지 않는다(편집 중에도
 * 가져오기를 막지 않게). 다른 분야를 가져온 실행도 서명을 바꾸지 않는다(담당자가 자기 분야를 따로 올리는
 * 경우). 주기가 아직 없으면 그 코드의 분야가 없는 것과 같게 본다(다른 분야 실행이 새 연도를 먼저 만들어도).
 */
function questionStateSignature(db: DB, cycleIds: Array<number | null>, codes: string[]): string {
  const h = crypto.createHash('sha256');
  const cat = db.prepare(
    `SELECT id, name, deleted_at FROM category WHERE cycle_id = ? AND code = ? ORDER BY id`,
  );
  const qs = db.prepare(
    `SELECT question_no, body, topic, chapter_major, chapter_minor, sort_key, max_score, allow_na,
            question_type, grade_symbol, revision_status, revision_note, auto_candidate, carried_from_id,
            deleted_at
       FROM question WHERE category_id = ? ORDER BY question_no, id`,
  );
  const list = [...new Set(codes.filter((c) => c !== ''))].sort();
  cycleIds.forEach((cycleId, role) => {
    for (const code of list) {
      const cats =
        cycleId == null
          ? []
          : (cat.all(cycleId, code) as Array<{ id: number; name: string; deleted_at: string | null }>);
      h.update(JSON.stringify([role, code, cats, cats.map((c) => qs.all(c.id))]));
    }
  });
  return h.digest('hex');
}

/** 커밋이 쓸 주기: 연도 배치는 그 연도의 주기(아직 없으면 null), 아니면 현재 주기 */
function commitCycleIdNow(db: DB, summary: BatchSummaryJson): number | null {
  const cycle = summary.targetYear != null ? cycleOfYear(db, summary.targetYear) : getActiveCycle(db);
  return cycle?.id ?? null;
}

/**
 * 미리보기가 아직 맞는가: 지금 다시 분야를 정해도 같은 코드이고, 그 분야들의 상태 서명이 미리보기(또는 이 배치의
 * 마지막 실행) 때와 같아야 한다. 서명이 없는 예전 배치도 파일을 지운 분야에서는 다시 확인한다.
 */
function assertPreviewCurrent(db: DB, summary: BatchSummaryJson, batchId: number): void {
  // 예전 배치는 서명이 없을 수 있다. 지운 파일을 되살릴 때도 새 미리보기로 확인해야 한다.
  if (db.prepare('SELECT 1 FROM question_pdf WHERE batch_id = ? AND deleted_at IS NOT NULL').get(batchId)) {
    throw new StalePreviewError('문항 파일을 삭제했습니다');
  }
  const expected = summary.lastSignature ?? summary.previewSignature;
  const cycleId = commitCycleIdNow(db, summary);
  if (!expected) {
    const deleted = db.prepare(
      `SELECT 1 FROM category c JOIN question_pdf f ON f.category_id = c.id
        WHERE c.cycle_id = ? AND c.code = ? AND f.deleted_at IS NOT NULL`,
    );
    if (summary.files.some((f) => deleted.get(cycleId, importTargetCode(f)))) throw new StalePreviewError();
    return;
  }
  // 새 분야는 어느 주기에도 없어 서명이 같다: 대상 주기가 그대로인지부터 본다
  if (summary.previewCycleId !== undefined && cycleId !== summary.previewCycleId) {
    throw new StalePreviewError('현재 연도가 바뀌었습니다');
  }
  let codes: string[];
  try {
    codes = resolveCategories(db, summary.files, cycleId, summary.carrySourceCycleId ?? null).matches.map(
      (m) => m.code,
    );
  } catch (e) {
    if (e instanceof ImportInputError) throw new StalePreviewError();
    throw e;
  }
  if (codes.some((c, i) => c !== (summary.files[i]!.resolvedCategoryCode ?? ''))) throw new StalePreviewError();
  if (questionStateSignature(db, [cycleId, summary.carrySourceCycleId ?? null], codes) !== expected) {
    throw new StalePreviewError();
  }
}

// ---------------------------------------------------------------------------
// 커밋
// ---------------------------------------------------------------------------

interface CategoryRow {
  id: number;
  name: string;
  deleted_at: string | null;
}

interface QuestionRow extends WorkRow {
  id: number;
  body: string;
  topic: string | null;
  chapter_major: string | null;
  chapter_minor: string | null;
  max_score: number | null;
  allow_na: number;
  scoring_mode: string;
  sort_key: number;
  question_type: string | null;
  grade_symbol: string | null;
  revision_status: string | null;
  revision_note: string | null;
  needs_recheck: number;
  auto_candidate: number;
  row_version: number;
  deleted_at: string | null;
  carried_from_id: number | null;
}

/** 이 파일의 문항을 들일 분야코드. 읽어 낸 문항이 없는 파일(글자 없는 스캔본, 잘못 올린 지침서)이면 null: 건너뛴다 */
function importTargetCode(file: ParsedFileInput): string | null {
  if (file.parse.questions.length === 0) return null;
  // 드라이런이 PDF 표지로 정해 둔 값(미리보기에 보인 그대로). 예전 배치만 파일명 규칙
  return (file.resolvedCategoryCode ?? resolveCategoryCode(file.fileName, file.parse)) || null;
}

/**
 * 드라이런 배치를 커밋한다.
 * @param userId 라우트 경로의 세션 사용자. CLI 경로는 null(actor_kind='import'만으로 기록).
 */
export async function commitBatch(
  db: DB,
  batchId: number,
  mode: ImportMode,
  userId: number | null,
  opts: CommitOptions = {},
): Promise<CommitResult> {
  // 하루가 지난 미리보기는 먼저 지운다(이 배치가 그렇다면 아래에서 PreviewDiscardedError)
  expireOldPreviews(db, Date.now());
  const batch = db
    .prepare(`SELECT id, summary_json FROM import_batch WHERE id = ? AND kind = 'question_pdf'`)
    .get(batchId) as { id: number; summary_json: string | null } | undefined;
  if (!batch?.summary_json) throw new BatchNotFoundError(batchId);
  const summary = JSON.parse(batch.summary_json) as BatchSummaryJson;
  if (summary.discarded) throw new PreviewDiscardedError();
  if (!Array.isArray(summary.files)) throw new BatchNotFoundError(batchId);

  // 0) 오래된 미리보기면 스냅샷도 만들지 않고 거부한다(트랜잭션 안에서 한 번 더 본다)
  assertPreviewCurrent(db, summary, batchId);
  const unconfirmed = summary.files.filter((f) => f.unconfirmedTarget);
  if (unconfirmed.length > 0) throw new CategoryUnconfirmedError(unconfirmed);

  // 들일 문항이 하나도 없으면 연도를 만들거나 현재 연도를 바꾸지 않고, 스냅샷도 뜨지 않는다(건너뛴 파일만 알린다)
  const importable = summary.files.some((f) => importTargetCode(f) !== null);

  // 1) 커밋 직전 스냅샷 (better-sqlite3 backup API — §6.1)
  let snapshotFile: string | null = null;
  if (opts.backupDir && importable) {
    fs.mkdirSync(opts.backupDir, { recursive: true });
    snapshotting.add(batchId);
    try {
      snapshotFile = await takePreImportSnapshot(db, opts.backupDir, batchId);
    } finally {
      snapshotting.delete(batchId);
    }
    prunePreImportSnapshots(opts.backupDir, snapshotFile);
  }

  const result: CommitResult = {
    created: 0,
    updated: 0,
    unchanged: 0,
    categoriesCreated: 0,
    skipped: [],
    revisionDeleted: [],
    snapshotFile,
    cycleId: 0,
    currentMoved: null,
    protectedDiffs: [],
    criteriaApplied: 0,
    criteriaManual: [],
    criteriaDiffer: [],
    criteriaViolations: [],
    rechecked: [],
    autoCandidates: [],
    carriedQuestions: 0,
    carriedAnswers: 0,
    carriedEvidence: 0,
    carrySkippedNew: [],
  };

  // 2) 전체 단일 트랜잭션
  const runCommit = db.transaction(() => {
    // 스냅샷을 뜨는 사이 배치가 지워졌거나(다른 프로세스) 다른 가져오기가 끝났을 수 있다: 쓰기 전에 다시 본다
    const kept = db
      .prepare(`SELECT 1 FROM import_batch WHERE id = ? AND summary_json NOT LIKE '{"discarded":%'`)
      .get(batchId);
    if (!kept) throw new PreviewDiscardedError();
    assertPreviewCurrent(db, summary, batchId);
    const now = new Date().toISOString();
    // 연도 지정 배치는 그 연도의 주기로 인입 (드라이런이 기록한 값 — 클라이언트 입력을 믿지 않음)
    const cycleId = !importable
      ? (commitCycleIdNow(db, summary) ?? 0)
      : summary.targetYear != null
        ? ensureCycleForYear(db, summary.targetYear, now, userId, batchId)
        : ensureActiveCycle(db, now, userId, batchId);
    result.cycleId = cycleId;
    // 현재 주기가 비어 있으면(첫 설치 직후 다른 개정판 연도) 문항이 들어가는 이 주기를 현재로 고정한다
    const from = getActiveCycle(db);
    if (importable && pinActiveCycleIfEmpty(db, cycleId, { actorId: userId, actorKind: 'import', batchId }) && from) {
      const moved = db
        .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE batch_id = ? AND entity = 'org_metric'`)
        .get(batchId) as { n: number };
      result.currentMoved = { from, metrics: moved.n };
    }
    const carrySrcCycleId =
      summary.targetYear != null && (summary.carry ?? true)
        ? (summary.carrySourceCycleId ?? null)
        : null;

    const catSelect = db.prepare(
      `SELECT id, name, deleted_at FROM category WHERE cycle_id = ? AND code = ?`,
    );
    const catInsert = db.prepare(
      `INSERT INTO category (cycle_id, code, name, sort) VALUES (?, ?, ?, ?)`,
    );
    const catUpdateName = db.prepare(`UPDATE category SET name = ? WHERE id = ?`);
    const catRestore = db.prepare(`UPDATE category SET deleted_at = NULL WHERE id = ?`);
    const pdfInsert = db.prepare(
      `INSERT INTO question_pdf (batch_id, category_id, file_name) VALUES (?, ?, ?)
       ON CONFLICT (batch_id, category_id) DO NOTHING`,
    );
    const qSelect = db.prepare(
      `SELECT id, body, topic, chapter_major, chapter_minor, max_score, allow_na,
              answer_choice, score, answer_json, answer_plain, findings_text, reviewed, scoring_mode, sort_key,
              question_type, grade_symbol,
              revision_status, revision_note, needs_recheck, auto_candidate, row_version, deleted_at,
              carried_from_id
         FROM question WHERE category_id = ? AND question_no = ?`,
    );
    // 물려받은 전년도 문항의 본문: 개정표가 침묵한 문항의 개정 표시를 다시 정할 때 쓴다(삭제 여부 불문)
    const carriedBodySelect = db.prepare(`SELECT body FROM question WHERE id = ?`);
    const qInsert = db.prepare(
      `INSERT INTO question (category_id, question_no, sort_key, body, topic,
                             chapter_major, chapter_minor, max_score, allow_na,
                             question_type, grade_symbol,
                             revision_status, revision_note, needs_recheck, auto_candidate,
                             updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const qUpdate = db.prepare(
      `UPDATE question
          SET body = ?, topic = ?, chapter_major = ?, chapter_minor = ?,
              max_score = ?, allow_na = ?, sort_key = ?,
              question_type = ?, grade_symbol = ?,
              revision_status = ?, revision_note = ?, needs_recheck = ?, auto_candidate = ?,
              deleted_at = NULL,
              row_version = row_version + 1, updated_at = ?, updated_by = ?
        WHERE id = ?`,
    );
    // 재인입(A-1): 파서 소유분만 갱신 — 배점/유형/해당없음은 보존, 채점·답변·근거는 애초에 불가침.
    // deleted_at=NULL: PDF에 다시 담긴 soft-delete 문항은 부활시킨다(overwrite와 동일 — ①).
    const qReingest = db.prepare(
      `UPDATE question
          SET body = ?, topic = ?, chapter_major = ?, chapter_minor = ?, sort_key = ?,
              revision_status = ?, revision_note = ?, needs_recheck = ?, auto_candidate = ?,
              deleted_at = NULL,
              row_version = row_version + 1, updated_at = ?, updated_by = ?
        WHERE id = ?`,
    );
    const qSetComposite = db.prepare(
      `UPDATE question SET scoring_mode = 'composite', row_version = row_version + 1,
                           updated_at = ?, updated_by = ? WHERE id = ?`,
    );
    const judge = reimportJudge(db);
    const critInsert = db.prepare(
      `INSERT INTO question_criterion (question_id, sort, label, max_score) VALUES (?, ?, ?, ?)`,
    );
    const logInsert = db.prepare(
      `INSERT INTO change_log (ts, actor_id, actor_kind, batch_id, entity, entity_id, action, before_json, after_json)
       VALUES (?, ?, 'import', ?, ?, ?, 'import', ?, ?)`,
    );
    // ── 전년도 이월 (신규 문항만): 답변·근거 연결 복사. 채점은 새해 초기값 그대로 ──
    const carrySrcSelect = db.prepare(CARRY_SOURCE_SQL);
    const carryAnswerUpdate = db.prepare(
      `UPDATE question SET answer_json = ?, answer_plain = ? WHERE id = ?`,
    );
    const carryFromUpdate = db.prepare(`UPDATE question SET carried_from_id = ? WHERE id = ?`);
    const carryPassages = db.prepare(
      `INSERT INTO question_passage (question_id, passage_id, sort, note, created_by, created_at)
       SELECT ?, qp.passage_id, qp.sort, qp.note, ?, ?
         FROM question_passage qp
         JOIN passage p ON p.id = qp.passage_id AND p.deleted_at IS NULL
        WHERE qp.question_id = ? AND qp.deleted_at IS NULL`,
    );
    const carryRichdocs = db.prepare(
      `INSERT INTO question_richdoc (question_id, rich_doc_id, sort, note)
       SELECT ?, qr.rich_doc_id, qr.sort, qr.note
         FROM question_richdoc qr
         JOIN rich_doc r ON r.id = qr.rich_doc_id AND r.deleted_at IS NULL
        WHERE qr.question_id = ? AND qr.deleted_at IS NULL`,
    );
    const carryAttachments = db.prepare(
      `INSERT INTO question_attachment (question_id, sha256, orig_name, mime, size, sort, uploaded_by, uploaded_at)
       SELECT ?, qa.sha256, qa.orig_name, qa.mime, qa.size, qa.sort, ?, ?
         FROM question_attachment qa
        WHERE qa.question_id = ? AND qa.deleted_at IS NULL`,
    );
    const carryLinks = db.prepare(
      `INSERT INTO question_link (question_id, url, label, sort, created_by, created_at)
       SELECT ?, ql.url, ql.label, ql.sort, ?, ?
         FROM question_link ql
        WHERE ql.question_id = ? AND ql.deleted_at IS NULL`,
    );
    const carryLog = db.prepare(
      `INSERT INTO change_log (ts, actor_id, actor_kind, batch_id, entity, entity_id, action, before_json, after_json)
       VALUES (?, ?, 'import', ?, 'question', ?, 'carry', NULL, ?)`,
    );

    for (const file of summary.files) {
      const { fileName, parse } = file;

      // 개정 요약표: new/modified → 문항 매칭용, deleted → 보고만 (§6.2 — 절대 삭제 없음)
      const revByNo = tableRevisions(parse);
      for (const r of parse.revisionSummary) {
        if (r.kind === 'deleted') {
          result.revisionDeleted.push({ fileName, questionNo: r.questionNo, note: r.note });
        }
      }

      const categoryCode = importTargetCode(file);
      if (categoryCode === null) {
        result.skipped.push({
          fileName,
          questionNo: '-',
          reason: '읽어 낸 문항이 없어 파일을 건너뜀',
        });
        continue;
      }

      // 분야 업서트 (cycle 내 code 키; code→name 갱신). 분야명은 표지 파서값 우선, 없으면 code.
      const catName = parse.categoryName ?? categoryCode;
      let cat = catSelect.get(cycleId, categoryCode) as CategoryRow | undefined;
      if (!cat) {
        const sort = Number.parseInt(categoryCode, 10) || 0;
        const info = catInsert.run(cycleId, categoryCode, catName, sort);
        cat = { id: Number(info.lastInsertRowid), name: catName, deleted_at: null };
        result.categoriesCreated += 1;
        logInsert.run(
          now, userId, batchId, 'category', cat.id, null,
          JSON.stringify({ cycleId, code: categoryCode, name: catName, sort }),
        );
      } else {
        // 이름은 표지가 이 분야를 가리킬 때만, 그리고 '지금 그대로 두기'가 아닐 때만 표지 표기로 바꾼다
        if (
          mode !== 'keep_existing' &&
          file.categoryMatchBy !== 'fileName' &&
          file.categoryMatchBy !== 'code' &&
          parse.categoryName &&
          cat.name !== parse.categoryName
        ) {
          logInsert.run(
            now, userId, batchId, 'category', cat.id,
            JSON.stringify({ name: cat.name }),
            JSON.stringify({ name: parse.categoryName }),
          );
          catUpdateName.run(parse.categoryName, cat.id);
        }
      }

      // 문항 업서트 — sort_key는 파싱 순서
      const before = result.created + result.updated;
      const seenNos = new Set<string>();
      for (let idx = 0; idx < parse.questions.length; idx++) {
        const q = parse.questions[idx]!;

        if (!QUESTION_NO_RE.test(q.questionNo)) {
          result.skipped.push({
            fileName,
            questionNo: q.questionNo,
            reason: '문항 번호 형식 불일치(NN.NNN.NNN 아님)',
          });
          continue;
        }
        if (seenNos.has(q.questionNo)) {
          result.skipped.push({
            fileName,
            questionNo: q.questionNo,
            reason: '파일 안의 중복 문항 번호: 첫 행만 반영',
          });
          continue;
        }
        seenNos.add(q.questionNo);

        const existing = qSelect.get(cat.id, q.questionNo) as QuestionRow | undefined;
        const tableRev = revByNo.get(q.questionNo);
        const allowNaInt = q.allowNa ? 1 : 0;
        const qType = q.questionType ?? null; // 'core' | 'required' | 'basic' | null
        const qGrade = q.gradeSymbol ?? null; // 'C' | 'R' | 'B' | null
        // 파서 소유분(topic/chapter). 구(3b 이전) 배치는 필드가 undefined —
        // 그럴 땐 기존 DB값을 보존한다(②). 신규 파서는 null(미검출)을 명시하므로 null은 그대로 기록.
        const qTopic = q.topic === undefined ? (existing?.topic ?? null) : (q.topic ?? null);
        const qChMajor =
          q.chapterMajor === undefined ? (existing?.chapter_major ?? null) : (q.chapterMajor ?? null);
        const qChMinor =
          q.chapterMinor === undefined ? (existing?.chapter_minor ?? null) : (q.chapterMinor ?? null);
        if (q.autoCandidate) {
          result.autoCandidates.push({
            fileName,
            questionNo: q.questionNo,
            rows: q.autoCandidate.rows,
          });
        }
        /**
         * 세부항목표 적용(planCriteria 가 정한 대로. 미리보기와 같은 함수, 부분 인입 금지):
         *  - 미채점(simple, 선택과 점수 없음), 기존 세부항목 없음 → 항목 생성 + composite 전환
         *  - 채점 존재 → 항목만 생성(참고 데이터, 취득점 NULL) + needs_recheck(수동 전환 필요)
         *  - 기존 세부항목과 상이 → 덮어쓰지 않음(취득점 보존) + needs_recheck
         *  - 합계가 커밋 뒤 문항 배점(effectiveMax)과 다름 → 아무것도 넣지 않음 + needs_recheck
         *  반환: recheck = needs_recheck 유발 여부(지난번에 이미 알린 차이면 false),
         *        changed = 이 문항의 행/자식이 실제 변경됐는지
         *        (changed 는 재인입 same 판정에서 unchanged 오집계를 막는다: ⑥)
         */
        const applyCriteria = (
          questionId: number,
          row: QuestionRow | null,
          effectiveMax: number | null,
        ): { recheck: boolean; changed: boolean } => {
          const prior = row && judge(row, categoryCode, q).criteria(effectiveMax);
          const plan = prior ? prior.plan : planCriteria(q.subItems, effectiveMax, [], false);
          const raises = prior ? prior.raises : planNeedsRecheck(plan);
          switch (plan.kind) {
            case 'none': // 표가 없음: 남는 세부항목의 합계만 견준다
            case 'same': // 동일: 무동작(취득점 보존)
              return { recheck: raises, changed: false };
            case 'violation':
              result.criteriaViolations.push({ fileName, questionNo: q.questionNo, reason: plan.reason });
              return { recheck: raises, changed: false }; // 문항 전체 검수(부분 인입 금지, 미변경)
            case 'differ':
              result.criteriaManual.push({ fileName, questionNo: q.questionNo });
              result.criteriaDiffer.push({ fileName, questionNo: q.questionNo });
              return { recheck: raises, changed: false }; // 상이: 덮어쓰지 않고 검수
            case 'apply':
              break;
          }
          const items = q.subItems!;
          for (let s = 0; s < items.length; s++) {
            const it = items[s]!;
            critInsert.run(questionId, s + 1, it.label, it.maxScore);
          }
          logInsert.run(
            now, userId, batchId, 'question_criterion', questionId, null,
            JSON.stringify({ questionNo: q.questionNo, items }),
          );
          if (plan.composite) {
            qSetComposite.run(now, userId, questionId);
            // composite 전환도 감사 이력에 남긴다(⑥ — 이전엔 question_criterion 로그만 있었음)
            logInsert.run(
              now, userId, batchId, 'question', questionId,
              JSON.stringify({ scoringMode: row?.scoring_mode ?? 'simple' }),
              JSON.stringify({ scoringMode: 'composite', reason: 'criteria_applied' }),
            );
            result.criteriaApplied += 1;
            return { recheck: false, changed: true }; // 모드 전환됨 — 변경
          }
          // 채점 존재 — 조용한 모드 전환 금지(점수가 리프 합으로 재계산돼 소실됨). 수동 전환 유도.
          result.criteriaManual.push({ fileName, questionNo: q.questionNo });
          return { recheck: true, changed: true }; // 참고용 세부항목 행이 추가됨 — 변경
        };

        // 자동배점 후보(임계표 감지) — 파서 소유 표시 필드.
        // 구(006 이전) 배치 재커밋은 필드가 undefined — 기존값 보존 (topic/chapter 관례 ②와 동일)
        const autoInt =
          q.autoCandidate === undefined
            ? (existing?.auto_candidate ?? 0)
            : q.autoCandidate
              ? 1
              : 0;

        if (!existing) {
          // 전년도 이월 원본: (분야코드, 문항번호). 개정표가 신규라고 한 문항은 번호가 같아도 다른 문항이라
          // 물려받지 않는다(설계서 §6.2 이월 정책: 신규는 빈 문항).
          let src: CarrySourceRow | undefined;
          if (carrySrcCycleId != null && !file.carryBlocked) {
            const found = carrySrcSelect.get(carrySrcCycleId, categoryCode, q.questionNo) as typeof src;
            if (found && tableRev?.kind === 'new') {
              result.carrySkippedNew.push({ fileName, questionNo: q.questionNo });
            } else {
              src = found;
            }
          }
          const rev = effectiveRevision(tableRev, src?.body ?? null, q.body);
          const insRecheck = newQuestionNeedsRecheck(q, rev, src != null) ? 1 : 0;
          const info = qInsert.run(
            cat.id, q.questionNo, idx, q.body, qTopic, qChMajor, qChMinor,
            q.maxScore, allowNaInt,
            qType, qGrade, rev.status, rev.note, insRecheck, autoInt, now, userId,
          );
          const newId = Number(info.lastInsertRowid);
          applyCriteria(newId, null, q.maxScore);
          if (insRecheck === 1) result.rechecked.push({ fileName, questionNo: q.questionNo });
          result.created += 1;
          logInsert.run(
            now, userId, batchId, 'question', newId, null,
            JSON.stringify({
              categoryId: cat.id, questionNo: q.questionNo, body: q.body, topic: qTopic,
              chapterMajor: qChMajor, chapterMinor: qChMinor,
              maxScore: q.maxScore, allowNa: allowNaInt,
              questionType: qType, gradeSymbol: qGrade,
              revisionStatus: rev.status, revisionNote: rev.note,
              needsRecheck: insRecheck, sortKey: idx, autoCandidate: autoInt === 1,
            }),
          );

          // ── 전년도 이월: (분야코드, 문항번호) 매칭 시 답변·근거 연결 복사 ──
          // 채점(answer_choice/score/자동채움/지적/검토)은 새해 초기값 그대로 둔다.
          if (src) {
            const hasAnswer =
              src.answer_json != null ||
              (src.answer_plain != null && src.answer_plain.trim() !== '');
            if (hasAnswer) carryAnswerUpdate.run(src.answer_json, src.answer_plain, newId);
            carryFromUpdate.run(src.id, newId);
            const nPassages = carryPassages.run(newId, userId, now, src.id).changes;
            const nRichdocs = carryRichdocs.run(newId, src.id).changes;
            const nAttachments = carryAttachments.run(newId, userId, now, src.id).changes;
            const nLinks = carryLinks.run(newId, userId, now, src.id).changes;
            result.carriedQuestions += 1;
            if (hasAnswer) result.carriedAnswers += 1;
            result.carriedEvidence += nPassages + nRichdocs + nAttachments + nLinks;
            carryLog.run(
              now, userId, batchId, newId,
              JSON.stringify({
                carriedFromId: src.id, sourceCycleId: carrySrcCycleId,
                answerCopied: hasAnswer,
                passages: nPassages, richdocs: nRichdocs,
                attachments: nAttachments, links: nLinks,
                revisionStatus: rev.status,
              }),
            );
          }
          continue;
        }

        // 기존 행 — keep_existing이면 본문/배점을 두고 건너뜀 (§6.1 라디오 의미)
        if (mode === 'keep_existing') {
          result.unchanged += 1;
          continue;
        }

        // 개정 표시: 미리보기와 같은 규칙. 물려받은 문항은 전년도 본문과 다시 대조해, 같은 PDF 를 다시
        // 반영해도 처음과 같은 값이 나온다(개정표에 없다고 null 로 덮지 않는다).
        const carried = existing.carried_from_id != null;
        const carriedBody = carried
          ? ((carriedBodySelect.get(existing.carried_from_id) as { body: string } | undefined)?.body ?? null)
          : null;
        const rev = effectiveRevision(tableRev, carriedBody, q.body);
        const revFires = revisionFiresRecheck(existing, rev, carried, q.body);

        if (mode === 'reingest') {
          // ── A-1 비파괴 재인입: 파서 소유분만 갱신, 보호 필드 차이는 needs_recheck + 목록 ──
          const prior = judge(existing, categoryCode, q);
          let raised = revFires; // 새로 알릴 것이 있는가
          const protect = (
            field: ProtectedDiff['field'],
            current: unknown,
            parsed: unknown,
          ): void => {
            result.protectedDiffs.push({ fileName, questionNo: q.questionNo, field, current, parsed });
            if (!prior.told(field)) raised = true;
          };
          if (!numEq(existing.max_score, q.maxScore))
            protect('maxScore', existing.max_score, q.maxScore);
          if (existing.allow_na !== allowNaInt)
            protect('allowNa', existing.allow_na === 1, q.allowNa);
          if (!strEq(existing.question_type, qType))
            protect('questionType', existing.question_type, qType);
          if (!strEq(existing.grade_symbol, qGrade))
            protect('gradeSymbol', existing.grade_symbol, qGrade);
          // 배점은 지키므로 세부항목 합계는 지켜 둔 기존 배점과 대조한다
          const crit = applyCriteria(existing.id, existing, existing.max_score);
          if (crit.recheck) raised = true;
          const needsRecheck = raised ? 1 : existing.needs_recheck;

          const same =
            existing.deleted_at === null && // soft-delete면 부활(update) — 절대 unchanged 아님(①)
            !crit.changed && // 세부항목/모드가 바뀌었으면 unchanged 오집계 금지(⑥)
            !raised && // 재확인이 이미 켜져 있어도 새로 알린 것은 기록해 둔다(다음에 같은 PDF 를 알아보게)
            existing.body === q.body &&
            strEq(existing.topic, qTopic) &&
            strEq(existing.chapter_major, qChMajor) &&
            strEq(existing.chapter_minor, qChMinor) &&
            existing.sort_key === idx &&
            strEq(existing.revision_status, rev.status) &&
            strEq(existing.revision_note, rev.note) &&
            existing.auto_candidate === autoInt;
          if (same) {
            result.unchanged += 1;
            continue;
          }
          logInsert.run(
            now, userId, batchId, 'question', existing.id,
            JSON.stringify({
              body: existing.body, topic: existing.topic,
              chapterMajor: existing.chapter_major, chapterMinor: existing.chapter_minor,
              sortKey: existing.sort_key, revisionStatus: existing.revision_status,
              revisionNote: existing.revision_note, needsRecheck: existing.needs_recheck,
              autoCandidate: existing.auto_candidate === 1,
              rowVersion: existing.row_version, deletedAt: existing.deleted_at,
            }),
            JSON.stringify({
              body: q.body, topic: qTopic, chapterMajor: qChMajor, chapterMinor: qChMinor,
              sortKey: idx, revisionStatus: rev.status, revisionNote: rev.note,
              needsRecheck, autoCandidate: autoInt === 1, deletedAt: null, mode: 'reingest',
            }),
          );
          // 배점/유형/해당없음은 보존, 채점·답변·findings·근거는 애초에 불가침
          qReingest.run(
            q.body, qTopic, qChMajor, qChMinor, idx, rev.status, rev.note, needsRecheck, autoInt,
            now, userId, existing.id,
          );
          result.updated += 1;
          if (existing.needs_recheck === 0 && needsRecheck === 1) {
            result.rechecked.push({ fileName, questionNo: q.questionNo });
          }
          continue;
        }

        // 덮어쓰기: 세부항목표도 넣는다(새 배점과 대조). 재확인만 켜지는 경우도 행을 갱신한다
        const crit = applyCriteria(existing.id, existing, q.maxScore);
        const raised = breaksGrading(existing, q) || revFires || crit.recheck;
        const same =
          existing.deleted_at === null &&
          !crit.changed &&
          !crit.recheck &&
          !(raised && existing.needs_recheck === 0) && // PDF 와 같아도 어긋난 채점이 표시 없이 남아 있으면 표시한다(예전 자료)
          existing.body === q.body &&
          strEq(existing.topic, qTopic) &&
          strEq(existing.chapter_major, qChMajor) &&
          strEq(existing.chapter_minor, qChMinor) &&
          numEq(existing.max_score, q.maxScore) &&
          existing.allow_na === allowNaInt &&
          existing.sort_key === idx &&
          strEq(existing.question_type, qType) &&
          strEq(existing.grade_symbol, qGrade) &&
          strEq(existing.revision_status, rev.status) &&
          strEq(existing.revision_note, rev.note) &&
          existing.auto_candidate === autoInt;
        if (same) {
          result.unchanged += 1;
          continue;
        }

        // §6.2-2 채점 정합성 재검증: 기존 점수가 새 배점 초과 / 해당없음 선택 불가 전환 / 남는 세부항목의 합계가
        //           새 배점과 다름(crit.recheck) / 개정표가 배점 변경, 해당없음 유무 변경을 명시. 한 번 켜지면 유지.
        const needsRecheck = raised ? 1 : existing.needs_recheck;

        logInsert.run(
          now, userId, batchId, 'question', existing.id,
          JSON.stringify({
            body: existing.body, topic: existing.topic,
            chapterMajor: existing.chapter_major, chapterMinor: existing.chapter_minor,
            maxScore: existing.max_score, allowNa: existing.allow_na,
            sortKey: existing.sort_key,
            questionType: existing.question_type, gradeSymbol: existing.grade_symbol,
            revisionStatus: existing.revision_status,
            revisionNote: existing.revision_note, autoCandidate: existing.auto_candidate === 1,
            rowVersion: existing.row_version,
            deletedAt: existing.deleted_at,
          }),
          JSON.stringify({
            body: q.body, topic: qTopic, chapterMajor: qChMajor, chapterMinor: qChMinor,
            maxScore: q.maxScore, allowNa: allowNaInt, sortKey: idx,
            questionType: qType, gradeSymbol: qGrade,
            revisionStatus: rev.status, revisionNote: rev.note, needsRecheck,
            autoCandidate: autoInt === 1,
          }),
        );
        // 답변(answer_*)·채점(answer_choice/score)·findings·근거 링크는 절대 건드리지 않는다.
        qUpdate.run(
          q.body, qTopic, qChMajor, qChMinor, q.maxScore, allowNaInt, idx,
          qType, qGrade, rev.status, rev.note, needsRecheck, autoInt,
          now, userId, existing.id,
        );
        result.updated += 1;
        if (existing.needs_recheck === 0 && needsRecheck === 1) {
          result.rechecked.push({ fileName, questionNo: q.questionNo });
        }
      }
      // 지운 분야도 함께 복원한다. '지금 그대로 두기'에서 새 번호가 하나도 없으면 지운 분야도 그대로 둔다.
      const applied = result.created + result.updated > before;
      if (cat.deleted_at !== null && (mode !== 'keep_existing' || applied)) {
        logInsert.run(
          now, userId, batchId, 'category', cat.id,
          JSON.stringify({ deletedAt: cat.deleted_at }),
          JSON.stringify({ deletedAt: null, action: 'restore' }),
        );
        catRestore.run(cat.id);
      }
      // 건너뛴 파일이나 같은 내용 재실행은 새 출처를 만들지 않는다.
      if (applied) {
        const saved = pdfInsert.run(batchId, cat.id, fileName);
        if (saved.changes) {
          logInsert.run(now, userId, batchId, 'question_pdf', Number(saved.lastInsertRowid), null,
            JSON.stringify({ categoryId: cat.id, fileName }));
        }
      }
    }

    // 배치 행 갱신: 커밋됨 표시 + 스냅샷 경로. files 원본은 재커밋 멱등성을 위해 유지.
    const commits = summary.commits ?? [];
    commits.push({
      at: now, mode,
      created: result.created, updated: result.updated, unchanged: result.unchanged,
    });
    const lastSignature = summary.previewSignature
      ? questionStateSignature(
          db,
          [cycleId, summary.carrySourceCycleId ?? null],
          summary.files.map((f) => f.resolvedCategoryCode ?? ''),
        )
      : undefined;
    db.prepare(`UPDATE import_batch SET dry_run = 0, snapshot_file = ?, summary_json = ? WHERE id = ?`).run(
      snapshotFile,
      JSON.stringify({
        ...summary,
        commits,
        ...(lastSignature ? { lastSignature } : {}),
        // 주기가 없을 때 만든 미리보기도, 다시 실행할 때는 방금 쓴 주기와 견준다
        ...(cycleId !== 0 ? { previewCycleId: cycleId } : {}),
      }),
      batchId,
    );
  });
  runCommit();

  return result;
}

/** 현재 주기 고정 설정이 없을 때만 심는다 — 있으면 절대 바꾸지 않는다(전환은 별도 관리 기능) */
function seedActiveCycleSetting(db: DB, cycleId: number): void {
  db.prepare(`INSERT OR IGNORE INTO app_setting (key, value) VALUES ('activeCycleId', ?)`).run(
    String(cycleId),
  );
}

/**
 * 현재 주기 조회 — 없으면 생성(초기 CLI 인입용) + change_log 기록.
 * app_setting 'activeCycleId' 핀을 우선한다(getActiveCycle) — 최신 id의 active 주기가 아니다.
 * 연도 지정 가져오기가 미래/과거 연도 주기(status='active')를 만든 뒤에도 연도 미지정
 * 커밋(라우트·cli-ingest·reingest-cli)은 UI가 보여주는 핀 고정 주기로 인입해야 한다.
 */
function ensureActiveCycle(db: DB, now: string, userId: number | null, batchId: number): number {
  const current = getActiveCycle(db); // 핀 우선, 없으면 최신 active를 핀에 고정하고 반환
  if (current) return current.id;
  const year = Number.parseInt(now.slice(0, 4), 10);
  const name = `${year}년 심사`; // 처음 설치 때(bootstrap.ts)와 연도 지정 가져오기와 같은 이름
  const info = db
    .prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', ?, ?)`)
    .run(name, year, now);
  const id = Number(info.lastInsertRowid);
  db.prepare(
    `INSERT INTO change_log (ts, actor_id, actor_kind, batch_id, entity, entity_id, action, before_json, after_json)
     VALUES (?, ?, 'import', ?, 'cycle', ?, 'create', NULL, ?)`,
  ).run(now, userId, batchId, id, JSON.stringify({ name, status: 'active', year }));
  seedActiveCycleSetting(db, id);
  return id;
}

/**
 * 연도 지정 커밋의 대상 주기 — 그 연도 주기가 없으면 생성 + change_log 기록.
 * 새 연도 주기를 만들어도 '현재 주기'는 바뀌지 않는다: 생성 전에 현재 활성 주기를
 * activeCycleId 설정에 먼저 고정한다(설정이 이미 있으면 어느 쪽도 건드리지 않음).
 */
function ensureCycleForYear(
  db: DB,
  year: number,
  now: string,
  userId: number | null,
  batchId: number,
): number {
  // 새 연도 주기를 만들기 전에 현재 주기를 핀에 고정한다
  // (설정이 이미 있으면 getActiveCycle 은 아무것도 바꾸지 않는다).
  getActiveCycle(db);
  const existing = cycleOfYear(db, year);
  if (existing) return existing.id;
  const name = `${year}년 심사`;
  const info = db
    .prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', ?, ?)`)
    .run(name, year, now);
  const id = Number(info.lastInsertRowid);
  db.prepare(
    `INSERT INTO change_log (ts, actor_id, actor_kind, batch_id, entity, entity_id, action, before_json, after_json)
     VALUES (?, ?, 'import', ?, 'cycle', ?, 'create', NULL, ?)`,
  ).run(now, userId, batchId, id, JSON.stringify({ name, status: 'active', year }));
  seedActiveCycleSetting(db, id); // 주기가 하나도 없던 DB라면 새 주기가 곧 현재 주기
  return id;
}

/** 이월 본문 비교용 정규화 — 앞뒤 공백 제거 + 연속 공백 축약 (줄바꿈 차이를 개정으로 오인 방지) */
function normalizeBodyForCompare(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

/** 본문이 같은가: 띄어쓰기와 줄바꿈만 다른 것은 같다고 본다(PDF 를 읽을 때마다 달라질 수 있다) */
function sameBodyText(a: string, b: string): boolean {
  return a.replace(/\s+/g, '') === b.replace(/\s+/g, '');
}

function numEq(a: number | null, b: number | null): boolean {
  return (a === null && b === null) || (a !== null && b !== null && a === b);
}

function strEq(a: string | null, b: string | null): boolean {
  return (a ?? null) === (b ?? null);
}

/** 스냅샷 파일명용 타임스탬프: YYYYMMDD-HHmm (로컬 시간) */
/** 가져오기 직전 스냅샷을 몇 개까지 남기나(가장 최근 것부터). 그보다 오래된 것은 커밋 때 지운다 */
export const PRE_IMPORT_KEEP = 20;
const PRE_IMPORT_NAME_RE = /^pre-import-\d{8}-\d{4}(?:-batch\d+(?:-\d+)?)?\.db$/;

/**
 * 스냅샷 파일 이름을 겹치지 않게 잡는다: pre-import-<분>.db, 같은 분에 또 있으면 -batch<번호>.db, 그다음은
 * -batch<번호>-2.db 처럼 일련번호를 붙인다. 빈 파일을 배타적으로 만들어 이름을 먼저 차지한다(동시 실행 대비).
 */
function reserveSnapshotPath(dir: string, stamp: string, batchId: number): string {
  for (let n = 0; ; n++) {
    const name =
      n === 0
        ? `pre-import-${stamp}.db`
        : n === 1
          ? `pre-import-${stamp}-batch${batchId}.db`
          : `pre-import-${stamp}-batch${batchId}-${n}.db`;
    const dest = path.join(dir, name);
    try {
      fs.closeSync(fs.openSync(dest, 'wx'));
      return dest;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

let snapshotSeq = 0;

/**
 * 가져오기 직전 스냅샷을 같은 폴더의 임시 이름에 뜬 뒤, 다 뜨고 나서야 정식 이름으로 옮긴다. 디스크가 차는 등으로
 * 실패하면 임시 파일을 지우고 오류를 그대로 던진다: 정식 이름의 빈 파일이 남으면 복원본으로 오인하고, 아래 정리가
 * 그것을 최근 스냅샷으로 세어 정상 스냅샷을 밀어낸다. 도중에 꺼져 남은 임시 파일은 이름 앞부분(.tmp-backup-)을 보고
 * 기동 정리(jobs/backup.ts sweepStaleBackupTemps)가 하루 뒤 지운다.
 */
async function takePreImportSnapshot(db: DB, dir: string, batchId: number): Promise<string> {
  const stamp = formatStamp(new Date());
  // 프로세스 번호는 맨 뒤에 둔다: 기동 정리(jobs/backup.ts BACKUP_TEMP_RE)가 이름 끝의 숫자를 만든 프로세스로 읽는다
  const tmp = path.join(dir, `.tmp-backup-pre-import-${stamp}-batch${batchId}-${++snapshotSeq}-${process.pid}.db`);
  try {
    // 빈 파일을 먼저 만든다: 디스크가 꽉 찼으면 여기서 ENOSPC 로 드러난다(SQLite 는 원인 없이 CANTOPEN 만 준다)
    fs.closeSync(fs.openSync(tmp, 'wx'));
    await db.backup(tmp);
    const dest = reserveSnapshotPath(dir, stamp, batchId);
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      removeQuietly(dest); // 이름만 잡아 둔 빈 파일
      throw e;
    }
    return dest;
  } finally {
    for (const suffix of ['', '-journal', '-wal', '-shm']) removeQuietly(tmp + suffix);
  }
}

/** 정리용 삭제: 지우지 못해도 원래 오류를 가리지 않는다 */
function removeQuietly(p: string): void {
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* Windows 잠금 등: 다음 정리에서 다시 */
  }
}

/**
 * 온전한 SQLite 파일인가: 머리말의 표식과, 머리말에 적힌 크기(쪽 크기 x 쪽 수)만큼 있는지만 본다(열지 않는다).
 * 쪽 수를 믿을 수 있는지는 SQLite 와 같은 방법으로 본다(24번째와 92번째 바이트의 변경 번호가 같을 때만).
 */
function isWholeSqliteFile(p: string, size: number): boolean {
  const head = Buffer.alloc(100);
  const fd = fs.openSync(p, 'r');
  try {
    if (fs.readSync(fd, head, 0, 100, 0) < 100) return false;
  } finally {
    fs.closeSync(fd);
  }
  if (head.toString('latin1', 0, 16) !== 'SQLite format 3\0') return false;
  const pageSize = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
  const pages = head.readUInt32BE(28);
  const pagesKnown = pages > 0 && head.readUInt32BE(24) === head.readUInt32BE(92);
  return pagesKnown ? size >= pageSize * pages : size >= pageSize;
}

/**
 * 가져오기 직전 스냅샷은 가장 최근 PRE_IMPORT_KEEP 개만 남긴다(방금 만든 것은 언제나 남김). 이름 규칙에 맞는
 * 파일만 보며, 매일 백업(app-*.db)이나 손으로 둔 파일은 건드리지 않는다. 지우다 실패해도 가져오기는 계속한다.
 * 온전하지 않은 파일(실패한 실행이 남긴 빈 파일, 도중에 끊긴 파일)은 개수에 넣지 않고, 하루가 지났으면 지운다.
 */
function prunePreImportSnapshots(dir: string, keep: string): void {
  try {
    const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
    const whole: Array<{ p: string; n: string; t: number }> = [];
    const doomed: Array<{ p: string; n: string }> = [];
    for (const n of fs.readdirSync(dir).filter((x) => PRE_IMPORT_NAME_RE.test(x))) {
      const p = path.join(dir, n);
      if (p === keep) {
        whole.push({ p, n, t: Number.POSITIVE_INFINITY });
        continue;
      }
      try {
        const st = fs.statSync(p);
        if (isWholeSqliteFile(p, st.size)) whole.push({ p, n, t: st.mtimeMs });
        else if (st.mtimeMs < staleBefore) doomed.push({ p, n });
      } catch (e) {
        console.warn('[import] 가져오기 직전 스냅샷을 읽지 못해 그대로 둠:', n, e);
      }
    }
    whole.sort((a, b) => b.t - a.t || b.n.localeCompare(a.n));
    for (const f of [...doomed, ...whole.slice(PRE_IMPORT_KEEP)]) {
      try {
        fs.unlinkSync(f.p);
      } catch (e) {
        console.warn('[import] 오래된 가져오기 직전 스냅샷을 지우지 못함:', f.n, e);
      }
    }
  } catch (e) {
    console.warn('[import] 가져오기 직전 스냅샷 정리 실패:', e);
  }
}

function formatStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
