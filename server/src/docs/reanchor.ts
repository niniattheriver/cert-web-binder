/**
 * 재앵커링 v1 — 분류 계획(순수 로직) (설계서 §3.4, §10 백로그 "v1 최소 구현")
 *
 * 원칙(가드레일 5): 정확 일치가 "정확히 1건"일 때만 자동(resolved_auto),
 * 그 외(0건·여러 건·박스 앵커)는 전부 needs_review — 조용한 오앵커 경로를 만들지 않는다.
 * 퍼지 매칭·후보 점수화는 v2. 여기서는 DB를 만지지 않는다(서비스가 계획을 적용).
 *
 * 정확 일치는 설계서 §3.4 1단계대로 정규화 그림자(공백, 개행, 제로폭 문자를 뺀 글자)에서 센다.
 * 화면(PDF 뷰어, Office 뷰어)은 판본 글자를 쪽 구분자('\n') 없이 이어 붙인 문자열에서 인용을 잘라 보내므로
 * 쪽 경계를 걸친 앵커의 quote_exact 에는 구분자가 없다. 원문 그대로 찾으면 글자가 하나도 바뀌지 않은 개정에서도
 * 이런 앵커가 전부 needs_review 로 떨어졌다. PDF 의 줄바꿈이 Word 문단 안 띄어쓰기가 되는 형식 전환 개정도 같다.
 * 그림자에서도 1건일 때만 자동이고, 돌려주는 오프셋은 그림자 위치를 원문 위치로 되돌린 값(첫 글자부터 끝 글자까지)이다.
 *
 * 표 칸 경계: 그림자가 공백을 지우면 칸 경계도 사라져 'QC\t1\t23' 과 'QC\t12\t3' 이 같아지고, 칸 하나였던 128450 이
 * 새 판본의 1284500 안에 들어맞는다. 숫자가 바뀐 근거가 검토 없이 자동 확정되는 길이다. 그래서
 * - 그림자에서 탭(Office, 텍스트 정본의 칸 구분자)은 지우지 않고, 시트(xlsx, xls, csv, tsv)는 줄바꿈(행)도 남긴다.
 * - 옛 인용이 칸과 어떻게 놓였는지(cells.ts QuoteCells: 칸 시작에 닿음, 칸 끝에 닿음, 칸 하나 안)를 서비스가 옛 판본의
 *   렌더 모델로 구해 넘기고, 새 자리도 새 판본 렌더 모델의 칸(ReanchorOptions.cells)에서 같은 조건을 만족해야 센다.
 * - 칸 관계를 알 수 없는 인용('unknown')은 자동으로 정하지 않는다.
 *
 * 같은 글자라도 같은 것일 때만 자동이다(1.7.2). 순서가 중요하다: 먼저 새 판본에서 글자와 칸 구조가 맞는 자리를 모두 세고,
 * 정확히 한 곳일 때만 그 자리를 옛 자리와 아래로 견준다. 하나라도 다르면 거부한다(not_same). 여럿 가운데 하나를 고르는
 * 데는 쓰지 않는다: 진짜 자리의 값이 바뀐 개정에서 진짜 자리가 먼저 걸러지고, 옛 글자와 우연히 같아진 다른 자리 하나가
 * '유일한 일치'로 남아 조용히 확정된다(V5-REANCHOR-01, R2-06).
 * - 옛 자리: 저장된 자리의 글자가 인용과 다르면 어디를 가리키던 근거인지 알 수 없다(old_unverified, R2-10).
 * - 숫자 경계: 인용 끝이나 시작이 숫자 한가운데(소수점, 자릿수 쉼표 포함)에 걸리면 이어지는 숫자가 옛 자리와 같아야 한다.
 *   '일일 점검 횟수 1' 이 '… 10' 의 앞부분에, '128450' 이 '1284500' 안에 붙지 않는다.
 * - 숫자 사이 공백: 그림자는 공백을 지워 PDF 표의 '2026 1 15' 와 '2026 11 5' 가 같아진다. 숫자와 숫자 사이 공백의 자리가
 *   옛 인용과 같아야 한다.
 * - 낱말 경계: '적합' 이 '부적합' 안에, 'acceptable' 이 'unacceptable' 안에 들면 인용한 그 낱말이 아니다(V5-REANCHOR-04).
 * - 자리(place.ts): 칸에 든 인용은 같은 표, 같은 행, 같은 열이어야 하고, 칸 밖의 짧은 인용(값, 값과 단위, 판정)은 같은 줄의
 *   나머지 글자가 같아야 한다. 행은 이름, 열은 머리글, 표는 앞의 제목으로 가리므로 앞에 줄, 행, 표가 끼기만 한 개정은
 *   그대로 자동이다(V5-REANCHOR-02, 03, R2-07).
 * - 칸 구조가 없던 판본(PDF)에서 온 인용은 새 자리가 칸에 걸치면 거부한다(옛 자리의 행과 열을 몰라 같은 칸인지 알 수 없다).
 * - 옛 판본에서도 같은 것(위 조건이 같은 자리)이 하나뿐이어야 한다. 둘 이상이었으면 사용자가 어느 것을 골랐는지
 *   새 판본에서 가릴 수 없다(old_ambiguous). 옛 판본에 같은 글자가 또 있었고 새 자리가 그것의 자리일 수도 있을 때도 같다.
 *   옛 자리를 다시 확인하지 못하면 자동으로 정하지 않는다(old_unverified).
 * - 새 판본이나 옛 판본 글자가 상한에 걸려 잘렸으면(일부만 색인) 하나뿐인지 알 수 없어 자동으로 정하지 않는다(incomplete).
 * - 계산 결과 없는 수식 칸의 표시 글자('[계산 결과 없음]')는 문서의 글자가 아니다: 그 글자의 근거도, 그 칸에 걸린 일치도
 *   자동으로 정하지 않는다(no_result, R2-11).
 */
