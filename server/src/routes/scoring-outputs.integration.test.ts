// 채점 상태와 합계의 정의는 하나(domain/completion.ts)이고, 화면 API(목록, 상세, bootstrap)와 엑셀이 같은 값을 낸다.
//   V2-SCORING-01, SCO-01  배점을 벗어난 점수(배점을 넘거나 배점이 없음)는 어느 합계와 달성률에도 들어가지 않고, 엑셀이 그 수를 적는다
//   V2-SCORING-02, R2-02   인쇄와 목록의 점수 글자, 채점 수는 서버가 준 채점 상태로 정한다(화면 쪽 정의 web/src/status.ts 도 같은 표로 본다)
//   R2-16                  고를 수 없게 된 해당없음은 채점 중이고 만점에 남는다(지금도 고를 수 있는 해당없음만 만점에서 뺀다)
//   R3-12                  세부항목 배점의 합이 문항 배점과 다른 합산 문항은 다 채점해도 끝이 아니다. 감점이 되지 않고, 목록과 엑셀이 까닭을 적는다
//   R3-15                  점수와 합계는 저장한 자릿수 그대로 보인다. 만점에 못 미친 점수, 달성률은 어디에서도 만점, 100% 로 보이지 않는다
// 경우마다 분야 하나에 문항 하나를 둔다: bootstrap 의 분야 합계와 엑셀의 분야 합계 행이 곧 그 문항의 몫이다.
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { collectExportCategories } from '../export/data.js';
import { buildExportWorkbook, COL_INDEX, computeTotals, statusText } from '../export/workbook.js';
import { commitBatch, dryRunFromParsed } from '../import/question-pdf-service.js';
import type { ParseResult } from '../pdf/question-parser/types.js';
import { createOrgRouter } from './org.js';
import { createQuestionsRouter } from './questions.js';
import { createReviewRouter } from './review.js';
import { createScoringRouter } from './scoring.js';
import { createSummaryRouter } from './summary.js';

type Mode = 'simple' | 'composite' | 'auto';
type Choice = 'yes' | 'no' | 'na' | null;

interface Case {
  mode: Mode;
  choice: Choice;
  score: number | null;
  max: number | null;
  allowNa?: boolean;
  /** 합산 문항의 리프 [배점, 점수] */
  leaves?: [number, number | null][];
  /** 있으면 리프를 이 배점의 상위 항목 하나 아래에 둔다(상위 항목은 리프가 아니다) */
  parentMax?: number;
  grading: 'none' | 'partial' | 'done';
  /** 합계에 들어가는 취득점과 만점 */
  counted: [number, number];
  /** 배점을 벗어나 합계에서 뺀 점수 */
  excluded?: boolean;
  /** 화면과 인쇄의 점수 칸 글자 */
  label: string;
}

