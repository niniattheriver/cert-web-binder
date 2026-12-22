/**
 * 저장하지 못한 자유형식 문서 내용을 이 탭이 닫힐 때까지 보관한다(sessionStorage, v1.7.2). 문항의 글(unsavedDrafts.ts)과 같은 방식이다.
 *
 * 편집기(RichEditor)를 떠나거나 로그아웃할 때 저장이 확인되지 않은 내용을 두고, 저장되면 거둔다. 다른 사용자가 먼저 저장해
 * 거절됐거나(409) 로그인이 풀려 못 한 저장(401)은 전역 알림(components/UnsavedDraftNotice)이 알린다. 그 문서를 다시 열면 편집기가
 * 내용을 되살려 다시 저장하고, 그사이 서버의 문서가 바뀌었으면 충돌 안내에서 고르게 한다.
 */
import type { JSONContent } from '@tiptap/react';
import { ConflictError } from './api';
import { fetchRichDoc, updateRichDoc, type RichDocFull, type RichDocSplit } from './api-rich';
import { sanitizeRichContent } from './components/RichEditor/sanitize';
import { readParked, writeParked, type UnsavedReason } from './unsavedDrafts';

export interface UnsavedRichDoc {
  userId: number;
  docId: number;
  /** 고치던 연도의 문항: 그 연도가 이 문서를 더는 쓰지 않으면 이 문항에서 지금 쓰는 문서를 연다. 없으면 null */
  questionId: number | null;
  /** 앞뒤 빈칸을 뺀 제목(서버가 저장하는 모습) */
  title: string;
  contentJson: JSONContent;
  contentPlain: string;
  /** 고치던 연도(주기 id) */
  cycleId: number | null;
  /** 고칠 때 그 연도의 문항이 이 문서를 쓰고 있었는가 */
  linked: boolean;
  /** 이 내용이 기준으로 삼은 판 */
  rowVersion: number;
  reason: UnsavedReason;
}

const KEY = 'cwb-unsaved-richdocs';
const read = (): UnsavedRichDoc[] => readParked<UnsavedRichDoc>(KEY);
const write = (list: UnsavedRichDoc[]): void => writeParked(KEY, list);

const sameDoc = (a: UnsavedRichDoc, b: { userId: number; docId: number }) => a.userId === b.userId && a.docId === b.docId;

/** 같은 연도의 바로 그 내용인가 */
const sameContent = (a: UnsavedRichDoc, b: UnsavedRichDoc) =>
  a.cycleId === b.cycleId && a.title === b.title && JSON.stringify(a.contentJson) === JSON.stringify(b.contentJson);

/** 그 연도의 문항이 이 문서를 쓰는가. 연도가 없으면 따지지 않는다 */
export const usesDoc = (doc: RichDocFull, cycleId: number | null): boolean =>
  cycleId == null || doc.questions.some((q) => q.cycleId === cycleId);

/**
 * 고치던 연도의 근거가 이미 이 내용인가. 문서가 연도별로 나뉘었거나 연결이 모두 풀려 그 연도가 이 문서를 더는 쓰지 않으면, 내용이
 * 같아도 그 연도의 근거가 아니다(처음부터 어느 문항에도 이어지지 않은 문서는 연도를 보지 않는다, G2-13). 서버는 링크와 표의 속성을 고쳐 담으므로(sanitize.ts 와 같은 규칙) 고친
 * 모습과 견준다
 */
export function isStoredRichDoc(server: RichDocFull, d: UnsavedRichDoc): boolean {
  if ((d.linked || server.questions.length > 0) && !usesDoc(server, d.cycleId)) return false;
  return server.title === d.title && server.contentJson === JSON.stringify(sanitizeRichContent(d.contentJson));
}

/** 이 사용자의 보관 목록 */
export function listUnsavedDocs(userId: number): UnsavedRichDoc[] {
  return read().filter((d) => d.userId === userId);
}

/** 보관한다. 같은 사용자, 같은 문서의 이전 것은 새것으로 바꾼다 */
export function putUnsavedDoc(d: UnsavedRichDoc): void {
  write([...read().filter((x) => !sameDoc(x, d)), d]);
}

