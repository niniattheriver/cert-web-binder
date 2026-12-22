/**
 * 채점 완성도와 자동배점 확인 대기의 공용 정의 (설계서 §2 채점 정합, §4 #2, #3, #13, #15, §6.3).
 * 문항 목록(상태 글리프, '미채점' 필터)과 상세 레일, 대시보드와 연도 홈의 채점 수, 엑셀 상태 열,
 * 결과 요약의 감점 판정, 확인 필요(검수 큐)와 준비도가 모두 이 정의를 쓴다. 저장하지 않고 조회 때 파생한다.
 * 취득과 만점의 합계(bootstrap, 엑셀 합계 행, 인쇄 표지와 목차)에 무엇을 넣는지도 여기서 정한다(countedScoreSql 등).
 *
 * 채점 상태(grading):
 *   done    채점 끝. simple 은 아니오, 해당없음, 또는 예이면서 점수가 있음(배점이 없는 문항은 예만으로 끝),
 *           composite 는 세부항목이 있고 리프 전부 채점이며 리프 배점의 합이 문항 배점과 같음(배점이 없으면 견주지 않는다),
 *           auto 는 점수가 있음(계산값 또는 직접 입력).
 *   partial 채점 중. simple 의 예 + 점수 없음(배점 있음), composite 의 일부 리프만 채점(부분합, 감점 아님),
 *           composite 의 리프 배점의 합이 문항 배점과 다름(다 만점이어도 배점에 못 미치거나 넘는다: 감점 아님),
 *           그리고 모든 모드에서 점수가 배점을 벗어난 문항(배점이 줄거나 없어진 뒤 재확인 대기: 다시 채점해야 한다),
 *           고를 수 없게 된 해당없음(가져오기로 해당없음이 없어진 문항: 선택을 다시 해야 한다).
 *   none    시작 전. 선택 없음, 리프 전부 미채점(또는 항목 없음), 자동 점수 없음.
 * SQL 조각은 question 별칭을 인자로 받는다(기본 'q'). 하위 질의 별칭(gl_c, gl_ch, ap_s, ap_r)은 겹치지 않게 고유하다.
 */

import type Database from 'better-sqlite3';
import { scoreWithinMax } from './scoring.js';

export type GradingState = 'none' | 'partial' | 'done';

/** composite 의 리프(비삭제 자식이 없는 항목) gl_c 를 고르는 조건. 자식도 question_id 로 찾아야 색인을 탄다 */
function leafSql(q: string): string {
  return `gl_c.question_id = ${q}.id AND gl_c.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM question_criterion gl_ch
                        WHERE gl_ch.question_id = gl_c.question_id AND gl_ch.parent_id = gl_c.id
                          AND gl_ch.deleted_at IS NULL)`;
}

/** composite: 리프 가운데 미채점이 하나라도 있으면 참 */
export function unscoredLeafExistsSql(q = 'q'): string {
  return `EXISTS (SELECT 1 FROM question_criterion gl_c WHERE ${leafSql(q)} AND gl_c.score IS NULL)`;
}

/**
 * composite: 점수가 있는데 리프 배점의 합이 문항 배점과 다름(R3-12: 새 문항 PDF 가 배점만 바꾼 뒤 등).
 * 목록, 결과 요약, 확인 필요, 엑셀이 채점 끝이 아닌 까닭을 적을 때도 이 식을 쓴다.
 */
export function leafSumMismatchSql(q = 'q'): string {
  return `(${q}.scoring_mode = 'composite' AND ${q}.score IS NOT NULL AND ${q}.max_score IS NOT NULL
      AND ABS(${q}.max_score - (SELECT COALESCE(SUM(gl_c.max_score), 0) FROM question_criterion gl_c
                                WHERE ${leafSql(q)})) > 1e-9)`;
}

/** 점수가 배점을 벗어남(domain/scoring.ts scoreWithinMax 와 같은 범위: 0 이상, 배점 이하, 배점이 없으면 0만) */
export function scoreOutOfRangeSql(q = 'q'): string {
  return `(${q}.score IS NOT NULL AND (${q}.score < 0 OR ${q}.score > COALESCE(${q}.max_score, 0) + 1e-9))`;
}

/**
 * 고를 수 없게 된 해당없음(R2-16): 새 문항 PDF 가 해당없음을 없앤 뒤에도 남아 있는 선택.
 * 재확인 해소를 막는 조건(domain/scoring.ts recheckBlocker)과 같다.
 */
export function naNotAllowedSql(q = 'q'): string {
  return `(${q}.scoring_mode = 'simple' AND ${q}.answer_choice = 'na' AND ${q}.allow_na = 0)`;
}

/** 채점 상태 CASE 식: 'done' | 'partial' | 'none' */
export function gradingStateSql(q = 'q'): string {
  return `(CASE
      WHEN ${scoreOutOfRangeSql(q)} OR ${naNotAllowedSql(q)} THEN 'partial'
      WHEN ${q}.scoring_mode = 'composite' THEN
        CASE WHEN ${q}.score IS NULL THEN 'none'
             WHEN ${unscoredLeafExistsSql(q)} OR ${leafSumMismatchSql(q)} THEN 'partial'
             ELSE 'done' END
      WHEN ${q}.scoring_mode = 'auto' THEN
        CASE WHEN ${q}.score IS NULL THEN 'none' ELSE 'done' END
      WHEN ${q}.answer_choice IS NULL THEN 'none'
      WHEN ${q}.answer_choice = 'yes' AND ${q}.score IS NULL AND ${q}.max_score IS NOT NULL THEN 'partial'
      ELSE 'done' END)`;
}