import { bare, inOneCell, touchesCell, type CellIndex, type QuoteCells } from './cells.js';
import { touchesNoResult } from '../office/no-result.js';
import { DocPlaces, placeShown, samePlace } from './place.js';

export interface OldAnchorInput {
  anchorId: number;
  passageId: number;
  quoteExact: string;
  /** 박스 앵커(표/이상 읽기순서) — 개정 시 무조건 검수행 (§3.2) */
  geometryPrimary: boolean;
  /**
   * 옛 인용과 칸의 관계. QuoteCells: 칸 구조가 있는 판본(렌더 모델)에서 구한 값. 'none'(또는 없음): 칸 구조가 없던
   * 판본(PDF)의 인용. 'unknown': 구할 수 없었다(자동으로 정하지 않는다).
   */
  cells?: QuoteCells | 'none' | 'unknown';
  /**
   * 옛 자리: 인용이 마지막으로 위치를 가졌던 판본의 글자와 그 안의 자리. 서비스는 위치를 아는 앵커마다 넘긴다.
   * 없으면(시험의 planOne 직접 호출) 옛 판본 대조(낱말 경계, 자리, 옛 판본 중복)는 건너뛰고 숫자 경계는 '이어지는 숫자 없음'으로 본다.
   */
  old?: OldPlacement;
}

/** 판본 글자 (재연결 대조용) */
export interface VersionText {
  /** 판본 전문(쪽 사이 '\n') */
  full: string;
  /** 시트 판본인가: 그림자에 줄바꿈(행 경계)도 남긴다 */
  sheet: boolean;
  /** 표 칸 색인(렌더 모델). PDF 는 null, 텍스트(txt, md)는 칸이 없는 색인 */
  cells: CellIndex | null;
  /** 상한에 걸려 글자를 끝까지 색인하지 못했다 */
  incomplete: boolean;
  /** PDF 쪽마다의 시작 자리: 쪽마다 되풀이되는 머리글, 바닥글을 가린다 */
  pages?: number[];
}

export interface OldPlacement {
  version: VersionText;
  /** 옛 자리 [start, end) (그 판본 전문 오프셋) */
  start: number;
  end: number;
}

