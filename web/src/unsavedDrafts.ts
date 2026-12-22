/**
 * 저장하지 못한 문항 입력을 이 탭이 닫힐 때까지 보관한다(sessionStorage, v1.7.2).
 *
 * 문항 화면을 떠난 뒤에 거절된 자동 저장(409), 로그인이 풀려 못 한 저장(401), 탭을 닫거나 새로 고칠 때 보내던 저장이
 * 조용히 사라지지 않게 둔다(CS-07). 전역 알림(components/UnsavedDraftNotice)이 목록을 보여 주고, 그 문항을 다시 열면
 * 문항 화면(QuestionDetail)이 가져가서 기준값과 함께 다시 저장한다: 그사이 서버 값이 바뀌었으면 409 로 비교 창이 뜬다.
 * 아직 답을 받지 못한 저장(pending)도 화면을 떠날 때 미리 둔다. 저장되면 거두고, 답을 받지 못한 채 새로 고쳤으면 알리지
 * 않고 스스로 다시 보낸다: 이미 들어갔는지, 그사이 다른 사람이 바꿨는지는 서버가 가린다(V1-EDIT-02).
 * 다른 사람이 같은 탭에서 로그인해도 보이지 않게 사용자 id 를 함께 적는다.
 */
import { ApiError, ConflictError, type ChoiceValue, type QuestionPatch, type SeenScore, type SentChoice, type SentText } from './api';

export type UnsavedTextField = 'findingsText' | 'answerPlain';
/** 고르는 칸: 점수(선택과 점수를 한 값으로 본다)와 검토완료 */
export type UnsavedChoiceField = 'score' | 'reviewed';
export type UnsavedField = UnsavedTextField | UnsavedChoiceField | 'mode';

/**
 * conflict: 다른 사용자가 먼저 저장(409), auth: 로그인이 풀림(401), switched: 이 탭의 계정이 바뀜(412), error: 그 밖의 오류,
 * pending: 보내는 중(아직 답을 받지 못함)
 */
export type UnsavedReason = 'conflict' | 'auth' | 'switched' | 'error' | 'pending';

export interface UnsavedDraft {
  userId: number;
  qid: number;
  questionNo: string;
  field: UnsavedField;
  /** 저장하지 못한 글. 점수, 검토완료, 채점 방식은 알림에 보여 줄 고른 값(예: '예 3점') */
  text: string;
  /** 이 글이 기준으로 삼은 서버 값. 다시 저장할 때 함께 보내 그사이 바뀌었으면 409 가 되게 한다 */
  base: string | null;
  /** 이 글을 포함해, 보냈지만 답을 받지 못한 글들. 다시 저장할 때 함께 보내 내 앞 저장을 남의 저장으로 여기지 않게 한다 */
  sent: SentText[];
  /** 점수, 검토완료: 고른 값의 저장 본문과, 글의 base, sent 와 같은 뜻의 두 값, 고를 때 본 문항과 점수 */
  choice?: {
    fields: Omit<QuestionPatch, 'rowVersion'>;
    base: ChoiceValue;
    sent: SentChoice[];
    questionHash: string;
    seen?: SeenScore;
  };
  /** 보관할 때 화면이 알던 판 */
  rowVersion: number;
  reason: UnsavedReason;
  /** 보관한 때(ISO) */
  at: string;
}

export const UNSAVED_FIELD_LABEL: Record<UnsavedField, string> = {
  findingsText: '지적/권장사항',
  answerPlain: '답변',
  score: '점수',
  reviewed: '검토완료',
  mode: '채점 방식',
};

/** 알림 문장용(목적격 조사까지) */
export const UNSAVED_FIELD_OBJECT: Record<UnsavedField, string> = {
  findingsText: '지적/권장사항을',
  answerPlain: '답변을',
  score: '점수를',
  reviewed: '검토완료를',
  mode: '채점 방식을',
};

/** 글 칸인가. 저장하지 못한 글은 칸에 되살려 다시 저장하고, 점수, 검토완료, 채점 방식은 다시 고르게 한다 */
export function isTextField(field: UnsavedField): field is UnsavedTextField {
  return field === 'findingsText' || field === 'answerPlain';
}

export const UNSAVED_REASON_TEXT: Record<UnsavedReason, string> = {
  conflict: '다른 사용자가 먼저 저장했습니다.',
  auth: '로그인이 풀려 저장하지 못했습니다.',
  switched: '다른 탭에서 로그인 계정이 바뀌었습니다.',
  error: '저장 중 오류가 났습니다.',
  pending: '저장이 끝나기 전에 화면을 떠났습니다.',
};

/** 저장 요청이 실패한 까닭 */
export function unsavedReasonOf(e: unknown): UnsavedReason {
  if (e instanceof ConflictError) return 'conflict';
  const status = e instanceof ApiError ? e.status : 0;
  return status === 401 ? 'auth' : status === 412 ? 'switched' : 'error';
}

