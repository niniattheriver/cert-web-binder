/**
 * 저장하지 못한 입력 알림(v1.7.2, CS-07): 문항의 입력(unsavedDrafts.ts)과 자유형식 문서(unsavedRichDocs.ts).
 * 화면을 떠난 뒤 거절된 저장, 로그인이 풀려 못 한 저장 등을 화면 아래에 띄운다.
 * [문항 열기]를 누르면 그 문항을 열고, 문항 화면이 보관한 글을 칸에 되살려 다시 저장한다(그사이 바뀌었으면 비교 창).
 * [문서 열기]도 같다: 편집기가 내용을 되살려 다시 저장하고, 그사이 바뀌었으면 충돌 안내에서 고르게 한다.
 * 지금 열려 있는 그 문항, 그 문서의 것은 그 화면이 직접 다루므로 여기서는 보이지 않는다.
 * 답을 받지 못한 채 새로 고치거나 떠난 저장(pending)은 여기서 스스로 다시 보내고, 안 될 때만 알린다(V1-EDIT-02).
 */
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { patchQuestion, type QuestionPatch } from '../api';
import { useAuth } from '../auth';
import { cutOffByLeaving, enqueueSave } from '../saveQueue';
import {
  dropUnsaved,
  isParked,
  isTextField,
  listUnsaved,
  markUnsaved,
  resendPatch,
  subscribeUnsaved,
  UNSAVED_FIELD_LABEL,
  UNSAVED_FIELD_OBJECT,
  UNSAVED_REASON_TEXT,
  unsavedReasonOf,
  type UnsavedDraft,
} from '../unsavedDrafts';
import {
  dropUnsavedDoc,
  isPendingDoc,
  listUnsavedDocs,
  markUnsavedDoc,
  sendRichDoc,
  settleUnsavedDoc,
  type UnsavedRichDoc,
} from '../unsavedRichDocs';

/** 인쇄 화면과 떼어 낸 근거자료 창에는 알림을 띄우지 않는다 */
const isSideWindow = (pathname: string) => pathname.startsWith('/print') || pathname.startsWith('/pane-window');

/** 지난 화면이 답을 받지 못하고 떠난 입력을 다시 보낸다. 이미 들어갔는지, 그사이 다른 사람이 바꿨는지는 서버가 가린다 */
function resend(d: UnsavedDraft): void {
  if (!resendPatch(d)) return;
  enqueueSave(`resend:${d.qid}:${d.field}`, async () => {
    if (!isParked(d)) return; // 차례를 기다리는 사이 문항 화면이 저장했거나 가져갔다
    // 검토완료는 저장이 확인되지 않은 점수와 한 번에 보낸다(문항 화면의 saveChoice 와 같다)
    const score = listUnsaved(d.userId).find((x) => d.field === 'reviewed' && x.qid === d.qid && x.field === 'score');
    const drafts = score ? [score, d] : [d];
    if (score?.choice?.questionHash !== undefined && score.choice.questionHash !== d.choice?.questionHash) {
      // 정정되기 전 문항에서 고른 점수다: 지금 문항에 저장하지 않고 둘 다 다시 고르게 한다(G2-3)
      for (const x of drafts) markUnsaved(x, 'conflict');
      return;
    }
    const body: QuestionPatch = Object.assign({ rowVersion: d.rowVersion }, ...drafts.map(resendPatch));
    try {
      await patchQuestion(d.qid, body, { keepalive: true });
      for (const x of drafts) dropUnsaved(x.userId, x.qid, x.field, x.text);
    } catch (e) {
      if (cutOffByLeaving(e)) return; // 또 떠났다: 다음에 다시 보낸다
      for (const x of drafts) markUnsaved(x, unsavedReasonOf(e));
    }
  });
}

