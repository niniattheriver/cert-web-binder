/**
 * 뷰어 팝오버의 '이 근거를 인용한 문항': 연도 표시, 보이는 순서, 연결 해제 확인 문구 (PDF, Office, 그림 뷰어 공용)
 *
 * 이월된 문항은 번호와 본문이 같아 연도 없이는 두 줄을 구별할 수 없다(UI-01). 그래서 문항마다 연도를 늘 함께 보이고,
 * 연결 해제는 연도를 넣은 확인을 받은 뒤에만 한다. 같은 번호의 다른 연도 문항 연결은 남는다고 함께 알린다.
 */
import { ApiError, type AnchorQuestionRef } from '../api';
import { errorMessage } from '../util';

/** 문항의 연도 표시: '2027년', 연도가 없는 옛 주기는 주기 이름, 둘 다 없으면 빈 문자열 */
export function questionYearLabel(q: Pick<AnchorQuestionRef, 'year' | 'cycleName'>): string {
  if (q.year != null) return `${q.year}년`;
  return q.cycleName?.trim() ?? '';
}

/** 배지에서 같은 번호의 기관 문항과 연습 문항을 한 건으로 합치지 않는다. */
export function shortQuestionLabel(q: AnchorQuestionRef): string {
  return q.year == null && q.cycleName === '연습용 예시' ? `${q.cycleName} ${q.questionNo}` : q.questionNo;
}

/** 「번호」(연도): 확인 창과 알림에 쓰는 문항 이름 */
export function questionWithYear(q: AnchorQuestionRef): string {
  const y = questionYearLabel(q);
  return y ? `「${q.questionNo}」(${y})` : `「${q.questionNo}」`;
}

/**
 * 보이는 순서: 지금 연결하고 있는 문항(contextQuestionId)과 같은 연도가 먼저, 그다음 최신 연도부터.
 * 같은 연도 안에서는 서버 순서(근거 칩 순서) 그대로다
 */
export function orderLinkedQuestions(
  questions: AnchorQuestionRef[],
  contextQuestionId?: number | null,
): AnchorQuestionRef[] {
  const ctx = contextQuestionId != null ? questions.find((q) => q.id === contextQuestionId) : undefined;
  const ctxCycle = ctx?.cycleId ?? null;
  return questions
    .map((q, i) => ({ q, i }))
    .sort((a, b) => {
      const ra = ctxCycle != null && a.q.cycleId === ctxCycle ? 0 : 1;
      const rb = ctxCycle != null && b.q.cycleId === ctxCycle ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const ya = a.q.year ?? 0;
      const yb = b.q.year ?? 0;
      if (ya !== yb) return yb - ya;
      return a.i - b.i;
    })
    .map((x) => x.q);
}

/**
 * 연결 해제 확인 문구.
 * @param all 이 근거에 걸린 문항 전체 (같은 번호의 다른 연도 문항이 있는지, 마지막 연결인지 본다)
 * @param mark 마지막 연결을 풀 때 함께 지워지는 표시 이름 (예: '문서의 하이라이트', '그림의 근거 표시')
 */
export function unlinkConfirmText(all: AnchorQuestionRef[], q: AnchorQuestionRef, mark: string): string {
  const lines = [`${questionWithYear(q)} 문항과 이 근거의 연결을 해제할까요?`];
  const sameNoOtherYears = [
    ...new Set(
      all
        .filter((o) => o.id !== q.id && o.questionNo === q.questionNo)
        .map((o) => questionYearLabel(o))
        .filter((y) => y !== ''),
    ),
  ];
  if (sameNoOtherYears.length > 0) {
    lines.push(`같은 번호의 ${sameNoOtherYears.join(', ')} 문항 연결은 그대로 남습니다.`);
  }
  if (all.length <= 1) {
    lines.push(`이 근거를 쓰는 문항은 이 문항뿐이라 해제하면 ${mark}도 함께 지워집니다.`);
  }
  return lines.join('\n');
}

/**
 * 새 위치 지정 안내줄: 옛 인용과, 새 위치가 적용되는 문항(연도 포함)을 먼저 보인다 (ANC-02).
 * 여러 문항이 같은 근거를 쓰면 모두에 적용된다는 것을 고르기 전에 알린다
 */
export function relocateBarText(t: { quote: string | null; questions: AnchorQuestionRef[] }): string {
  const quote = (t.quote ?? '').replace(/\s+/g, ' ').trim();
  const shown = quote.length > 40 ? `${quote.slice(0, 40)}…` : quote;
  const names = orderLinkedQuestions(t.questions).map((q) => questionWithYear(q));
  const scope =
    names.length === 0
      ? ''
      : names.length === 1
        ? ` 새 위치는 ${names[0]} 문항의 근거가 됩니다.`
        : ` 새 위치는 이 근거를 쓰는 문항 ${names.length}개(${names.join(', ')})에 모두 적용됩니다.`;
  return `확인 필요 근거${shown ? ` “${shown}”` : ''}의 새 위치를 드래그해 고르세요.${scope}`;
}

/**
 * 연결 모드 안내줄 덧말 (ANC-02): 고른 문항이 이 버전에서 위치 확인이 필요한 근거를 쓰고 있으면, 새로 끌어 잇는 대신
 * 오른쪽 목록의 [새 위치 지정]을 쓰라고 알린다. 새로 이으면 옛 근거가 확인 필요 목록과 검색에 그대로 남는다
 */
export function pendingAnchorHint(
  anchors: { status: string; questions: { id: number }[] }[] | null,
  questionId: number | undefined,
): string | null {
  if (!anchors || questionId == null) return null;
  const n = anchors.filter(
    (a) => (a.status === 'needs_review' || a.status === 'unresolved') && a.questions.some((q) => q.id === questionId),
  ).length;
  if (n === 0) return null;
  return (
    `이 문항에는 위치 확인이 필요한 근거가 ${n}건 있습니다: 같은 근거의 새 위치라면 오른쪽 목록의 [새 위치 지정]으로 고르세요` +
    '(새로 이으면 옛 근거가 확인 필요에 남습니다).'
  );
}

/** 연결 변경 요청이 거절됐을 때 서버가 준 이유 (409 도 서버 문장을 쓴다) */
export function linkErrorText(e: unknown): string {
  if (e instanceof ApiError && typeof e.body?.details === 'string' && e.body.details.trim() !== '') {
    return e.body.details;
  }
  return errorMessage(e);
}