export interface ReanchorOptions {
  /** 새 판본이 시트(xlsx, xls, csv, tsv)인가: 그림자에 줄바꿈(행 경계)도 남긴다 */
  sheet?: boolean;
  /** 새 판본의 칸 색인(렌더 모델). PDF, 텍스트처럼 칸이 없는 판본은 null */
  cells?: CellIndex | null;
  /** 새 판본 글자가 상한에 걸려 잘렸다(일부만 색인): 하나뿐인지 알 수 없어 자동으로 정하지 않는다 */
  incomplete?: boolean;
  /** 새 판본이 PDF 면 쪽마다의 시작 자리(VersionText.pages) */
  pages?: number[];
}

export type ReanchorDecision =
  | { kind: 'auto'; startOffset: number; endOffset: number }
  | {
      kind: 'needs_review';
      /**
       * not_found: 글자와 칸 구조가 맞는 자리가 없다. ambiguous: 둘 이상이다. not_same: 한 곳뿐이지만 옛 자리와 다른 것이다.
       * old_ambiguous: 새 자리로 옮겨 왔을 수 있는 것이 옛 판본에 둘 이상이었다. old_unverified: 옛 자리를 확인하지 못했다.
       * no_result: 옛 자리나 새 자리가 계산 결과 없는 수식 칸의 표시 글자다.
       */
      reason:
        | 'geometry_primary'
        | 'not_found'
        | 'ambiguous'
        | 'not_same'
        | 'incomplete'
        | 'old_ambiguous'
        | 'old_unverified'
        | 'no_result';
      occurrences: number;
    };

export interface ReanchorPlanItem {
  anchor: OldAnchorInput;
  decision: ReanchorDecision;
}

/** 전건 탐색 상한 — 이 이상이면 어차피 ambiguous 확정이므로 조기 중단 */
const MAX_OCCURRENCES = 50;

/**
 * 그림자에서 빼는 글자: 공백(개행 포함)과 제로폭 문자. 단 탭(표 칸 구분자)은 남기고, 시트에서는 줄바꿈(행 구분자)도
 * 남긴다(ignorable). 앵커를 만들 때의 인용 검증(anchors/service.ts shadowOf, web pdf/pageText.ts)은 같은 판본 글자에서
 * 자른 두 문자열을 견주는 일이라 모든 공백을 뺀다.
 */
const IGNORABLE_RE = /[\s​-‍﻿]/;
const IGNORABLE_ALL_RE = /[\s​-‍﻿]/g;

/** 그림자에서 뺄 글자인가 */
function ignorable(ch: string, sheet: boolean): boolean {
  if (ch === '\t' || (sheet && ch === '\n')) return false;
  return IGNORABLE_RE.test(ch);
}

/** 원문의 정규화 그림자와 그림자 글자마다의 원문 위치 */
export interface ShadowText {
  /** 원문 */
  raw: string;
  shadow: string;
  /** map[i] = shadow 의 i 번째 글자(UTF-16 단위)가 원문에서 놓인 오프셋 */
  map: Int32Array;
  /** content[i] = shadow 의 앞 i 글자 가운데 탭, 줄바꿈이 아닌 내용 글자 수 (칸 경계 자리를 셀 때 쓴다, cells.ts innerBounds) */
  content: Int32Array;
  /** 시트 규칙(줄바꿈을 남김)으로 만들었는가 */
  sheet: boolean;
}

/**
 * 판본 전문 → 그림자. 전문은 추출기가 이미 NFC 로 정규화한 정본이라 다시 정규화하지 않는다
 * (정규화로 길이가 바뀌면 위치 표가 원문과 어긋난다).
 */
export function buildShadow(text: string, sheet = false): ShadowText {
  const map = new Int32Array(text.length);
  const parts: string[] = [];
  let n = 0;
  let runStart = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (ignorable(text.charAt(i), sheet)) {
      if (runStart >= 0) {
        parts.push(text.slice(runStart, i));
        runStart = -1;
      }
      continue;
    }
    if (runStart < 0) runStart = i;
    map[n] = i;
    n += 1;
  }
  if (runStart >= 0) parts.push(text.slice(runStart));
  const shadow = parts.join('');
  const content = new Int32Array(shadow.length + 1);
  for (let i = 0; i < shadow.length; i += 1) {
    const ch = shadow.charAt(i);
    content[i + 1] = content[i]! + (ch === '\t' || ch === '\n' ? 0 : 1);
  }
  return { raw: text, shadow, map: map.subarray(0, n), content, sheet };
}

