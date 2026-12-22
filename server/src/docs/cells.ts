/**
 * 표 칸 위치: 렌더 모델이 기록한 칸마다의 글자 범위로 재연결(reanchor.ts)의 칸 경계를 판정한다.
 *
 * - 시트(xlsx, xls, csv, tsv)는 셀, 흐름 문서(docx, hwpx, 구형 doc, hwp)와 슬라이드(pptx)는 표 칸.
 *   칸 안 글자 조각(TextPiece)의 o 는 그 쪽 page_text 안 오프셋이라 쪽 시작 오프셋을 더해 전문 오프셋으로 바꾼다.
 * - 칸의 시작과 끝은 칸 글자 앞뒤 공백을 뺀 자리다(화면이 인용 앞뒤 공백을 떼어 보내는 것과 같다).
 * - 표 밖 글자(문단, 글상자의 문단)는 칸이 아니다. 텍스트(txt, md)와 PDF 에는 칸이 없다.
 * - 칸마다 그 칸이 든 표와 격자 안 행, 열, 병합을, 표마다 문서 안에서 놓인 자리를 함께 적어 둔다(layout): 재연결이 같은
 *   글자의 다른 행, 다른 열, 다른 표로 옮기지 않도록 두 판본의 칸이 같은 칸인지 견주는 데 쓴다(place.ts, 가드레일 5).
 */
import type { FlowBlock, FlowTable, RenderModel } from '../office/model.js';

/** 표 하나. 한 시트나 한 표 안에 작은 표를 세로로 쌓았으면 하나씩 따로 센다(Stack) */
export interface TablePlace {
  /** 몇 번째 시트의 표인가(이름은 CellLayout.sheets). 문서와 슬라이드의 표는 -1 */
  sheet: number;
  /** CellLayout.flow 에서 이 표의 자리. 행마다 칸이 하나뿐인 표(틀로만 쓴 표)면 -1 */
  at: number;
}

/** 칸이 격자와 문서 안에서 놓인 자리. 배열은 모두 CellIndex.ranges 와 같은 차례다 */
export interface CellLayout {
  /** 표 번호(tables 색인) */
  table: Int32Array;
  /** 표 안의 행, 열(격자 기준). 쪽마다 되풀이한 머리글 행의 칸은 행이 -1 */
  row: Int32Array;
  col: Int32Array;
  /** 병합되어 여러 행, 여러 열을 차지하는 칸만: 칸 번호 → [행 수, 열 수] */
  spans: Map<number, [number, number]>;
  tables: TablePlace[];
  /** 시트 이름(차례대로). 시트가 아니면 빈 배열. csv 의 시트는 ''(파일 이름일 뿐이다) */
  sheets: string[];
  /**
   * 문단과 표를 읽는 차례로 늘어놓은 것(lineKey 를 거친 글자): 같은 꼴의 표가 여럿일 때 표 앞 제목으로 어느 표인지
   * 가린다. 표는 TABLE_MARK 뒤에 첫 행 글자, 시트와 슬라이드는 PART_BREAK 로 시작한다. 시트에서는 표 제목 행만 든다
   */
  flow: string[];
  /** 시트나 슬라이드마다의 전문 시작 오프셋. 문서는 빈 배열 */
  parts: number[];
}

/** flow 에서 표를 뜻하는 항목의 첫 글자 */
export const TABLE_MARK = '\u0001';
/** flow 에서 시트나 슬라이드의 시작 */
export const PART_BREAK = '\u0002';

export interface CellIndex {
  /** 칸 시작(앞 공백을 뺀 첫 글자) 오프셋 */
  starts: Set<number>;
  /** 칸 끝(뒤 공백을 뺀 마지막 글자 다음) 오프셋 */
  ends: Set<number>;
  /** 칸 범위 [시작, 끝), 시작 오름차순. 중첩 표의 칸도 따로 든다 */
  ranges: Array<[number, number]>;
  /** 칸 시작과 끝 오프셋 전부(오름차순, 중복 없음): 인용 안쪽의 칸 경계를 찾는 데 쓴다 */
  bounds: number[];
  /** 칸이 놓인 자리. 렌더 모델로 만든 색인에만 있다(시험이 손으로 만든 색인에는 없다: 자리를 견주지 않는다) */
  layout?: CellLayout;
}

