/**
 * 판본 사이에서 같은 자리인가: 재연결(reanchor.ts)이 새 판본에 하나뿐인 일치를 거부할지 정하는 데만 쓴다. 여럿 가운데
 * 하나를 고르는 데는 쓰지 않는다(가드레일 5).
 *
 * 글자가 같아도 다른 것일 수 있다. '12' 는 QC 행의 값일 때와 EQA 행의 값일 때가 다르고, '123 mg' 은 A 약의 줄에 있을 때와
 * B 약의 줄에 있을 때가 다르다. 그래서 인용의 길이로 나누어 본다.
 * - 짧은 인용(낱말 셋 미만, isShortQuote: 값, 값과 단위, 판정): 글자만으로는 무엇인지 알 수 없다. 자리가 같은 것이 확인될
 *   때만 같다고 본다. 표 밖이면 같은 줄의 나머지 글자가, 칸 안이면 같은 행, 같은 열, 같은 표이고 칸의 나머지 글자가 같아야 한다.
 * - 문장: 글자가 곧 그것이다. 다만 같은 문장의 나머지, 이름표(콜론 앞, 위의 제목), 표의 행과 열과 표가 같아야 한다.
 * 인용이 여러 칸에 걸치면 칸마다 견준다. 이름은 끝에 붙은 괄호까지 이름이다: '(개정)' 같은 편집 표기만 뺀다.
 *
 * 앞에 줄, 행, 표가 하나 끼거나 빠지는 개정이 흔하므로 순번으로 견주지 않고 이름(줄의 나머지, 행 이름, 머리글, 표 제목)으로
 * 견준다. 이름이 없거나 되풀이되는 것끼리는 앞에 놓인 것들을 거슬러 가며 견주어(sameSpot), 두 판본에 한 번씩만 나오는
 * 것(기준)을 만날 때까지 모두 같아야 같은 자리로 본다.
 */
import { bare, cellAt, lineNoLength, PART_BREAK, TABLE_MARK, type CellIndex, type CellLayout } from './cells.js';
import { FORMULA_NO_RESULT } from '../office/no-result.js';

const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;

/** 짧은 인용의 낱말 수 상한: 근거를 만들 때 '짧은 선택'을 묻는 기준(anchors/service.ts SHORT_QUOTE_WORDS)과 같다 */
const SHORT_WORDS = 3;
/** 숫자 바로 뒤의 단위: mg, C, SD, mmol/L */
const UNIT = /^[°µμ]?\p{Script=Latin}{1,5}(?:\/[\p{L}\p{N}.]{1,6})?[.,;:)]*$/u;

/** 글자가 든 낱말의 수. 숫자와 기호, 숫자 뒤의 단위는 세지 않는다 */
function countWords(text: string): number {
  let words = 0;
  let afterNumber = false;
  for (const w of text.trim().split(/\s+/)) {
    if (LETTER.test(w) && !(afterNumber && UNIT.test(w))) words += 1;
    afterNumber = /\d[)%]?$/.test(w);
  }
  return words;
}

/** 글자만으로는 무엇인지 알 수 없는 짧은 인용인가 */
export function isShortQuote(quote: string): boolean {
  return countWords(quote) < SHORT_WORDS;
}

/** 이름과 값을 함께 고른 인용인가('보관 온도 2-8 C'): 글자로 시작하는 낱말 둘 뒤에 숫자가 온다. '월 1회' 는 값이다 */
const namesItself = (quote: string): boolean => /^\s*\p{L}\S*\s+\p{L}\S*\s[^\d]*\d/u.test(quote);

/** 차례로 놓인 것(줄, 표의 행, 문단과 표)의 목록 */
class Seq {
  private counts: Map<string, number> | null = null;
  constructor(readonly keys: string[]) {}
  /** 그 글자가 목록에 몇 번 나오는가 */
  count(key: string): number {
    if (!this.counts) {
      this.counts = new Map();
      for (const k of this.keys) this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    }
    return this.counts.get(key) ?? 0;
  }
}

/** 두 판본에서 자리를 가리키는 기준이 되는 것: 글자가 있고 두 목록에 한 번씩만 나온다 */
const isMark = (a: Seq, b: Seq, k: string): boolean => LETTER.test(k) && a.count(k) === 1 && b.count(k) === 1;

/** s 의 i 번째 앞에서 가장 가까운 기준. 없으면 null */
function markBefore(s: Seq, i: number, other: Seq): string | null {
  for (let k = i - 1; k >= 0 && s.keys[k] !== PART_BREAK; k -= 1) if (isMark(s, other, s.keys[k]!)) return s.keys[k]!;
  return null;
}

/** a 의 i 번째와 b 의 j 번째 앞의 가장 가까운 기준이 같은가. 다르면 두 판본에 다 있는 것의 위에서 아래로(다른 절로) 옮겨 갔다 */
const sameMark = (a: Seq, i: number, b: Seq, j: number): boolean => markBefore(a, i, b) === markBefore(b, j, a);

/**
 * a 의 i 번째와 b 의 j 번째가 같은 자리인가. 둘 앞에 놓인 것들을 하나씩 함께 거슬러 가며 견준다. 기준을 만나거나 둘 다 맨
 * 앞에 닿을 때까지 모두 같아야 한다. 기준 하나만 믿으면 '(단위: 건)' 같은 줄이 다른 달의 표 앞으로 옮겨 간 개정에
 * 속으므로, 그 앞의 다음 기준도 같아야 한다.
 * alike: 글자가 달라도 고쳐 쓴 같은 것으로 볼 것인가. 서로 상대 목록에는 없는 글자일 때만 묻는다.
 * skipNew: 한쪽 판본에만 있는 것(끼었거나 빠진 줄)은 건너뛴다. 이름을 스스로 담은 인용에만 쓴다.
 */
function sameSpot(a: Seq, i: number, b: Seq, j: number, alike?: (u: string, v: string) => boolean, skipNew = false): boolean {
  let x = i - 1;
  let y = j - 1;
  for (; ; x -= 1, y -= 1) {
    while (skipNew && x >= 0 && b.count(a.keys[x]!) === 0) x -= 1;
    while (skipNew && y >= 0 && a.count(b.keys[y]!) === 0) y -= 1;
    if (x < 0 || y < 0) return x < 0 && y < 0;
    const u = a.keys[x]!;
    const v = b.keys[y]!;
    if (u === v) {
      if (isMark(a, b, u)) return sameMark(a, x, b, y);
      continue;
    }
    if (!alike || a.count(v) > 0 || b.count(u) > 0 || !alike(u, v)) return false;
  }
}

/** 이름 끝에 붙어도 뜻이 같은 편집 표기. 그 밖의 괄호('(금지)', '(소아 제외)', '(℃)')는 이름의 일부다 */
const EDIT_NOTE = /[([（【](?:개정|수정|정정)(?:판|본)?[)\]）】]$/;
const plain = (t: string): string => t.replace(EDIT_NOTE, '');
const YEAR = /(?<!\d)(?:19|20)\d\d(?!\d)/g;
/** 계산 결과가 없는 수식 칸의 표시 글자(공백 제외): 무엇이라고 적힌 칸인지 알 수 없으므로 어느 이름과도 같지 않다 */
const UNKNOWN = bare(FORMULA_NO_RESULT);
let unknowns = 0;

/**
 * 제목, 시트 이름을 고쳐 쓴 것인가: 끝에 편집 표기만 붙었다('1월 결과' → '1월 결과(수정)'). 글자를 담는 것만으로는 뜻이 뒤집힌
 * 이름('적합' → '부적합', '완료' → '완료 예정')을 가릴 수 없어 사람이 본다. 연도만 바뀐 것('2026년' → '2027년')은 문장
 * 인용에서만 같게 본다: 짧은 값은 다른 해의 같은 값일 수 있다.
 */
function alikeTitle(short: boolean): (u: string, v: string) => boolean {
  return (u, v) => {
    if (u.startsWith(TABLE_MARK) && v.startsWith(TABLE_MARK)) return u.split('\t')[0] === v.split('\t')[0]; // 첫 행의 값만 바뀐 앞쪽 표
    if (u.startsWith(TABLE_MARK) || v.startsWith(TABLE_MARK) || u.includes(UNKNOWN)) return false;
    return plain(u) === plain(v) || (!short && plain(u).replace(YEAR, '0') === plain(v).replace(YEAR, '0'));
  };
}