/** 인용문의 그림자(buildShadow 와 같은 규칙) */
export function quoteShadow(quote: string, sheet = false): string {
  return quote.normalize('NFC').replace(IGNORABLE_ALL_RE, (ch) => (ignorable(ch, sheet) ? '' : ch));
}

/** needle의 모든 출현 위치(겹침 포함 — "전건 탐색"의 보수적 해석) */
export function findAllOccurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (needle.length === 0) return out;
  let idx = haystack.indexOf(needle);
  while (idx !== -1 && out.length < MAX_OCCURRENCES) {
    out.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return out;
}

/** 새 자리 안쪽의 칸 경계 자리(cells.ts innerBounds 와 같은 잣대: 자리 앞에서부터 센 내용 글자 수) */
function newInner(cells: CellIndex, text: ShadowText, si: number, s: number, e: number): number[] {
  const out: number[] = [];
  for (const b of cells.bounds) {
    if (b <= s) continue;
    if (b >= e) break;
    // b 이상인 첫 그림자 글자 = 경계 앞까지의 그림자 글자 수
    let lo = si;
    let hi = text.map.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (text.map[mid]! < b) lo = mid + 1;
      else hi = mid;
    }
    const count = text.content[lo]! - text.content[si]!;
    if (out[out.length - 1] !== count) out.push(count);
  }
  return out;
}

const sameList = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** 새 자리(그림자 si 부터 len 글자, 원문 [s, e))가 옛 인용의 칸 조건을 만족하는가 */
function fitsCells(old: QuoteCells, si: number, s: number, e: number, text: ShadowText, cells: CellIndex | null | undefined): boolean {
  const prose = !old.start && !old.end && !old.single && old.inner.length === 0;
  if (!cells) return prose; // 칸을 확인할 수 없는 새 판본(PDF, 텍스트): 칸 조건이 있으면 자동으로 정하지 않는다
  return (
    (!old.start || cells.starts.has(s)) &&
    (!old.end || cells.ends.has(e)) &&
    (!old.single || inOneCell(cells, s, e)) &&
    // 안쪽 칸 경계의 수와 자리가 같아야 한다: 행이 갈라지거나(128450 → 128 / 450) 칸이 합쳐진 개정을 막는다
    sameList(old.inner, newInner(cells, text, si, s, e))
  );
}

// ─────────────── 같은 것인가: 인용 양 끝에 붙은 글자, 숫자 사이 공백(자리는 place.ts) ───────────────

const DIGIT_RE = /\p{Nd}/u;
const LETTER_RE = /\p{L}/u;

function isDigit(ch: string): boolean {
  return ch.length > 0 && DIGIT_RE.test(ch);
}

/** t[i] 가 숫자를 이루는 글자인가: 숫자, 또는 숫자 사이의 소수점, 자릿수 쉼표 */
function numChar(t: string, i: number): boolean {
  const ch = t.charAt(i);
  if (isDigit(ch)) return true;
  return (ch === '.' || ch === ',') && isDigit(t.charAt(i - 1)) && isDigit(t.charAt(i + 1));
}

/** 그림자 i 번째와 i+1 번째 글자가 둘 다 숫자이고 원문에서 그 사이에 지운 글자(공백)가 있었던 자리 (si 부터 센다) */
function digitGaps(text: ShadowText, si: number, len: number): number[] {
  const out: number[] = [];
  for (let k = 1; k < len; k += 1) {
    if (
      isDigit(text.shadow.charAt(si + k - 1)) &&
      isDigit(text.shadow.charAt(si + k)) &&
      text.map[si + k]! > text.map[si + k - 1]! + 1
    ) {
      out.push(k);
    }
  }
  return out;
}

const WORD_RE = /[\p{L}\p{N}]/u;
const HYPHEN_RE = /[-‐‑]/;
/** 숫자 앞에 붙어 뜻을 바꾸는 기호: '2~8', '±2', '≤5' */
const SIGN_RE = /[~\-–−±+<>≤≥≦≧/:×]/;
/** 붙은 글자를 읽는 길이 상한 */
const MAX_EDGE = 40;

