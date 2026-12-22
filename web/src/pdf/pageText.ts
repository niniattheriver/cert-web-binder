/**
 * 판본 페이지 텍스트 캐시 + 선택문→오프셋 매칭 (설계서 §3.1/§3.2)
 *
 * - /api/docs/versions/:vid/page-text 를 판본당 1회만 로드해 모듈 캐시에 보관.
 * - 선택 텍스트(브라우저 DOM 기반)와 서버 저장 텍스트는 공백/개행이 다를 수 있으므로
 *   매칭은 "공백·제로폭 제거 그림자 문자열 + 원본 오프셋 맵"으로 수행한다
 *   (설계서 §3.1 '정규화 그림자' 원칙의 클라이언트판). 그림자에서는 글자 표기도 맞춘다(foldChar).
 * - 서버 오프셋(전역)은 page.startOffset + 지역 인덱스로 환산한다.
 */
import { normalizeUnicode } from 'pdfjs-dist';
import { fetchVersionPageText, type AnchorPageRects, type AnchorRectTuple, type PageTextEntry } from '../api';

export interface PageTextData {
  /** pageNo 오름차순 정렬본 */
  pages: PageTextEntry[];
  /** 로컬 연결 문자열(joined)에서 각 페이지의 시작 인덱스 */
  cum: number[];
  /** 전 페이지 텍스트 연결 */
  joined: string;
  /**
   * 서버 정본 전문: 각 쪽 글자를 그 쪽 startOffset 자리에 두고 쪽 사이를 '\n' 으로 이은 것
   * (서버 pdf/offsets.ts fullTextOf 와 같다). 전역 오프셋으로 바로 자를 수 있다.
   */
  full: string;
}

const cache = new Map<number, Promise<PageTextData>>();
const CACHE_MAX = 6;

export function loadPageText(versionId: number): Promise<PageTextData> {
  const hit = cache.get(versionId);
  if (hit) return hit;
  const p = fetchVersionPageText(versionId).then((res) => {
    const pages = [...(res.pages ?? [])].sort((a, b) => a.pageNo - b.pageNo);
    const cum: number[] = [];
    const parts: string[] = [];
    let acc = 0;
    let full = '';
    for (const pg of pages) {
      cum.push(acc);
      acc += pg.text.length;
      parts.push(pg.text);
      if (pg.startOffset > full.length) full += '\n'.repeat(pg.startOffset - full.length);
      full += pg.text;
    }
    return { pages, cum, joined: parts.join(''), full };
  });
  cache.set(versionId, p);
  // 실패 시 캐시에서 제거해 재시도 가능하게 유지
  p.catch(() => {
    if (cache.get(versionId) === p) cache.delete(versionId);
  });
  if (cache.size > CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first !== undefined && first !== versionId) cache.delete(first);
  }
  return p;
}

/** 공백(개행 포함)·제로폭 문자(U+200B~D, U+FEFF) 여부 */
const IGNORABLE_RE = /[\s\u200B-\u200D\uFEFF]/;
function isIgnorable(ch: string): boolean {
  return IGNORABLE_RE.test(ch);
}

/**
 * 화면 글자층과 서버가 저장한 쪽 글자의 표기 차이를 맞춘다 (V6-VIEWER-02). 글자층은 PDF 의 글자를 그대로 두지만, 저장 글자는
 * pdf.js 의 normalizeUnicode 를 거쳐 마이크로 기호 µ(U+00B5)가 그리스 문자 μ(U+03BC)로, 묶음 글자 ﬁ(U+FB01)가 fi 로 바뀌어
 * 있다(서버 pdf/extract.ts 의 getTextContent 기본값). NFC 는 이 글자들을 바꾸지 않으므로 같은 함수를 양쪽에 쓴 뒤 견준다.
 * 저장 글자와 오프셋은 그대로다. 한 글자가 여러 글자가 되기도 한다
 */
function foldChar(ch: string): string {
  return ch < '\u00a0' ? ch : normalizeUnicode(ch);
}

interface Shadow {
  shadow: string;
  /** shadow[i] 의 원본 인덱스 */
  map: number[];
}

