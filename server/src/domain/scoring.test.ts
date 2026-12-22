// 채점 무결성 검증 테스트 (설계서 §2 무결성, R3)
import { describe, expect, it } from 'vitest';
import { recheckBlocker, scoreWithinMax, validateScoring } from './scoring.js';

describe('validateScoring', () => {
  // --- '아니오' = 0점 강제 ---
  it("no: 클라이언트가 점수를 보내도 0으로 강제", () => {
    const r = validateScoring({ answerChoice: 'no', score: 3, maxScore: 5, allowNa: false });
    expect(r).toEqual({ ok: true, score: 0 });
  });

  it('no: 점수 미전송(null)도 0으로 확정', () => {
    const r = validateScoring({ answerChoice: 'no', score: null, maxScore: 5, allowNa: false });
    expect(r).toEqual({ ok: true, score: 0 });
  });

  // --- '해당없음' ---
  it('na: allow_na=1 문항이면 허용, 점수는 NULL 강제', () => {
    const r = validateScoring({ answerChoice: 'na', score: 2, maxScore: 5, allowNa: true });
    expect(r).toEqual({ ok: true, score: null });
  });

  it('na: allow_na=0 문항이면 거부(한국어 사유)', () => {
    const r = validateScoring({ answerChoice: 'na', score: null, maxScore: 5, allowNa: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('해당없음');
  });

  // --- '예' 상한·간격·음수 ---
  it('yes: 0 ≤ score ≤ max_score 범위 내 0.5 간격 값 허용', () => {
    const r = validateScoring({ answerChoice: 'yes', score: 2.5, maxScore: 3, allowNa: false });
    expect(r).toEqual({ ok: true, score: 2.5 });
  });

  it('yes: 상한 경계값(= max_score) 허용', () => {
    const r = validateScoring({ answerChoice: 'yes', score: 3, maxScore: 3, allowNa: false });
    expect(r).toEqual({ ok: true, score: 3 });
  });

  it('yes: 0점 허용', () => {
    const r = validateScoring({ answerChoice: 'yes', score: 0, maxScore: 3, allowNa: false });
    expect(r).toEqual({ ok: true, score: 0 });
  });

  it('yes: 배점 초과 거부', () => {
    const r = validateScoring({ answerChoice: 'yes', score: 3.5, maxScore: 3, allowNa: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('배점');
  });

  it('yes: 음수 거부', () => {
    const r = validateScoring({ answerChoice: 'yes', score: -0.5, maxScore: 3, allowNa: false });
    expect(r.ok).toBe(false);
  });

  it('yes: 0.5 간격 위반(2.3) 거부', () => {
    const r = validateScoring({ answerChoice: 'yes', score: 2.3, maxScore: 3, allowNa: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('0.5');
  });

  it('yes: 점수 미입력(null)은 미채점 상태로 허용', () => {
    const r = validateScoring({ answerChoice: 'yes', score: null, maxScore: 3, allowNa: false });
    expect(r).toEqual({ ok: true, score: null });
  });

  it('yes: maxScore가 NULL이면 점수 입력 거부', () => {
    const r = validateScoring({ answerChoice: 'yes', score: 1, maxScore: null, allowNa: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('배점');
  });

  it('yes: maxScore NULL + 점수 미입력은 허용(미채점)', () => {
    const r = validateScoring({ answerChoice: 'yes', score: null, maxScore: null, allowNa: false });
    expect(r).toEqual({ ok: true, score: null });
  });

  it('yes: NaN·Infinity 거부', () => {
    expect(
      validateScoring({ answerChoice: 'yes', score: Number.NaN, maxScore: 3, allowNa: false }).ok,
    ).toBe(false);
    expect(
      validateScoring({
        answerChoice: 'yes',
        score: Number.POSITIVE_INFINITY,
        maxScore: 3,
        allowNa: false,
      }).ok,
    ).toBe(false);
  });

  // --- 선택 없음 ---
  it('선택 없음(null): 점수를 NULL로 강제', () => {
    const r = validateScoring({ answerChoice: null, score: 2, maxScore: 3, allowNa: false });
    expect(r).toEqual({ ok: true, score: null });
  });
});

// SCO-01, SCO-02: 배점이 줄거나 없어진 뒤의 점수
describe('validateScoring: 저장된 선택과 점수를 그대로 두는 저장', () => {
  it('배점이 없어진 문항의 남은 점수도 선택과 점수를 안 바꾸면 통과(지적사항 저장)', () => {
    const r = validateScoring(
      { answerChoice: 'yes', score: 2, maxScore: null, allowNa: false },
      { answerChoice: 'yes', score: 2 },
    );
    expect(r).toEqual({ ok: true, score: 2 });
  });

  it('해당없음을 고를 수 없게 된 문항도 선택을 안 바꾸면 통과', () => {
    const r = validateScoring(
      { answerChoice: 'na', score: null, maxScore: 5, allowNa: false },
      { answerChoice: 'na', score: null },
    );
    expect(r.ok).toBe(true);
  });

  it('점수를 바꾸면 다시 검증한다(배점 없는 문항에 새 점수는 거부, 지우기는 허용)', () => {
    const stored = { answerChoice: 'yes' as const, score: 2 };
    expect(validateScoring({ answerChoice: 'yes', score: 1, maxScore: null, allowNa: false }, stored).ok).toBe(false);
    expect(validateScoring({ answerChoice: 'yes', score: null, maxScore: null, allowNa: false }, stored)).toEqual({
      ok: true,
      score: null,
    });
  });
});

describe('scoreWithinMax, recheckBlocker', () => {
  it('0 ≤ score ≤ 배점, 배점이 없으면 0점만, 점수 없음은 늘 참', () => {
    expect(scoreWithinMax(2, 2)).toBe(true);
    expect(scoreWithinMax(2.5, 2)).toBe(false);
    expect(scoreWithinMax(-1, 2)).toBe(false);
    expect(scoreWithinMax(0, null)).toBe(true);
    expect(scoreWithinMax(1, null)).toBe(false);
    expect(scoreWithinMax(null, null)).toBe(true);
  });

  it('배점을 벗어난 점수, 고를 수 없게 된 해당없음은 재확인 해소를 막는다', () => {
    const base = { scoringMode: 'simple' as const, answerChoice: 'yes' as const, allowNa: false };
    expect(recheckBlocker({ ...base, score: 5, maxScore: 2 })).toContain('배점(2)');
    expect(recheckBlocker({ ...base, score: 2, maxScore: null })).toContain('배점이 설정되지 않은');
    expect(recheckBlocker({ ...base, answerChoice: 'na', score: null, maxScore: 5 })).toContain('해당없음');
    expect(recheckBlocker({ ...base, score: 2, maxScore: 2 })).toBeNull();
  });
});