/** 인용 양 끝에 띄어쓰기 없이 이어 붙은 글자. 없으면 '' */
interface Edges {
  /** 인용 시작, 끝이 숫자 한가운데면 앞, 뒤로 이어지는 숫자 */
  numBefore: string;
  numAfter: string;
  /** 인용이 낱말 가운데서 시작하거나 끝나면 앞, 뒤로 이어지는 낱말 조각 */
  wordBefore: string;
  wordAfter: string;
}

/** 원문 t 의 [s, e)(앞뒤 공백 없는 자리) 양 끝에 붙은 글자. pdf: 칸 구조가 없는 판본(줄바꿈이 낱말을 가르기도 한다) */
function edgesAt(t: string, s: number, e: number, pdf: boolean): Edges {
  let numBefore = '';
  if (numChar(t, s) && numChar(t, s - 1)) {
    let j = s - 1;
    while (j > 0 && numChar(t, j - 1)) j -= 1;
    numBefore = t.slice(j, s);
  }
  let numAfter = '';
  if (numChar(t, e - 1) && numChar(t, e)) {
    let k = e + 1;
    while (k < t.length && numChar(t, k)) k += 1;
    numAfter = t.slice(e, k);
  }

  const digit = isDigit(t.charAt(s));
  let j = s;
  if (WORD_RE.test(t.charAt(s))) {
    for (; j > 0 && s - j < MAX_EDGE; j -= 1) {
      const ch = t.charAt(j - 1);
      const joins =
        WORD_RE.test(ch) || numChar(t, j - 1) || (HYPHEN_RE.test(ch) && WORD_RE.test(t.charAt(j - 2))) || (digit && SIGN_RE.test(ch));
      if (!joins) break;
    }
  }
  let wordBefore = t.slice(j, s);
  if (pdf && wordBefore === '' && LETTER_RE.test(t.charAt(s))) {
    // PDF 줄 끝에서 갈라진 낱말: '부' / '적합', 'non-' / 'compliant'
    const last = /(\S+)[^\S\n]*\n\s*$/.exec(t.slice(Math.max(0, s - MAX_EDGE), s))?.[1] ?? '';
    if (/^[부불비미무]$/.test(last) || /\p{L}[-‐‑]$/u.test(last)) wordBefore = last;
  }

  let k = e;
  if (WORD_RE.test(t.charAt(e - 1))) {
    for (; k < t.length && k - e < MAX_EDGE; k += 1) {
      const ch = t.charAt(k);
      if (!WORD_RE.test(ch) && !(HYPHEN_RE.test(ch) && WORD_RE.test(t.charAt(k + 1)))) break;
    }
  }
  return { numBefore, numAfter, wordBefore, wordAfter: t.slice(e, k) };
}

/** 뜻을 바꾸지 않고 낱말 뒤에 붙는 조사. '만', '까지', '부터' 는 범위를 바꾼다 */
const PARTICLE_RE = /^(?:은|는|이|가|을|를|의|에|에서|에게|로|으로|와|과|도|이다|임)?$/;

/**
 * 양 끝에 붙은 글자가 같은가. last 는 인용의 마지막 글자. '적합' 이 '부적합' 안에, 'acceptable' 이 'unacceptable' 안에 든
 * 것은 인용한 그 낱말이 아니다. 뒤쪽은 조사가 바뀌는 일이 흔해('검체는' → '검체를') 허용한다. 숫자 뒤의 글자는 숫자의
 * 일부다('5' → '5만', '5이상').
 */
function sameEdges(own: Edges, cand: Edges, last: string): boolean {
  if (own.numBefore !== cand.numBefore || own.numAfter !== cand.numAfter || own.wordBefore !== cand.wordBefore) return false;
  if (own.wordAfter === cand.wordAfter) return true;
  return /[가-힣]/.test(last) && PARTICLE_RE.test(own.wordAfter) && PARTICLE_RE.test(cand.wordAfter);
}

/** 옛 판본 그림자 (같은 판본의 앵커들이 함께 쓴다) */
const oldShadows = new WeakMap<VersionText, ShadowText>();

function shadowOfVersion(v: VersionText): ShadowText {
  let sh = oldShadows.get(v);
  if (!sh) {
    sh = buildShadow(v.full, v.sheet);
    oldShadows.set(v, sh);
  }
  return sh;
}