function buildShadow(s: string): Shadow {
  const map: number[] = [];
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (isIgnorable(ch)) continue;
    for (const c of foldChar(ch)) {
      if (isIgnorable(c)) continue;
      out += c;
      map.push(i);
    }
  }
  return { shadow: out, map };
}

export interface QuoteMatch {
  /** joined 기준 시작(포함) */
  startLocal: number;
  /** joined 기준 끝(제외) */
  endLocal: number;
  /** 검색 구간 내 총 일치 수 */
  matches: number;
  /** 같은 문구가 여러 번 있는데 어느 것을 골랐는지 정하지 못했다 (startLocal, endLocal 은 쓰지 않는다) */
  ambiguous?: boolean;
}

/** 선택이 그 쪽 글자층(pdf.js textLayer)에서 같은 문구(공백 무시)의 몇 번째인지 */
export interface SelectionOccurrence {
  pageNo: number;
  /** 0부터 */
  index: number;
  /** 그 쪽 글자층에 있는 같은 문구의 수 */
  count: number;
}

/** 그림자 문자열에서 needle 이 시작하는 자리들 (최대 200) */
function shadowStarts(hay: string, needle: string): number[] {
  const starts: number[] = [];
  let from = 0;
  while (starts.length < 200) {
    const at = hay.indexOf(needle, from);
    if (at === -1) break;
    starts.push(at);
    from = at + 1;
  }
  return starts;
}

/**
 * 화면 선택(range)이 그 쪽 글자층에서 같은 문구의 몇 번째인지 센다 (ANC-09).
 * 같은 쪽에 같은 문구가 여러 번 있을 때 정본 글자의 몇 번째와 맞는지 정하는 데 쓴다. 글자층을 찾지 못하거나
 * 선택의 시작이 문구의 시작과 맞지 않으면 null (모른다)
 */
export function occurrenceInTextLayer(range: Range, selText: string): SelectionOccurrence | null {
  const startNode = range.startContainer;
  const startEl = startNode instanceof Element ? startNode : startNode.parentElement;
  const layer = startEl?.closest('.textLayer');
  const pageEl = layer?.closest('[data-page-number]');
  const pageNo = Number(pageEl?.getAttribute('data-page-number'));
  if (!layer || !Number.isInteger(pageNo) || pageNo < 1) return null;
  const needle = buildShadow(selText.normalize('NFC')).shadow;
  if (needle.length === 0) return null;
  // 하이라이트 층에 앱이 그린 배지의 문항 번호는 문서의 글자가 아니다. 이 층은 글자층의 끝이 아니라 가운데에도 끼므로 글자 노드마다 가린다
  let before = '';
  let all = '';
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement?.closest('.PdfHighlighter__highlight-layer')) continue;
    const t = n.textContent ?? '';
    all += t;
    if (n === range.startContainer) before += t.slice(0, range.startOffset);
    else if (range.comparePoint(n, t.length) < 0) before += t;
  }
  const startAt = buildShadow(before.normalize('NFC')).shadow.length;
  const starts = shadowStarts(buildShadow(all.normalize('NFC')).shadow, needle);
  const index = starts.indexOf(startAt);
  if (index < 0) return null;
  return { pageNo, index, count: starts.length };
}

/** 쪽 범위(1부터)의 글자와 joined 에서 그 글자가 시작하는 자리. 쪽이 하나도 없으면 null */
function pageRange(data: PageTextData, pageFrom: number, pageTo: number): { text: string; start: number } | null {
  const n = data.pages.length;
  if (n === 0) return null;
  const idxFrom = Math.min(Math.max(pageFrom - 1, 0), n - 1);
  const idxTo = Math.min(Math.max(pageTo - 1, idxFrom), n - 1);
  const start = data.cum[idxFrom] ?? 0;
  const end = idxTo + 1 < n ? (data.cum[idxTo + 1] ?? data.joined.length) : data.joined.length;
  return { text: data.joined.slice(start, end), start };
}