const CASES: Record<string, Case> = {
  '예, 배점 안': { mode: 'simple', choice: 'yes', score: 3, max: 5, grading: 'done', counted: [3, 5], label: '3 / 5' },
  아니오: { mode: 'simple', choice: 'no', score: 0, max: 5, grading: 'done', counted: [0, 5], label: '0 / 5' },
  '선택 전': { mode: 'simple', choice: null, score: null, max: 5, grading: 'none', counted: [0, 5], label: '미채점 / 5' },
  '예, 점수 없음': { mode: 'simple', choice: 'yes', score: null, max: 5, grading: 'partial', counted: [0, 5], label: '미채점 / 5' },
  해당없음: { mode: 'simple', choice: 'na', score: null, max: 5, allowNa: true, grading: 'done', counted: [0, 0], label: '해당없음 / 5' },
  '해당없음, 고를 수 없게 됨': { mode: 'simple', choice: 'na', score: null, max: 5, grading: 'partial', counted: [0, 5], label: '해당없음 불가 / 5' },
  '해당없음, 고를 수 없고 배점도 없음': { mode: 'simple', choice: 'na', score: null, max: null, grading: 'partial', counted: [0, 0], label: '해당없음 불가' },
  '예, 배점 없는 문항': { mode: 'simple', choice: 'yes', score: null, max: null, grading: 'done', counted: [0, 0], label: '배점 없음' },
  '아니오, 배점 없는 문항': { mode: 'simple', choice: 'no', score: 0, max: null, grading: 'done', counted: [0, 0], label: '0' },
  '단순, 점수가 배점을 넘음': { mode: 'simple', choice: 'yes', score: 5, max: 2, grading: 'partial', counted: [0, 2], excluded: true, label: '5 / 2 (배점 초과)' },
  '단순, 배점 없이 점수만 남음': { mode: 'simple', choice: 'yes', score: 3, max: null, grading: 'partial', counted: [0, 0], excluded: true, label: '3 (배점 없음)' },
  '자동, 배점 안': { mode: 'auto', choice: null, score: 4, max: 5, grading: 'done', counted: [4, 5], label: '4 / 5' },
  '자동, 점수가 배점을 넘음': { mode: 'auto', choice: null, score: 5, max: 2, grading: 'partial', counted: [0, 2], excluded: true, label: '5 / 2 (배점 초과)' },
  '자동, 배점 없이 점수만 남음': { mode: 'auto', choice: null, score: 3, max: null, grading: 'partial', counted: [0, 0], excluded: true, label: '3 (배점 없음)' },
  '합산, 다 채점': { mode: 'composite', choice: null, score: 6, max: 8, leaves: [[4, 4], [4, 2]], grading: 'done', counted: [6, 8], label: '6 / 8' },
  '합산, 일부 채점': { mode: 'composite', choice: null, score: 4, max: 8, leaves: [[4, 4], [4, null]], grading: 'partial', counted: [4, 8], label: '4 / 8 (채점 중)' },
  '합산, 점수가 배점을 넘음': { mode: 'composite', choice: null, score: 8, max: 6, leaves: [[4, 4], [4, 4]], grading: 'partial', counted: [0, 6], excluded: true, label: '8 / 6 (배점 초과)' },
  '합산, 세부 배점의 합이 모자라고 다 만점': { mode: 'composite', choice: null, score: 5, max: 10, leaves: [[2, 2], [3, 3]], grading: 'partial', counted: [5, 10], label: '5 / 10 (배점 불일치)' },
  '합산, 세부 배점의 합이 모자라고 일부 채점': { mode: 'composite', choice: null, score: 2, max: 10, leaves: [[2, 2], [3, null]], grading: 'partial', counted: [2, 10], label: '2 / 10 (배점 불일치)' },
  '합산, 세부 배점의 합이 넘치고 점수는 배점 안': { mode: 'composite', choice: null, score: 5, max: 6, leaves: [[4, 4], [4, 1]], grading: 'partial', counted: [5, 6], label: '5 / 6 (배점 불일치)' },
  '합산, 세부 배점의 합이 다르고 채점 전': { mode: 'composite', choice: null, score: null, max: 10, leaves: [[2, null], [3, null]], grading: 'none', counted: [0, 10], label: '미채점 / 10' },
  '합산, 세부항목 없음': { mode: 'composite', choice: null, score: null, max: 10, leaves: [], grading: 'none', counted: [0, 10], label: '미채점 / 10' },
  '합산, 배점 없는 문항': { mode: 'composite', choice: null, score: 0, max: null, leaves: [[2, 0], [3, 0]], grading: 'done', counted: [0, 0], label: '0' },
  '합산, 상위 항목 아래의 세부 배점 합이 맞음': { mode: 'composite', choice: null, score: 5, max: 5, parentMax: 9, leaves: [[2, 2], [3, 3]], grading: 'done', counted: [5, 5], label: '5 / 5' },
  '합산, 상위 항목의 배점만 맞음': { mode: 'composite', choice: null, score: 5, max: 9, parentMax: 9, leaves: [[2, 2], [3, 3]], grading: 'partial', counted: [5, 9], label: '5 / 9 (배점 불일치)' },
};

interface Env {
  db: Database.Database;
  server: Server;
  base: string;
}

async function makeEnv(): Promise<Env> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,'now')`).run();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  for (const make of [createScoringRouter, createQuestionsRouter, createOrgRouter, createReviewRouter, createSummaryRouter])
    app.use('/api', make(db));
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { db, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function closeEnv(e: Env): Promise<void> {
  await new Promise<void>((resolve, reject) => e.server.close((err) => (err ? reject(err) : resolve())));
  e.db.close();
}

async function call(e: Env, method: string, p: string, bodyObj?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${e.base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

interface BootCategory {
  id: number;
  name: string;
  questionCount: number;
  answeredCount: number;
  scoreSum: number;
  maxSum: number;
}

let env: Env;
/** 경우 이름 → 분야 id, 문항 id */
const ids = new Map<string, { categoryId: number; questionId: number }>();

beforeAll(async () => {
  env = await makeEnv();
  const insCat = env.db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1, ?, ?, ?)`);
  const insQ = env.db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, scoring_mode, answer_choice, score, updated_at)
     VALUES (?, ?, 1, '가상 문항', ?, ?, ?, ?, ?, 'now')`,
  );
  const insLeaf = env.db.prepare(
    `INSERT INTO question_criterion (question_id, parent_id, sort, label, max_score, score) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  for (const [name, c] of Object.entries(CASES)) {
    n += 1;
    const code = String(10 + n);
    const categoryId = Number(insCat.run(code, name, n).lastInsertRowid);
    const questionId = Number(
      insQ.run(categoryId, `${code}.010.010`, c.max, c.allowNa ? 1 : 0, c.mode, c.choice, c.score).lastInsertRowid,
    );
    const parentId =
      c.parentMax == null ? null : Number(insLeaf.run(questionId, null, 0, '상위 항목', c.parentMax, null).lastInsertRowid);
    (c.leaves ?? []).forEach(([max, score], i) => insLeaf.run(questionId, parentId, i + 1, `항목${i + 1}`, max, score));
    ids.set(name, { categoryId, questionId });
  }
});