/** 글 칸 저장의 본문. 기준값과 답을 받지 못한 앞 저장을 함께 싣는다: 서버가 이것으로 충돌인지 가린다 */
export function textSavePatch(
  field: UnsavedTextField,
  text: string,
  base: string | null,
  sent: SentText[],
): Omit<QuestionPatch, 'rowVersion'> {
  const value = text === '' ? null : text;
  const unanswered = sent.length > 0 ? sent : undefined;
  return field === 'findingsText'
    ? { findingsText: value, baseFindingsText: base, sentFindingsText: unanswered }
    : { answerPlain: value, baseAnswerPlain: base, sentAnswerPlain: unanswered };
}

/** 점수, 검토완료 저장에 함께 싣는 기준값과 답을 받지 못한 앞 값들. 앞 저장의 답(새 판)을 모를 때 싣는다 */
export function choiceBasePatch(
  field: UnsavedChoiceField,
  base: ChoiceValue,
  sent: SentChoice[],
): Omit<QuestionPatch, 'rowVersion'> {
  const unanswered = sent.length > 0 ? sent : undefined;
  return field === 'score'
    ? {
        baseAnswerChoice: base.answerChoice,
        baseScore: base.score,
        baseScoreAutofilled: base.scoreAutofilled,
        sentScores: unanswered,
      }
    : { baseReviewed: base.reviewed, sentReviewed: unanswered };
}

/** 보관분을 다시 저장할 때의 본문. 스스로 다시 보낼 수 없는 것(채점 방식)이면 null */
export function resendPatch(d: UnsavedDraft): Omit<QuestionPatch, 'rowVersion'> | null {
  if (isTextField(d.field)) return textSavePatch(d.field, d.text, d.base, d.sent);
  if (d.field === 'mode' || !d.choice) return null;
  const { fields, base, sent, questionHash, seen } = d.choice;
  return { ...fields, ...choiceBasePatch(d.field, base, sent), questionHash, ...seen };
}

const KEY = 'cwb-unsaved-drafts';
const listeners = new Set<() => void>();

/** 보관 목록 하나를 읽는다(문항 입력은 KEY, 자유형식 문서는 unsavedRichDocs.ts) */
export function readParked<T>(key: string): T[] {
  try {
    const raw = sessionStorage.getItem(key);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** 보관 목록을 바꾸고 알림(subscribeUnsaved)에 알린다 */
export function writeParked<T>(key: string, list: T[]): void {
  try {
    if (list.length === 0) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(list));
  } catch {
    // 저장 공간을 쓸 수 없으면 보관하지 못한다(화면의 오류 표시는 그대로 남는다)
  }
  for (const fn of listeners) fn();
}

const readAll = (): UnsavedDraft[] => readParked<UnsavedDraft>(KEY);
const writeAll = (list: UnsavedDraft[]): void => writeParked(KEY, list);

const sameSlot = (a: UnsavedDraft, userId: number, qid: number, field: UnsavedField) =>
  a.userId === userId && a.qid === qid && a.field === field;

/** 이 사용자의 보관 목록 */
export function listUnsaved(userId: number): UnsavedDraft[] {
  return readAll().filter((d) => d.userId === userId);
}

/** 보관한다. 같은 사용자, 문항, 칸의 이전 것은 새것으로 바꾼다 */
export function putUnsaved(d: UnsavedDraft): void {
  writeAll([...readAll().filter((x) => !sameSlot(x, d.userId, d.qid, d.field)), d]);
}

/** 같은 칸에 나중에 둔 것이 아니라 바로 그 보관분인가 */
const sameDraft = (x: UnsavedDraft, d: UnsavedDraft) => sameSlot(x, d.userId, d.qid, d.field) && x.at === d.at;

/** 아직 보관돼 있는가(저장돼 거뒀거나, 문항 화면이 꺼내 갔거나, 새것으로 바뀌었으면 아니다) */
export function isParked(d: UnsavedDraft): boolean {
  return readAll().some((x) => sameDraft(x, d));
}

/** 아직 보관돼 있으면 그 까닭을 바꾼다 */
export function markUnsaved(d: UnsavedDraft, reason: UnsavedReason): void {
  if (isParked(d)) writeAll(readAll().map((x) => (sameDraft(x, d) ? { ...x, reason } : x)));
}

/** 이 문항의 보관분을 꺼낸다(목록에서 지운다) */
export function takeUnsaved(userId: number, qid: number): UnsavedDraft[] {
  const all = readAll();
  const mine = all.filter((x) => x.userId === userId && x.qid === qid);
  if (mine.length > 0) writeAll(all.filter((x) => !mine.includes(x)));
  return mine;
}

/** 지운다. text 를 주면 보관한 글이 그 글과 같을 때만 지운다(그 글이 저장된 뒤) */
export function dropUnsaved(userId: number, qid: number, field: UnsavedField, text?: string | null): void {
  const all = readAll();
  const next = all.filter(
    (x) => !(sameSlot(x, userId, qid, field) && (text === undefined || x.text === (text ?? ''))),
  );
  if (next.length !== all.length) writeAll(next);
}

/** 목록이 바뀔 때 부른다. 돌려준 함수로 그만 듣는다 */
export function subscribeUnsaved(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