/**
 * 쪽을 넘겨 고른 글자와 사각형(쪽마다, 쪽 크기로 나눈 0..1). 한 쪽 안의 선택이면 null: 뷰어가 준 값을 쓴다(R2-08).
 * 뷰어는 선택 범위에 통째로 든 요소의 상자도 함께 재므로, 쪽을 넘기면 다음 쪽의 캔버스(쪽 전체)와 앞 쪽의 형광펜, 문항
 * 배지까지 사각형이 된다. Edge 137에서는 선택한 문구에도 배지의 문항 번호가 섞여, 글자층의 같은 조각에서 둘 다 구한다
 */
export function selectionAcrossPages(range: Range): { text: string; rects: AnchorPageRects[] } | null {
  const pageOf = (n: Node): Element | null | undefined =>
    (n instanceof Element ? n : n.parentElement)?.closest('[data-page-number]');
  const root = range.commonAncestorContainer;
  if (!(root instanceof Element) || pageOf(range.startContainer) === pageOf(range.endContainer)) return null;
  let text = '';
  const out: AnchorPageRects[] = [];
  for (const layer of root.querySelectorAll('.textLayer')) {
    const page = Number(pageOf(layer)?.getAttribute('data-page-number'));
    if (!Number.isInteger(page) || page < 1 || !range.intersectsNode(layer)) continue;
    const box = layer.getBoundingClientRect();
    const rects: AnchorRectTuple[] = [];
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!range.intersectsNode(n) || n.parentElement?.closest('.PdfHighlighter__highlight-layer')) continue;
      const piece = document.createRange();
      piece.setStart(n, n === range.startContainer ? range.startOffset : 0);
      piece.setEnd(n, n === range.endContainer ? range.endOffset : (n.textContent ?? '').length);
      text += piece.toString();
      for (const r of piece.getClientRects()) {
        if (r.width <= 0 || r.height <= 0) continue;
        rects.push([
          (r.left - box.left) / box.width,
          (r.top - box.top) / box.height,
          (r.right - box.left) / box.width,
          (r.bottom - box.top) / box.height,
        ]);
      }
    }
    if (rects.length > 0) out.push({ page, rects });
  }
  return { text, rects: out };
}

/**
 * 선택 텍스트를 페이지 범위 내에서 탐색.
 * 여러 건이면 화면 글자층에서 센 순번(occ)으로 고른다: 같은 쪽 하나만 골랐고 그 쪽의 일치 수가 글자층과 같을 때만.
 * 그렇지 않으면 어느 것인지 정하지 않고 ambiguous 로 돌려준다(조용히 다른 자리를 저장하지 않는다, ANC-09).
 * 예전에는 선택의 세로 위치를 쪽 글자 수에 곱한 값과 가장 가까운 후보를 골라 빈 공간이 많은 쪽에서 다른 줄이 저장됐다
 */
export function findQuoteInPages(
  data: PageTextData,
  selText: string,
  pageFrom: number,
  pageTo: number,
  occ?: SelectionOccurrence | null,
): QuoteMatch | null {
  const seg = pageRange(data, pageFrom, pageTo);
  if (!seg) return null;

  const needle = buildShadow(selText.normalize('NFC'));
  if (needle.shadow.length === 0) return null;
  const hay = buildShadow(seg.text);

  const starts = shadowStarts(hay.shadow, needle.shadow);
  if (starts.length === 0) return null;

  let best = starts[0]!; // starts.length > 0 보장
  const pageOf = (i: number): number => {
    const at = seg.start + (hay.map[i] ?? 0);
    let p = 0;
    while (p + 1 < data.pages.length && (data.cum[p + 1] ?? Infinity) <= at) p++;
    return p + 1;
  };
  const crossing =
    pageFrom === pageTo ? [] : starts.filter((s) => pageOf(s) === pageFrom && pageOf(s + needle.shadow.length - 1) === pageTo);
  if (starts.length > 1 && crossing.length === 1) {
    best = crossing[0]!; // 쪽을 넘는 문장: 첫 쪽에서 시작해 끝 쪽에서 끝나는 자리가 하나뿐이면 그 자리다
  } else if (starts.length > 1) {
    const known =
      occ != null &&
      pageFrom === pageTo &&
      occ.pageNo === pageFrom &&
      occ.count === starts.length &&
      occ.index >= 0 &&
      occ.index < starts.length;
    if (!known) return { startLocal: -1, endLocal: -1, matches: starts.length, ambiguous: true };
    best = starts[occ.index]!;
  }
  const startLocal = seg.start + (hay.map[best] ?? 0);
  const endLocal = seg.start + (hay.map[best + needle.shadow.length - 1] ?? 0) + 1;
  return { startLocal, endLocal, matches: starts.length };
}