afterAll(async () => {
  await closeEnv(env);
});

/** 엑셀 '문항' 시트의 분야 합계 행과 전체 합계 행 */
function totalRows(e: Env): { label: string; name: string; max: number; score: number; status: string }[] {
  const ws = buildExportWorkbook(collectExportCategories(e.db, 1), { scopeLabel: '전체' }).getWorksheet('문항')!;
  const out: { label: string; name: string; max: number; score: number; status: string }[] = [];
  ws.eachRow((row) => {
    const label = String(row.getCell(COL_INDEX.categoryCode).value ?? '');
    if (label !== '합계' && label !== '전체 합계') return;
    out.push({
      label,
      name: String(row.getCell(3).value ?? ''),
      max: Number(row.getCell(COL_INDEX.maxScore).value),
      score: Number(row.getCell(COL_INDEX.score).value),
      status: String(row.getCell(COL_INDEX.status).value ?? ''),
    });
  });
  return out;
}

/** 엑셀 '문항' 시트의 문항 행: 문항 번호 → 상태 칸 글자 */
function statusCells(e: Env): Map<string, string> {
  const ws = buildExportWorkbook(collectExportCategories(e.db, 1), { scopeLabel: '전체' }).getWorksheet('문항')!;
  const out = new Map<string, string>();
  ws.eachRow((row, n) => {
    const label = String(row.getCell(COL_INDEX.categoryCode).value ?? '');
    if (n === 1 || label === '합계' || label === '전체 합계') return;
    out.set(String(row.getCell(2).value), String(row.getCell(COL_INDEX.status).value ?? ''));
  });
  return out;
}

