// 채점, 확인 필요(검수 큐) 정합 통합 테스트 (1.7.2 수정 묶음): :memory: DB + 전체 마이그레이션 + 실제 Express.
// 두 편집자(A=1, B=2)를 x-user 헤더로 구분한다.
//   CS-05, PRE-12, REV-01  옛 화면(기대 버전 불일치)의 채점 변경과 재확인 해소는 409, 지는 쪽 요청은 change_log 에
//   CS-04, PRE-14          확인 필요의 [다시 계산해 확정]은 책임자가 본 값으로만, 같은 점수여도 확정 기록
//   CS-03, PRE-12          세부항목 배점 합이 문항 배점을 넘는 구성은 거부
//   SCO-01, SCO-02         배점이 줄거나 없어진 뒤에도 점수는 배점 안(계산, 수기 점수, 재확인 해소), 지적 저장은 막히지 않음
//   CS-09, SCO-03          채점 완성도(미채점, 채점 중, 채점 끝) 공용 정의: 목록, 상세, 답변 수, 엑셀 상태, 결과 요약
//   SCO-04                 점수가 비었다는 이유만으로 확인 필요에 올리지 않음
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { runIntegrityCheck } from '../jobs/integrity.js';
import { collectExportCategories } from '../export/data.js';
import { statusText } from '../export/workbook.js';
import { commitBatch, dryRunFromParsed } from '../import/question-pdf-service.js';
import type { ParseResult } from '../pdf/question-parser/types.js';
import { createOrgRouter } from './org.js';
import { createQuestionsRouter } from './questions.js';
import { computeReadiness } from './readiness.js';
import { createReviewRouter } from './review.js';
import { createScoringRouter } from './scoring.js';
import { createSummaryRouter } from './summary.js';

const A = 1;
const B = 2;

interface Env {
  db: Database.Database;
  server: Server;
  base: string;
}