/** [s, e) 에서 앞뒤 공백을 뗀 자리 */
function trimRange(t: string, s: number, e: number): [number, number] {
  let a = Math.max(0, s);
  let b = Math.min(t.length, e);
  while (a < b && IGNORABLE_RE.test(t.charAt(a))) a += 1;
  while (b > a && IGNORABLE_RE.test(t.charAt(b - 1))) b -= 1;
  return [a, b];
}

/** 판본마다 한 번만 만드는 자리 색인(그 판본의 앵커들이 함께 쓴다) */
const placesByText = new WeakMap<ShadowText, DocPlaces>();

function placesOf(text: ShadowText, cells: CellIndex | null | undefined, pages: number[] | undefined): DocPlaces {
  let p = placesByText.get(text);
  if (!p) {
    p = new DocPlaces(text.raw, cells ?? null, pages);
    placesByText.set(text, p);
  }
  return p;
}

/** 판본 하나에서 글자와 칸 구조가 맞는 자리(그림자에서 시작하는 글자) 전부. 상한에 닿으면 null(남은 수를 믿을 수 없다) */
function placesFor(needle: string, rel: QuoteCells | 'none', text: ShadowText, cells: CellIndex | null | undefined): number[] | null {
  const hits = findAllOccurrences(text.shadow, needle);
  if (hits.length >= MAX_OCCURRENCES) return null;
  return rel === 'none' ? hits : hits.filter((si) => fitsCells(rel, si, ...rangeAt(text, si, needle.length), text, cells));
}

/** 그림자 자리 → 원문 자리 [시작, 끝): 인용 첫 글자부터 끝 글자까지(앞뒤 공백은 범위에 넣지 않는다) */
function rangeAt(text: ShadowText, si: number, len: number): [number, number] {
  return [text.map[si]!, text.map[si + len - 1]! + 1];
}