/** 옛 인용이 칸과 어떻게 놓였는가 */
export interface QuoteCells {
  /** 앞 끝이 칸 시작에 닿았다 */
  start: boolean;
  /** 뒤 끝이 칸 끝에 닿았다 */
  end: boolean;
  /** 인용 전체가 칸 하나 안에 있다 */
  single: boolean;
  /**
   * 인용 안쪽의 칸 경계(칸 시작이나 끝) 자리. 인용 앞에서부터 센 내용 글자 수(공백, 탭, 줄바꿈, 제로폭 문자는 세지 않는다)라
   * 판본 형식이나 공백이 달라도 같은 자리면 같은 값이다. 칸 하나 안이거나 표 밖이면 빈 배열.
   */
  inner: number[];
}

const WS = /[\s​-‍﻿]/;
const WS_ALL = /[\s​-‍﻿]/g;

/** 줄 앞의 번호: '표 2.', '<표 3-1>', '제3조', '4.3', '1)', '(1)', '가.', 'a)', '①', '##' */
const LINE_NO = new RegExp(
  [
    '^[<[(〈【]?\\s*(?:표|그림|서식|별표|별지|Table|Fig(?:ure)?\\.?)\\s*\\d+(?:[-.]\\d+)*(?=[\\s.:)\\]>〉】]|$)[\\s.:)\\]>〉】]*',
    // 여러 단계 번호. '2.5 SD', '2.5 mg/dL', '2.5 시간' 같은 값은 번호로 보지 않는다
    '^\\d{1,2}(?:\\.\\d{1,2})+\\.?\\s+(?!(?:시간|분|초|일|주|개월|년|회|도|배|건|명|개|점)(?:\\s|$))(?=[가-힣(]|\\p{L}{4})',
    '^\\d{1,2}[.)](?!\\d)\\s*',
    '^제\\s*\\d+\\s*[조항장절편호](?:의\\s*\\d+)?(?![가-힣])\\s*',
    '^\\(\\d{1,2}\\)\\s*',
    '^(?:[A-Za-z]|[ivxIVX]{1,4}|[Ⅰ-Ⅻⅰ-ⅻ])[.)]\\s+',
    '^\\(?[가나다라마바사아자차카타파하][.)]\\s*',
    '^[①-⑳]\\s*',
    '^#{1,6}\\s+', // 마크다운 제목
  ].join('|'),
  'u',
);

/** 줄 앞의 공백과 번호가 차지하는 글자 수 */
export function lineNoLength(t: string): number {
  const indent = t.length - t.trimStart().length;
  return indent + (LINE_NO.exec(t.slice(indent, indent + 40))?.[0].length ?? 0);
}

/** 공백을 모두 뺀 글자 */
export function bare(t: string): string {
  return t.replace(WS_ALL, '');
}

/**
 * 줄이나 문단을 견줄 열쇠: 앞의 번호와 모든 공백을 뺀 글자. 번호는 앞에 항목이 하나 늘면 모두 바뀌어, 그대로 견주면
 * 내용이 같은 줄이 다른 줄로 보인다.
 */
export function lineKey(t: string): string {
  return bare(t.slice(lineNoLength(t)));
}

interface Piece {
  t?: unknown;
  o?: unknown;
}

/** 만드는 중인 칸: 전문 범위, 표 번호, 행, 열, 차지하는 행 수, 열 수 */
interface RawCell {
  lo: number;
  hi: number;
  table: number;
  row: number;
  col: number;
  rows: number;
  cols: number;
}

/** 표 머리글처럼 생긴 칸인가: 글자가 든 짧은 칸 */
const headLike = (t: string): boolean => t.length <= 20 && /\p{L}/u.test(t);

/**
 * 표 하나의 행을 위에서부터 받아, 그 안에 세로로 쌓은 작은 표들을 가른다(한 시트에 달마다, 항목마다 표를 쌓은 파일).
 * 그대로 한 표로 보면 아래 표의 열을 맨 위 표의 머리글로 읽고, 1월 표의 행과 3월 표의 행을 가리지 못한다.
 * 새 표의 시작: 머리 행이 되풀이되거나, 빈 행 뒤에 머리글처럼 생긴 행이 온다. 그 바로 위의 한 칸뿐인 행은 새 표의 제목이다.
 */