/** 글자 정보가 없는 쪽(스캔한 쪽)에서 글자를 고르려 할 때의 안내 */
export const NO_TEXT_PAGE_MESSAGE =
  '이 쪽에는 글자 정보가 없어(스캔한 쪽) 글자를 고를 수 없습니다. 글자를 고를 수 있는 PDF로 다시 올리거나, 이 쪽을 그림 파일(png, jpg)로 올려 그림 전체를 근거로 연결하세요.';

/**
 * 고른 문구를 찾지 못한 이유 (findQuoteInPages 가 null 일 때 화면에 보인다). 스캔 이야기는 고른 쪽에 글자 정보가 없을 때만
 * 한다: 글자가 멀쩡한 쪽에서 스캔을 탓하면 사용자가 파일을 다시 만들게 된다 (V6-VIEWER-02)
 */
export function quoteMissText(data: PageTextData, selText: string, pageFrom: number, pageTo: number): string {
  const have = new Set(buildShadow(pageRange(data, pageFrom, pageTo)?.text ?? '').shadow);
  if (have.size === 0) return NO_TEXT_PAGE_MESSAGE;
  if (buildShadow(selText).shadow === '') return '빈칸만 골랐습니다. 글자가 들어가게 다시 선택하세요.';
  const missing = [...new Set(selText.normalize('NFC'))].filter((ch) => [...buildShadow(ch).shadow].some((c) => !have.has(c)));
  if (missing.length > 0) {
    const shown = `「${missing.slice(0, 5).join(' ')}」${missing.length > 5 ? ' 등' : ''}`;
    return `고른 글자 가운데 ${shown}은(는) 문서에서 읽은 글자에 없어 위치를 정하지 못했습니다. 그 글자를 빼고 다시 선택하세요.`;
  }
  return '고른 글자가 문서에서 읽은 글자와 이어지지 않아 위치를 정하지 못했습니다(표, 여러 단, 여러 쪽을 걸친 선택에서 생깁니다). 한 줄이나 한 칸씩 나누어 다시 선택하세요.';
}

/** joined 로컬 인덱스 → 페이지 배열 인덱스 (인덱스 위치를 포함하는 페이지) */
export function pageIndexAt(data: PageTextData, local: number): number {
  const { cum, pages } = data;
  let lo = 0;
  let hi = pages.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((cum[mid] ?? Infinity) <= local) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * 앵커 요청의 인용과 앞뒤 문맥(각 64자)을 서버 정본 전문의 전역 구간 [gStart, gEnd) 에서 자른다.
 * joined(쪽 구분자 없이 이은 것)에서 자르면 쪽, 슬라이드, 구간 경계를 걸친 인용의 낱말이 붙어 저장되어
 * 근거 카드, 인쇄, 내보내기에 그대로 보였다. 서버의 인용 검사는 공백을 보지 않으므로 같다.
 */
export function quoteFields(
  data: PageTextData,
  gStart: number,
  gEnd: number,
): { quoteExact: string; quotePrefix: string; quoteSuffix: string } {
  return {
    quoteExact: data.full.slice(gStart, gEnd),
    quotePrefix: data.full.slice(Math.max(0, gStart - 64), gStart),
    quoteSuffix: data.full.slice(gEnd, gEnd + 64),
  };
}

/** joined 로컬 오프셋 → 서버 전역 오프셋 (page.startOffset 기준) */
export function toGlobalOffset(data: PageTextData, local: number): number {
  const i = pageIndexAt(data, Math.max(0, Math.min(local, data.joined.length - 1)));
  return (data.pages[i]?.startOffset ?? 0) + (local - (data.cum[i] ?? 0));
}
