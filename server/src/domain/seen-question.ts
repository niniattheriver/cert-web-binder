/**
 * 화면이 본 문항과 채점의 확인값 (v1.7.2)
 *
 * 점수와 검토완료는 사용자가 본 그 문항, 그 점수에 대한 것이다. 판(rowVersion)만으로는 가릴 수 없다: 글 저장의 답으로 판만 최신이
 * 되거나, 앞 저장의 답을 받지 못해 판 대신 기준값으로 견주는 저장이 있다. 그래서 화면이 본 것의 확인값을 함께 받아 견준다.
 */
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getAutoRule } from './auto-score.js';

const digest = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** 채점의 근거가 되는 문항 내용의 확인값. 본문만 바뀌면 배점과 채점 내용으로는 알 수 없다 */
export function questionHash(q: {
  body: string;
  max_score: number | null;
  allow_na: number;
  question_type: string | null;
}): string {
  return digest([q.body, q.max_score, q.allow_na, q.question_type]);
}

interface ScoredRow {
  id: number;
  scoring_mode: 'simple' | 'composite' | 'auto';
  answer_choice: string | null;
  score: number | null;
  score_overridden: number;
}

/** 채점 내용의 확인값: 채점 방식, 점수, 그 방식의 세부항목이나 구간표. 총점이 같아도 항목별 점수가 다르면 다르다 */
export function scoringHash(db: Database.Database, q: ScoredRow): string {
  let detail: unknown = null;
  if (q.scoring_mode === 'composite') {
    detail = db
      .prepare(
        `SELECT id, parent_id, label, max_score, score FROM question_criterion
         WHERE question_id = ? AND deleted_at IS NULL ORDER BY sort, id`,
      )
      .all(q.id);
  } else if (q.scoring_mode === 'auto') {
    const rule = getAutoRule(db, q.id);
    detail = rule && [rule.rule.source_metric_key, rule.bands.map((b) => [b.lower, b.upper, b.score])];
  }
  return digest([q.scoring_mode, q.answer_choice, q.score, q.score_overridden, detail]);
}

/** 화면이 본 점수. 단순 채점은 고른 값(저장을 기다리던 것 포함), 합산과 자동은 채점 패널이 보인 내용의 확인값 */
export const seenScoreFields = {
  seenScore: z.object({ answerChoice: z.enum(['yes', 'no', 'na']).nullable(), score: z.number().nullable() }).optional(),
  seenScoring: z.string().optional(),
};

/** 화면이 본 점수가 지금 저장된 점수인가. 본 것을 보내지 않은 요청은 undefined */
export function sawScore(
  db: Database.Database,
  q: ScoredRow,
  seen: { seenScore?: { answerChoice: string | null; score: number | null }; seenScoring?: string },
): boolean | undefined {
  if (seen.seenScoring !== undefined) return seen.seenScoring === scoringHash(db, q);
  if (seen.seenScore === undefined) return undefined;
  return seen.seenScore.answerChoice === q.answer_choice && seen.seenScore.score === q.score;
}
