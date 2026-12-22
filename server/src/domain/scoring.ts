/**
 * 채점 무결성 검증 (설계서 §2 무결성 불변식, R3)
 * - 'no'  → score 0 강제 (클라이언트가 무엇을 보냈든 0으로 정규화)
 * - 'na'  → allow_na=1 문항만 허용, score는 NULL 강제
 * - 'yes' → 0 ≤ score ≤ max_score, 0.5 간격(score*2가 정수). score 미입력(null)은 "미채점"으로 허용
 * - 선택 없음(null) → score NULL 강제
 * 위반 시 한국어 사유 메시지를 돌려준다(400 응답용).
 */

export interface ScoringInput {
  answerChoice: 'yes' | 'no' | 'na' | null;
  score: number | null;
  maxScore: number | null;
  allowNa: boolean;
}

export type ScoringResult =
  | { ok: true; score: number | null } // score = 서버가 확정한 정규화 값
  | { ok: false; message: string };

/**
 * @param stored 저장된 선택과 점수. 요청이 둘 다 그대로 두면(지적, 답변, 검토만 저장) 다시 검증하지 않는다(SCO-02):
 *   가져오기로 배점이 바뀌거나 없어진 문항도 재확인으로 점수를 고치기 전까지 지적사항은 저장할 수 있어야 한다.
 *   그런 문항은 가져오기가 재확인(needs_recheck)으로 올리고, 재확인 해소는 점수가 배점 안에 들어와야 된다.
 */
export function validateScoring(
  input: ScoringInput,
  stored?: { answerChoice: ScoringInput['answerChoice']; score: number | null },
): ScoringResult {
  const { answerChoice, score, maxScore, allowNa } = input;
  if (stored && answerChoice === stored.answerChoice && score === stored.score) {
    return { ok: true, score };
  }

  switch (answerChoice) {
    case null:
      // 선택이 없으면 점수도 없다
      return { ok: true, score: null };

    case 'no':
      // 아니오 = 0점 자동 (강제 정규화)
      return { ok: true, score: 0 };

    case 'na':
      if (!allowNa) {
        return { ok: false, message: "'해당없음'을 선택할 수 없는 문항입니다." };
      }
      // 해당없음 = 점수 없음(집계 분모에서도 제외)
      return { ok: true, score: null };

    case 'yes': {
      if (score === null || score === undefined) {
        return { ok: true, score: null }; // 미채점 상태 허용
      }
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        return { ok: false, message: '점수는 숫자여야 합니다.' };
      }
      if (maxScore === null || maxScore === undefined) {
        return { ok: false, message: '배점이 설정되지 않은 문항에는 점수를 입력할 수 없습니다.' };
      }
      if (score < 0) {
        return { ok: false, message: '점수는 0 이상이어야 합니다.' };
      }
      if (score > maxScore) {
        return { ok: false, message: `점수는 배점(${maxScore})을 초과할 수 없습니다.` };
      }
      if (!Number.isInteger(score * 2)) {
        return { ok: false, message: '점수는 0.5점 간격으로만 입력할 수 있습니다.' };
      }
      return { ok: true, score };
    }

    default:
      return { ok: false, message: "선택값은 '예/아니오/해당없음' 중 하나여야 합니다." };
  }
}

/**
 * 점수가 배점 안에 있는가: 0 ≤ score ≤ max_score (설계서 §2, 모든 채점 방식과 출력의 불변식).
 * 배점이 없는 문항은 0점만 허용한다(아니오의 0점). 점수 없음(NULL)은 미채점이라 늘 참.
 */
export function scoreWithinMax(score: number | null, maxScore: number | null): boolean {
  if (score == null) return true;
  return score >= 0 && score <= (maxScore ?? 0) + 1e-9;
}

/** 배점을 벗어난 점수의 안내 문구 (scoreWithinMax 가 거짓일 때) */
export function scoreRangeMessage(score: number, maxScore: number | null): string {
  if (maxScore == null) return `배점이 설정되지 않은 문항에 점수(${score})가 있습니다.`;
  if (score < 0) return '점수는 0 이상이어야 합니다.';
  return `점수(${score})가 문항 배점(${maxScore})을 넘습니다.`;
}

/**
 * 재확인 해소를 막는 채점 불일치 (SCO-01, SCO-02): 해소는 사람이 확인했다는 기록이므로
 * 점수가 배점을 벗어났거나 해당없음을 고를 수 없게 된 채로는 끌 수 없다. 없으면 null.
 */
export function recheckBlocker(q: {
  scoringMode: 'simple' | 'composite' | 'auto';
  answerChoice: 'yes' | 'no' | 'na' | null;
  score: number | null;
  maxScore: number | null;
  allowNa: boolean;
}): string | null {
  if (q.score != null && !scoreWithinMax(q.score, q.maxScore)) {
    return `${scoreRangeMessage(q.score, q.maxScore)} 문항에서 점수를 고친 뒤 확인 완료하세요.`;
  }
  if (q.scoringMode === 'simple' && q.answerChoice === 'na' && !q.allowNa) {
    return "'해당없음'을 고를 수 없는 문항이 되었습니다. 문항에서 선택을 고친 뒤 확인 완료하세요.";
  }
  return null;
}
