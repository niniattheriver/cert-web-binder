/**
 * 번호 검색의 안내와 후보 구분: 옴니박스(Omnibox)와 문항 고르기(QuestionPicker)가 함께 쓴다.
 * 바로 이동(fastpath)이 없는 이유는 셋이다: 그 연도에 없는 번호, 여럿인 뒷번호, 여러 분야에 있는 같은 번호(R2-24).
 */
import type { SearchResponse } from './api';

/** 입력한 번호와 완전히 같은 번호의 문항인가 (여러 분야에 같은 번호가 있을 때의 후보, 뒷번호만 같은 후보와 구분) */
export function isSameNumber(result: SearchResponse, questionNo: string): boolean {
  return result.number?.kind === 'full' && result.number.canonical === questionNo;
}

/** 번호 검색에서 바로 이동할 문항을 정하지 못했을 때의 안내 (바로 이동이 있거나 번호가 아니면 null) */
export function numberNotice(result: SearchResponse | null): string | null {
  if (!result?.number || result.fastpath) return null;
  const { kind, canonical } = result.number;
  const similar = result.similar ?? [];
  const where = result.cycle?.name ?? '이 연도';
  if (kind === 'suffix') {
    return similar.length > 0 ? `뒷번호 ${canonical} 문항이 여럿입니다. 확인하고 고르세요.` : null;
  }
  if (similar.some((q) => isSameNumber(result, q.questionNo))) {
    return `${canonical} 문항이 ${where}의 여러 분야에 있습니다. 분야를 확인하고 고르세요.`;
  }
  return similar.length > 0
    ? `${canonical} 문항이 ${where}에 없습니다. 뒷번호가 같은 문항을 확인하고 고르세요.`
    : `${canonical} 문항이 ${where}에 없습니다.`;
}
