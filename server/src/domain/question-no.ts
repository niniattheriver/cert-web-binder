/**
 * 옴니박스 문항번호 해석 (설계서 §4 옴니박스 — 번호 패스트패스)
 * 정식 형태 'NN.NNN.NNN'(예: 50.210.420)에 대해 다음 입력을 모두 해석한다:
 *   '50.210.420' · '50210420'  → 완전일치(full)
 *   '210.420'    · '210420'    → 뒤 6자리(그룹2+3) suffix 일치
 * 전각 숫자·전각 마침표·공백·구분자(., -) 혼용을 허용한다.
 * 중간 그룹은 파서의 문항번호 규칙(\d{2}\.[0-9A-Z]{3}\.\d{3}, 예: 90.A01.080)처럼 영문 대문자를 허용한다
 * (소문자 입력은 대문자로 본다). 낱말을 번호로 오인하지 않도록 중간 그룹에는 숫자가 하나 이상 있어야 한다(FIND-02).
 * 구분자는 그룹 경계에만 올 수 있다: '2026. 1. 1.', '2026.01.05' 같은 날짜는 번호가 아니다(V3-CYCLE-03).
 * 파서의 normalizeQuestionNo(전각→반각·공백 제거)를 재사용하고, 옴니박스 전용
 * 부분입력 규칙(자릿수 판정)만 여기에 둔다.
 */
import { normalizeQuestionNo } from '../pdf/question-parser/index.js';

export interface QuestionNoQuery {
  /** full = 8자리 완전일치, suffix = 6자리(그룹2+3) 접미 일치 */
  kind: 'full' | 'suffix';
  /** 정규 표기: full → '50.210.420', suffix → '210.420' */
  canonical: string;
}

const FULL_RE = /^(\d{2})([0-9A-Z]{3})(\d{3})$/;
const SUFFIX_RE = /^([0-9A-Z]{3})(\d{3})$/;

/** 전각→반각 + 공백 제거 (파서 정규화 재사용; 전각 영문은 여기서 반각으로), 영문은 대문자로 */
function compactQuery(raw: string): string {
  return normalizeQuestionNo(
    raw.replace(/[Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)),
  ).toUpperCase();
}

/** 글자 사이의 구분자가 모두 그룹 경계(앞에서 센 글자 수)에 있는가. 앞뒤에 남은 구분자는 보지 않는다 */
function separatorsAt(compact: string, boundaries: readonly number[]): boolean {
  const groups = compact.split(/[.\-]+/).filter((g) => g !== '');
  let n = 0;
  for (const g of groups.slice(0, -1)) {
    n += g.length;
    if (!boundaries.includes(n)) return false;
  }
  return true;
}

/**
 * 구분자 없는 8자리가 연월일(20260101)로도 읽히는가. 문항번호일 수도 있으므로, 부르는 쪽이 그 번호의 문항이나
 * 뒷번호가 같은 문항이 없을 때만 번호가 아닌 것으로 본다.
 */
export function isDateLikeQuery(raw: string): boolean {
  return /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(compactQuery(raw));
}

/**
 * 검색어가 문항번호(완전/부분)로 해석되면 그 결과를, 아니면 null(FTS 경로).
 */
export function parseQuestionNoQuery(raw: string): QuestionNoQuery | null {
  if (!raw) return null;
  const compact = compactQuery(raw);
  // 영숫자와 구분자(., -)만으로 구성된 입력만 번호 후보
  if (!/^[0-9A-Z.\-]+$/.test(compact)) return null;
  const chars = compact.replace(/[.\-]/g, '');

  const full = FULL_RE.exec(chars);
  if (full && /\d/.test(full[2]!) && separatorsAt(compact, [2, 5])) {
    return { kind: 'full', canonical: `${full[1]}.${full[2]}.${full[3]}` };
  }
  const suffix = SUFFIX_RE.exec(chars);
  if (suffix && /\d/.test(suffix[1]!) && separatorsAt(compact, [3])) {
    return { kind: 'suffix', canonical: `${suffix[1]}.${suffix[2]}` };
  }
  return null; // 그 외 자릿수, 모양은 번호로 단정하지 않음 → FTS로
}
