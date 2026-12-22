/**
 * 문항 완성도 파생 — 목록 행·상세 왼쪽 레일이 같은 규칙을 쓴다(저장 안 함, 설계서 §2).
 *   채점됨: 서버가 준 채점 상태(grading)가 채점 끝(done). 정의는 서버 domain/completion.ts 하나이고
 *     대시보드 답변 수, 엑셀 상태 열, 결과 요약 감점이 같은 정의를 쓴다. 예 + 점수 없음(배점 있음)과
 *     합산 일부 채점, 세부항목 배점의 합이 문항 배점과 다른 합산은 채점 중(partial)이라 채점됨이 아니다(CS-09, SCO-03, R3-12).
 *     grading 이 없는 옛 응답은 예전 기준(단순은 선택, 합산/자동은 점수 존재)으로 본다.
 *   준비됨: 근거(근거자료 하이라이트, 자유형식, 첨부, 링크)가 하나라도 있음. 서술 답변 칸은 화면에 없어 세지 않는다.
 *   ● full = 채점 + 준비, ◐ partial = 둘 중 하나 또는 채점 중, ○ none = 둘 다 없음.
 */
import type { QuestionListItem } from './api';
import type { StatusKind } from './components/StatusGlyph';
import { fmtNum, truthy } from './util';

export function isGraded(q: QuestionListItem): boolean {
  if (q.grading) return q.grading === 'done';
  if (q.scoringMode && q.scoringMode !== 'simple') return q.score != null;
  return q.answerChoice != null;
}

/** 근거 유무 — 목록의 '근거 연결 전' 필터·준비도 진단과 같은 정의(첨부·링크만 있어도 근거 있음) */
export function hasEvidence(q: QuestionListItem): boolean {
  return (
    (q.evidencePassages ?? 0) + (q.evidenceRichdocs ?? 0) > 0 ||
    (q.attachmentCount ?? 0) > 0 ||
    (q.linkCount ?? 0) > 0
  );
}

export function isPrepared(q: QuestionListItem): boolean {
  return hasEvidence(q);
}

export function deriveStatus(q: QuestionListItem): StatusKind {
  const graded = isGraded(q);
  const prepared = isPrepared(q);
  if (graded && prepared) return 'full';
  if (graded || prepared || q.grading === 'partial') return 'partial';
  return 'none';
}

/** 합계에서 빠지는 해당없음: 지금도 고를 수 있는(allowNa) 것만. 고를 수 없게 된 해당없음은 다시 채점할 문항이다(R2-16) */
export function isNotApplicable(
  q: Pick<QuestionListItem, 'answerChoice' | 'allowNa' | 'scoringMode'>,
): boolean {
  return (q.scoringMode == null || q.scoringMode === 'simple') && q.answerChoice === 'na' && truthy(q.allowNa);
}

/** 점수가 배점을 벗어남: 서버 domain/scoring.ts scoreWithinMax 와 같은 범위(0 이상, 배점 이하, 배점이 없으면 0만) */
export function scoreOutOfRange(q: Pick<QuestionListItem, 'score' | 'maxScore'>): boolean {
  return q.score != null && (q.score < 0 || q.score > (q.maxScore ?? 0) + 1e-9);
}

/**
 * 문항 하나가 합계에 넣는 취득점과 만점. 서버 domain/completion.ts countedInTotals 와 같은 정의다(엑셀 합계, bootstrap).
 * 배점을 벗어난 점수는 취득에 넣지 않고(excluded) 만점에는 남긴다: 합계를 보이는 곳이 뺀 문항 수를 적는다.
 * 만점에서는 지금도 고를 수 있는 해당없음만 뺀다.
 */
export function countedInTotals(q: QuestionListItem): { score: number; max: number; excluded: boolean } {
  const scored =
    (q.scoringMode != null && q.scoringMode !== 'simple') || q.answerChoice === 'yes' || q.answerChoice === 'no';
  const excluded = scored && scoreOutOfRange(q);
  return {
    score: scored && !excluded ? (q.score ?? 0) : 0,
    max: isNotApplicable(q) ? 0 : (q.maxScore ?? 0),
    excluded,
  };
}

/** 점수 칸 글자에 쓰는 칸 (문항 목록, 인쇄, 결과 요약, 확인 필요의 행) */
export type ScoreCell = Pick<
  QuestionListItem,
  'answerChoice' | 'allowNa' | 'score' | 'maxScore' | 'scoringMode' | 'grading' | 'leafSumMismatch'
>;

/**
 * 점수 칸 글자: 화면과 인쇄가 이 함수 하나를 쓴다(같은 문항이 목록에서는 채점됨, 종이에서는 미채점으로 보이지 않게).
 *   '취득 / 배점', 점수를 넣지 않았으면 '미채점 / 배점'(0점으로 읽히지 않게), 해당없음은 '해당없음 / 배점'.
 *   새 문항 PDF 로 고를 수 없게 된 해당없음은 '해당없음 불가'(다시 골라야 한다).
 *   배점이 없는 문항(핵심 필수 등)의 예는 넣을 점수가 없이 채점 끝이라 '배점 없음'.
 *   일부 항목만 채점한 합산은 부분합이라 '(채점 중)', 배점을 벗어난 점수는 '(배점 초과)'나 '(배점 없음)'을 붙인다.
 *   세부항목 배점의 합이 문항 배점과 다른 합산은 '(배점 불일치)': 항목을 다 채점해도 끝나지 않는 까닭이다.
 */
export function scoreLabel(q: ScoreCell): string {
  const max = q.maxScore != null ? ` / ${fmtNum(q.maxScore)}` : '';
  const simple = q.scoringMode == null || q.scoringMode === 'simple';
  if (simple && q.answerChoice === 'na') return `${truthy(q.allowNa) ? '해당없음' : '해당없음 불가'}${max}`;
  if (q.score == null) return simple && q.answerChoice === 'yes' && q.maxScore == null ? '배점 없음' : `미채점${max}`;
  if (scoreOutOfRange(q)) return `${fmtNum(q.score)}${max} ${q.maxScore == null ? '(배점 없음)' : '(배점 초과)'}`;
  const note = q.leafSumMismatch ? ' (배점 불일치)' : q.grading === 'partial' ? ' (채점 중)' : '';
  return `${fmtNum(q.score)}${max}${note}`;
}
