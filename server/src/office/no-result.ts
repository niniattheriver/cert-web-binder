// 계산 결과가 저장되지 않은 수식 칸의 표시 글자. xlsx.ts 가 칸 글자로 넣고, 근거를 만들 때(anchors/service.ts)와
// 새 버전으로 옮길 때(docs/reanchor.ts)가 문서 글자와 가린다. ExcelJS 를 부르지 않도록 따로 둔다.

/**
 * 계산 결과가 저장되지 않은 수식 칸에 보이는 글자. 서버는 수식을 계산하지 않는다: 빈칸으로 두면 값이 없는 칸과
 * 구별되지 않아 근거로 쓰는 사람이 놓친다(ANC-15). 문서에 적힌 글자가 아니므로 근거로 고를 수 없다(R2-11): 수식이
 * 바뀌어도 표시는 그대로라, 이어 두면 새 버전에서 '같은 글자' 로 자동 확정된다
 */
export const FORMULA_NO_RESULT = '[계산 결과 없음]';

/** 시트 판본 전문의 [start, end) 가 그 표시에 걸치는가. 칸 하나가 통째로 그 표시인 곳만 본다(칸 사이는 탭, 행 사이는 줄바꿈) */
export function touchesNoResult(full: string, start: number, end: number): boolean {
  const n = FORMULA_NO_RESULT.length;
  const edge = (i: number): boolean => i < 0 || i >= full.length || full[i] === '\t' || full[i] === '\n';
  for (let i = full.indexOf(FORMULA_NO_RESULT, Math.max(0, start - n + 1)); i >= 0 && i < end; i = full.indexOf(FORMULA_NO_RESULT, i + n)) {
    if (edge(i - 1) && edge(i + n)) return true;
  }
  return false;
}