describe('한 정의: 경우마다 목록, 상세, bootstrap, 엑셀이 같은 값을 낸다', () => {
  it('채점 상태(grading)는 목록과 상세, 엑셀이 같고, 답변 수는 채점 끝만 센다', async () => {
    const boot = (await call(env, 'GET', '/api/bootstrap')).body as { categories: BootCategory[] };
    const exported = collectExportCategories(env.db, 1);
    for (const [name, c] of Object.entries(CASES)) {
      const id = ids.get(name)!;
      const list = (await call(env, 'GET', `/api/categories/${id.categoryId}/questions`)).body.questions;
      expect(list[0].grading, name).toBe(c.grading);
      expect((await call(env, 'GET', `/api/questions/${id.questionId}`)).body.grading, name).toBe(c.grading);
      expect(exported.find((x) => x.id === id.categoryId)!.questions[0]!.grading, name).toBe(c.grading);
      expect(boot.categories.find((x) => x.id === id.categoryId)!.answeredCount, name).toBe(c.grading === 'done' ? 1 : 0);
    }
  });

  it('취득과 만점: bootstrap 의 scoreSum, maxSum 과 엑셀 합계가 같다. 배점을 벗어난 점수는 취득에 넣지 않고 만점에는 남긴다', async () => {
    const boot = (await call(env, 'GET', '/api/bootstrap')).body as { categories: BootCategory[] };
    const exported = collectExportCategories(env.db, 1);
    for (const [name, c] of Object.entries(CASES)) {
      const id = ids.get(name)!;
      const b = boot.categories.find((x) => x.id === id.categoryId)!;
      expect([b.scoreSum, b.maxSum], `bootstrap: ${name}`).toEqual(c.counted);
      const t = computeTotals(exported.find((x) => x.id === id.categoryId)!.questions);
      expect([t.scoreSum, t.maxSum], `엑셀: ${name}`).toEqual(c.counted);
      expect(t.excludedCount, `뺀 문항 수: ${name}`).toBe(c.excluded ? 1 : 0);
    }
  });

  it('결과 요약의 감점은 채점 끝이면서 아니오이거나 배점에 못 미친 문항뿐이다: 다 만점인데 배점의 합이 다른 합산은 감점이 아니다', async () => {
    const deducted = (await call(env, 'GET', '/api/summary')).body.categories.flatMap(
      (c: { items: { id: number; deducted: boolean }[] }) => c.items.filter((i) => i.deducted).map((i) => i.id),
    ) as number[];
    const names = Object.keys(CASES).filter((name) => deducted.includes(ids.get(name)!.questionId));
    expect(names).toEqual(['예, 배점 안', '아니오', '아니오, 배점 없는 문항', '자동, 배점 안', '합산, 다 채점']);
  });

  it('엑셀: 뺀 점수가 있는 합계 행만 그 수를 적고, 전체 합계는 분야를 더한 수를 적는다', () => {
    const rows = totalRows(env);
    const excluded = Object.values(CASES).filter((c) => c.excluded).length;
    for (const [name, c] of Object.entries(CASES)) {
      const row = rows.find((r) => r.name.endsWith(`${name} 합계`))!;
      if (c.excluded) expect(row.status, name).toMatch(/\(배점을 벗어난 점수 1문항 제외\)$/);
      else expect(row.status, name).not.toContain('제외');
    }
    const grand = rows.at(-1)!;
    const sum = (i: 0 | 1) => Object.values(CASES).reduce((s, c) => s + c.counted[i], 0);
    expect(grand).toMatchObject({ label: '전체 합계', score: sum(0), max: sum(1) });
    expect(grand.status).toBe(
      `달성률 ${Math.round((sum(0) / sum(1)) * 1000) / 10}% (배점을 벗어난 점수 ${excluded}문항 제외)`,
    );
  });

  // U-excel-recheck-mark: 점수 칸에 숫자가 있는데 합계와 맞지 않는 행이 왜 그런지 그 행에서 보이게 한다
  it('엑셀 상태 칸: 합계에서 뺀 점수, 고를 수 없게 된 해당없음, 재확인 대기를 상태 뒤에 적는다', () => {
    const exported = collectExportCategories(env.db, 1);
    const before = statusCells(env);
    for (const [name, c] of Object.entries(CASES)) {
      const q = exported.find((x) => x.id === ids.get(name)!.categoryId)!.questions[0]!;
      const note = c.excluded
        ? ', 배점을 벗어난 점수(합계 제외)'
        : c.choice === 'na' && !c.allowNa
          ? ', 해당없음을 고를 수 없음(다시 채점 필요)'
          : c.label.endsWith('(배점 불일치)')
            ? ', 세부항목 배점의 합이 문항 배점과 다름(항목 구성 확인 필요)'
            : '';
      expect(before.get(q.questionNo), name).toBe(`${statusText(q)}${note}`);
    }
    const mark = (on: number) =>
      env.db.prepare('UPDATE question SET needs_recheck = ?, reviewed = ?').run(on, on);
    try {
      mark(1);
      const after = statusCells(env);
      const no = (name: string) => exported.find((x) => x.id === ids.get(name)!.categoryId)!.questions[0]!.questionNo;
      expect(after.get(no('예, 배점 안'))).toBe('진행 중, 검토완료, 재확인 필요');
      expect(after.get(no('단순, 점수가 배점을 넘음'))).toBe('진행 중, 검토완료, 배점을 벗어난 점수(합계 제외), 재확인 필요');
    } finally {
      mark(0);
    }
  });
});

describe('화면 쪽 정의(web/src/status.ts)는 서버와 같은 표로 같은 값을 낸다', () => {
  // 화면은 서버 코드를 가져다 쓰지 못해 같은 정의를 따로 갖는다(인쇄는 ?q= 로 고른 문항만 더해야 해서 화면이 계산한다).
  // 서버 tsc 의 범위(src) 밖이라 실행 때 불러온다. 형은 여기서 쓰는 만큼만 적는다
  interface WebStatus {
    countedInTotals(q: unknown): { score: number; max: number; excluded: boolean };
    isGraded(q: unknown): boolean;
    scoreLabel(q: unknown): string;
  }
  const loadWeb = async (): Promise<WebStatus> =>
    (await import(new URL('../../../web/src/status.ts', import.meta.url).href)) as WebStatus;

  it('채점 끝 여부, 합계에 넣는 몫, 점수 칸 글자', async () => {
    const web = await loadWeb();
    for (const [name, c] of Object.entries(CASES)) {
      const id = ids.get(name)!;
      const [row] = (await call(env, 'GET', `/api/categories/${id.categoryId}/questions`)).body.questions;
      expect(web.isGraded(row), name).toBe(c.grading === 'done');
      expect(web.countedInTotals(row), name).toEqual({ score: c.counted[0], max: c.counted[1], excluded: c.excluded ?? false });
      expect(web.scoreLabel(row), name).toBe(c.label);
    }
  });

  it('확인 필요의 재확인 행과 결과 요약 행도 같은 글자가 나오게 채점 상태를 싣는다', async () => {
    const web = await loadWeb();
    env.db.prepare(`UPDATE question SET needs_recheck = 1, findings_text = '시험 지적'`).run();
    try {
      const recheck = (await call(env, 'GET', '/api/review/summary')).body.recheck as { questionId: number }[];
      const summary = (await call(env, 'GET', '/api/summary')).body.categories.flatMap(
        (c: { items: { id: number }[] }) => c.items,
      ) as { id: number }[];
      for (const [name, c] of Object.entries(CASES)) {
        const { questionId } = ids.get(name)!;
        expect(web.scoreLabel(recheck.find((r) => r.questionId === questionId)), `확인 필요: ${name}`).toBe(c.label);
        expect(web.scoreLabel(summary.find((r) => r.id === questionId)), `결과 요약: ${name}`).toBe(c.label);
      }
    } finally {
      env.db.prepare('UPDATE question SET needs_recheck = 0, findings_text = NULL').run();
    }
  });
});