class Stack {
  /** 지금 표의 번호 */
  table: number;
  /** 지금 표의 제목 행 글자 */
  titles: string[] = [];
  private head: string | null = null;
  /** 맨 끝에 이어진 한 칸뿐인 행들: 다음 표의 제목이거나, 값이 빈 항목이다 */
  private tail: Array<{ text: string; gap: boolean; cells: RawCell[] }> = [];

  constructor(private readonly open: () => number) {
    this.table = open();
  }

  /** 글자가 있는 칸들(texts, 공백 제외)로 된 다음 행이 드는 표 번호. gap: 바로 위가 빈 행인가 */
  row(texts: string[], lone: boolean, gap: boolean): number {
    if (lone) {
      this.tail.push({ text: texts[0]!, gap, cells: [] });
      return this.table;
    }
    const key = texts.join('\t');
    let from = this.head === null ? 0 : -1;
    if (this.head !== null) {
      const cut = this.tail.findIndex((t) => t.gap);
      const apart = cut >= 0 || gap;
      // 빈 행이 없으면 첫 표의 제목이 몇 행이었는지로 가린다: 그 앞의 한 칸뿐인 행은 값이 빈 항목이다
      if (key === this.head || (apart && texts.every(headLike))) {
        from = cut >= 0 ? cut : gap ? this.tail.length : Math.max(0, this.tail.length - this.titles.length);
        this.table = this.open();
        for (const t of this.tail.slice(from)) for (const c of t.cells) c.table = this.table;
      }
    }
    if (from >= 0) {
      this.head = key;
      this.titles = this.tail.slice(from).map((t) => t.text);
    }
    this.tail = [];
    return this.table;
  }

  /** 방금 받은 한 칸뿐인 행의 칸: 그 행이 다음 표의 제목으로 드러나면 표 번호를 고친다 */
  hold(c: RawCell): void {
    this.tail[this.tail.length - 1]?.cells.push(c);
  }
}

/** 쪽 끝에서 끝난 표: 다음 쪽 맨 앞의 표가 이 표의 이어지는 조각이면 같은 표로 잇는다 */
interface OpenTable {
  stack: Stack;
  /** 표 모양(열 너비 등): 조각마다 같다 */
  shape: string;
  /** 표의 첫 행 글자 */
  head: string;
  nextRow: number;
  /** 마지막 행을 덮는 글자 칸(열마다) */
  cover: Map<number, RawCell>;
}

const pieceText = (pieces: Piece[]): string => pieces.map((p) => (typeof p.t === 'string' ? p.t : '')).join('');

/** 흐름 블록 안의 모든 글자 조각(칸 안 문단, 중첩 표, 글상자) */
function flowPieces(blocks: FlowBlock[], out: Piece[]): Piece[] {
  for (const b of blocks) {
    if (b.type === 'p') out.push(...b.runs);
    else if (b.type === 'table') for (const row of b.rows) for (const cell of row.cells) flowPieces(cell.blocks, out);
    else if (b.type === 'box') flowPieces(b.blocks, out);
  }
  return out;
}

const hasTable = (blocks: FlowBlock[]): boolean =>
  blocks.some((b) => b.type === 'table' || (b.type === 'box' && hasTable(b.blocks)));