/** 두 글자가 한 낱말이나 한 숫자로 이어지는가 */
const joined = (x: string, y: string): boolean => (LETTER.test(x) && LETTER.test(y)) || (DIGIT.test(x) && DIGIT.test(y));
/** 문장이 끝나고 다음 문장이 이어지는 자리 */
const SENTENCE_END = /(?<=[.!?。]["')\]]*)\s+/;
/** 글자 끝, 글자 앞의 한 낱말이나 한 숫자 */
const LAST_RUN = /(?:\p{L}+|\p{Nd}+)$/u;
const FIRST_RUN = /^(?:\p{L}+|\p{Nd}+)/u;
const CLOSED = /[.!?。]["')\]]*$/;

// ─────────────── 줄 ───────────────

/** 마침표 없이 끝맺은 줄 */
const ENDED = /(?:(?<![마보])다|[있없않]음|[가-힣]{2}[함됨])$/;
/** 새 항목을 여는 글머리표(번호는 lineNoLength) */
const BULLET = /^(?:[•*○●◦▪■□◆◇▶※☞]|[-–](?!\d))\s*/;
/** 번호뿐인 제목('제2장', 'Chapter 2'): 아래 글이 무엇에 관한 것인지 말하지 않는다 */
const CHAPTER = /^(?:제|chapter|section|part|page)?\s*\d+\s*(?:장|절|조|항|부|편|쪽)?\.?$/i;
/** 대문자로 시작하는 영어 문장 */
const NEW_SENTENCE = /^\p{Lu}\p{Ll}/u;
/** 앞줄의 문장이 이어지는 첫머리와, 뒷줄로 이어지는 끝 */
const RUNS_ON =
  /^(?:[(\p{Ll}]|(?:을|를|은|는|가|의|에|로|와|과|도|만|고|며|면|및|또는)\s|하(?:는|지|고|며|여|면|도록|거나|였|기)|해(?:야|서)|되(?:는|지|고|며|면|도록|어|었)|할\s|한다|함|됨|될|된|않|없|아니|못\s|안\s|단[,\s]|다만|이상|이하|미만|초과|[%‰℃℉°])/u;
const LEADS_ON = /(?:[,(~]|[가-힣](?:을|를|은|는|에서|에게)|하[고며]|및|또는|\s(?:the|an?|of|to|and|or|not|must|be|is|are|for|with|in|on|at|by))$/;
/** 뜻이 있는 글자: 숫자 옆의 비율 기호와 부등호도 든다 */
const MEANS = /[\p{L}\p{N}%‰℃℉°<>≤≥≦≧±~=≠]/u;
/** 문장 조각을 견줄 글자: 끝의 문장 부호와 공백은 뺀다 */
const words = (t: string): string => (MEANS.test(t) ? bare(t).replace(/[.!?。,;]+["')\]]*$/, '') : '');
/** 제목이 아니라 값을 적은 줄: 날짜가 있거나 따로 선 숫자가 둘 이상이다(PDF 는 표의 행도 줄로 읽힌다) */
const VALUE_LINE = /(?:19|20)\d\d\s*[-./년]\s*\d|(?:^|\s)[<>≤≥±-]?\d[\d.,~%-]*\s(?:.*\s)?[<>≤≥±-]?\d[\d.,~%-]*(?:\s|$)/;
/** 끝맺은 문장이어도 아래 목록의 제목인 줄('다음은 금지한다.') */
const LEAD_IN = /(?:^|\s)(?:다음|아래)(?:은|는|의|과|와|을|를|\s(?:사항|각|경우|항목|내용))/;
/** 표와 그림의 번호: 그 아래의 표를 말하지 표 뒤의 글을 말하지 않는다 */
const CAPTION = /^[<[(〈【]?(?:표|그림|table|fig)/i;
/** 문장 끝에 덧붙은 괄호 */
const TAIL_NOTE = /\s*[(（][^()（）]*[)）]$/;
/** 제목으로 볼 줄의 폭 상한 */
const HEAD_WIDTH = 60;
/** 이만큼 이어 보아도 문장이 끝나지 않으면 그만 본다 */
const REACH = 400;
/** 화면에서 차지하는 폭: 한글은 두 칸 */
const width = (t: string): number => t.length + (t.match(/[ᄀ-ᇿ⺀-꓏가-힣＀-｠]/g)?.length ?? 0);

/** 인용 앞이나 뒤로 같은 문장을 이루는 글자. line: 같은 줄의 것, all: 줄을 넘어 문장 끝까지, closed: 마침표에서 끝났다 */
interface Clause {
  line: string;
  all: string;
  closed: boolean;
}

/** PDF 쪽마다 되풀이되는 머리글, 바닥글 줄의 시작 자리: 쪽이 밀리면 문장 사이에 끼므로 줄로 치지 않는다 */
function runningLines(full: string, pages: number[]): Set<number> {
  const seen = new Map<string, number[]>();
  pages.forEach((lo, n) => {
    const hi = pages[n + 1] ?? full.length;
    const at: number[] = [];
    for (let s = lo; s < hi; s = full.indexOf('\n', s) + 1 || hi) if (bare(full.slice(s, full.indexOf('\n', s) + 1 || hi)) !== '') at.push(s);
    for (const s of new Set([...at.slice(0, 2), ...at.slice(-2)])) {
      const t = bare(full.slice(s, full.indexOf('\n', s) + 1 || hi));
      // 쪽 번호는 짧은 줄에서만 뺀다: 본문의 번호가 쪽 번호와 같을 수 있다
      const key = t.length > 20 ? t : t.replace(/\d+/g, (d) => (Number(d) === n + 1 ? '#' : d));
      seen.set(key, [...(seen.get(key) ?? []), s]);
    }
  });
  return new Set([...seen.values()].filter((at) => at.length > 1 && at.length * 2 >= pages.length).flat());
}

/** 줄 글자(공백 제외)에서 해마다 바뀌는 숫자(연도, 개정 번호, 쪽 번호)를 가린 것 */
const noDigits = (t: string): string => bare(t).replace(/\d+/g, '#');

/** 전문의 한 구간 [lo, hi) 의 줄들. 앞의 번호(4.3, 가.)는 항목이 늘면 바뀌므로 줄 글자로 치지 않는다 */
class Lines {
  readonly keys: Seq;
  /** 줄로 치지 않은 PDF 쪽 머리글과 바닥글의 글자 */
  readonly running = new Set<string>();
  private readonly lo: number[] = [];
  private readonly hi: number[] = [];
  /** 앞의 번호를 뺀 줄 시작 */
  private readonly from: number[] = [];

  /** skip: 줄로 치지 않을 자리(표의 행). parts: 시트나 슬라이드의 시작. kind: 칸 하나의 줄들이거나 폭에 맞춰 줄이 바뀌는 PDF */
  constructor(
    private readonly full: string,
    lo: number,
    hi: number,
    skip?: (pos: number) => boolean,
    parts: number[] = [],
    private readonly kind: 'cell' | 'pdf' | '' = '',
  ) {
    const keys: string[] = [];
    let part = 0;
    for (let s = lo; s < hi; ) {
      const nl = full.indexOf('\n', s);
      const e = nl < 0 || nl > hi ? hi : nl;
      const line = full.slice(s, e);
      if (part < parts.length && parts[part]! <= s) {
        while (part < parts.length && parts[part]! <= s) part += 1;
        this.add(s, s, s);
        keys.push(PART_BREAK);
      }
      const start = s + line.length - line.trimStart().length;
      if (bare(line) !== '' && !skip?.(start)) {
        const from = s + lineNoLength(line);
        this.add(start, s + line.trimEnd().length, from);
        keys.push(bare(full.slice(from, e)));
      } else if (this.kind === 'pdf' && bare(line) !== '') this.running.add(bare(full.slice(s + lineNoLength(line), e)));
      s = e + 1;
    }
    this.keys = new Seq(keys);
  }

  private add(lo: number, hi: number, from: number): void {
    this.lo.push(lo);
    this.hi.push(hi);
    this.from.push(from);
  }

  /** 그 자리가 든 줄 번호. 없으면 -1 */
  at(pos: number): number {
    let a = 0;
    let b = this.lo.length - 1;
    while (a <= b) {
      const m = (a + b) >> 1;
      if (this.lo[m]! > pos) b = m - 1;
      else if (this.hi[m]! <= pos) a = m + 1;
      else return m;
    }
    return -1;
  }

  /** [s, e) 가 든 줄에서 그 앞 글자와 그 뒤 글자(여러 줄이면 첫 줄과 끝 줄) */
  rest(s: number, e: number): [string, string] {
    const i = this.at(s);
    const k = this.at(e - 1);
    return [i < 0 ? '' : this.full.slice(Math.min(this.from[i]!, s), s).trim(), k < 0 ? '' : this.full.slice(e, this.hi[k]!).trim()];
  }

  /** rest 가운데 어느 줄인지 말해 주는 글자: 인용이 낱말 일부면('이상 없음' 의 '상 없') 그 낱말의 나머지는 뺀다 */
  context(s: number, e: number): [string, string] {
    const [u, v] = this.rest(s, e);
    const t = this.full;
    return [
      joined(t.charAt(s - 1), t.charAt(s)) ? u.replace(LAST_RUN, '').trimEnd() : u,
      joined(t.charAt(e - 1), t.charAt(e)) ? v.replace(FIRST_RUN, '').trimStart() : v,
    ];
  }

  /** 번호를 뺀 k 번째 줄 */
  text(k: number): string {
    return this.full.slice(this.from[k]!, this.hi[k]!);
  }

  /** 번호나 글머리표로 새 항목을 여는 줄인가 */
  item(k: number): boolean {
    return this.from[k]! > this.lo[k]! || BULLET.test(this.text(k));
  }

  /** k 번째 줄과 다음 줄이 붙어 있는가: 빈 줄이나 표가 사이에 없다. PDF 의 쪽 머리글과 바닥글은 사이에 있어도 된다 */
  private joined(k: number): boolean {
    if (k < 0 || k + 1 >= this.lo.length || this.lo[k] === this.hi[k] || this.lo[k + 1] === this.hi[k + 1]) return false;
    return this.kind === 'pdf' || this.full.slice(this.hi[k], this.lo[k + 1]).trim() === '';
  }

  /** k 번째 줄의 문장이 다음 줄로 이어지는 것이 글자로 드러나는가 */
  private clear(k: number): boolean {
    if (!this.joined(k)) return false;
    if (CLOSED.test(this.text(k)) || this.item(k + 1)) return false;
    return this.kind === 'cell' || RUNS_ON.test(this.text(k + 1)) || LEADS_ON.test(this.text(k));
  }

  /**
   * k 번째 줄의 문장이 다음 줄로 이어지는가. edge: 인용이 그 줄의 끝까지이거나 다음 줄의 처음부터라 이어지는지 알 수 없으면
   * 이어진다고 본다. 아니면 폭이 꽉 찬 PDF 줄만 그렇게 본다(표의 행, 목록의 줄은 다음 줄과 다른 것이다)
   */
  private runsOn(k: number, edge: boolean): boolean {
    if (this.clear(k)) return true;
    if (!this.joined(k)) return false;
    if (CLOSED.test(this.text(k)) || ENDED.test(this.text(k)) || this.item(k + 1) || NEW_SENTENCE.test(this.text(k + 1))) return false;
    return edge || (this.kind === 'pdf' && this.fills(k));
  }

  /** 다음 줄의 첫 낱말이 들어갈 데가 없어 줄이 바뀐 것인가(가까운 줄들의 폭과 견준다. 짧은 줄뿐이면 알 수 없다) */
  private fills(k: number): boolean {
    let max = 0;
    for (let n = Math.max(0, k - 20); n < Math.min(this.lo.length, k + 20); n += 1) max = Math.max(max, width(this.text(n)));
    return max >= 40 && width(this.text(k)) + width(/^\S*/.exec(this.text(k + 1))![0]) >= max * 0.8;
  }

  /** s 앞의 같은 문장. short: 짧은 인용은 이어지는 것이 드러날 때만 윗줄을 본다 */
  before(s: number, short = false): Clause {
    let k = this.at(s);
    const parts = (k < 0 ? '' : this.rest(s, s + 1)[0].replace(BULLET, '')).split(SENTENCE_END);
    const last = parts.pop()!;
    const line = CLOSED.test(last) ? '' : last;
    let closed = k < 0 || parts.length > 0 || line !== last;
    let all = line;
    for (let edge = !short && line === ''; !closed && all.length < REACH && (short ? this.clear(k - 1) : this.runsOn(k - 1, edge)); edge = false) {
      k -= 1;
      const up = this.text(k).split(SENTENCE_END);
      closed = up.length > 1;
      all = `${up.pop()!} ${all}`;
    }
    return { line: words(line), all: words(all), closed };
  }

  /** e 뒤의 같은 문장. 낱말 뒤의 조사는 뺀다(reanchor.ts 가 이미 견주었다). 숫자 뒤의 단위, '이상', '만' 은 숫자의 일부라 넣는다 */
  after(e: number, short = false): Clause {
    let k = this.at(e - 1);
    if (k < 0 || CLOSED.test(this.full.slice(0, e).slice(-8))) return { line: '', all: '', closed: true };
    const v = this.full.slice(e, Math.max(e, this.hi[k]!));
    const parts = v.slice(DIGIT.test(this.full.charAt(e - 1)) ? 0 : /^[\p{L}\p{N}]*/u.exec(v)![0].length).split(SENTENCE_END);
    const line = parts[0]!;
    let closed = parts.length > 1 || CLOSED.test(line);
    let all = line;
    for (let edge = !short && v.trim() === ''; !closed && all.length < REACH && (short ? this.clear(k) : this.runsOn(k, edge)); edge = false) {
      k += 1;
      const down = this.text(k).split(SENTENCE_END);
      closed = down.length > 1 || CLOSED.test(down[0]!);
      all += ` ${down[0]!}`;
    }
    return { line: words(line), all: words(all), closed };
  }

  /** 줄바꿈과 상관없이 s 바로 앞, e 바로 뒤의 n 글자(공백 제외) */
  near(pos: number, n: number, back: boolean): string {
    let k = this.at(back ? pos : pos - 1);
    if (k < 0) return '';
    let t = bare(back ? this.rest(pos, pos + 1)[0].replace(BULLET, '') : this.full.slice(pos, this.hi[k]!));
    if (!back && !DIGIT.test(this.full.charAt(pos - 1))) t = t.replace(/^[\p{L}\p{N}]*/u, (g) => g.slice(/^[\p{L}\p{N}]*/u.exec(this.full.slice(pos, pos + 80))![0].length));
    while (t.length < n && (back ? k > 0 : k + 1 < this.lo.length)) {
      k += back ? -1 : 1;
      t = back ? bare(this.text(k)) + t : t + bare(this.text(k));
    }
    return back ? t.slice(-n) : t.slice(0, n);
  }

  /** 새 항목을 여는 표시의 꼴('1)' 과 '2)' 는 같다). 표시가 없으면 '' */
  private mark(k: number): string {
    return this.label(k).replace(/\d+/g, '1').replace(/^\(?[A-Za-z]+(?=[.)])/, 'a').replace(/[가-하](?=[.)])/, '가').replace(/[①-⑳]/, '①');
  }

  /** 줄 앞의 번호나 글머리표 */
  private label(k: number): string {
    return bare(this.full.slice(this.lo[k]!, this.from[k]!)) || (BULLET.exec(this.text(k))?.[0].trim() ?? '');
  }

  /** k 번째 줄이 같은 목록에서 i 번째 줄보다 앞선 항목인가: 표시의 꼴이 같고 번호가 더 작다('2. 금지 사항' 아래의 '1. …' 은 새 목록이다) */
  private earlier(k: number, i: number): boolean {
    if (this.mark(k) === '' || this.mark(k) !== this.mark(i)) return false;
    const [u, v] = [this.label(k), this.label(i)];
    return !/[\p{L}\p{N}]/u.test(v) || u.localeCompare(v, 'ko', { numeric: true }) < 0;
  }

  /** s 가 문장의 첫머리인가: 줄 처음이거나, 글머리표나 끝난 문장이나 콜론 뒤다. 표의 행을 줄로 읽은 글에서는 앞에 다른 칸이 있다 */
  leads(s: number): boolean {
    const u = this.rest(s, s + 1)[0].replace(BULLET, '');
    return u === '' || CLOSED.test(u) || /[:：]$/.test(u);
  }

  /** 항목 표시도 끝맺음도 없는 줄인가: 제목, 명사로 끝난 항목, PDF 표의 행일 수 있다 */
  private loose(k: number): boolean {
    return this.mark(k) === '' && !CLOSED.test(this.text(k)) && !ENDED.test(this.text(k));
  }

  /**
   * i 번째 줄이 어느 제목 아래에 있는가: 위로 가며 문장(끝맺었거나 다음 줄로 이어지거나 길다), 번호뿐인 제목, 값을
   * 적은 줄, 표와 그림의 제목, 같은 목록의 앞 항목을 건너뛰고 처음 만나는 줄 번호. 없으면 -1. short: 짧은
   * 인용은 절의 제목 자체일 수 있으므로 바로 위에 붙은 것만 본다
   */
  headAbove(i: number, short = false): number {
    let last = i;
    const row = this.loose(i) && DIGIT.test(this.text(i));
    for (let k = i - 1; k >= 0 && this.keys.keys[k] !== PART_BREAK; k -= 1) {
      const t = this.text(k);
      if (this.earlier(k, last)) {
        last = k;
        continue;
      }
      const ended = CLOSED.test(t) || ENDED.test(t.replace(TAIL_NOTE, ''));
      const other = !LETTER.test(t) || (ended && !(this.item(i) && LEAD_IN.test(t))) || CHAPTER.test(t) || VALUE_LINE.test(t) || width(t) > HEAD_WIDTH;
      if (!other && !CAPTION.test(this.mark(k)) && !this.runsOn(k, false) && (short || !row || !DIGIT.test(t))) return k;
      if (short) break;
    }
    return -1;
  }

  /**
   * i 번째 줄 위의 제목들(가까운 것부터). 표시도 끝맺음도 없는 줄('이름을 대조') 위의 표시 없는 줄('손 씻기')은 제목인지 같은 목록의
   * 앞 항목인지 가려지지 않으므로 그 위까지 본다(짧은 인용은 sameSpot 이 앞줄들을 견준다)
   */
  headsAbove(i: number, short: boolean): number[] {
    const out: number[] = [];
    const open = !short && this.loose(i) && !DIGIT.test(this.text(i)) && !this.runsOn(i, false);
    for (let k = this.headAbove(i, short); k >= 0; k = open && this.mark(k) === '' ? this.headAbove(k) : -1) out.push(k);
    return out;
  }

  /** k 번째 줄부터 pos 앞까지의 글자 수(공백과 줄 앞 번호 제외) */
  since(k: number, pos: number): number {
    const i = this.at(pos);
    let n = bare(this.rest(pos, pos + 1)[0]).length;
    for (let x = Math.max(0, k); x < i; x += 1) n += bare(this.text(x)).length;
    return n;
  }

  /** i 번째 줄에서 위로, 문장(끝맺었거나 다음 줄로 이어진다)과 상대 판본에 없는 줄을 건너뛰고 만나는 첫 줄(어느 절인가). 없으면 '' */
  metAbove(i: number, other: Lines): string {
    const passes = (k: number): boolean => other.keys.count(this.keys.keys[k]!) === 0 || CLOSED.test(this.text(k)) || ENDED.test(this.text(k)) || this.runsOn(k, false);
    let k = i - 1;
    while (k >= 0 && this.keys.keys[k] !== PART_BREAK && passes(k)) k -= 1;
    return k >= 0 && this.keys.keys[k] !== PART_BREAK ? this.keys.keys[k]! : '';
  }

  /** i 번째 줄의 글자가 윗줄에서 이어진 것이 드러나는가 */
  continued(i: number): boolean {
    return this.clear(i - 1);
  }

  /** i 번째 줄이 label 로 시작하는가(label 의 끝에서 낱말도 끝나야 한다) */
  opens(i: number, label: string): boolean {
    const p = this.from[i]!;
    return label === '' || (this.full.startsWith(label, p) && !joined(label.charAt(label.length - 1), this.full.charAt(p + label.length)));
  }

  private closes(i: number, tail: string): boolean {
    const p = this.hi[i]! - tail.length;
    return tail === '' || (p >= this.from[i]! && this.full.startsWith(tail, p) && !joined(this.full.charAt(p - 1), tail.charAt(0)));
  }

  /** before 로 시작하고 span 줄 뒤에서 after 로 끝나는 자리의 수 */
  shaped([before, after]: [string, string], span: number): number {
    let n = 0;
    for (let i = 0; i + span < this.lo.length; i += 1) {
      if (this.lo[i] === this.hi[i] || (span === 0 && this.hi[i]! - this.from[i]! < before.length + after.length)) continue;
      if (this.opens(i, before) && this.closes(i + span, after)) n += 1;
    }
    return n;
  }

  /** 이름표 label 로 시작하는 줄들 */
  labelledLines(label: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.lo.length; i += 1) if (this.lo[i] !== this.hi[i] && this.opens(i, label)) out.push(i);
    return out;
  }

  /** 줄 전체가 제목인가: 번호가 붙었거나 슬라이드의 첫 줄 */
  heading(i: number): boolean {
    return this.from[i]! > this.lo[i]! || this.keys.keys[i - 1] === PART_BREAK;
  }
}

/**
 * 짧은 인용이 같은 줄에 있는가: 줄의 나머지 글자가 같아야 한다. 그렇게 생긴 줄이 판본마다 하나뿐이면(또는 번호가 붙은
 * 제목이면) 같은 절에 있는지만 보고, 아니면 앞줄까지 견준다
 */
function sameLine(a: Lines, as: number, ae: number, b: Lines, bs: number, be: number, quote: string): boolean {
  const i = a.at(as);
  const j = b.at(bs);
  if (i < 0 || j < 0) return false;
  const [r, q] = [a.rest(as, ae), b.rest(bs, be)];
  const [p, o] = [a.before(as, true), b.before(bs, true)];
  const [n, m] = [a.after(ae, true), b.after(be, true)];
  const lead = sameText(a, as, p, b, bs, o, true);
  if (!lead || !sameText(a, ae, n, b, be, m, false)) return false;
  if (bare(r[0]) !== bare(q[0]) || bare(r[1]) !== bare(q[1])) {
    // 줄바꿈만 옮겨진 본문: 마침표로 끝난 문장 전체가 같다. 끝을 알 수 없는 줄(표의 행)은 같은 줄끼리만 견준다
    const around = Math.max(p.all.length, o.all.length) + Math.max(n.all.length, m.all.length);
    return n.closed && m.closed && around >= 8 && n.all !== '' && LETTER.test(p.all + n.all) && sameMark(a.keys, i, b.keys, j);
  }
  const [u, v] = [a.context(as, ae), b.context(bs, be)];
  // 목록의 항목 하나를 통째로 고른 것은 목록의 제목까지 같아야 한다
  if (a.item(i) && r[0].replace(BULLET, '') + r[1] === '' && !sameHead(a, as, b, bs, true, false)) return false;
  const own = LETTER.test(u[0] + u[1])
    ? a.shaped(u, a.at(ae - 1) - i) === 1 && b.shaped(v, b.at(be - 1) - j) === 1
    : countWords(quote) > 0 && a.heading(i) && b.heading(j);
  return own ? sameMark(a.keys, i, b.keys, j) : sameSpot(a.keys, i, b.keys, j, undefined, namesItself(quote));
}

/** 문장의 나머지(x, y)가 같은가: 문장이 어디서 끝나는지 달리 읽혔어도 긴 쪽만큼 이어지는 글자가 같으면 줄바꿈만 바뀐 것이다 */
function sameText(a: Lines, i: number, x: Clause, b: Lines, j: number, y: Clause, back: boolean): boolean {
  const n = Math.max(x.all.length, y.all.length);
  return x.all === y.all || a.near(i, n, back) === b.near(j, n, back);
}

/**
 * 문장의 나머지와 이름표가 그대로인가: 인용은 그대로여도 앞뒤에 이어진 말이 바뀌면 뜻이 달라진다('… 재검 필요' → '… 재검 필요
 * 없음', '필수: …' → '금지: …'). [i, j] 는 인용의 첫 칸과 끝 칸, 칸 안에서는 그 칸 안만 본다
 */
function sameClause(a: DocPlaces, as: number, ae: number, [i, i2]: [number, number], b: DocPlaces, bs: number, be: number, [j, j2]: [number, number], asLines: boolean): boolean {
  const lines = (d: DocPlaces, cell: number): Lines => (cell < 0 ? d.lines() : d.cellLines(cell));
  const [A, B, C, D] = [lines(a, i), lines(b, j), lines(a, i2), lines(b, j2)];
  if (!sameText(C, ae, C.after(ae), D, be, D.after(be), false)) return false;
  const [x, y] = [A.before(as), B.before(bs)];
  const same = sameText(A, as, x, B, bs, y, true);
  if (!asLines) return same;
  return (same || (x.line === '' && y.line === '')) && sameLabel(a.lines(), as, b.lines(), bs, same);
}

/**
 * 문장이 같은 제목 아래에 있는가('금지 사항' → '허용 사항'). 제목이 달리 읽혔어도 제목부터 여기까지의 글자가 모두 같으면 줄바꿈만
 * 바뀐 것이다. 제목 같은 줄이 새로 끼면 다른 묶음이 됐을 수 있다. labelled: 같은 줄에 이름표가 있어 제목이 새로 생기거나 없어지기만 한
 * 것은 같다
 */
function sameHead(a: Lines, as: number, b: Lines, bs: number, short: boolean, labelled: boolean): boolean {
  const [p, q] = [a.headsAbove(a.at(as), short), b.headsAbove(b.at(bs), short)];
  const alike = (s: string, t: string): boolean => (s === t ? !s.includes(UNKNOWN) : alikeTitle(short)(s, t));
  if (labelled && (p.length === 0 || q.length === 0)) return true;
  // 맨 위에 문서 제목이 더 있는 것은 괜찮다
  if ((p.length === 0) === (q.length === 0) && p.slice(0, q.length).every((k, n) => alike(a.keys.keys[k]!, b.keys.keys[q[n]!]!))) return true;
  // 한 쪽뿐이던 문서가 늘어 맨 위의 제목이 쪽마다 되풀이되는 머리글이 됐다(또는 거꾸로)
  if (p.length === 0 ? a.running.has(b.keys.keys[q[0]!]!) : q.length === 0 && b.running.has(a.keys.keys[p[0]!]!)) return true;
  const n = Math.max(a.since(p[p.length - 1] ?? 0, as), b.since(q[q.length - 1] ?? 0, bs));
  return a.near(as, n, true) === b.near(bs, n, true);
}

/**
 * 문장의 이름표가 같은가: 같은 줄에서 앞에 붙은 것과 위의 제목. 같으면 다른 묶음의 같은 이름표로 옮겨 갔는지 본다.
 * same: 이어진 글자까지 같다
 */
function sameLabel(a: Lines, as: number, b: Lines, bs: number, same: boolean): boolean {
  const [i, j] = [a.at(as), b.at(bs)];
  if (i < 0 || j < 0) return false;
  // 윗줄이 문장의 앞부분인 것이 드러나면 그것이 바뀐 것이다
  if (!same && (a.continued(i) || b.continued(j))) return false;
  // 다른 절로 옮겨 갔는가: 두 판본에 다 있는 가장 가까운 윗줄이 다르다
  if (a.metAbove(i, b) !== b.metAbove(j, a)) return false;
  const [u, v] = [a.rest(as, as + 1)[0].replace(BULLET, ''), b.rest(bs, bs + 1)[0].replace(BULLET, '')];
  if (a.leads(as) && b.leads(bs) && !sameHead(a, as, b, bs, false, /[:：]$/.test(u))) return false;
  if (u !== '' || v !== '') return bare(u) !== bare(v) || !LETTER.test(u) || !leftBehind(a, i, b, j, u);
  const [p, q] = [a.headAbove(i), b.headAbove(j)];
  return p < 0 || q < 0 || !leftBehind(a, p, b, q, a.text(p));
}

/**
 * 같은 이름표가 묶음마다 되풀이될 때('장비 A / 온도: …', '장비 B / 온도: …') 다른 묶음의 것이 됐는가: 이름표 줄 앞의 기준이 다르고,
 * 옛 기준 바로 뒤에 그 이름표의 줄이 따로 남아 있다
 */
function leftBehind(a: Lines, i: number, b: Lines, j: number, label: string): boolean {
  const mark = markBefore(a.keys, i, b.keys);
  if (mark === markBefore(b.keys, j, a.keys)) return false;
  return b.labelledLines(label).some((k) => k !== j && markBefore(b.keys, k, a.keys) === mark);
}

// ─────────────── 표 ───────────────

/** 번호만 매기는 열의 머리글. 행이 하나 끼면 뒤의 번호가 모두 바뀌므로 행 이름으로 쓰지 않는다 */
const COUNTER_HEAD = /^(?:연번|순번|번호|일련번호|순서|항번|no\.?|#|№)$/i;

/** 문서 관리 번호의 이름: 그 옆의 숫자는 값이지 열 제목이 아니다('양식번호 | 2025') */
const FORM_NO = /^(?:(?:양식|서식|개정|제정|판|버전)(?:번호|차수|일자?|no\.?)?|시행일자?|rev(?:ision)?\.?(?:no\.?)?|ver(?:sion)?\.?)$/i;
/** 머리글 아랫단의 맨 앞에 적는 이름. 이런 행은 옆이 숫자이거나 아래가 글자여도 머리글이다 */
const TIER_NAME = /^(?:구분|기간|조건|단위|판정|연도|년도|반기|분기|월|주차?|일|요일|날짜|회차|차수|시기|시점|근무)$/;
/** 머리글로 쓰는 숫자: 연도, 날짜, 월이나 회차 */
const HEAD_NUMBER = /^(?:(?:19|20)\d\d|\d{1,2}(?:\/\d{1,2})?)$/;
/** 행이 무엇인지와 상관없는 열의 머리글: 인용의 오른쪽에 있으면 견주지 않는다 */
const REMARK_HEAD = /(?:비고|참고|메모|담당자?|책임자?|확인자?|작성자?|점검자?|승인자?|서명)$/;
/** 숫자뿐이어도 그 행이 무엇인지를 말하는 열의 머리글 */
const KEY_HEAD = /(?:나이|연령|호기|구분)$/;
/** 옆의 숫자가 열을 가리키는 이름('검사일 | 1/5', '장비번호 | 101') */
const KEY_NAME = /(?:번호|호기|날짜|일자?|년도?|연도|월|기간|분기|차수|회차|no\.?)$/i;

const sameTexts = <T>(a: T[], b: T[]): boolean => a.length === b.length && a.every((t, i) => t === b[i]);

/** 행 이름으로 보는 칸의 수 상한: 묶음, 항목, 세부 항목 */
const MAX_NAMES = 3;

/** 글자의 지문을 이어서 구한다. 넓은 표에서 행마다의 글자를 통째로 들고 견주지 않으려는 것이다 */
class Print {
  private a = 0x811c9dc5;
  private b = 0x9747b28c;
  add(t: string): number {
    for (let i = 0; i <= t.length; i += 1) {
      const c = i < t.length ? t.charCodeAt(i) : 9; // 칸 사이
      this.a = Math.imul(this.a ^ c, 0x01000193);
      this.b = Math.imul(this.b + c, 0x5bd1e995) ^ (this.b >>> 13);
    }
    return (this.a >>> 0) * 2 ** 21 + (this.b >>> 11);
  }
}

/** 표 하나의 격자. 칸은 CellIndex.ranges 번호로 부른다. 시트 한 장이 80만 칸일 수 있어 칸 글자는 필요한 것만 들고 있다 */
class Grid {
  /** 글자가 있는 행(오름차순) */
  readonly rows: number[];
  /** 행 → 그 행의 글자 칸(왼쪽부터). 위 행에서 세로로 병합되어 내려온 칸도 든다 */
  private readonly inRow = new Map<number, number[]>();
  /** 이름을 적는 맨 앞 열(번호만 매기는 열 제외). 칸이 둘 이상인 행이 없으면 -1 */
  readonly firstCol: number;
  private readonly counterCol: number;
  /** 머리 행(칸이 둘 이상인 첫 행)의 rows 색인. 없으면 rows.length */
  private readonly top: number;
  /** 글자가 있는 열(왼쪽부터) */
  private readonly cols: number[];
  /** 머리 행 아래의 한 칸뿐인 행(구분 행이거나 값이 빈 항목)들과 그 글자 */
  private readonly singleRows: number[];
  readonly singles: Seq;
  private readonly heads = new Map<number, number[]>();
  private paths: Set<string> | null = null;
  /** 행 이름을 앞에서부터 이어 붙인 글자(하나, 둘, 셋) → 그렇게 시작하는 행의 수 */
  private named: Map<string, number> | null = null;
  /** 행 색인 → 그 아래 행들의 열마다 무엇이 있는가: 값, 이름 같은 짧은 글자, 문장 */
  private readonly under = new Map<number, Map<number, { label: boolean; prose: boolean }>>();
  /** 행 → 왼쪽부터 그 칸까지 이어 붙인 글자의 지문(inRow 와 같은 차례) */
  private prints: Map<number, number[]> | null = null;
  private readonly leftSeqs = new Map<number, Seq>();

  constructor(
    private readonly doc: DocPlaces,
    private readonly at: CellLayout,
    cells: number[],
  ) {
    const cols = new Set<number>();
    for (const i of cells) {
      const list = this.inRow.get(at.row[i]!);
      if (list) list.push(i);
      else this.inRow.set(at.row[i]!, [i]);
      cols.add(at.col[i]!);
    }
    this.cols = [...cols].sort((a, b) => a - b);
    this.rows = [...this.inRow.keys()].sort((a, b) => a - b);
    for (const i of cells) {
      const high = at.spans.get(i)?.[0] ?? 1;
      if (high <= 1) continue;
      const end = at.row[i]! + high;
      for (let k = this.rowIndex(at.row[i]!) + 1; k < this.rows.length && this.rows[k]! < end; k += 1) this.inRow.get(this.rows[k]!)!.push(i);
    }
    for (const list of this.inRow.values()) list.sort((a, b) => at.col[a]! - at.col[b]!);
    const wide = this.rows.map((r) => this.inRow.get(r)!).filter((list) => list.length > 1);
    /** 칸이 둘 이상인 행들에서 글자가 있는 맨 앞 열(skip 열은 빼고) */
    const first = (skip: number): number => {
      let min = Infinity;
      for (const list of wide) min = Math.min(min, at.col[list[0]!] === skip ? at.col[list[1]!]! : at.col[list[0]!]!);
      return min === Infinity ? -1 : min;
    };
    const col = first(-1);
    const head = wide[0]?.[0];
    this.counterCol = head !== undefined && at.col[head] === col && COUNTER_HEAD.test(doc.text(head)) ? col : -1;
    this.firstCol = this.counterCol < 0 ? col : first(col);
    const top = this.rows.findIndex((r) => this.inRow.get(r)!.length > 1);
    this.top = top < 0 ? this.rows.length : top;
    this.singleRows = this.rows.slice(this.top + 1).filter((r) => this.inRow.get(r)!.length === 1);
    this.singles = new Seq(this.singleRows.map((r) => doc.text(this.inRow.get(r)![0]!)));
  }

  /** 행 번호 → rows 색인 */
  rowIndex(row: number): number {
    let a = 0;
    let b = this.rows.length - 1;
    while (a < b) {
      const m = (a + b) >> 1;
      if (this.rows[m]! < row) a = m + 1;
      else b = m;
    }
    return a;
  }

  /** 표의 행이 아니라 줄로 볼 칸인가: 그 행에 글자 칸이 이 칸 하나뿐이다. 머리 행 아래 맨 앞 열의 칸은 값이 빈 항목의 이름이다 */
  lineLike(i: number): boolean {
    return this.inRow.get(this.at.row[i]!)!.length === 1 && !(this.at.col[i] === this.firstCol && this.rowIndex(this.at.row[i]!) > this.top);
  }

  /** 글자 칸이 하나뿐인 행인가 */
  lone(row: number): boolean {
    return this.inRow.get(row)!.length === 1;
  }

  /** 칸이 둘 이상인 행이 있는가 */
  get isTable(): boolean {
    return this.firstCol >= 0;
  }

  /** 그 행의 col 열 칸 */
  private cell(row: number, col: number): number | undefined {
    return this.inRow.get(row)!.find((i) => this.at.col[i] === col);
  }

  /** 그 행의 다른 칸들의 글자 */
  otherTexts(row: number, self: number): string[] {
    return this.inRow.get(row)!.filter((i) => i !== self).map((i) => this.doc.text(i));
  }

  // ── 행 이름 ──

  /** 그 행에서 이름을 적은 칸(앞에서부터 셋까지): 첫 칸과, 그 뒤의 이름 칸. 번호만 매기는 열과 숫자, 문장은 이름이 아니다 */
  private nameCells(row: number): number[] {
    const out: number[] = [];
    for (const i of this.inRow.get(row)!) {
      if (this.at.col[i] === this.counterCol || (out.length > 0 && !this.doc.isName(i))) continue;
      if (out.push(i) === MAX_NAMES) break;
    }
    return out;
  }

  /** 행 이름(앞에서부터) 가운데 col 왼쪽에 적힌 것. 맨 앞 열이 빈 행에는 윗 행의 이름 above 가 이어진다 */
  private namesOf(row: number, col: number, above: string): string[] {
    const cells = this.nameCells(row);
    const own = cells.filter((i) => this.at.col[i]! < col).map((i) => this.doc.text(i));
    return col > this.firstCol && (cells.length === 0 || this.at.col[cells[0]!]! > this.firstCol) ? [above, ...own] : own;
  }

  names(row: number, col: number): string[] {
    let above = '';
    for (let k = this.rowIndex(row); k > this.top && above === ''; k -= 1) {
      const i = this.cell(this.rows[k]!, this.firstCol);
      if (i !== undefined) above = this.doc.text(i);
    }
    return this.namesOf(row, col, above);
  }

  /** 이름이 names 로 시작하는 행의 수 */
  rowsNamed(names: string[]): number {
    if (!this.named) {
      this.named = new Map();
      let above = '';
      for (let k = 0; k < this.rows.length; k += 1) {
        const i = this.cell(this.rows[k]!, this.firstCol);
        if (i !== undefined && k > this.top) above = this.doc.text(i);
        let key = '';
        for (const name of this.namesOf(this.rows[k]!, Infinity, above)) {
          key += `${name}\t`;
          this.named.set(key, (this.named.get(key) ?? 0) + 1);
        }
      }
    }
    return this.named.get(names.map((n) => `${n}\t`).join('')) ?? 0;
  }

  /** other 에서 col 열에 맞는 열: 머리글이 두 표에 하나씩만 있으면 그 머리글의 열, 아니면 차례가 같은 열 */
  private pair(col: number, other: Grid): number {
    const h = this.header(col, Infinity);
    const of = (g: Grid): number[] => g.cols.filter((c) => g.header(c, Infinity) === h);
    const to = h === null ? [] : of(other);
    return to.length === 1 && of(this).length === 1 ? to[0]! : col - this.firstCol + other.firstCol;
  }

  /**
   * row 행의 이름 칸(self 와 맨 앞 열은 빼고) 가운데 other 의 there 행에서는 다른 글자이거나 없는 것이 있는가. 시점('1시간'),
   * 되풀이되는 검체, col 오른쪽의 단위도 그 행이 무엇인지를 말한다. 오른쪽의 비고와 담당은 아니다
   */
  renamed(row: number, self: number, col: number, other: Grid, there: number): boolean {
    return this.inRow.get(row)!.some((i) => {
      const c = this.at.col[i]!;
      if (i === self || c === this.firstCol || c === this.counterCol) return false;
      const j = other.cell(there, this.pair(c, other));
      if (j !== undefined && this.doc.text(i) === other.doc.text(j)) return false;
      const head = this.innerHead(c, row, true, other)?.text ?? this.header(c, row) ?? '';
      return (this.doc.isName(i) || KEY_HEAD.test(head)) && !(c > col && REMARK_HEAD.test(head));
    });
  }

  /**
   * 열의 차례만 바뀐 표의 같은 행인가: 머리글이 열마다 있고 하나씩뿐이며, 행의 나머지 칸이 머리글마다 모두 같고, 그런 행이
   * 두 표에 하나씩이다. i, j 는 인용이 든 칸
   */
  reordered(row: number, i: number, other: Grid, there: number, j: number): boolean {
    const [hs, ht] = [this.headers(Infinity), other.headers(Infinity)];
    if (hs.length !== ht.length || sameTexts(hs, ht) || hs.includes(null) || new Set(hs).size !== hs.length || !hs.every((h) => ht.includes(h))) return false;
    const own = this.header(this.at.col[i]!, Infinity);
    if (own !== other.header(other.at.col[j]!, Infinity)) return false;
    const rest = (g: Grid, r: number, heads: (string | null)[]): string =>
      hs.filter((h) => h !== own).map((h) => { const c = g.cell(r, g.cols[heads.indexOf(h)]!); return c === undefined ? '' : g.doc.text(c); }).join('\t');
    const key = rest(this, row, hs);
    const once = (g: Grid, heads: (string | null)[]): boolean => g.rows.filter((r) => rest(g, r, heads) === key).length === 1;
    return LETTER.test(key) && !key.split('\t').includes('') && rest(other, there, ht) === key && once(this, hs) && once(other, ht);
  }

  /**
   * 이름이 되풀이되거나 없는 행을 견줄 것: 행마다 col 왼쪽 칸 전부의 글자(한 칸뿐인 행은 그 칸)를 차례로 늘어놓은 것. 글자는
   * 지문으로 바꾸되, 기준이 될 수 있도록(isMark) 글자가 든 행에는 앞에 'L' 을 붙인다
   */
  leftSeq(col: number): Seq {
    let s = this.leftSeqs.get(col);
    if (!s) {
      if (!this.prints) {
        this.prints = new Map();
        for (const [r, list] of this.inRow) {
          const p = new Print();
          this.prints.set(r, list.map((i) => p.add(this.doc.bareText(i))));
        }
      }
      s = new Seq(
        this.rows.map((r) => {
          const list = this.inRow.get(r)!;
          let n = 0;
          while (n < list.length && this.at.col[list[n]!]! < col) n += 1;
          if (list.length === 1) n = 1;
          return n === 0 ? '' : `${list.slice(0, n).some((i) => LETTER.test(this.doc.raw(i))) ? 'L' : ''}${this.prints!.get(r)![n - 1]!}`;
        }),
      );
      this.leftSeqs.set(col, s);
    }
    return s;
  }

  /** 그 행 바로 위의 한 칸뿐인 행(머리 행 아래)의 글자. other 를 주면 두 표에 한 번씩만 있는 것 가운데에서 찾는다 */
  section(row: number, other?: Grid): string | null {
    let k = this.singleRows.length;
    while (k > 0 && this.singleRows[k - 1]! >= row) k -= 1;
    return other ? markBefore(this.singles, k, other.singles) : (this.singles.keys[k - 1] ?? null);
  }

  // ── 열 머리글 ──

  private wide(i: number): number {
    return this.at.spans.get(i)?.[1] ?? 1;
  }

  /**
   * 머리글로 볼 칸인가. 숫자뿐인 칸은 연도나 날짜이거나, 같은 행에 다른 머리글이나 숫자가 있거나, 행 이름이 번호, 날짜일 때만
   * 머리글이다: 첫 행부터 값인 양식('개정번호 | 3', '온도 | 4')의 값은 머리글이 아니다
   */
  private isHead(i: number): boolean {
    const t = this.doc.text(i);
    if (LETTER.test(t)) return true;
    const list = this.inRow.get(this.at.row[i]!)!;
    const n = list.indexOf(i);
    const number = (c: number | undefined): boolean => c !== undefined && DIGIT.test(this.doc.text(c)) && !LETTER.test(this.doc.text(c));
    if (!number(i) || (n > 0 && FORM_NO.test(this.doc.text(list[n - 1]!)) && !number(list[n + 1]))) return false;
    return (
      /^(?:(?:19|20)\d\d(?:[-./]\d{1,2}){0,2}|\d{1,2}\/\d{1,2})$/.test(t) ||
      number(list[n - 1]) ||
      number(list[n + 1]) ||
      (n > 0 && (KEY_NAME.test(this.doc.text(list[0]!)) || list.some((c, k) => k > 0 && LETTER.test(this.doc.text(c)))))
    );
  }

  /** k 번째 행이 맨 앞 칸의 이름('판정', '월')이나 빈칸으로 머리글의 아랫단임을 말하는가: 나머지는 이름이거나 머리글로 쓰는 숫자다 */
  private tierRow(k: number): boolean {
    const own = this.ownCells(k);
    const blank = own.every((c) => this.at.col[c] !== this.firstCol);
    if (!blank && (own.length < 2 || !TIER_NAME.test(this.doc.text(own[0]!)))) return false;
    return own.every((c) => this.doc.isName(c) || HEAD_NUMBER.test(this.doc.text(c)));
  }

  /** k 번째 행에서 시작하는 칸(위에서 병합되어 내려온 것은 뺀다) */
  private ownCells(k: number): number[] {
    return this.inRow.get(this.rows[k]!)!.filter((c) => this.at.row[c] === this.rows[k]);
  }

  /**
   * k 번째 행의 칸 i 가 머리글의 아랫단인가('기간 | 2025 | 2026' 아래의 '판정 | 적합 | 부적합'): 행이 스스로 그렇다고 말하거나
   * (tierRow), 행이 모두 이름이고 그 열의 아래 칸이 모두 값이다. 아래가 문장인 열은 윗단이 숫자가 든 머리글일 때만 그렇게
   * 본다: 첫 행이 내용인 표와 가려지지 않는다
   */
  private isTier(k: number, i: number, over: number | undefined): boolean {
    if (k + 1 >= this.rows.length) return false;
    if (this.tierRow(k)) return true;
    const own = this.ownCells(k);
    if (k > this.top + 1 || !own.every((c) => this.doc.isName(c))) return false;
    let under = this.under.get(k);
    if (!under) {
      under = new Map();
      for (const r of this.rows.slice(k + 1)) {
        for (const c of this.inRow.get(r)!) {
          const u = under.get(this.at.col[c]!) ?? { label: false, prose: false };
          if (this.doc.isLabel(c)) u.label = true;
          else if (countWords(this.doc.raw(c)) > 0) u.prose = true;
          under.set(this.at.col[c]!, u);
        }
      }
      this.under.set(k, under);
    }
    const u = under.get(this.at.col[i]!);
    return own.length > 1 && u !== undefined && !u.label && (!u.prose || over === undefined || DIGIT.test(this.doc.text(over)));
  }

  /** 그 열을 덮는 머리글 칸들(위에서부터). 여러 열을 덮는 머리글이면 그 아래 행의 칸까지, 아랫단이 이어지면 그것도 */
  private headCells(col: number): number[] {
    let out = this.heads.get(col);
    if (!out) {
      out = [];
      let over: number | undefined;
      for (let k = this.top; k < this.rows.length; k += 1) {
        const list = this.inRow.get(this.rows[k]!)!;
        const i = list.find((c) => this.at.row[c] === this.rows[k] && this.at.col[c]! <= col && col < this.at.col[c]! + this.wide(c));
        const under = k > this.top && (over === undefined || this.wide(over) === 1);
        if (under && (i === undefined || !this.isTier(k, i, over))) break;
        if (i !== undefined && this.isHead(i)) out.push(i);
        if (k > this.top && i === undefined) break;
        over = i;
      }
      this.heads.set(col, out);
    }
    return out;
  }

  /** 그 열의 머리글(row 보다 위에 있는 것만). 없으면 null */
  header(col: number, row: number): string | null {
    const h = this.headCells(col).filter((i) => this.at.row[i]! < row);
    return h.length > 0 ? h.map((i) => this.doc.text(i)).join('\n') : null;
  }

  /**
   * 머리 행 아래에서 이 열의 머리글일 수 있는 행(모두 이름인 행)의 맨 앞 칸과 이 열의 글자. 값의 열이면 가장 가까운 그런 행:
   * 빈 행 없이 이어 붙인 다음 표의 머리 행이다(맨 앞 칸이 other 에 없으면 끼거나 빠진 행이다). 글자의 열에서는 내용인 행과
   * 가려지지 않으므로 머리글이 놓이는 자리(머리글이나 한 칸뿐인 행 바로 아래)에 있고, 그 글자가 이 열에 다시 나오지 않는 것만 본다
   */
  innerHead(col: number, row: number, value: boolean, other: Grid): { first: string; text: string } | null {
    const heads = this.headCells(col);
    const last = heads.length > 0 ? this.rowIndex(this.at.row[heads[heads.length - 1]!]!) : this.top;
    for (let k = this.rowIndex(row) - 1; k > last; k -= 1) {
      const opens = this.lone(this.rows[k - 1]!);
      if (!value && k !== last + 1 && !opens) continue;
      const own = this.ownCells(k);
      const i = this.cell(this.rows[k]!, col);
      if (own.length < 2 || i === undefined || !own.every((c) => this.doc.isName(c))) continue;
      const [first, text] = [this.doc.text(own[0]!), this.doc.text(i)];
      if (value && (opens || other.rowsNamed([first]) > 0)) return { first, text };
      if (value) continue;
      const again = this.rows.some((r) => { const c = this.cell(r, col); return c !== undefined && c !== i && this.doc.text(c) === text; });
      return again ? null : { first, text };
    }
    return null;
  }

  /** 머리 행 바로 아래 행이 상대 표에서는 더 아래에 있는가: 행이 옮겨 온 것이지 머리글의 아랫단이 아니다 */
  movedUp(other: Grid): boolean {
    const row = (g: Grid, k: number): string => (k < g.rows.length ? g.otherTexts(g.rows[k]!, -1).join('\t') : '');
    const key = row(this, this.top + 1);
    return key !== '' && other.rows.some((_, k) => k > other.top + 1 && row(other, k) === key);
  }

  /** 글자가 있는 열마다의 머리글(row 보다 위에 있는 것만) */
  headers(row: number): (string | null)[] {
    return this.cols.map((c) => this.header(c, row));
  }

  /** 머리글이 path 인 열이 있는가(여러 단 머리글은 윗단만 맞아도 센다) */
  hasHeader(path: string): boolean {
    if (!this.paths) {
      this.paths = new Set();
      for (const h of this.isTable ? this.headers(Infinity) : []) {
        const steps = h?.split('\n') ?? [];
        for (let k = 1; k <= steps.length; k += 1) this.paths.add(steps.slice(0, k).join('\n'));
      }
    }
    return this.paths.has(path);
  }

  /** 이 칸이 든 표를 말해 주는 머리글: 그 열의 머리글, 없거나 숫자뿐이면 맨 앞 열의 머리글. 머리 행의 칸은 자기 자신 */
  tableKey(col: number, row: number): string | null {
    const below = this.rowIndex(row) > this.top ? row : row + 1;
    const h = this.header(col, below);
    return h !== null && LETTER.test(h) ? h : this.header(this.firstCol, below);
  }
}

/** 견줄 판본 하나: 전문과 칸 색인, 필요할 때 만들어 두는 표와 줄 */
export class DocPlaces {
  private readonly texts = new Map<number, string>();
  private readonly labels = new Map<number, boolean>();
  private readonly grids = new Map<number, Grid>();
  private byTable: number[][] | null = null;
  private readonly flows = new Map<number, { seq: Seq; from: number }>();
  private textLines: Lines | null = null;
  private runs: Set<number> | null = null;
  private lineTexts: Set<string> | null = null;
  private readonly tableCounts = new Map<string, number>();

  /** cells 가 null 이면 칸 구조가 없는 판본(PDF). pages: PDF 쪽마다의 시작 자리 */
  constructor(
    readonly full: string,
    readonly cells: CellIndex | null,
    private readonly pages: number[] = [],
  ) {}

  get layout(): CellLayout | undefined {
    return this.cells?.layout;
  }

  /** 그 자리가 든 가장 안쪽 칸. 표 밖이면 -1 */
  cellAt(pos: number): number {
    return this.cells ? cellAt(this.cells, pos) : -1;
  }

  /** 칸 글자 */
  raw(i: number): string {
    return this.full.slice(...this.cells!.ranges[i]!);
  }

  /** 칸 글자(공백 제외). 계산 결과가 없는 수식 칸은 무엇인지 알 수 없으므로 어느 판본의 어느 칸과도 다른 글자로 준다 */
  bareText(i: number): string {
    const t = bare(this.raw(i));
    return t === UNKNOWN ? this.text(i) : t;
  }

  /** bareText 를 들고 있는 것 */
  text(i: number): string {
    let t = this.texts.get(i);
    if (t === undefined) {
      t = bare(this.raw(i));
      if (t === UNKNOWN) t += `\u0003${(unknowns += 1)}`;
      this.texts.set(i, t);
    }
    return t;
  }

  /** 이름처럼 짧은 글자인가(숫자나 값과 단위뿐이거나 문장이면 아니다). 계산 결과가 없는 칸은 이름일 수 있다 */
  isLabel(i: number): boolean {
    let v = this.labels.get(i);
    if (v === undefined) {
      const words = countWords(this.raw(i));
      v = (words > 0 && words < SHORT_WORDS) || bare(this.raw(i)) === UNKNOWN;
      this.labels.set(i, v);
    }
    return v;
  }

  /** 무엇인지를 말하는 이름인가: 길이와 상관없이, 값(숫자, 값과 단위)이나 끝맺은 문장이 아닌 글자 */
  isName(i: number): boolean {
    if (this.isLabel(i)) return true;
    const t = this.raw(i).trim();
    return countWords(t) > 0 && !CLOSED.test(t) && !ENDED.test(t);
  }

  grid(table: number): Grid {
    let g = this.grids.get(table);
    if (!g) {
      const at = this.layout!;
      if (!this.byTable) {
        this.byTable = at.tables.map(() => []);
        for (let i = 0; i < at.table.length; i += 1) if (at.row[i]! >= 0) this.byTable[at.table[i]!]!.push(i);
      }
      g = new Grid(this, at, this.byTable[table]!);
      this.grids.set(table, g);
    }
    return g;
  }

  gridOf(cell: number): Grid {
    return this.grid(this.layout!.table[cell]!);
  }

  /** 줄로 볼 자리인가: 표 밖이거나, 표의 제목 행이거나, 행마다 칸이 하나뿐인 표(틀)의 칸이다 */
  lineLike(cell: number): boolean {
    return cell < 0 || (this.layout !== undefined && this.layout.row[cell]! >= 0 && this.gridOf(cell).lineLike(cell));
  }

  private get running(): Set<number> {
    return (this.runs ??= runningLines(this.full, this.pages));
  }

  /** 판본의 줄들. 표의 행은 뺀다 */
  lines(): Lines {
    if (!this.textLines) {
      const skip = (pos: number): boolean => !this.lineLike(this.cellAt(pos));
      this.textLines = this.cells
        ? new Lines(this.full, 0, this.full.length, skip, this.layout?.parts)
        : new Lines(this.full, 0, this.full.length, (pos) => this.running.has(this.full.lastIndexOf('\n', pos - 1) + 1), [], 'pdf');
    }
    return this.textLines;
  }

  /** pos 가 든 PDF 쪽의 맨 위에 쪽마다 되풀이되는 머리글(숫자를 가린 글자) */
  runningHead(pos: number): string[] {
    let n = this.pages.length - 1;
    while (n > 0 && this.pages[n]! > pos) n -= 1;
    const out: string[] = [];
    for (let s = this.pages[n] ?? pos; s < pos; s = this.full.indexOf('\n', s) + 1 || pos) {
      const line = this.full.slice(s, this.full.indexOf('\n', s) + 1 || this.full.length);
      if (bare(line) === '') continue;
      if (!this.running.has(s)) break;
      out.push(noDigits(line));
    }
    return out;
  }

  /** 숫자를 가린 글자가 그 줄과 같은 줄이 이 판본에 있는가 */
  hasLine(key: string): boolean {
    this.lineTexts ??= new Set(this.full.split('\n').map(noDigits));
    return this.lineTexts.has(key);
  }

  cellLines(i: number): Lines {
    return new Lines(this.full, ...this.cells!.ranges[i]!, undefined, [], 'cell');
  }

  /** [s, e) 가 걸치는 칸들을 차례로. 표 밖 글자는 -1 */
  cellsIn(s: number, e: number): number[] {
    const out: number[] = [];
    const cuts = [s, ...(this.cells?.bounds.filter((x) => x > s && x < e) ?? []), e];
    for (let n = 0; n + 1 < cuts.length; n += 1) {
      const pos = cuts[n]! + this.full.slice(cuts[n], cuts[n + 1]).search(/\S/);
      if (pos < cuts[n]!) continue;
      const c = this.cellAt(pos);
      if (n === 0 || c !== out[out.length - 1]) out.push(c);
    }
    return out;
  }

  /** 문단과 표를 차례로 늘어놓은 것: 문서와 슬라이드(sheet -1)는 전체, 시트는 그 시트의 것 */
  flow(sheet: number): { seq: Seq; from: number } {
    let f = this.flows.get(sheet);
    if (!f) {
      const all = this.layout!.flow;
      let from = 0;
      let to = all.length;
      if (sheet >= 0) {
        for (let n = -1; from < all.length; from += 1) if (all[from] === PART_BREAK && (n += 1) === sheet) break;
        const next = all.indexOf(PART_BREAK, from + 1);
        if (next >= 0) to = next;
      }
      f = { seq: new Seq(all.slice(from, to)), from };
      this.flows.set(sheet, f);
    }
    return f;
  }

  /** 표 바로 위의 줄과, 그것이 제목이 아니면(문장, '(단위: 건)', 기간) 그 위의 가장 가까운 제목. 위에 줄이 없으면 빈 배열 */
  titles(table: number): string[] {
    const { sheet, at } = this.layout!.tables[table]!;
    const f = this.flow(sheet);
    const out: string[] = [];
    for (let k = at - f.from - 1; at >= 0 && k >= 0; k -= 1) {
      const t = f.seq.keys[k]!;
      if (t === PART_BREAK || t.startsWith(TABLE_MARK)) break;
      const named = LETTER.test(t.replace(/[년월일분기상하반주차호]/g, '')) && !/^[(（※*]/.test(t) && !CLOSED.test(t) && !ENDED.test(t);
      if (out.length === 0 || named) out.push(t);
      if (named) break;
    }
    return out;
  }

  /** 시트에 든 표 제목들 */
  sheetTitles(sheet: number): string[] {
    return this.flow(sheet).seq.keys.filter((k) => LETTER.test(k) && !k.startsWith(TABLE_MARK));
  }

  /** 머리글이 path 인 열이 있는 표의 수(sheet 를 주면 그 시트 안). path 가 없으면(머리글 없는 표) 모든 표 */
  tablesWith(path: string | null, sheet?: number): number {
    const key = `${sheet ?? ''}\n${path ?? ''}`;
    let n = this.tableCounts.get(key);
    if (n === undefined) {
      n = this.layout!.tables.filter(
        (t, k) => (sheet === undefined || t.sheet === sheet) && (path === null ? this.grid(k).isTable : this.grid(k).hasHeader(path)),
      ).length;
      this.tableCounts.set(key, n);
    }
    return n;
  }
}

/** 엑셀이 붙이는 기본 시트 이름: 어느 시트인지 말해 주지 않는다 */
const DEFAULT_SHEET = /^(?:sheet|시트)\s*\d*$/i;

function sameSheet(a: DocPlaces, sa: number, b: DocPlaces, sb: number, short: boolean): boolean {
  const A = a.layout!.sheets;
  const B = b.layout!.sheets;
  if (!sameSheetName(a, sa, b, sb, short)) return false;
  if (A.length === 1 && B.length === 1) return true;
  const u = A[sa]!;
  const v = B[sb]!;
  // 이름을 고친 시트: 시트 수와 차례가 그대로다
  if (u !== v) return A.length === B.length && sa === sb;
  const [p, q] = [a.sheetTitles(sa)[0], b.sheetTitles(sb)[0]];
  if (DEFAULT_SHEET.test(u) && p !== q && !(p !== undefined && q !== undefined && alikeTitle(short)(p, q))) return false;
  // 이름은 같은데 표 제목이 다른 시트의 것과 바뀌었다
  const swapped = (x: DocPlaces, sx: number, y: DocPlaces, sy: number): boolean => {
    const here = y.sheetTitles(sy);
    return x.sheetTitles(sx).some((t) => !here.includes(t) && y.layout!.sheets.some((_, k) => k !== sy && y.sheetTitles(k).includes(t)));
  };
  return !swapped(a, sa, b, sb) && !swapped(b, sb, a, sa);
}

/** 시트 이름이 같거나 고쳐 쓴 것인가(두 이름이 서로 상대 판본에는 없다). csv 는 시트 이름이 없다(파일 이름일 뿐이다) */
function sameSheetName(a: DocPlaces, sa: number, b: DocPlaces, sb: number, short: boolean): boolean {
  const [S, T] = [a.layout!.sheets.map(bare), b.layout!.sheets.map(bare)];
  const [u, v] = [S[sa]!, T[sb]!];
  return u === v || u === '' || v === '' || (!T.includes(u) && !S.includes(v) && alikeTitle(short)(u, v));
}

/**
 * 같은 표인가. ka, kb 는 두 표를 말해 주는 머리글(Grid.tableKey). 이름이 다른 시트('2025' 와 '2026')의 표, 바로 위의 제목이 다른
 * 표('적합 건수' 와 '부적합 건수')는 머리글이 하나뿐이어도 다른 표다. 그 머리글을 가진 표가 판본마다 하나뿐이면 그 표다.
 * 여럿이면 시트의 차례와 표 앞에 놓인 것들로 가린다
 */
function sameTable(a: DocPlaces, ta: number, ka: string | null, b: DocPlaces, tb: number, kb: string | null, short: boolean): boolean {
  const A = a.layout!.tables[ta]!;
  const B = b.layout!.tables[tb]!;
  if (A.sheet >= 0 && B.sheet >= 0 && !sameSheetName(a, A.sheet, b, B.sheet, short)) return false;
  const [p, q] = [a.titles(ta), b.titles(tb)];
  if (p.length !== q.length || !p.every((t, k) => alikeTitle(short)(t, q[k]!))) return false;
  if (a.tablesWith(ka) <= 1 && b.tablesWith(kb) <= 1) return true;
  if (A.sheet >= 0 !== B.sheet >= 0) return false;
  if (A.sheet >= 0) {
    if (!sameSheet(a, A.sheet, b, B.sheet, short)) return false;
    if (a.tablesWith(ka, A.sheet) <= 1 && b.tablesWith(kb, B.sheet) <= 1) return true;
  }
  if (A.at < 0 || B.at < 0) return false;
  const fa = a.flow(A.sheet);
  const fb = b.flow(B.sheet);
  return sameSpot(fa.seq, A.at - fa.from, fb.seq, B.at - fb.from, alikeTitle(short));
}

/** 같은 열인가(같은 머리글). value: 인용한 칸이 값이다 */
function sameColumn(a: DocPlaces, ga: Grid, ra: number, ca: number, b: DocPlaces, gb: Grid, rb: number, cb: number, short: boolean, value: boolean): boolean {
  // 머리 행 아래에 머리글일 수 있는 행이 또 있고 그 글자가 바뀌었다
  const [u, v] = [ga.innerHead(ca, ra, value, gb), gb.innerHead(cb, rb, value, ga)];
  if (value ? u?.text !== v?.text : u !== null && v !== null && u.first === v.first && u.text !== v.text) return false;
  const [ha, hb] = [ga.header(ca, ra), gb.header(cb, rb)];
  // 둘째 행의 글자가 아랫단인지 옮겨 온 행인지 상대 표를 보고 가린다
  if (ha !== hb && ha !== null && hb !== null && (ga.movedUp(gb) || gb.movedUp(ga)) && ha.split('\n')[0] === hb.split('\n')[0]) return ca - ga.firstCol === cb - gb.firstCol;
  const sameIndex = ca - ga.firstCol === cb - gb.firstCol;
  if (ha !== hb) {
    // 머리글에 편집 표기만 붙은 열: 열 차례가 같고, 두 머리글이 서로 상대 판본에는 없다
    if (!sameIndex || ha === null || hb === null || b.tablesWith(ha) > 0 || a.tablesWith(hb) > 0) return false;
    return sameTexts(ha.split('\n').map(plain), hb.split('\n').map(plain));
  }
  const hs = ga.headers(ra);
  const ht = gb.headers(rb);
  if (ha !== null && hs.filter((h) => h === ha).length === 1 && ht.filter((h) => h === ha).length === 1) return true;
  // 같은 머리글의 열이 여럿이거나 머리글이 없으면, 머리글이 모두 그대로이고 열 차례가 같아야 한다
  return sameIndex && (!short || sameTexts(hs, ht));
}

/** 같은 행인가(같은 이름) */
function sameRow(a: DocPlaces, ga: Grid, i: number, b: DocPlaces, gb: Grid, j: number, short: boolean): boolean {
  const [ra, ca, rb, cb] = [a.layout!.row[i]!, a.layout!.col[i]!, b.layout!.row[j]!, b.layout!.col[j]!];
  const na = ga.names(ra, ca);
  const nb = gb.names(rb, cb);

  // 구분 행('1월', '외부')이 있는 표: 두 판본에 다 있는 구분 행 가운데 바로 위의 것이 같고, 바로 위의 것이 다른 이름으로 바뀌지 않았다
  const sa = ga.section(ra);
  const sb = gb.section(rb);
  // 바로 위 줄의 이름이 바뀌었는가. 행마다 칸이 하나뿐인 글(문단)의 윗 문단은 이름이 아니다
  const prose = ga.lone(ra) && gb.lone(rb) && CLOSED.test(sa ?? '') && CLOSED.test(sb ?? '');
  const retitled = !prose && sa !== null && sb !== null && gb.singles.count(sa) === 0 && ga.singles.count(sb) === 0 && !alikeTitle(short)(sa.slice(lineNoLength(sa)), sb.slice(lineNoLength(sb)));
  const sameSection = ga.section(ra, gb) === gb.section(rb, ga) && !retitled;
  if (sameSection && ga.reordered(ra, i, gb, rb, j)) return true;

  if (na.length === 0 && nb.length === 0) {
    // 맨 앞 열의 숫자, 날짜: 행의 나머지가 같아야 한다
    if (short && (!LETTER.test(a.text(i)) || !LETTER.test(b.text(j)))) return sameSection && sameTexts(ga.otherTexts(ra, i), gb.otherTexts(rb, j));
    // 맨 앞 열의 글자는 그 자체가 행 이름이다. 다만 판정을 앞에 적는 표('적합 | 내부정도관리')에서 값만 자리를 바꾸거나
    // 옆의 이름이 바뀐 것이 아닌지 본다
    return sameSection && !ga.renamed(ra, i, Infinity, gb, rb) && !gb.renamed(rb, j, Infinity, ga, ra);
  }
  const renamed = ga.renamed(ra, i, ca, gb, rb) || gb.renamed(rb, j, cb, ga, ra);

  // 이름을 앞에서부터 견주어, 두 표에서 하나뿐인 행이 되는 데까지 같으면 그 행이다. 행의 다른 이름이 바뀌었으면 아니다
  for (let k = 1; k <= na.length && k <= nb.length && na[k - 1] === nb[k - 1]; k += 1) {
    const key = na.slice(0, k);
    if (ga.rowsNamed(key) !== 1 || gb.rowsNamed(key) !== 1) continue;
    return sameSection && !renamed;
  }
  if (!short && na[0] !== nb[0]) {
    // 문장의 행 이름을 고쳐 썼다: 두 이름이 서로 상대 표에는 없고, 항목 번호나 끝의 편집 표기만 다르다. 다른 이름이면 고쳐 쓴
    // 것인지 다른 항목으로 바뀐 것인지 사람이 본다
    const name = (t = ''): string => plain(t.slice(lineNoLength(t)));
    const alike = name(na[0]) !== '' && name(na[0]) === name(nb[0]);
    return alike && !renamed && sameSection && gb.rowsNamed(na.slice(0, 1)) === 0 && ga.rowsNamed(nb.slice(0, 1)) === 0;
  }
  // 이름이 되풀이되거나 없는 행: 왼쪽 칸 전부가 같고 그런 행이 하나뿐이거나, 앞 행들까지 같다
  const [A, B] = [ga.leftSeq(ca), gb.leftSeq(cb)];
  const [x, y] = [ga.rowIndex(ra), gb.rowIndex(rb)];
  const left = A.keys[x]!;
  if (renamed || !sameTexts(na, nb) || left !== B.keys[y]) return false;
  if (left !== '' && A.count(left) === 1 && B.count(left) === 1) return sameSection;
  return sameSpot(A, x, B, y);
}

/** 같은 칸인가: 같은 행, 같은 열, 같은 표 */
function sameCell(a: DocPlaces, i: number, b: DocPlaces, j: number, short: boolean): boolean {
  const A = a.layout;
  const B = b.layout;
  if (!A || !B) return true; // 자리 정보가 없는 색인(시험이 손으로 만든 것)
  const [ra, ca, rb, cb] = [A.row[i]!, A.col[i]!, B.row[j]!, B.col[j]!];
  if (ra < 0 || rb < 0) return false; // 쪽마다 되풀이한 머리글 행
  const [ta, tb] = [A.table[i]!, B.table[j]!];
  const [lineA, lineB] = [a.lineLike(i), b.lineLike(j)];
  if (lineA && lineB) {
    // 표 밖의 줄처럼 본다(samePlace 가 줄을 견준다). 시트는 어느 시트인지도 본다
    const [sa, sb] = [A.tables[ta]!.sheet, B.tables[tb]!.sheet];
    return sa < 0 || sb < 0 ? sa === sb : sameSheet(a, sa, b, sb, short);
  }
  if (short && lineA !== lineB) return false;
  const ga = a.grid(ta);
  const gb = b.grid(tb);
  return (
    sameColumn(a, ga, ra, ca, b, gb, rb, cb, short, countWords(a.raw(i)) === 0) &&
    sameRow(a, ga, i, b, gb, j, short) &&
    sameTable(a, ta, ga.tableKey(ca, ra), b, tb, gb.tableKey(cb, rb), short)
  );
}

/**
 * PDF 쪽마다 되풀이되는 머리글이 바뀌었는가('응급 검체' → '외래 검체'): 줄을 견줄 때는 빼지만, 그 쪽의 글이 무엇에 관한 것인지
 * 말할 수 있다. 연도나 개정 번호 같은 숫자만 바뀐 것과, 상대 판본에도 있는 줄은 그대로다
 */
function sameRunning(a: DocPlaces, as: number, b: DocPlaces, bs: number): boolean {
  const [p, q] = [a.runningHead(as), b.runningHead(bs)];
  if (p.length > 0 && q.length > 0) return sameTexts(p, q);
  return p.every((t) => b.hasLine(t)) && q.every((t) => a.hasLine(t));
}

/**
 * 옛 판본 a 의 [as, ae) 와 새 판본 b 의 [bs, be) 가 같은 자리인가(앞뒤 공백은 뺀 범위, 글자는 이미 같다). 같은 판본의 두
 * 자리를 견주면, 재연결이 두 자리를 가릴 수 있는지를 알려 준다.
 */
export function samePlace(a: DocPlaces, as: number, ae: number, b: DocPlaces, bs: number, be: number): boolean {
  const quote = a.full.slice(as, ae);
  const short = isShortQuote(quote);
  const [A, B] = [a.cellsIn(as, ae), b.cellsIn(bs, be)];
  const asLines = A.every((c) => a.lineLike(c)) && B.every((c) => b.lineLike(c));
  if (!sameRunning(a, as, b, bs)) return false;
  // 칸마다 견준다. 표 밖의 문장이 표 안으로(또는 거꾸로) 옮겨졌으면 무엇에 관한 것인지 확인할 수 없다
  if (!asLines && (A.length !== B.length || A.some((c, k) => c < 0 !== B[k]! < 0))) return false;
  for (let k = 0; k < Math.min(A.length, B.length); k += 1) if (A[k]! >= 0 && B[k]! >= 0 && !sameCell(a, A[k]!, b, B[k]!, short)) return false;
  const [i, i2, j, j2] = [A[0]!, A[A.length - 1]!, B[0]!, B[B.length - 1]!];
  if (!short) return sameClause(a, as, ae, [i, i2], b, bs, be, [j, j2], asLines);
  if (asLines) return sameLine(a.lines(), as, ae, b.lines(), bs, be, quote);
  // 칸 일부를 고른 짧은 인용: 칸의 나머지 글자
  if (A.length === 1) return sameLine(a.cellLines(i), as, ae, b.cellLines(j), bs, be, quote);
  const lines = (d: DocPlaces, cell: number): Lines => (cell < 0 ? d.lines() : d.cellLines(cell));
  return (
    bare(lines(a, i).rest(as, as + 1)[0]) === bare(lines(b, j).rest(bs, bs + 1)[0]) &&
    bare(lines(a, i2).rest(ae - 1, ae)[1]) === bare(lines(b, j2).rest(be - 1, be)[1])
  );
}

/**
 * 표 밖의 두 자리(samePlace 가 참인 것)가 같은 것이라는 근거가 글자에 있는가: 같은 줄의 나머지나 바로 윗줄, 아랫줄이 같다. 옛
 * 판본에 같은 글자가 여럿이었으면, 다른 점이 없다는 것만으로는 고른 그것이 남았는지 알 수 없다. 표의 칸은 행과 열이 근거다
 */
export function placeShown(a: DocPlaces, as: number, ae: number, b: DocPlaces, bs: number, be: number): boolean {
  if (!a.lineLike(a.cellAt(as)) || !b.lineLike(b.cellAt(bs))) return true;
  const [A, B] = [a.lines(), b.lines()];
  const [r, q] = [A.rest(as, ae), B.rest(bs, be)];
  if (LETTER.test(r[0] + r[1])) return bare(r[0]) === bare(q[0]) && bare(r[1]) === bare(q[1]);
  const key = (l: Lines, k: number): string => l.keys.keys[k] ?? PART_BREAK;
  const same = (u: string, v: string): boolean => u === v && u !== PART_BREAK;
  return same(key(A, A.at(as) - 1), key(B, B.at(bs) - 1)) || same(key(A, A.at(ae - 1) + 1), key(B, B.at(be - 1) + 1));
}