describe('합산 문항의 세부항목 배점의 합과 문항 배점 (R3-12)', () => {
  it('다 만점인 합산 문항의 배점이 5에서 10으로 바뀌면 감점이 아니라 채점 중이고, 모자란 항목을 더해 채점하면 끝난다', async () => {
    const e = await makeEnv();
    try {
      const web = (await import(new URL('../../../web/src/status.ts', import.meta.url).href)) as { scoreLabel(q: unknown): string };
      e.db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1, '70', '실습', 1)`).run();
      const id = Number(
        e.db
          .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, max_score, updated_at) VALUES (1, '70.010.010', 1, '가상 문항', 5, 'now')`)
          .run().lastInsertRowid,
      );
      e.db.prepare(`INSERT INTO question_link (question_id, url, created_at) VALUES (?, 'http://example.invalid/x', 'now')`).run(id);
      const send = async (method: string, p: string, body: Record<string, unknown>) => {
        const { row_version } = e.db.prepare('SELECT row_version FROM question WHERE id = ?').get(id) as { row_version: number };
        const r = await call(e, method, p, { ...body, rowVersion: row_version });
        expect(r.status, `${method} ${p}`).toBeLessThan(300);
        return r.body as { criteria: { id: number; maxScore: number }[] };
      };
      const addLeaf = async (maxScore: number, parentId?: number): Promise<number> =>
        (await send('POST', `/api/questions/${id}/criteria`, { label: `항목 ${maxScore}`, maxScore, parentId })).criteria.at(-1)!.id;
      const score = (leaf: number, value: number) => send('PATCH', `/api/questions/criteria/${leaf}`, { score: value });
      /** 같은 문항을 보이는 곳 모두: 목록, 확인 필요, 문항 화면, 분야와 연도의 채점 수, 감점 수, 엑셀 상태 칸 */
      const seen = async () => {
        const [row] = (await call(e, 'GET', '/api/categories/1/questions')).body.questions;
        const [recheck] = (await call(e, 'GET', '/api/review/summary')).body.recheck;
        const boot = (await call(e, 'GET', '/api/bootstrap')).body;
        return {
          label: web.scoreLabel(row),
          recheck: recheck && web.scoreLabel(recheck),
          grading: [row.grading, (await call(e, 'GET', `/api/questions/${id}`)).body.grading],
          answered: [boot.categories[0].answeredCount, boot.cycles[0].answeredCount],
          deducted: (await call(e, 'GET', '/api/summary')).body.totals.deducted,
          excel: statusCells(e).get('70.010.010'),
        };
      };

      await send('PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'composite' });
      await score(await addLeaf(2), 2);
      const parent = await addLeaf(3);
      await score(await addLeaf(3, parent), 3); // 하위 항목을 두면 상위 항목의 배점은 더하지 않는다
      expect(await seen()).toEqual({
        label: '5 / 5', recheck: undefined, grading: ['done', 'done'], answered: [1, 1], deducted: 0, excel: '완료',
      });

      // 새 문항 PDF 를 덮어써 배점만 바뀐 뒤: 세부항목과 점수는 그대로 남고 재확인이 켜진다
      e.db.prepare('UPDATE question SET max_score = 10, needs_recheck = 1 WHERE id = ?').run(id);
      expect(await seen()).toEqual({
        label: '5 / 10 (배점 불일치)', recheck: '5 / 10 (배점 불일치)', grading: ['partial', 'partial'], answered: [0, 0], deducted: 0,
        excel: '진행 중, 세부항목 배점의 합이 문항 배점과 다름(항목 구성 확인 필요), 재확인 필요',
      });

      const added = await addLeaf(5);
      expect((await seen()).label).toBe('5 / 10 (채점 중)');
      await score(added, 4.5);
      expect(await seen()).toEqual({
        label: '9.5 / 10', recheck: '9.5 / 10', grading: ['done', 'done'], answered: [1, 1], deducted: 1, excel: '완료, 재확인 필요',
      });
    } finally {
      await closeEnv(e);
    }
  });

  it('소수 배점을 더해 생기는 끝자리 오차는 다른 배점이 아니다', async () => {
    const e = await makeEnv();
    try {
      e.db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1, '70', '실습', 1)`).run();
      e.db
        .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, max_score, scoring_mode, score, updated_at) VALUES (1, '70.010.010', 1, '가상 문항', 0.8, 'composite', ?, 'now')`)
        .run(0.7 + 0.1);
      const leaf = e.db.prepare(`INSERT INTO question_criterion (question_id, sort, label, max_score, score) VALUES (1, ?, '항목', ?, ?)`);
      leaf.run(1, 0.7, 0.7);
      leaf.run(2, 0.1, 0.1);
      expect((await call(e, 'GET', '/api/questions/1')).body.grading).toBe('done');
      expect((await call(e, 'GET', '/api/summary')).body.totals.deducted).toBe(0);
    } finally {
      await closeEnv(e);
    }
  });
});