/** 답을 받지 못한 자유형식 문서 저장을 다시 보낸다. 이미 들어간 내용이면 거두기만 한다(sendRichDoc) */
function resendDoc(d: UnsavedRichDoc): void {
  enqueueSave(`resend:rich:${d.docId}`, async () => {
    if (!isPendingDoc(d)) return; // 차례를 기다리는 사이 저장됐거나 편집기가 가져갔다
    try {
      settleUnsavedDoc(d, await sendRichDoc(d, d.rowVersion));
    } catch (e) {
      if (cutOffByLeaving(e)) return;
      markUnsavedDoc(d, unsavedReasonOf(e), d.rowVersion);
    }
  });
}

export default function UnsavedDraftNotice() {
  const { user, switchedTo, logoutFailed } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [, setTick] = useState(0);
  useEffect(() => subscribeUnsaved(() => setTick((n) => n + 1)), []);

  // 앱이 떠서 누구인지 알게 된 때와 화면을 옮길 때 다시 보낸다. 지금 여는 문항의 것은 문항 화면이 가져가 되살린다
  const userId = user?.id ?? null;
  useEffect(() => {
    if (userId == null || isSideWindow(pathname)) return;
    for (const d of listUnsaved(userId)) {
      if (d.reason === 'pending' && pathname !== `/q/${d.qid}`) resend(d);
    }
    for (const d of listUnsavedDocs(userId)) {
      if (d.reason === 'pending' && pathname !== `/rich/${d.docId}`) resendDoc(d);
    }
  }, [userId, pathname]);

  // 다른 계정으로 바뀌었거나 로그아웃하지 못해 잠긴 화면에는 띄우지 않는다: 이 PC 앞의 다른 사람이 이전 계정의 글을 버릴 수
  // 있었다(V1-EDIT-04, PRE-16)
  if (!user || switchedTo || logoutFailed || pathname.startsWith('/login') || isSideWindow(pathname)) return null;
  const items = listUnsaved(user.id).filter((d) => d.reason !== 'pending' && pathname !== `/q/${d.qid}`);
  const docs = listUnsavedDocs(user.id).filter((d) => d.reason !== 'pending' && pathname !== `/rich/${d.docId}`);
  if (items.length === 0 && docs.length === 0) return null;

  const discard = (d: UnsavedDraft) => {
    const what = isTextField(d.field) ? `${UNSAVED_FIELD_LABEL[d.field]} 글을` : `「${d.text}」을(를)`;
    if (!window.confirm(`「${d.questionNo}」에서 저장하지 못한 ${what} 버릴까요?`)) return;
    dropUnsaved(d.userId, d.qid, d.field);
  };
  const discardDoc = (d: UnsavedRichDoc) => {
    if (window.confirm(`자유형식 문서 「${d.title}」에서 저장하지 못한 내용을 버릴까요?`)) dropUnsavedDoc(d);
  };

  return (
    <div className="unsaved-notice" role="alert" aria-label="저장하지 못한 입력">
      {items.map((d) => (
        <div key={`${d.qid}:${d.field}`} className="unsaved-notice-row">
          <span className="unsaved-notice-text">
            「{d.questionNo}」 {UNSAVED_FIELD_OBJECT[d.field]} 저장하지 못했습니다: {UNSAVED_REASON_TEXT[d.reason]}{' '}
            {isTextField(d.field)
              ? '문항을 열면 그 글을 칸에 되살려 다시 저장합니다.'
              : `문항을 열어 「${d.text}」을(를) 다시 골라 주세요.`}
          </span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => navigate(`/q/${d.qid}`)}>
            문항 열기
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => discard(d)}>
            버리기
          </button>
        </div>
      ))}
      {docs.map((d) => (
        <div key={`rich:${d.docId}`} className="unsaved-notice-row">
          <span className="unsaved-notice-text">
            자유형식 문서 「{d.title}」의 내용을 저장하지 못했습니다: {UNSAVED_REASON_TEXT[d.reason]} 문서를 열면 그 내용을 되살려 다시
            저장합니다.
          </span>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => navigate(`/rich/${d.docId}${d.questionId != null ? `?question=${d.questionId}` : ''}`)}
          >
            문서 열기
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => discardDoc(d)}>
            버리기
          </button>
        </div>
      ))}
    </div>
  );
}