async function makeEnv(): Promise<Env> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active)
     VALUES ('a','x','편집자A','editor',1), ('b','x','편집자B','editor',1)`,
  ).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','개인정보보호',1)`).run();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = {
      userId: Number(req.header('x-user') ?? A),
    };
    next();
  });
  for (const make of [
    createScoringRouter,
    createQuestionsRouter,
    createOrgRouter,
    createReviewRouter,
    createSummaryRouter,
  ]) {
    app.use('/api', make(db));
  }
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { db, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function closeEnv(env: Env): Promise<void> {
  await new Promise<void>((resolve, reject) => env.server.close((e) => (e ? reject(e) : resolve())));
  env.db.close();
}

let env: Env;
let db: Database.Database;

beforeAll(async () => {
  env = await makeEnv();
  db = env.db;
});

afterAll(async () => {
  await closeEnv(env);
});

async function call(
  user: number,
  method: string,
  p: string,
  bodyObj?: unknown,
  e: Env = env,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${e.base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-user': String(user) },
    body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let seq = 0;
/** 새 문항 하나 (분야 1, 현재 주기) */
function newQuestion(maxScore: number | null, categoryId = 1, d: Database.Database = db): number {
  seq += 1;
  const no = `50.900.${String(seq).padStart(3, '0')}`;
  return Number(
    d
      .prepare(
        `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
         VALUES (?, ?, ?, '본문', ?, 0, ?)`,
      )
      .run(categoryId, no, 900 + seq, maxScore, new Date().toISOString()).lastInsertRowid,
  );
}

interface QRow {
  score: number | null;
  max_score: number | null;
  answer_choice: string | null;
  scoring_mode: string;
  needs_recheck: number;
  row_version: number;
  findings_text: string | null;
}
const qRow = (id: number, d: Database.Database = db): QRow =>
  d
    .prepare(
      `SELECT score, max_score, answer_choice, scoring_mode, needs_recheck, row_version, findings_text
       FROM question WHERE id = ?`,
    )
    .get(id) as QRow;
const rv = (id: number, d: Database.Database = db): number => qRow(id, d).row_version;
const logCount = (id: number, d: Database.Database = db): number =>
  (d.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity='question' AND entity_id = ?`).get(id) as {
    n: number;
  }).n;

function addMetric(key: string, value: string | null, cycleId = 1): number {
  return Number(
    db
      .prepare(
        `INSERT INTO org_metric (cycle_id, metric_key, label, value, value_type, updated_at)
         VALUES (?, ?, ?, ?, 'number', ?)`,
      )
      .run(cycleId, key, `지표 ${key}`, value, new Date().toISOString()).lastInsertRowid,
  );
}

async function setMetric(id: number, value: string): Promise<void> {
  const m = db.prepare('SELECT row_version FROM org_metric WHERE id = ?').get(id) as { row_version: number };
  const r = await call(A, 'PATCH', `/api/org/metrics/${id}`, { rowVersion: m.row_version, value });
  expect(r.status).toBe(200);
}

/** 합산 문항 준비: 모드 전환 + 항목 추가. 항목 id 목록을 돌려준다 */
async function makeComposite(qid: number, maxes: number[]): Promise<number[]> {
  expect((await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'composite', rowVersion: rv(qid) })).status).toBe(200);
  let last: any = null;
  for (const [i, m] of maxes.entries()) {
    last = await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: `항목${i + 1}`, maxScore: m, rowVersion: rv(qid) });
    expect(last.status).toBe(201);
  }
  return (last?.body.criteria ?? []).map((c: { id: number }) => c.id);
}

type Band = { lower: number | null; upper: number | null; score: number };
const BANDS_1_5: Band[] = [
  { lower: null, upper: 5, score: 1 },
  { lower: 5, upper: null, score: 5 },
];

/** 자동배점 문항 준비: 모드 전환 + 규칙 저장 (+ 계산) */
async function makeAuto(qid: number, metricKey: string | null, bands: Band[] = BANDS_1_5, compute = true): Promise<void> {
  expect((await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'auto', rowVersion: rv(qid) })).status).toBe(200);
  expect(
    (await call(A, 'PUT', `/api/questions/${qid}/auto-rule`, { sourceMetricKey: metricKey, bands, rowVersion: rv(qid) }))
      .status,
  ).toBe(200);
  if (compute) {
    expect((await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: rv(qid) })).status).toBe(200);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
describe('CS-05, PRE-12, REV-01: 옛 화면의 채점 변경과 재확인 해소는 409', () => {
  it('세부항목 점수: 옛 버전이면 409 + 서버본, 다른 편집자의 값은 그대로', async () => {
    const qid = newQuestion(4);
    const [cid] = await makeComposite(qid, [4]);
    const bView = (await call(B, 'GET', `/api/questions/${qid}/scoring`)).body;
    const a = await call(A, 'PATCH', `/api/questions/criteria/${cid}`, { score: 4, rowVersion: bView.rowVersion });
    expect(a.status).toBe(200);
    const b = await call(B, 'PATCH', `/api/questions/criteria/${cid}`, { score: 1, rowVersion: bView.rowVersion });
    expect(b.status).toBe(409);
    expect(b.body.server.criteria[0].score).toBe(4); // 서버본을 함께 돌려줘 화면이 최신으로 바뀐다
    expect(qRow(qid).score).toBe(4);
  });

  it('세부항목 추가, 이름 수정, 삭제는 총점이 그대로여도 문항 버전을 올린다 (옛 화면을 가려내려면)', async () => {
    const qid = newQuestion(10);
    await makeComposite(qid, []);
    const v0 = rv(qid);
    const add = await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: '절차', maxScore: 4, rowVersion: v0 });
    expect(add.status).toBe(201);
    expect(add.body.rowVersion).toBeGreaterThan(v0);
    const cid = add.body.criteria[0].id as number;
    const v1 = rv(qid);
    const ren = await call(A, 'PATCH', `/api/questions/criteria/${cid}`, { label: '절차 문서화', rowVersion: v1 });
    expect(ren.status).toBe(200);
    expect(ren.body.rowVersion).toBeGreaterThan(v1);
    const v2 = rv(qid);
    const del = await call(A, 'DELETE', `/api/questions/criteria/${cid}`, { rowVersion: v2 });
    expect(del.status).toBe(200);
    expect(del.body.rowVersion).toBeGreaterThan(v2);
    // 삭제 전 버전(v2)을 든 옛 화면의 추가 → 409
    const again = await call(B, 'POST', `/api/questions/${qid}/criteria`, { label: '늦은 추가', maxScore: 1, rowVersion: v2 });
    expect(again.status).toBe(409);
  });

  it('채점 방식 전환: 옛 화면이면 409, 다른 편집자가 방금 저장한 예 3점은 지워지지 않는다', async () => {
    const qid = newQuestion(3);
    const bView = (await call(B, 'GET', `/api/questions/${qid}`)).body;
    const aView = (await call(A, 'GET', `/api/questions/${qid}`)).body;
    expect(
      (await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: aView.rowVersion, answerChoice: 'yes', score: 3 })).status,
    ).toBe(200);
    const sw = await call(B, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'composite', rowVersion: bView.rowVersion });
    expect(sw.status).toBe(409);
    expect(qRow(qid)).toMatchObject({ answer_choice: 'yes', score: 3, scoring_mode: 'simple' });
  });

  it('구간표 저장: 옛 화면이면 409, 저장하면 문항 버전이 오른다', async () => {
    const qid = newQuestion(7);
    addMetric('rate_v', '1');
    await makeAuto(qid, 'rate_v', BANDS_1_5, false);
    const bView = (await call(B, 'GET', `/api/questions/${qid}/scoring`)).body;
    const a = await call(A, 'PUT', `/api/questions/${qid}/auto-rule`, {
      sourceMetricKey: 'rate_v',
      rowVersion: bView.rowVersion,
      bands: [
        { lower: null, upper: 3, score: 0 },
        { lower: 3, upper: null, score: 7 },
      ],
    });
    expect(a.status).toBe(200);
    expect(a.body.rowVersion).toBeGreaterThan(bView.rowVersion);
    const b = await call(B, 'PUT', `/api/questions/${qid}/auto-rule`, {
      sourceMetricKey: 'rate_v',
      rowVersion: bView.rowVersion,
      bands: bView.autoRule.bands,
    });
    expect(b.status).toBe(409);
    const bands = (await call(A, 'GET', `/api/questions/${qid}/scoring`)).body.autoRule.bands;
    expect(bands[1]).toMatchObject({ lower: 3, score: 7 }); // A 의 구간표가 남는다
  });

  it('수기 점수와 계산도 옛 화면이면 409', async () => {
    const qid = newQuestion(5);
    addMetric('rate_o', '7');
    await makeAuto(qid, 'rate_o');
    const old = rv(qid);
    expect((await call(A, 'POST', `/api/questions/${qid}/scoring-override`, { score: 3, reason: '실사 반영', rowVersion: old })).status).toBe(200);
    const b = await call(B, 'POST', `/api/questions/${qid}/scoring-override`, { score: 0, reason: '옛 화면', rowVersion: old });
    expect(b.status).toBe(409);
    expect((await call(B, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: old })).status).toBe(409);
    expect(qRow(qid).score).toBe(3);
  });

  it('기대 버전 없이 보낸 채점 변경은 400 (모든 저장이 로드 시점 row_version 을 동봉, 설계서 §5)', async () => {
    const qid = newQuestion(5);
    expect((await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'composite' })).status).toBe(400);
    await makeComposite(qid, [2]);
    expect((await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: 'x', maxScore: 1 })).status).toBe(400);
    expect((await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`)).status).toBe(400);
  });

  it('409 로 거부된 요청도 change_log 에 conflict_lost 로 남는다', async () => {
    const qid = newQuestion(5);
    const [cid] = await makeComposite(qid, [5]);
    const before = (db
      .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity='question' AND entity_id=? AND action='conflict_lost'`)
      .get(qid) as { n: number }).n;
    expect((await call(B, 'PATCH', `/api/questions/criteria/${cid}`, { score: 2, rowVersion: 1 })).status).toBe(409);
    const row = db
      .prepare(
        `SELECT after_json FROM change_log WHERE entity='question' AND entity_id=? AND action='conflict_lost'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(qid) as { after_json: string };
    expect(
      (db
        .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity='question' AND entity_id=? AND action='conflict_lost'`)
        .get(qid) as { n: number }).n,
    ).toBe(before + 1);
    expect(JSON.parse(row.after_json).submitted).toMatchObject({ score: 2 });
  });

  // R2-12: 화면은 409 의 서버본이 보던 채점과 같을 때만 새 버전으로 한 번 더 보낸다(ScoringPanel sameScoring).
  // 문항 내용이 바뀐 것도 '다름'으로 가려내도록 서버본에 문항 내용의 확인값(questionHash)이 있어야 한다
  it('채점 정보의 questionHash 는 본문, 배점, 해당없음 허용, 유형이 바뀌면 달라지고, 지적이나 점수 저장으로는 그대로다', async () => {
    const e = await makeEnv();
    try {
      const file = (over: Partial<ParseResult['questions'][number]>): ParseResult => ({
        categoryCode: '70',
        categoryName: '실습',
        revisionSummary: [],
        questions: [
          { questionNo: '70.010.010', body: '실습 점검을 하는가?', maxScore: 5, allowNa: false, questionType: 'basic', ...over },
        ],
        warnings: [],
      });
      const importQuestion = async (over: Partial<ParseResult['questions'][number]>): Promise<number> => {
        const dry = dryRunFromParsed(e.db, [{ fileName: '가상문항-70.pdf', parse: file(over) }], A);
        await commitBatch(e.db, dry.batchId, 'overwrite', A, {});
        return (e.db.prepare(`SELECT id FROM question WHERE question_no = '70.010.010'`).get() as { id: number }).id;
      };
      const qid = await importQuestion({});
      const scoring = async () => (await call(B, 'GET', `/api/questions/${qid}/scoring`, undefined, e)).body;
      const v = () => rv(qid, e.db);
      await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'composite', rowVersion: v() }, e);
      for (const [label, maxScore] of [['계획', 2], ['시행', 3]] as const)
        expect((await call(A, 'POST', `/api/questions/${qid}/criteria`, { label, maxScore, rowVersion: v() }, e)).status).toBe(201);
      const seen = await scoring();
      expect(seen.questionHash).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));

      // 지적 저장과 항목 점수는 문항 내용이 아니다: 이때는 다시 묻지 않고 저장해야 한다
      expect((await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: v(), findingsText: '기록' }, e)).status).toBe(200);
      const [plan, act] = seen.criteria.map((c: { id: number }) => c.id) as [number, number];
      expect((await call(A, 'PATCH', `/api/questions/criteria/${plan}`, { score: 2, rowVersion: v() }, e)).status).toBe(200);
      expect((await scoring()).questionHash).toBe(seen.questionHash);

      // 정정본이 본문만 바꾸면 채점 내용은 같아 보인다: 409 의 서버본에서 문항이 바뀐 것을 알 수 있어야 한다
      const before = await scoring();
      await importQuestion({ body: '실습 점검을 하지 않는가?' });
      const late = await call(B, 'PATCH', `/api/questions/criteria/${act}`, { score: 3, rowVersion: before.rowVersion }, e);
      expect(late.status).toBe(409);
      const { questionHash: hashBefore, rowVersion: _v1, ...restBefore } = before;
      const { questionHash: hashAfter, rowVersion: _v2, ...restAfter } = late.body.server;
      expect(restAfter).toEqual(restBefore);
      expect(hashAfter).not.toBe(hashBefore);

      // 배점, 해당없음 허용, 유형도 하나씩 바뀔 때마다 달라진다
      const hashes = [hashBefore, hashAfter];
      for (const over of [{ maxScore: 6 }, { allowNa: true }, { questionType: 'core' }] as const) {
        await importQuestion(over);
        hashes.push((await scoring()).questionHash);
      }
      expect(new Set(hashes).size).toBe(hashes.length);
      await importQuestion({});
      expect((await scoring()).questionHash).toBe(seen.questionHash); // 처음 내용으로 되돌리면 같은 값
    } finally {
      await closeEnv(e);
    }
  });

  it('REV-01: 재확인 목록을 본 뒤 다른 편집자가 문항을 바꾸면 [확인 완료]는 409, 재확인은 그대로 남는다', async () => {
    const qid = newQuestion(5);
    db.prepare('UPDATE question SET needs_recheck = 1 WHERE id = ?').run(qid);
    const seen = (await call(B, 'GET', '/api/review/summary')).body.recheck.find(
      (r: { questionId: number }) => r.questionId === qid,
    );
    expect(seen.rowVersion).toBe(rv(qid)); // 목록이 본 버전을 함께 준다
    const aView = (await call(A, 'GET', `/api/questions/${qid}`)).body;
    expect(
      (await call(A, 'PATCH', `/api/questions/${qid}`, {
        rowVersion: aView.rowVersion,
        answerChoice: 'no',
        findingsText: '새 지적',
      })).status,
    ).toBe(200);
    const stale = await call(B, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: seen.rowVersion });
    expect(stale.status).toBe(409);
    expect(qRow(qid).needs_recheck).toBe(1);
    // 새로 본 버전으로는 해소된다
    const fresh = (await call(B, 'GET', '/api/review/summary')).body.recheck.find(
      (r: { questionId: number }) => r.questionId === qid,
    );
    const ok = await call(B, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: fresh.rowVersion });
    expect(ok.status).toBe(200);
    expect(qRow(qid).needs_recheck).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CS-04, PRE-14: [다시 계산해 확정]은 책임자가 본 값으로만, 확정은 늘 기록', () => {
  it('미리보기(1 → 5) 뒤 지표가 바뀌어 새 점수가 다르면 409, 점수와 stale 은 그대로', async () => {
    const qid = newQuestion(7);
    const mid = addMetric('rate_b', '1');
    await makeAuto(qid, 'rate_b');
    expect(qRow(qid).score).toBe(1);
    await setMetric(mid, '7');
    const preview = (await call(B, 'GET', '/api/review/summary')).body.autoStale.find(
      (s: { questionId: number }) => s.questionId === qid,
    );
    expect(preview).toMatchObject({ currentScore: 1, newScore: 5, metricValue: '7' });
    await setMetric(mid, '2'); // 그 사이 정정
    const before = logCount(qid);
    const confirm = await call(B, 'POST', `/api/questions/${qid}/auto-rule/compute`, {
      rowVersion: preview.rowVersion,
      expectedScore: preview.newScore,
      expectedMetricValue: preview.metricValue,
    });
    expect(confirm.status).toBe(409);
    expect(confirm.body.computedScore).toBe(1);
    expect(qRow(qid).score).toBe(1);
    expect((db.prepare('SELECT stale FROM auto_score_state WHERE question_id = ?').get(qid) as { stale: number }).stale).toBe(1);
    expect(logCount(qid) - before).toBeGreaterThanOrEqual(1); // 거절도 기록된다
  });

  it('점수가 같은 구간이어도 본 지표값과 다르면 409', async () => {
    const qid = newQuestion(7);
    const mid = addMetric('rate_e', '1');
    await makeAuto(qid, 'rate_e');
    await setMetric(mid, '7');
    const preview = (await call(B, 'GET', '/api/review/summary')).body.autoStale.find(
      (s: { questionId: number }) => s.questionId === qid,
    );
    await setMetric(mid, '8'); // 같은 구간(5점)
    const confirm = await call(B, 'POST', `/api/questions/${qid}/auto-rule/compute`, {
      rowVersion: preview.rowVersion,
      expectedScore: preview.newScore,
      expectedMetricValue: preview.metricValue,
    });
    expect(confirm.status).toBe(409);
  });

  it('본 값 그대로면 확정되고, 점수가 같아도 확정 사건이 change_log 에 1건 남고 버전이 오른다', async () => {
    const qid = newQuestion(7);
    const mid = addMetric('rate_c', '1');
    await makeAuto(qid, 'rate_c');
    await setMetric(mid, '2'); // 1 → 2, 같은 구간(1점)
    const preview = (await call(B, 'GET', '/api/review/summary')).body.autoStale.find(
      (s: { questionId: number }) => s.questionId === qid,
    );
    expect(preview).toMatchObject({ currentScore: 1, newScore: 1, pending: 'stale' });
    const before = logCount(qid);
    const v = rv(qid);
    const r = await call(B, 'POST', `/api/questions/${qid}/auto-rule/compute`, {
      rowVersion: preview.rowVersion,
      expectedScore: preview.newScore,
      expectedMetricValue: preview.metricValue,
    });
    expect(r.status).toBe(200);
    expect(r.body.autoRule.state.stale).toBe(false);
    expect(logCount(qid) - before).toBe(1);
    expect(rv(qid)).toBeGreaterThan(v);
    const log = db
      .prepare(`SELECT actor_id, after_json FROM change_log WHERE entity='question' AND entity_id=? ORDER BY id DESC LIMIT 1`)
      .get(qid) as { actor_id: number; after_json: string };
    expect(log.actor_id).toBe(B);
    expect(JSON.parse(log.after_json)).toMatchObject({ score: 1, metricValue: '2' });
  });

  it('미리보기는 문항이 속한 주기의 지표로 계산해 확정값과 같다 (다른 연도 문항)', async () => {
    const now = new Date().toISOString();
    const cy = Number(
      db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2027년 심사','active',2027,?)`).run(now)
        .lastInsertRowid,
    );
    db.prepare(`INSERT OR REPLACE INTO app_setting (key, value) VALUES ('activeCycleId', '1')`).run();
    const cat = Number(
      db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (?, '50', '개인정보보호', 1)`).run(cy)
        .lastInsertRowid,
    );
    const qid = newQuestion(7, cat);
    addMetric('rate_y', '1'); // 현재(2026) 주기: 1 → 1점
    const m27 = addMetric('rate_y', '1', cy); // 2027 주기
    await makeAuto(qid, 'rate_y');
    await setMetric(m27, '9'); // 2027 지표만 5점 구간으로
    // 확인 필요 목록은 고른 연도의 문항만 싣는다(G3, cycle-scope-4): 2027 문항은 그 주기 범위로 본다
    const preview = (await call(B, 'GET', `/api/review/summary?cycle=${cy}`)).body.autoStale.find(
      (s: { questionId: number }) => s.questionId === qid,
    );
    expect(preview).toMatchObject({ newScore: 5, metricValue: '9' });
    const r = await call(B, 'POST', `/api/questions/${qid}/auto-rule/compute`, {
      rowVersion: preview.rowVersion,
      expectedScore: preview.newScore,
      expectedMetricValue: preview.metricValue,
    });
    expect(r.status).toBe(200);
    expect(r.body.score).toBe(5);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CS-03, PRE-12: 세부항목 배점 합은 문항 배점을 넘을 수 없다', () => {
  it('배점 5 문항에 5점 항목 두 개: 두 번째 추가는 400', async () => {
    const qid = newQuestion(5);
    await makeComposite(qid, [5]);
    const second = await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: '항목2', maxScore: 5, rowVersion: rv(qid) });
    expect(second.status).toBe(400);
    expect(String(second.body.details)).toContain('배점');
    expect((await call(A, 'GET', `/api/questions/${qid}/scoring`)).body.criteriaTotal.maxScore).toBe(5);
  });

  it('합이 모자라는 구성은 허용한다(만드는 중간 상태: 화면이 경고)', async () => {
    const qid = newQuestion(10);
    const ids = await makeComposite(qid, [4]);
    expect(ids).toHaveLength(1);
  });

  it('항목 배점을 올려 합이 넘으면 400, 총점은 문항 배점을 넘지 않는다', async () => {
    const qid = newQuestion(10);
    const [c1, c2] = await makeComposite(qid, [6, 4]);
    expect((await call(A, 'PATCH', `/api/questions/criteria/${c2}`, { maxScore: 5, rowVersion: rv(qid) })).status).toBe(400);
    await call(A, 'PATCH', `/api/questions/criteria/${c1}`, { score: 6, rowVersion: rv(qid) });
    await call(A, 'PATCH', `/api/questions/criteria/${c2}`, { score: 4, rowVersion: rv(qid) });
    const row = qRow(qid);
    expect(row.score).toBe(10);
    expect(row.score!).toBeLessThanOrEqual(row.max_score!);
  });

  it('하위 항목을 지워 상위 항목이 다시 리프가 되면서 합이 넘으면 400', async () => {
    const qid = newQuestion(5);
    const [pa] = await makeComposite(qid, [3]);
    const child = await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: '하위', maxScore: 1, parentId: pa, rowVersion: rv(qid) });
    expect(child.status).toBe(201);
    const childId = child.body.criteria.find((c: { parentId: number | null }) => c.parentId === pa).id as number;
    expect((await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: '항목B', maxScore: 4, rowVersion: rv(qid) })).status).toBe(201);
    // 리프 = 하위(1) + 항목B(4) = 5. 하위를 지우면 항목1(3) + 항목B(4) = 7 > 5
    const del = await call(A, 'DELETE', `/api/questions/criteria/${childId}`, { rowVersion: rv(qid) });
    expect(del.status).toBe(400);
  });

  it('이미 넘는 옛 자료는 합을 줄이는 변경만 받는다', async () => {
    const qid = newQuestion(6);
    await makeComposite(qid, []);
    const ins = db.prepare(
      `INSERT INTO question_criterion (question_id, parent_id, sort, label, max_score) VALUES (?, NULL, ?, ?, 5)`,
    );
    const c1 = Number(ins.run(qid, 1, '옛1').lastInsertRowid);
    ins.run(qid, 2, '옛2');
    expect((await call(A, 'PATCH', `/api/questions/criteria/${c1}`, { maxScore: 3, rowVersion: rv(qid) })).status).toBe(200);
    expect((await call(A, 'POST', `/api/questions/${qid}/criteria`, { label: '더', maxScore: 1, rowVersion: rv(qid) })).status).toBe(400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('SCO-01, SCO-02: 배점이 줄거나 없어진 뒤에도 점수는 배점 안', () => {
  function parse(maxScore: number | null): ParseResult {
    return {
      categoryCode: '70',
      categoryName: '실습',
      revisionSummary: [],
      questions: [{ questionNo: '70.010.010', body: '실습 점검을 하는가?', maxScore, allowNa: false }],
      warnings: [],
    };
  }
  async function importMax(e: Env, maxScore: number | null): Promise<number> {
    const dry = dryRunFromParsed(e.db, [{ fileName: '가상문항-70.pdf', parse: parse(maxScore) }], A);
    await commitBatch(e.db, dry.batchId, 'overwrite', A, {});
    return (e.db.prepare(`SELECT id FROM question WHERE question_no = '70.010.010'`).get() as { id: number }).id;
  }

  it('SCO-01: 자동배점 5점 문항의 배점을 2로 낮추면 옛 구간표 계산, 재확인 해소가 모두 막히고, 구간표를 고치면 풀린다', async () => {
    const e = await makeEnv();
    try {
      const qid = await importMax(e, 5);
      e.db
        .prepare(
          `INSERT INTO org_metric (cycle_id, metric_key, label, value, value_type, updated_at)
           SELECT c.cycle_id, 'cnt', '건수', '3', 'number', 'now' FROM question q JOIN category c ON c.id = q.category_id WHERE q.id = ?`,
        )
        .run(qid);
      const v = () => rv(qid, e.db);
      expect((await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'auto', rowVersion: v() }, e)).status).toBe(200);
      expect(
        (await call(A, 'PUT', `/api/questions/${qid}/auto-rule`, { sourceMetricKey: 'cnt', bands: [{ lower: null, upper: null, score: 5 }], rowVersion: v() }, e))
          .status,
      ).toBe(200);
      expect((await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: v() }, e)).body.score).toBe(5);

      await importMax(e, 2); // 배점 5 → 2
      expect(qRow(qid, e.db)).toMatchObject({ max_score: 2, score: 5, needs_recheck: 1 });
      const resolve = await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: v() }, e);
      expect(resolve.status).toBe(400);
      expect(String(resolve.body.details)).toContain('배점');
      const again = await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: v() }, e);
      expect(again.status).toBe(400);
      expect(qRow(qid, e.db)).toMatchObject({ score: 5, needs_recheck: 1 });

      // 구간표를 배점 안으로 고치고 다시 계산하면 해소할 수 있다
      expect(
        (await call(A, 'PUT', `/api/questions/${qid}/auto-rule`, { sourceMetricKey: 'cnt', bands: [{ lower: null, upper: null, score: 2 }], rowVersion: v() }, e))
          .status,
      ).toBe(200);
      expect((await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: v() }, e)).body.score).toBe(2);
      expect((await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: v() }, e)).status).toBe(200);
      expect(qRow(qid, e.db)).toMatchObject({ score: 2, max_score: 2, needs_recheck: 0 });
    } finally {
      await closeEnv(e);
    }
  });

  it('SCO-01: 배점이 줄어든 뒤 자동으로 되돌리면 옛 계산값을 되살리지 않고, 점수와 스냅샷이 어긋나지 않는다', async () => {
    const e = await makeEnv();
    try {
      const qid = await importMax(e, 5);
      e.db
        .prepare(
          `INSERT INTO org_metric (cycle_id, metric_key, label, value, value_type, updated_at)
           SELECT c.cycle_id, 'cnt', '건수', '3', 'number', 'now' FROM question q JOIN category c ON c.id = q.category_id WHERE q.id = ?`,
        )
        .run(qid);
      const v = () => rv(qid, e.db);
      await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'auto', rowVersion: v() }, e);
      await call(A, 'PUT', `/api/questions/${qid}/auto-rule`, { sourceMetricKey: 'cnt', bands: [{ lower: null, upper: null, score: 5 }], rowVersion: v() }, e);
      expect((await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: v() }, e)).body.score).toBe(5);
      expect((await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'simple', rowVersion: v() }, e)).status).toBe(200);
      await importMax(e, 2); // 배점 5 → 2 (simple, 점수 없음이라 재확인 대상 아님)

      const back = await call(A, 'PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'auto', rowVersion: v() }, e);
      expect(back.status).toBe(200);
      expect(back.body).toMatchObject({ score: null, maxScore: 2, autoRule: { state: { stale: true, computedScore: null } } });
      const modeCheck = runIntegrityCheck(e.db, '/nonexistent').checks.find((c) => c.name === '합산, 자동 채점의 점수가 계산값과 맞음')!;
      expect(modeCheck.offenders.filter((o) => (o as { questionId: number }).questionId === qid)).toEqual([]);
      // 버린 옛 계산값은 change_log 에 남는다(조용한 유실 금지)
      const dropped = e.db
        .prepare(`SELECT before_json FROM change_log WHERE entity = 'auto_score_state' AND entity_id = ? ORDER BY id DESC LIMIT 1`)
        .get(qid) as { before_json: string } | undefined;
      expect(JSON.parse(dropped!.before_json)).toMatchObject({ computedScore: 5 });
      // 확인 필요에 다시 계산할 대상으로 보이고, 지금 구간표(5점)는 배점(2)을 넘어 확정할 수 없다는 사유가 붙는다
      const review = await call(A, 'GET', '/api/review/summary', undefined, e);
      expect(review.body.autoStale.find((r: { questionId: number }) => r.questionId === qid)).toMatchObject({
        pending: 'stale',
        currentScore: null,
        problem: expect.stringContaining('배점'),
      });
    } finally {
      await closeEnv(e);
    }
  });

  it('SCO-01: 배점이 없는 자동 문항은 계산값과 수기 점수(0 초과)를 저장하지 않는다', async () => {
    const qid = newQuestion(null);
    addMetric('rate_n', '9');
    await makeAuto(qid, 'rate_n', BANDS_1_5, false);
    const c = await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, { rowVersion: rv(qid) });
    expect(c.status).toBe(400);
    const o = await call(A, 'POST', `/api/questions/${qid}/scoring-override`, { score: 3, reason: '임의', rowVersion: rv(qid) });
    expect(o.status).toBe(400);
    expect(qRow(qid).score).toBeNull();
  });

  it('배점이 없는 합산 문항에는 세부항목 점수를 넣을 수 없다', async () => {
    const qid = newQuestion(null);
    const [cid] = await makeComposite(qid, [2]);
    expect((await call(A, 'PATCH', `/api/questions/criteria/${cid}`, { score: 2, rowVersion: rv(qid) })).status).toBe(400);
    expect(qRow(qid).score).toBeNull();
  });

  it('단순 문항의 재확인 해소: 점수가 배점을 넘으면 400, 점수를 고치면 해소된다', async () => {
    const qid = newQuestion(5);
    const view = (await call(A, 'GET', `/api/questions/${qid}`)).body;
    await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: view.rowVersion, answerChoice: 'yes', score: 5 });
    db.prepare('UPDATE question SET max_score = 2, needs_recheck = 1, row_version = row_version + 1 WHERE id = ?').run(qid);
    expect((await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: rv(qid) })).status).toBe(400);
    expect((await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: rv(qid), score: 2 })).status).toBe(200);
    expect((await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: rv(qid) })).status).toBe(200);
  });

  it('SCO-02: 배점이 없어진 문항의 남은 점수는 재확인으로 올라가고, 지적 저장은 막히지 않으며, 점수를 지우면 해소된다', async () => {
    const e = await makeEnv();
    try {
      const qid = await importMax(e, 2);
      expect(
        (await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: rv(qid, e.db), answerChoice: 'yes', score: 2 }, e)).status,
      ).toBe(200);
      await importMax(e, null); // 배점 2 → 없음
      expect(qRow(qid, e.db)).toMatchObject({ max_score: null, score: 2, needs_recheck: 1 });
      const findings = await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: rv(qid, e.db), findingsText: '기록' }, e);
      expect(findings.status).toBe(200);
      expect(qRow(qid, e.db)).toMatchObject({ findings_text: '기록', score: 2 });
      expect((await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: rv(qid, e.db) }, e)).status).toBe(400);
      expect((await call(A, 'PATCH', `/api/questions/${qid}`, { rowVersion: rv(qid, e.db), score: null }, e)).status).toBe(200);
      expect((await call(A, 'POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: rv(qid, e.db) }, e)).status).toBe(200);
    } finally {
      await closeEnv(e);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CS-09, SCO-03: 채점 완성도는 목록, 상세, 답변 수, 엑셀 상태, 결과 요약이 같은 정의를 쓴다', () => {
  let e: Env;
  const ids: Record<string, number> = {};
  beforeAll(async () => {
    e = await makeEnv();
    const d = e.db;
    const link = d.prepare(`INSERT INTO question_link (question_id, url, created_at) VALUES (?, 'http://example.invalid/x', 'now')`);
    const mk = (key: string, max: number | null) => {
      ids[key] = newQuestion(max, 1, d);
      link.run(ids[key]); // 모두 근거 있음 → 상태는 채점만으로 갈린다
    };
    mk('none', 5);
    mk('yesNull', 5);
    mk('yesScored', 5);
    mk('no', 5);
    mk('yesNoMax', null);
    mk('compPartial', 8);
    mk('compDone', 8);
    mk('autoNone', 5);
    mk('overMax', 5);
    mk('scoreNoMax', 5);
    const patch = async (id: number, body: Record<string, unknown>) =>
      expect((await call(A, 'PATCH', `/api/questions/${id}`, { rowVersion: rv(id, d), ...body }, e)).status).toBe(200);
    await patch(ids.yesNull!, { answerChoice: 'yes', score: null });
    await patch(ids.yesScored!, { answerChoice: 'yes', score: 4 });
    await patch(ids.no!, { answerChoice: 'no' });
    await patch(ids.yesNoMax!, { answerChoice: 'yes' });
    await patch(ids.overMax!, { answerChoice: 'yes', score: 5 });
    await patch(ids.scoreNoMax!, { answerChoice: 'yes', score: 3 });
    // 문항 가져오기가 배점을 낮추거나 없앤 뒤의 재확인 대기: 점수는 덮어쓰지 않고 남는다(SCO-01, SCO-02)
    d.prepare('UPDATE question SET max_score = 2, needs_recheck = 1 WHERE id = ?').run(ids.overMax);
    d.prepare('UPDATE question SET max_score = NULL, needs_recheck = 1 WHERE id = ?').run(ids.scoreNoMax);
    for (const key of ['compPartial', 'compDone'] as const) {
      const id = ids[key]!;
      await call(A, 'PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'composite', rowVersion: rv(id, d) }, e);
      await call(A, 'POST', `/api/questions/${id}/criteria`, { label: '계획', maxScore: 4, rowVersion: rv(id, d) }, e);
      const r = await call(A, 'POST', `/api/questions/${id}/criteria`, { label: '시행', maxScore: 4, rowVersion: rv(id, d) }, e);
      const [c1, c2] = r.body.criteria.map((c: { id: number }) => c.id);
      await call(A, 'PATCH', `/api/questions/criteria/${c1}`, { score: 4, rowVersion: rv(id, d) }, e);
      if (key === 'compDone') await call(A, 'PATCH', `/api/questions/criteria/${c2}`, { score: 2, rowVersion: rv(id, d) }, e);
    }
    await call(A, 'PATCH', `/api/questions/${ids.autoNone}/scoring-mode`, { mode: 'auto', rowVersion: rv(ids.autoNone!, d) }, e);
  });
  afterAll(async () => {
    await closeEnv(e);
  });

  const expected: Record<string, 'none' | 'partial' | 'done'> = {
    none: 'none',
    yesNull: 'partial',
    yesScored: 'done',
    no: 'done',
    yesNoMax: 'done',
    compPartial: 'partial',
    compDone: 'done',
    autoNone: 'none',
    overMax: 'partial', // 배점을 벗어난 점수는 다시 채점해야 하므로 채점 끝이 아니다
    scoreNoMax: 'partial',
  };

  it('분야 목록 행과 문항 상세가 grading(none, partial, done)을 싣는다', async () => {
    const list = (await call(A, 'GET', '/api/categories/1/questions', undefined, e)).body.questions as {
      id: number;
      grading: string;
    }[];
    for (const [key, want] of Object.entries(expected)) {
      expect(list.find((q) => q.id === ids[key])?.grading, key).toBe(want);
      expect((await call(A, 'GET', `/api/questions/${ids[key]}`, undefined, e)).body.grading, key).toBe(want);
    }
  });

  it('대시보드와 연도 홈의 채점 수(answeredCount)는 채점 끝(done)만 센다', async () => {
    const boot = (await call(A, 'GET', '/api/bootstrap', undefined, e)).body;
    const done = Object.values(expected).filter((v) => v === 'done').length;
    expect(boot.categories[0].answeredCount).toBe(done);
    expect(boot.cycles[0].answeredCount).toBe(done);
  });

  it('엑셀 상태 열: 채점 중(예 + 점수 없음, 일부 채점 합산)은 진행 중', () => {
    const rows = collectExportCategories(e.db, 1)[0]!.questions;
    const status = (key: string) => statusText(rows.find((r) => r.id === ids[key])!);
    expect(status('yesNull')).toBe('진행 중');
    expect(status('compPartial')).toBe('진행 중');
    expect(status('compDone')).toBe('완료');
    expect(status('yesScored')).toBe('완료');
    expect(status('yesNoMax')).toBe('완료');
    expect(status('overMax')).toBe('진행 중');
    expect(status('scoreNoMax')).toBe('진행 중');
  });

  it('결과 요약 감점: 일부 채점 합산은 빼고, 다 채점한 합산의 감점은 넣는다', async () => {
    const items = (await call(A, 'GET', '/api/summary', undefined, e)).body.categories.flatMap(
      (c: { items: { id: number; deducted: boolean }[] }) => c.items,
    ) as { id: number; deducted: boolean }[];
    const deducted = (key: string) => items.find((i) => i.id === ids[key])?.deducted ?? false;
    expect(deducted('compPartial')).toBe(false);
    expect(deducted('compDone')).toBe(true);
    expect(deducted('yesScored')).toBe(true);
    expect(deducted('no')).toBe(true);
    expect(deducted('yesNull')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('SCO-04: 규칙만 저장하고 계산하지 않은 자동배점 문항', () => {
  it('지표를 연결한 규칙만 저장해도 확인 필요에 오르지 않고 문항에서 계산할 수 있다', async () => {
    const qid = newQuestion(5);
    addMetric('rate_u', '7');
    const openBefore = computeReadiness(db).totals.reviewOpen;
    await makeAuto(qid, 'rate_u', BANDS_1_5, false);
    const review = (await call(A, 'GET', '/api/review/summary')).body;
    expect(review.autoStale.some((s: { questionId: number }) => s.questionId === qid)).toBe(false);
    expect(review.total).toBe(openBefore);
    expect(computeReadiness(db).totals.reviewOpen).toBe(openBefore);
    const r = await call(A, 'POST', `/api/questions/${qid}/auto-rule/compute`, {
      rowVersion: rv(qid),
      expectedScore: 5,
      expectedMetricValue: '7',
    });
    expect(r.status).toBe(200);
    expect(r.body.score).toBe(5);
    expect((await call(A, 'GET', '/api/review/summary')).body.autoStale.some((s: { questionId: number }) => s.questionId === qid)).toBe(false);
    expect(computeReadiness(db).totals.reviewOpen).toBe(openBefore);
  });

  it('점수가 비어도 개정 재확인과 계산 뒤 지표 변경은 각각 한 번만 센다', async () => {
    const before = computeReadiness(db).totals.reviewOpen;
    const simple = newQuestion(5);
    db.prepare("UPDATE question SET answer_choice = 'yes' WHERE id = ?").run(simple);
    await makeComposite(newQuestion(5), [5]);
    const revised = newQuestion(5);
    const stale = newQuestion(5);
    const mid = addMetric('rate_empty', null);
    await makeAuto(revised, 'rate_empty', BANDS_1_5, false);
    db.prepare('UPDATE question SET needs_recheck = 1 WHERE id = ?').run(revised);
    await makeAuto(stale, 'rate_empty');
    await setMetric(mid, '7');

    const review = (await call(A, 'GET', '/api/review/summary')).body;
    expect(review.recheck).toContainEqual(expect.objectContaining({ questionId: revised, score: null }));
    expect(review.autoStale).toContainEqual(expect.objectContaining({ questionId: stale, currentScore: null, pending: 'stale' }));
    expect(review.total).toBe(before + 2);
    expect(computeReadiness(db).totals.reviewOpen).toBe(review.total);
  });

  it('지표 키 없이 저장한 규칙은 확인 대기가 아니라 지표 미입력으로 센다', async () => {
    const qid = newQuestion(5);
    const before = computeReadiness(db).totals;
    await makeAuto(qid, null, [{ lower: null, upper: null, score: 0 }], false);
    const after = computeReadiness(db).totals;
    expect(after.reviewOpen).toBe(before.reviewOpen);
    expect(after.metricMissing).toBe(before.metricMissing + 1);
    expect((await call(A, 'GET', '/api/review/summary')).body.autoStale.some((s: { questionId: number }) => s.questionId === qid)).toBe(false);
  });
});