/** 이 문서의 보관분을 꺼낸다(목록에서 지운다) */
export function takeUnsavedDoc(userId: number, docId: number): UnsavedRichDoc | null {
  const all = read();
  const mine = all.find((x) => sameDoc(x, { userId, docId }));
  if (mine) write(all.filter((x) => x !== mine));
  return mine ?? null;
}

/** 이 내용이 아직 답을 받지 못한 채 보관돼 있는가(저장돼 거뒀거나, 편집기가 꺼내 갔거나, 거절됐으면 아니다) */
export function isPendingDoc(d: UnsavedRichDoc): boolean {
  return read().some((x) => sameDoc(x, d) && x.reason === 'pending' && sameContent(x, d));
}

/** 이 내용이 아직 보관돼 있으면 저장하지 못한 까닭과, 다시 저장할 때 기준으로 삼을 판을 적는다 */
export function markUnsavedDoc(d: UnsavedRichDoc, reason: UnsavedReason, rowVersion: number): void {
  const all = read();
  if (!all.some((x) => sameDoc(x, d) && sameContent(x, d))) return;
  write(all.map((x) => (sameDoc(x, d) ? { ...x, reason, rowVersion } : x)));
}

/** 이 내용을 거둔다(저장됐거나 사용자가 버렸다). 더 나중에 적은 내용이 보관돼 있으면 그대로 둔다 */
export function dropUnsavedDoc(d: UnsavedRichDoc): void {
  const all = read();
  const next = all.filter((x) => !(sameDoc(x, d) && sameContent(x, d)));
  if (next.length !== all.length) write(next);
}

/**
 * 화면을 떠난 뒤 저장된 내용을 거둔다. 그사이 연결이 모두 풀려 어느 문항에도 보이지 않는 문서에 들어갔으면 거두지 않고 알린다.
 * 기준 판은 옛것으로 둔다: 다시 열면 서버가 거절하며 문항을 열 링크를 보인다
 */
export function settleUnsavedDoc(d: UnsavedRichDoc, saved: RichDocFull): void {
  if (d.linked && !usesDoc(saved, d.cycleId)) markUnsavedDoc(d, 'conflict', d.rowVersion);
  else dropUnsavedDoc(d);
}

/** 읽는 중인 문서와, 그사이 답이 온 그 문서의 저장 */
const reading = new Set<{ docId: number; saved: RichDocFull | null }>();

/** 문서를 읽는다. 저장하기 전에 읽은 문서가 저장의 답보다 늦게 오면 옛 내용이다: 그때는 저장의 답을 준다(api.ts 의 fetchQuestion 과 같다) */
export async function readRichDoc(docId: number): Promise<RichDocFull> {
  const r = { docId, saved: null as RichDocFull | null };
  reading.add(r);
  try {
    const d = await fetchRichDoc(docId);
    return r.saved && r.saved.rowVersion > d.rowVersion ? r.saved : d;
  } finally {
    reading.delete(r);
  }
}

/**
 * 이 내용을 rowVersion 판에 저장한다. 판이 올라갔어도 그 연도의 근거가 이미 이 내용이면 저장된 것으로 본다: 앞서 보낸 저장이 답을
 * 받지 못했을 뿐이다
 */
export async function sendRichDoc(
  d: UnsavedRichDoc,
  rowVersion: number,
): Promise<RichDocFull & { split?: RichDocSplit | null }> {
  try {
    const saved = await updateRichDoc(d.docId, {
      rowVersion,
      title: d.title,
      contentJson: d.contentJson,
      contentPlain: d.contentPlain,
      ...(d.cycleId != null ? { cycleId: d.cycleId } : {}),
    });
    for (const r of reading) if (r.docId === d.docId) r.saved = saved;
    return saved;
  } catch (e) {
    const server = e instanceof ConflictError ? (e.server as RichDocFull | null) : null;
    if (server && isStoredRichDoc(server, d)) return server;
    throw e;
  }
}