/** 렌더 모델 → 칸 색인. pageStart 는 그 쪽의 전문 시작 오프셋(없는 쪽은 건너뛴다). named: 시트 이름이 사용자가 붙인 것인가(csv 는 아니다) */
export function buildCellIndex(
  model: RenderModel,
  full: string,
  pageStart: (pageNo: number) => number | undefined,
  named = true,
): CellIndex {
  const raw: RawCell[] = [];
  const tables: TablePlace[] = [];
  const sheets: string[] = [];
  const flow: string[] = [];
  const parts: number[] = [];
  const newStack = (sheet: number): Stack => new Stack(() => tables.push({ sheet, at: -1 }) - 1);
  /** 표의 첫 행(칸이 둘 이상)을 만났다: flow 에 표를 적는다 */
  const markTable = (table: number, texts: string[]): void => {
    if (tables[table]!.at < 0) tables[table]!.at = flow.push(TABLE_MARK + texts.join('\t')) - 1;
  };
  /** 글자 조각들을 칸 하나로 더한다. 글자가 없으면 null */
  const addCell = (base: number, pieces: Piece[], table: number, row: number, col: number, rows: number, cols: number): RawCell | null => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of pieces) {
      if (typeof p.t !== 'string' || typeof p.o !== 'number' || p.t.length === 0) continue;
      lo = Math.min(lo, base + p.o);
      hi = Math.max(hi, base + p.o + p.t.length);
    }
    if (!(lo < hi)) return null;
    const c: RawCell = { lo, hi, table, row, col, rows, cols };
    raw.push(c);
    return c;
  };
  const note = (text: string): void => {
    const k = lineKey(text);
    if (k !== '') flow.push(k);
  };

  /** 흐름 문서의 표 하나(또는 앞 쪽 표 open 의 이어지는 조각) */
  const flowTable = (base: number, b: FlowTable, open: OpenTable | null): OpenTable => {
    const shape = JSON.stringify([b.colWidths ?? null, b.width ?? null, b.align ?? null, b.indent ?? null]);
    const cellPieces = b.rows.map((row) => row.cells.map((c) => flowPieces(c.blocks, [])));
    const texts = cellPieces.map((row) => row.map((ps) => bare(pieceText(ps))));
    const head = texts[0]?.join('\t') ?? '';
    // 쪽을 넘는 표는 쪽마다 조각 하나로 온다. 첫 행이 되풀이 표시 없이 앞 표의 첫 행과 같으면 조각이 아니라 같은 꼴의 새 표다
    const cont = open && open.shape === shape && (b.rows[0]?.header === true || head !== open.head) ? open : null;
    const stack = cont ? cont.stack : newStack(-1);
    let r = cont ? cont.nextRow : 0;
    let atTop = cont !== null; // 이어지는 조각의 첫 본문 행까지
    /** 위 행에서 세로로 병합되어 내려오는 열 → 남은 행 수, 글자가 있는 칸인가 */
    const busy = new Map<number, { left: number; text: boolean }>();
    const cover: RawCell[] = [];
    b.rows.forEach((row, ri) => {
      const copy = cont !== null && row.header === true;
      const filled = texts[ri]!.filter((t) => t !== '');
      const lone = !copy && filled.length === 1 && ![...busy.values()].some((x) => x.text);
      const table = copy || filled.length === 0 ? stack.table : stack.row(filled, lone, false);
      if (!copy && !lone && filled.length > 0) markTable(table, filled);
      let col = 0;
      row.cells.forEach((cell, ci) => {
        while (busy.has(col)) col += 1;
        const rows = Math.max(1, cell.rowSpan ?? 1);
        const cols = Math.max(1, cell.colSpan ?? 1);
        const text = texts[ri]![ci]!;
        const c = addCell(base, cellPieces[ri]![ci]!, table, copy ? -1 : r, col, rows, cols);
        if (c && !copy) cover.push(c);
        if (c && lone) stack.hold(c);
        if (cont && atTop && !copy && text === '') {
          // 쪽을 넘어 이어지는 병합 칸(빈 칸으로 다시 시작한다)과 행: 앞 조각 마지막 행의 칸이 계속 덮는다
          const above = cont.cover.get(col);
          if (above && above.col === col && above.cols === cols && above.row + above.rows === r) {
            above.rows += rows;
            cover.push(above);
          }
        }
        if (!copy && (lone || hasTable(cell.blocks))) {
          // 한 칸뿐인 행(표 안 제목, 틀로 쓴 표)과 표를 담은 칸의 문단은 문서의 문단처럼 센다
          if (!lone) note(texts[ri]!.slice(0, ci).join(''));
          flowBlocks(base, cell.blocks, null);
        }
        if (rows > 1) for (let k = 0; k < cols; k += 1) busy.set(col + k, { left: rows, text: text !== '' });
        col += cols;
      });
      for (const [c, x] of [...busy]) if ((x.left -= 1) <= 0) busy.delete(c);
      if (!copy) {
        r += 1;
        atTop = false;
      }
    });
    const last = new Map<number, RawCell>();
    for (const c of cover) if (c.row + c.rows >= r) for (let k = 0; k < c.cols; k += 1) last.set(c.col + k, c);
    return { stack, shape, head: cont ? cont.head : head, nextRow: r, cover: last };
  };

  /** 블록들을 읽는 차례로 훑는다. 마지막 블록이 표면 그 표를 돌려준다 */
  const flowBlocks = (base: number, blocks: FlowBlock[], open: OpenTable | null): OpenTable | null => {
    let last: OpenTable | null = null;
    blocks.forEach((b, i) => {
      last = null;
      if (b.type === 'table') last = flowTable(base, b, i === 0 ? open : null);
      else if (b.type === 'box') flowBlocks(base, b.blocks, null);
      else if (b.type === 'p') note(pieceText(b.runs.filter((x) => !x.lbl)));
    });
    return last;
  };

  if (model.kind === 'sheet') {
    for (const page of model.pages) {
      const base = pageStart(page.pageNo);
      if (base === undefined) continue;
      parts.push(base);
      flow.push(PART_BREAK);
      const stack = newStack(sheets.push(named ? page.name : '') - 1);
      const merged = new Map<number, [number, number]>(); // 행 x 2^14 + 열(엑셀 최대 열 16,384) → [행 수, 열 수]
      for (const [r1, c1, r2, c2] of page.merges ?? []) merged.set(r1 * 16_384 + c1, [r2 - r1 + 1, c2 - c1 + 1]);
      let above = 0; // 글자가 있는 바로 윗 행
      for (const row of page.rows) {
        const cellsHere = row.cells.filter((c) => typeof c.t === 'string' && bare(c.t) !== '');
        if (cellsHere.length === 0) continue;
        const texts = cellsHere.map((c) => bare(c.t!));
        const lone = texts.length === 1;
        const table = stack.row(texts, lone, above > 0 && row.r > above + 1);
        above = row.r;
        if (!lone && tables[table]!.at < 0) {
          for (const t of stack.titles) note(t);
          markTable(table, texts);
        }
        for (const cell of cellsHere) {
          const m = merged.size > 0 ? merged.get(row.r * 16_384 + cell.c) : undefined;
          const c = addCell(base, [cell], table, row.r, cell.c, m ? m[0] : 1, m ? m[1] : 1);
          if (c && lone) stack.hold(c);
        }
      }
    }
  } else if (model.kind === 'slides') {
    for (const page of model.pages) {
      const base = pageStart(page.pageNo);
      if (base === undefined) continue;
      parts.push(base);
      flow.push(PART_BREAK);
      // 표가 어느 슬라이드의 것인지는 제목이 가장 잘 말해 준다: 글상자를 거꾸로 늘어놓아 맨 앞 글상자(제목)를 표 바로 앞에 둔다
      const paras = page.shapes.flatMap((sh) => (sh.type === 'text' ? sh.paras.map((p) => pieceText(p.runs)) : []));
      for (const t of paras.reverse()) note(t);
      for (const shape of page.shapes) {
        if (shape.type !== 'table') continue;
        const stack = newStack(-1);
        shape.rows.forEach((row, ri) => {
          const texts = row.cells.map((c) => pieceText(c.paras.flatMap((p) => p.runs))).filter((t) => bare(t) !== '');
          const lone = texts.length === 1;
          const table = texts.length === 0 ? stack.table : stack.row(texts.map(bare), lone, false);
          if (lone) note(texts[0]!); // 표 안 제목 행
          else if (texts.length > 1) markTable(table, texts.map(bare));
          // 병합으로 가려진 칸(hidden)도 자리를 차지하므로 칸 차례가 곧 격자 열이다
          row.cells.forEach((cell, ci) => {
            const c = addCell(base, cell.paras.flatMap((p) => p.runs), table, ri, ci, Math.max(1, cell.rowSpan ?? 1), Math.max(1, cell.gridSpan ?? 1));
            if (c && lone) stack.hold(c);
          });
        });
      }
    }
  } else if (model.kind === 'flow') {
    // docx, doc 는 쪽을 넘는 표를 쪽마다 조각으로 가른다. 한글(hwpx, hwp: lineScale 1)은 가르지 않으므로 잇지 않는다
    const splits = model.lineScale === undefined;
    let open: OpenTable | null = null;
    for (const page of model.pages) {
      const base = pageStart(page.pageNo);
      open = base === undefined ? null : flowBlocks(base, page.blocks, splits ? open : null);
    }
  }

  const cells: RawCell[] = [];
  for (const c of raw) {
    let { lo, hi } = c;
    while (lo < hi && WS.test(full.charAt(lo))) lo += 1;
    while (hi > lo && WS.test(full.charAt(hi - 1))) hi -= 1;
    if (lo >= hi) continue;
    c.lo = lo;
    c.hi = hi;
    cells.push(c);
  }
  cells.sort((a, b) => a.lo - b.lo || b.hi - a.hi);
  const starts = new Set<number>();
  const ends = new Set<number>();
  const ranges: Array<[number, number]> = [];
  const layout: CellLayout = {
    table: new Int32Array(cells.length),
    row: new Int32Array(cells.length),
    col: new Int32Array(cells.length),
    spans: new Map(),
    tables,
    sheets,
    flow,
    parts,
  };
  cells.forEach((c, i) => {
    starts.add(c.lo);
    ends.add(c.hi);
    ranges.push([c.lo, c.hi]);
    layout.table[i] = c.table;
    layout.row[i] = c.row;
    layout.col[i] = c.col;
    if (c.rows > 1 || c.cols > 1) layout.spans.set(i, [c.rows, c.cols]);
  });
  const bounds = [...new Set([...starts, ...ends])].sort((a, b) => a - b);
  return { starts, ends, ranges, bounds, layout };
}