describe('소수 점수와 달성률: 만점에 못 미친 것이 만점으로 보이지 않는다 (R3-15)', () => {
  interface WebText {
    scoreLabel(q: unknown): string;
    countedInTotals(q: unknown): { score: number; max: number };
    fmtNum(v: number | null): string;
    percentOf(part: number, whole: number, digits?: number): number | null;
  }
  const loadWeb = async (): Promise<WebText> => ({
    ...((await import(new URL('../../../web/src/status.ts', import.meta.url).href)) as Omit<WebText, 'fmtNum' | 'percentOf'>),
    ...((await import(new URL('../../../web/src/util.ts', import.meta.url).href)) as Pick<WebText, 'fmtNum' | 'percentOf'>),
  });
  /** 분야 하나(code)에 자동배점 문항들을 점수, 배점 그대로 넣는다. 구간 점수는 소수 자릿수를 제한하지 않는다 */
  const addScored = (e: Env, code: string, rows: [number, number][]): number => {
    const categoryId = Number(
      e.db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1, ?, ?, 1)`).run(code, `분야${code}`).lastInsertRowid,
    );
    const ins = e.db.prepare(
      `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, scoring_mode, score, updated_at)
       VALUES (?, ?, ?, '가상 문항', ?, 0, 'auto', ?, 'now')`,
    );
    rows.forEach(([score, max], i) => ins.run(categoryId, `${code}.010.${String(i + 1).padStart(3, '0')}`, i, max, score));
    return categoryId;
  };

  it('목록, 결과 요약, 엑셀이 저장한 점수 그대로이고, 만점으로 보이는 점수는 감점이 아니다', async () => {
    const e = await makeEnv();
    try {
      const web = await loadWeb();
      // 점수, 배점, 점수 칸 글자, 엑셀 칸의 수, 감점
      const rows: [number, number, string, number, boolean][] = [
        [4.99, 5, '4.99 / 5', 4.99, true],
        [4.96, 5, '4.96 / 5', 4.96, true],
        [4.9999999, 5, '4.9999999 / 5', 4.9999999, true],
        [5, 5, '5 / 5', 5, false],
        [2.5, 2.5, '2.5 / 2.5', 2.5, false],
        [0.05, 1, '0.05 / 1', 0.05, true],
        [33.333333, 100, '33.333333 / 100', 33.333333, true],
        // 소수를 더해 생긴 끝자리 오차는 점수가 아니다: 보이지 않고, 그 때문에 감점이 되지도 않는다
        [0.1 + 0.2, 0.3, '0.3 / 0.3', 0.3, false],
        [0.7 + 0.1, 0.8, '0.8 / 0.8', 0.8, false],
      ];
      const cat = addScored(e, '50', rows.map(([score, max]) => [score, max]));
      const list = (await call(e, 'GET', `/api/categories/${cat}/questions`)).body.questions as { id: number }[];
      const summary = (await call(e, 'GET', '/api/summary')).body.categories.flatMap(
        (c: { items: unknown[] }) => c.items,
      ) as { id: number; deducted: boolean }[];
      const ws = buildExportWorkbook(collectExportCategories(e.db, 1), { scopeLabel: '전체' }).getWorksheet('문항')!;
      rows.forEach(([score, , label, excel, deducted], i) => {
        const inSummary = summary.find((r) => r.id === list[i]!.id);
        expect(web.scoreLabel(list[i]), `목록 ${score}`).toBe(label);
        expect(inSummary?.deducted ?? false, `감점 ${score}`).toBe(deducted);
        if (inSummary) expect(web.scoreLabel(inSummary), `결과 요약 ${score}`).toBe(label);
        expect(ws.getRow(i + 2).getCell(COL_INDEX.score).value, `엑셀 ${score}`).toBe(excel);
      });
    } finally {
      await closeEnv(e);
    }
  });

  it('합계와 달성률: 엑셀의 수는 화면, 인쇄가 보이는 수와 같고, 만점에 못 미치면 100% 라고 하지 않는다', async () => {
    const web = await loadWeb();
    const groups: Record<string, { rows: [number, number][]; score: number; max: number; pct: number }> = {
      '4.99점 200문항': { rows: Array.from({ length: 200 }, () => [4.99, 5]), score: 998, max: 1000, pct: 99.8 },
      '끝자리 오차': { rows: [[0.1, 0.1], [0.2, 0.2]], score: 0.3, max: 0.3, pct: 100 },
      '99.96%': { rows: [[4.9, 5], ...Array.from({ length: 49 }, (): [number, number] => [5, 5])], score: 249.9, max: 250, pct: 99.9 },
      '모두 만점': { rows: Array.from({ length: 50 }, () => [5, 5]), score: 250, max: 250, pct: 100 },
      '0점': { rows: [[0, 5]], score: 0, max: 5, pct: 0 },
    };
    for (const [name, g] of Object.entries(groups)) {
      const e = await makeEnv();
      try {
        const cat = addScored(e, '50', g.rows);
        addScored(e, '60', [[0, 0.0001]]); // 분야가 둘 이상이어야 전체 합계 행이 있다
        const [sub] = totalRows(e);
        expect(sub, `엑셀 합계: ${name}`).toMatchObject({ score: g.score, max: g.max, status: `달성률 ${g.pct}%` });
        expect(totalRows(e).at(-1)!.score, `엑셀 전체 합계: ${name}`).toBe(g.score);
        // 인쇄는 목록 응답을 화면에서 더한다
        const list = (await call(e, 'GET', `/api/categories/${cat}/questions`)).body.questions as unknown[];
        const counted = list.map((q) => web.countedInTotals(q));
        const [obtained, max] = [counted.reduce((s, c) => s + c.score, 0), counted.reduce((s, c) => s + c.max, 0)];
        expect([web.fmtNum(obtained), web.fmtNum(max)], `인쇄 합계: ${name}`).toEqual([String(g.score), String(g.max)]);
        expect(web.percentOf(obtained, max, 1), `인쇄 달성률: ${name}`).toBe(g.pct);
      } finally {
        await closeEnv(e);
      }
    }
  });

  it('채점한 문항의 비율도 하나라도 남았으면 100% 가 아니다', async () => {
    const { percentOf } = await loadWeb();
    expect([percentOf(399, 400), percentOf(1999, 2000), percentOf(400, 400), percentOf(1, 3), percentOf(0, 7)]).toEqual([99, 99, 100, 33, 0]);
    expect([percentOf(3, 7, 1), percentOf(2, 3, 1), percentOf(0, 0, 1)]).toEqual([42.9, 66.7, null]);
  });
});

describe('새 문항 PDF 로 배점이나 해당없음 허용이 바뀐 뒤 (V2-SCORING-01, SCO-01, R2-16)', () => {
  const parse = (maxScore: number | null, allowNa: boolean): ParseResult => ({
    categoryCode: '70',
    categoryName: '실습',
    revisionSummary: [],
    questions: [
      { questionNo: '70.010.010', body: '실습 점검을 하는가?', maxScore, allowNa },
      { questionNo: '70.010.020', body: '실습 기록을 남기는가?', maxScore: 5, allowNa: false },
    ],
    warnings: [],
  });
  const importMax = async (e: Env, maxScore: number | null, allowNa = false): Promise<void> => {
    const dry = dryRunFromParsed(e.db, [{ fileName: '가상문항-70.pdf', parse: parse(maxScore, allowNa) }], 1);
    await commitBatch(e.db, dry.batchId, 'overwrite', 1, {});
  };
  const qid = (e: Env, no: string): number =>
    (e.db.prepare('SELECT id FROM question WHERE question_no = ?').get(no) as { id: number }).id;
  const rv = (e: Env, id: number): number =>
    (e.db.prepare('SELECT row_version FROM question WHERE id = ?').get(id) as { row_version: number }).row_version;

  it('자동 5점 문항의 배점이 2가 되면 달성률은 250%가 아니라 그 점수를 뺀 값이고, 엑셀과 bootstrap 이 같다', async () => {
    const e = await makeEnv();
    try {
      await importMax(e, 5);
      e.db
        .prepare(
          `INSERT INTO org_metric (cycle_id, metric_key, label, value, value_type, updated_at) VALUES (1,'cnt','건수','3','number','now')`,
        )
        .run();
      const auto = qid(e, '70.010.010');
      const simple = qid(e, '70.010.020');
      expect((await call(e, 'PATCH', `/api/questions/${auto}/scoring-mode`, { mode: 'auto', rowVersion: rv(e, auto) })).status).toBe(200);
      const rule = { sourceMetricKey: 'cnt', bands: [{ lower: null, upper: null, score: 5 }], rowVersion: rv(e, auto) };
      expect((await call(e, 'PUT', `/api/questions/${auto}/auto-rule`, rule)).status).toBe(200);
      expect((await call(e, 'POST', `/api/questions/${auto}/auto-rule/compute`, { rowVersion: rv(e, auto) })).body.score).toBe(5);
      expect((await call(e, 'PATCH', `/api/questions/${simple}`, { answerChoice: 'yes', score: 3, rowVersion: rv(e, simple) })).status).toBe(200);
      await importMax(e, 2);

      const [sub] = totalRows(e);
      expect(sub).toMatchObject({ score: 3, max: 7, status: '달성률 42.9% (배점을 벗어난 점수 1문항 제외)' });
      const boot = (await call(e, 'GET', '/api/bootstrap')).body.categories[0] as BootCategory;
      expect([boot.scoreSum, boot.maxSum, boot.answeredCount]).toEqual([3, 7, 1]);

      // 1.7.1 이전에 재확인을 끈 옛 자료(needs_recheck=0)도 같다: 재확인 표시가 아니라 점수 범위로 가린다
      e.db.prepare('UPDATE question SET needs_recheck = 0 WHERE id = ?').run(auto);
      expect(totalRows(e)[0]).toMatchObject({ score: 3, max: 7 });
    } finally {
      await closeEnv(e);
    }
  });

  it('배점이 없어진 문항의 남은 점수도 더하지 않는다', async () => {
    const e = await makeEnv();
    try {
      await importMax(e, 2);
      const q = qid(e, '70.010.010');
      expect((await call(e, 'PATCH', `/api/questions/${q}`, { answerChoice: 'yes', score: 2, rowVersion: rv(e, q) })).status).toBe(200);
      await importMax(e, null);
      expect(totalRows(e)[0]).toMatchObject({ score: 0, max: 5, status: '달성률 0% (배점을 벗어난 점수 1문항 제외)' });
      const boot = (await call(e, 'GET', '/api/bootstrap')).body.categories[0] as BootCategory;
      expect([boot.scoreSum, boot.maxSum]).toEqual([0, 5]);
    } finally {
      await closeEnv(e);
    }
  });

  it('R2-16: 해당없음을 고를 수 없게 되면 답변 수, 만점, 엑셀 상태에서 다시 채점할 문항이 되고, 다시 고르면 풀린다', async () => {
    const e = await makeEnv();
    try {
      await importMax(e, 2, true);
      const q = qid(e, '70.010.010');
      const boot = async () => (await call(e, 'GET', '/api/bootstrap')).body.categories[0] as BootCategory;
      const status = () => statusText(collectExportCategories(e.db, 1)[0]!.questions[0]!);
      e.db.prepare(`INSERT INTO question_link (question_id, url, created_at) VALUES (?, 'http://example.invalid/x', 'now')`).run(q);
      expect((await call(e, 'PATCH', `/api/questions/${q}`, { answerChoice: 'na', rowVersion: rv(e, q) })).status).toBe(200);
      expect(await boot()).toMatchObject({ answeredCount: 1, maxSum: 5 });
      expect(status()).toBe('완료');

      await importMax(e, 2, false); // 개정: '해당없음'이 없어짐
      expect(await boot()).toMatchObject({ answeredCount: 0, maxSum: 7 });
      expect(status()).toBe('진행 중');
      expect(totalRows(e)[0]).toMatchObject({ score: 0, max: 7, status: '달성률 0%' });
      const summary = (await call(e, 'GET', '/api/summary')).body;
      expect(summary.totals.deducted).toBe(0);

      expect((await call(e, 'POST', `/api/questions/${q}/recheck-resolve`, { rowVersion: rv(e, q) })).status).toBe(400);
      expect((await call(e, 'PATCH', `/api/questions/${q}`, { answerChoice: 'yes', score: 2, rowVersion: rv(e, q) })).status).toBe(200);
      expect((await call(e, 'POST', `/api/questions/${q}/recheck-resolve`, { rowVersion: rv(e, q) })).status).toBe(200);
      expect(await boot()).toMatchObject({ answeredCount: 1, scoreSum: 2, maxSum: 7 });
    } finally {
      await closeEnv(e);
    }
  });
});