/** 채점 끝(done) 조건식: 답변 수, 감점 판정용 */
export function gradedSql(q = 'q'): string {
  return `(${gradingStateSql(q)} = 'done')`;
}

/**
 * 감점(결과 요약, 설계서 §4 #13): 채점 끝이면서 아니오이거나 취득점 < 배점.
 * 채점 중(합산 부분합, 예 + 점수 없음)은 감점이 아니다. 해당없음은 점수가 없어 대상이 아니다.
 * 배점과 견줄 때의 여유(1e-9)는 배점을 벗어난 점수를 가릴 때와 같다: 소수를 더한 끝자리 오차로 만점이 감점이 되지 않게.
 */
export function deductedSql(q = 'q'): string {
  return `(${gradedSql(q)} AND (${q}.answer_choice = 'no'
      OR (${q}.score IS NOT NULL AND ${q}.score < COALESCE(${q}.max_score, 0) - 1e-9)))`;
}

/**
 * 합계와 달성률에 넣는 몫 (SCO-01, V2-SCORING-01). 취득 = Σ countedScoreSql, 만점 = Σ countedMaxSql.
 *   취득: 예, 아니오, 합산, 자동의 점수. 배점을 벗어난 점수(배점을 넘거나, 배점 없이 남은 점수)는 넣지 않는다.
 *         그 문항은 점수를 아직 넣지 않은 문항처럼 만점에만 남는다(달성률이 100%를 넘거나 부풀지 않게).
 *   만점: 배점. 지금도 고를 수 있는 해당없음만 뺀다(고를 수 없게 된 해당없음은 다시 채점할 문항이라 남긴다: R2-16).
 * 뺀 점수가 있으면 출력이 그 수를 적는다(엑셀 합계 행, 인쇄 표지와 목차).
 * 같은 정의의 JS 판이 아래 countedInTotals 이고, 화면(인쇄)은 web/src/status.ts 의 같은 이름 함수를 쓴다.
 */
export function countedScoreSql(q = 'q'): string {
  return `(CASE WHEN (${q}.scoring_mode <> 'simple' OR ${q}.answer_choice IN ('yes','no'))
                 AND NOT ${scoreOutOfRangeSql(q)} THEN COALESCE(${q}.score, 0) ELSE 0 END)`;
}

export function countedMaxSql(q = 'q'): string {
  return `(CASE WHEN ${q}.scoring_mode = 'simple' AND ${q}.answer_choice = 'na' AND ${q}.allow_na = 1
                THEN 0 ELSE COALESCE(${q}.max_score, 0) END)`;
}

/** 문항 하나가 합계에 넣는 취득점과 만점(위 SQL 과 같은 정의). excluded = 배점을 벗어나 취득에서 뺀 점수가 있음 */
export function countedInTotals(q: {
  scoringMode: 'simple' | 'composite' | 'auto';
  answerChoice: 'yes' | 'no' | 'na' | null;
  score: number | null;
  maxScore: number | null;
  allowNa: boolean;
}): { score: number; max: number; excluded: boolean } {
  const scored = q.scoringMode !== 'simple' || q.answerChoice === 'yes' || q.answerChoice === 'no';
  const excluded = scored && !scoreWithinMax(q.score, q.maxScore);
  const notApplicable = q.scoringMode === 'simple' && q.answerChoice === 'na' && q.allowNa;
  return {
    score: scored && !excluded ? (q.score ?? 0) : 0,
    max: notApplicable ? 0 : (q.maxScore ?? 0),
    excluded,
  };
}

/** 문항 하나의 채점 상태 (상세 응답용) */
export function gradingOf(db: Database.Database, questionId: number): GradingState {
  const row = db
    .prepare(`SELECT ${gradingStateSql('q')} AS g FROM question q WHERE q.id = ?`)
    .get(questionId) as { g: GradingState } | undefined;
  return row?.g ?? 'none';
}

/**
 * 자동배점 확인 대기(검수 큐 '자동배점' 축, 준비도 reviewOpen):
 * 지표나 구간표가 바뀐 뒤 미확정(stale)이거나, 지표를 연결하고 첫 계산 전에 점수를 직접 입력함.
 * 점수 입력은 선택이므로 규칙만 저장한 문항은 올리지 않는다. 계산 뒤 변경은 점수가 없어도 알린다.
 */
export function autoPendingSql(q = 'q'): string {
  return `(${q}.scoring_mode = 'auto' AND (
      EXISTS (SELECT 1 FROM auto_score_state ap_s WHERE ap_s.question_id = ${q}.id AND ap_s.stale = 1)
      OR (${q}.score IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM auto_score_state ap_s WHERE ap_s.question_id = ${q}.id)
          AND EXISTS (SELECT 1 FROM auto_rule ap_r
                      WHERE ap_r.question_id = ${q}.id AND ap_r.source_metric_key IS NOT NULL))))`;
}