/** newFullText 는 신판 전문 또는 그 그림자(planReanchor 가 한 번만 만들어 넘긴다) */
export function planOne(
  anchor: OldAnchorInput,
  newFullText: string | ShadowText,
  opts: ReanchorOptions = {},
): ReanchorDecision {
  if (anchor.geometryPrimary) {
    // geometry는 판본 간 자동 이관 금지 (§3.2 표/박스 앵커)
    return { kind: 'needs_review', reason: 'geometry_primary', occurrences: 0 };
  }
  // 새 판본이나 옛 판본 글자가 잘렸으면 하나뿐인지 알 수 없다
  if (opts.incomplete || anchor.old?.version.incomplete) return { kind: 'needs_review', reason: 'incomplete', occurrences: 0 };
  const text = typeof newFullText === 'string' ? buildShadow(newFullText, opts.sheet === true) : newFullText;
  const quote = anchor.quoteExact.normalize('NFC');
  const needle = quoteShadow(quote, text.sheet);
  const rel = anchor.cells ?? 'none';
  if (rel === 'unknown') {
    const hits = findAllOccurrences(text.shadow, needle);
    return { kind: 'needs_review', reason: hits.length > 0 ? 'ambiguous' : 'not_found', occurrences: hits.length };
  }
  if (needle.length === 0) return { kind: 'needs_review', reason: 'not_found', occurrences: 0 };

  // 0. 옛 자리의 글자가 인용과 다르면 어디를 가리키던 근거인지 알 수 없다(R2-10)
  const old = anchor.old;
  const [os, oe] = old ? trimRange(old.version.full, old.start, old.end) : [0, 0];
  if (old && bare(old.version.full.slice(os, oe).normalize('NFC')) !== bare(quote)) {
    return { kind: 'needs_review', reason: 'old_unverified', occurrences: 0 };
  }
  if (old?.version.sheet && touchesNoResult(old.version.full, os, oe)) {
    return { kind: 'needs_review', reason: 'no_result', occurrences: 0 };
  }

  // 1. 새 판본에서 글자와 칸 구조가 맞는 자리를 센다. 정확히 한 곳이 아니면 사람이 정한다
  const found = placesFor(needle, rel, text, opts.cells);
  if (found === null) return { kind: 'needs_review', reason: 'ambiguous', occurrences: MAX_OCCURRENCES };
  if (found.length === 0) return { kind: 'needs_review', reason: 'not_found', occurrences: 0 };
  if (found.length > 1) return { kind: 'needs_review', reason: 'ambiguous', occurrences: found.length };
  const si = found[0]!;
  const [startOffset, endOffset] = rangeAt(text, si, needle.length);
  if (text.sheet && touchesNoResult(text.raw, startOffset, endOffset)) {
    return { kind: 'needs_review', reason: 'no_result', occurrences: 1 };
  }

  // 2. 그 한 곳이 옛 자리와 같은 것인가(옛 자리를 모르면 숫자 사이 공백과 이어지는 숫자 없음만 본다)
  const notSame: ReanchorDecision = { kind: 'needs_review', reason: 'not_same', occurrences: 1 };
  const qShadow = buildShadow(quote, text.sheet);
  const gaps = digitGaps(qShadow, 0, needle.length);
  if (!sameList(digitGaps(text, si, needle.length), gaps)) return notSame;
  // 칸 구조가 없던 판본(PDF)의 인용: 새 자리가 칸에 걸치면 옛 자리의 행, 열 머리글을 몰라 같은 칸인지 확인할 수 없다
  if (rel === 'none' && opts.cells && touchesCell(opts.cells, startOffset, endOffset)) return notSame;
  const edges = edgesAt(text.raw, startOffset, endOffset, !opts.cells);
  if (!old) {
    return edges.numBefore === '' && edges.numAfter === '' ? { kind: 'auto', startOffset, endOffset } : notSame;
  }
  const last = needle.charAt(needle.length - 1);
  const oldText = shadowOfVersion(old.version);
  const oldPlaces = placesOf(oldText, old.version.cells, old.version.pages);
  const newPlaces = placesOf(text, opts.cells, opts.pages);
  const own = edgesAt(oldText.raw, os, oe, !old.version.cells);
  if (!sameEdges(own, edges, last)) return notSame;
  if (!samePlace(oldPlaces, os, oe, newPlaces, startOffset, endOffset)) return notSame;

  // 3. 옛 판본에서도 같은 것이 하나뿐이어야 사용자가 고른 그것이다. 옛 자리와 가려지지 않는 것, 그리고 가려지더라도 새 자리로
  //    옮겨 왔을 수 있는 것(고른 행이 빠지고 같은 글자의 다른 행만 남았다)을 함께 센다
  const oldNeedle = quoteShadow(quote, oldText.sheet);
  const oldGaps = digitGaps(buildShadow(quote, oldText.sheet), 0, oldNeedle.length);
  const olds = placesFor(oldNeedle, rel, oldText, old.version.cells);
  // 옛 판본에 같은 글자가 여럿이었으면 남은 하나가 고른 그것이라는 근거가 글자에 있어야 한다
  if (olds && olds.length > 1 && !placeShown(oldPlaces, os, oe, newPlaces, startOffset, endOffset)) {
    return { kind: 'needs_review', reason: 'old_ambiguous', occurrences: olds.length };
  }
  const twins = olds?.filter((k) => {
    const [s, e] = rangeAt(oldText, k, oldNeedle.length);
    return (
      sameList(digitGaps(oldText, k, oldNeedle.length), oldGaps) &&
      sameEdges(own, edgesAt(oldText.raw, s, e, !old.version.cells), last) &&
      (samePlace(oldPlaces, os, oe, oldPlaces, s, e) || samePlace(oldPlaces, s, e, newPlaces, startOffset, endOffset))
    );
  });
  if (!twins || twins.length > 1) {
    return { kind: 'needs_review', reason: 'old_ambiguous', occurrences: twins?.length ?? MAX_OCCURRENCES };
  }
  if (twins.length === 0) return { kind: 'needs_review', reason: 'old_unverified', occurrences: 0 };
  return { kind: 'auto', startOffset, endOffset };
}

export function planReanchor(
  anchors: OldAnchorInput[],
  newFullText: string,
  opts: ReanchorOptions = {},
): ReanchorPlanItem[] {
  const text = buildShadow(newFullText, opts.sheet === true); // 전문 그림자는 판본마다 한 번만 만든다
  return anchors.map((anchor) => ({ anchor, decision: planOne(anchor, text, opts) }));
}