/** pos 를 담는 가장 안쪽 칸의 ranges 색인. 없으면 -1 */
export function cellAt(idx: CellIndex, pos: number): number {
  let lo = 0;
  let hi = idx.ranges.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (idx.ranges[mid]![0] <= pos) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // 시작 오름차순(같으면 끝 내림차순)이라 뒤에서부터 처음 담는 칸이 가장 안쪽 칸이다
  for (let i = last, n = 0; i >= 0 && n < 1000; i -= 1, n += 1) if (idx.ranges[i]![1] > pos) return i;
  return -1;
}

/** [s, e) 를 통째로 담는 칸이 있는가 (s 이하에서 시작하는 칸을 가까운 것부터 본다) */
export function inOneCell(idx: CellIndex, s: number, e: number): boolean {
  let lo = 0;
  let hi = idx.ranges.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (idx.ranges[mid]![0] <= s) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // 칸은 서로 겹치지 않거나 안에 들어 있다(표 안의 표): 가까운 몇 개만 보면 된다
  for (let i = last, n = 0; i >= 0 && n < 1000; i -= 1, n += 1) if (idx.ranges[i]![1] >= e) return true;
  return false;
}

/** [s, e) 가 어느 칸과든 겹치는가 */
export function touchesCell(idx: CellIndex, s: number, e: number): boolean {
  // s 이전에 시작해 s 를 넘는 칸, 또는 [s, e) 안에서 시작하는 칸
  let lo = 0;
  let hi = idx.ranges.length - 1;
  let first = idx.ranges.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (idx.ranges[mid]![0] >= s) {
      first = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  if (first < idx.ranges.length && idx.ranges[first]![0] < e) return true;
  return inOneCell(idx, s, s + 1) || inOneCell(idx, e - 1, e);
}

/** 옛 판본의 인용 [start, end) 가 칸과 어떻게 놓였는가 (앞뒤 공백은 떼고 본다) */
export function quoteCells(idx: CellIndex, full: string, start: number, end: number): QuoteCells {
  let s = start;
  let e = end;
  while (s < e && WS.test(full.charAt(s))) s += 1;
  while (e > s && WS.test(full.charAt(e - 1))) e -= 1;
  return { start: idx.starts.has(s), end: idx.ends.has(e), single: inOneCell(idx, s, e), inner: innerBounds(idx, full, s, e) };
}

/** [s, e) 안쪽(양 끝 제외)의 칸 경계 자리를 s 부터 센 내용 글자 수로 (QuoteCells.inner 와 같은 잣대) */
export function innerBounds(idx: CellIndex, full: string, s: number, e: number): number[] {
  const out: number[] = [];
  let lo = 0;
  let hi = idx.bounds.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (idx.bounds[mid]! <= s) lo = mid + 1;
    else hi = mid;
  }
  let count = 0;
  let pos = s;
  for (let i = lo; i < idx.bounds.length && idx.bounds[i]! < e; i += 1) {
    const b = idx.bounds[i]!;
    for (; pos < b; pos += 1) if (!WS.test(full.charAt(pos))) count += 1;
    if (out[out.length - 1] !== count) out.push(count);
  }
  return out;
}
