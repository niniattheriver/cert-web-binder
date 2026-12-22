/**
 * 자유형식 문서 JSON 속성의 허용 목록 (AS-07, AS-08, AS-09). 서버(server/src/richdocs/service.ts sanitizeRichDocContent)와
 * 같은 규칙이다. 서버가 저장할 때 고쳐 담지만, 그 전에 저장된 문서도 안전하게 그리도록 편집기에 넣기 전에 한 번 더 고친다.
 * - 표 칸 align: left, center, right, justify 만. 편집기(Tiptap)는 이 값을 style 의 text-align 에 그대로 이어 붙인다
 * - colspan, rowspan: 1..100 정수(병합 수만큼 열을 만들므로 큰 값 하나로 탭이 멈춘다). colwidth: 숫자 배열만
 * - 링크: http(s), mailto 주소만. rel 은 늘 RICH_LINK_REL, class 는 없음, target 은 _blank 또는 없음
 * - 코드 블록 language: 짧은 이름만(class 이름으로 그려진다)
 * 편집 화면의 링크 열기와 붙여 넣는 링크 속성도 여기서 다룬다.
 */
import type { JSONContent } from '@tiptap/react';
import type { EditorView } from '@tiptap/pm/view';

const CELL_ALIGNS = new Set(['left', 'center', 'right', 'justify']);
export const MAX_CELL_SPAN = 100;
const MAX_COL_WIDTH = 10000;
export const RICH_LINK_REL = 'noopener noreferrer nofollow';
const LINK_HREF_RE = /^(?:https?:\/\/|mailto:)/i;
const CODE_LANGUAGE_RE = /^[A-Za-z0-9_+#.-]{1,40}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v != null && typeof v === 'object' && !Array.isArray(v);

/** 링크로 열 수 있는 주소인가: http(s), mailto 만 */
export function isAllowedLinkHref(href: unknown): href is string {
  return typeof href === 'string' && LINK_HREF_RE.test(href);
}

function cellSpan(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), MAX_CELL_SPAN);
}

function sanitizeCellAttrs(a: Obj): void {
  if ('align' in a && a.align !== null && !(typeof a.align === 'string' && CELL_ALIGNS.has(a.align))) a.align = null;
  for (const k of ['colspan', 'rowspan'] as const) if (k in a) a[k] = cellSpan(a[k]);
  if ('colwidth' in a && a.colwidth !== null) {
    const w = a.colwidth;
    const ok =
      Array.isArray(w) &&
      w.length <= MAX_CELL_SPAN &&
      w.every((x) => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= MAX_COL_WIDTH);
    if (!ok) a.colwidth = null;
  }
}

/** 링크 표시 하나를 고친다. 받을 수 없는 주소면 false(표시를 떼고 글자만 남긴다) */
function sanitizeLinkMark(m: Obj): boolean {
  const a = isObj(m.attrs) ? m.attrs : null;
  if (!a || !isAllowedLinkHref(a.href)) return false;
  if ('target' in a && a.target !== null && a.target !== '_blank') a.target = '_blank';
  if ('rel' in a) a.rel = RICH_LINK_REL;
  if ('class' in a) a.class = null;
  if ('title' in a && a.title !== null && !(typeof a.title === 'string' && a.title.length <= 500)) a.title = null;
  return true;
}

/** 저장된 문서 JSON 을 허용 목록에 맞춘 사본을 돌려준다(원본은 바꾸지 않는다) */
export function sanitizeRichContent(doc: JSONContent): JSONContent {
  const root = JSON.parse(JSON.stringify(doc)) as JSONContent;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!isObj(n)) continue;
    const attrs = isObj(n.attrs) ? n.attrs : null;
    if (attrs && (n.type === 'tableCell' || n.type === 'tableHeader')) sanitizeCellAttrs(attrs);
    if (attrs && n.type === 'codeBlock' && 'language' in attrs && attrs.language !== null) {
      if (!(typeof attrs.language === 'string' && CODE_LANGUAGE_RE.test(attrs.language))) attrs.language = null;
    }
    if (Array.isArray(n.marks)) {
      n.marks = n.marks.filter((m: unknown) => {
        if (!isObj(m)) return true;
        // ProseMirror 는 표시 type 을 이름으로 찾을 때 문자열로 바꾼다(['link'] 도 링크가 된다)
        if (m.type !== undefined && typeof m.type !== 'string') m.type = String(m.type);
        return m.type === 'link' ? sanitizeLinkMark(m) : true;
      });
    }
    if (Array.isArray(n.content)) for (const c of n.content) stack.push(c);
  }
  return root;
}

/**
 * 붙여 넣거나 끌어 놓는 HTML 의 링크에서 rel, class, target, style 을 지운다. 편집기 기본값(새 탭, RICH_LINK_REL)으로
 * 다시 채워진다. 지울 것이 없으면 받은 HTML 을 그대로 돌려준다.
 */
export function stripPastedLinkAttrs(html: string): string {
  const SEL = 'a[rel], a[class], a[target], a[style]';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const links = doc.querySelectorAll(SEL);
  if (links.length === 0) return html;
  links.forEach((a) => {
    for (const name of ['rel', 'class', 'target', 'style']) a.removeAttribute(name);
  });
  return doc.body.innerHTML;
}

/**
 * 편집 화면에서 링크를 누르면 새 창으로 연다. 새 창이 이 창을 건드리지 못하게 noopener, noreferrer 로 연다(AS-09).
 * Tiptap 링크의 기본 열기(openOnClick)는 이 인자 없이 window.open 을 불러서 끄고 이것을 쓴다.
 */
export function openLinkSafely(view: EditorView, event: MouseEvent): boolean {
  if (event.button !== 0 || !view.editable) return false;
  const target = event.target instanceof Element ? event.target : null;
  const a = target?.closest('a');
  if (!a || !view.dom.contains(a)) return false;
  const href = a.getAttribute('href');
  if (!isAllowedLinkHref(href)) return false;
  window.open(href, '_blank', 'noopener,noreferrer');
  return true;
}
