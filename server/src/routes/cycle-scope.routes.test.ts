// 한 연도에 관한 API 가 보고 있는 연도(주기)를 따르는가 (cycle-scope-4, -5, -6, UI-04, PRE-13)와
// 관리자의 현재 주기 지정(PUT /api/org/active-cycle).
// 시나리오: 2026 을 현재 주기로 둔 채 2027 개정판을 가져와 이월한다. 같은 문항 번호가 두 연도에 있다.
import type Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getActiveCycle } from '../db/cycles.js';
import { openDatabase } from '../db/migrate.js';
import { commitBatch, dryRunFromParsed } from '../import/question-pdf-service.js';
import type { ParseResult } from '../pdf/question-parser/types.js';
import { createOrgRouter } from './org.js';
import { createQuestionsRouter } from './questions.js';
import { computeReadiness, createReadinessRouter } from './readiness.js';
import { createReviewRouter } from './review.js';
import { createScoringRouter } from './scoring.js';
import { createSummaryRouter } from './summary.js';

function fixture(
  editionYear: number,
  extra: ParseResult['questions'] = [],
  rev: ParseResult['revisionSummary'] = [],
): ParseResult {
  return {
    categoryCode: null,
    categoryName: '개인정보 보호',
    editionYear,
    revisionSummary: rev,
    questions: [
      { questionNo: '50.010.010', body: '보호책임자를 지정하고 공개하는가?', maxScore: 3, allowNa: false },
      { questionNo: '50.010.020', body: '처리방침을 공개하는가?', maxScore: 3, allowNa: false },
      ...extra,
    ],
    warnings: [],
  };
}

let tmpDir: string;
let db: Database.Database;
let server: Server;
let base: string;
let cy26 = 0;
let cy27 = 0;
const q26: Record<string, number> = {};
const q27: Record<string, number> = {};
const USERS = { admin: 1, editor: 2, viewer: 3 } as const;

async function api(
  method: string,
  urlPath: string,
  bodyObj?: unknown,
  as: keyof typeof USERS = 'admin',
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'x-test-user': String(USERS[as]) };
  if (bodyObj !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function idsOf(cycleId: number): Record<string, number> {
  const rows = db
    .prepare(`SELECT q.question_no AS no, q.id FROM question q JOIN category c ON c.id = q.category_id WHERE c.cycle_id = ?`)
    .all(cycleId) as { no: string; id: number }[];
  return Object.fromEntries(rows.map((r) => [r.no, r.id]));
}

function isStale(questionId: number | undefined): boolean {
  const r = db.prepare('SELECT stale FROM auto_score_state WHERE question_id = ?').get(questionId) as
    | { stale: number }
    | undefined;
  return r?.stale === 1;
}

function clearStale(): void {
  db.prepare('UPDATE auto_score_state SET stale = 0').run();
}

// 채점 변경 요청은 화면이 본 문항 rowVersion 을 함께 보내야 한다(G2, CS-05). 이 파일은 동시 편집이 아니라 최신 버전을 넣어 보낸다.
const v = (qid: number | undefined): number =>
  (db.prepare('SELECT row_version FROM question WHERE id = ?').get(qid) as { row_version: number }).row_version;

const BANDS = [
  { lower: null, upper: 1000, score: 1 },
  { lower: 1000, upper: null, score: 3 },
];

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-cycle-routes-'));
  db = openDatabase(path.join(tmpDir, 'test.db'));
  const ins = db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES (?, 'x', ?, ?, 1)`);
  ins.run('admin1', '관리자', 'admin');
  ins.run('editor1', '편집자', 'editor');
  ins.run('viewer1', '열람자', 'viewer');

  const d26 = dryRunFromParsed(db, [{ fileName: 'a.pdf', parse: fixture(2026) }], 1, { year: 2026 });
  cy26 = (await commitBatch(db, d26.batchId, 'overwrite', 1, {})).cycleId;
  Object.assign(q26, idsOf(cy26));

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: Number(req.headers['x-test-user'] ?? 1) };
    next();
  });
  app.use('/api', createQuestionsRouter(db));
  app.use('/api', createOrgRouter(db));
  app.use('/api', createScoringRouter(db));
  app.use('/api', createReviewRouter(db));
  app.use('/api', createSummaryRouter(db));
  app.use('/api', createReadinessRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 2026 지표와 자동배점 문항
  expect((await api('POST', '/api/org/metrics', { metricKey: 'annual_test_count', label: '전년도 검사 건수', value: 500 })).status).toBe(201);
  expect(
    (await api('PATCH', `/api/questions/${q26['50.010.010']}/scoring-mode`, { mode: 'auto', rowVersion: v(q26['50.010.010']) })).status,
  ).toBe(200);
  expect(
    (
      await api('PUT', `/api/questions/${q26['50.010.010']}/auto-rule`, {
        sourceMetricKey: 'annual_test_count',
        bands: BANDS,
        rowVersion: v(q26['50.010.010']),
      })
    ).status,
  ).toBe(200);
  expect(
    (await api('POST', `/api/questions/${q26['50.010.010']}/auto-rule/compute`, { rowVersion: v(q26['50.010.010']) })).status,
  ).toBe(200);

  // 2027 개정판: 50.010.020 배점 변경(재확인), 50.010.030 신규. 이월 켬, 현재 주기는 2026 그대로
  const d27 = dryRunFromParsed(
    db,
    [
      {
        fileName: 'b.pdf',
        parse: fixture(
          2027,
          [{ questionNo: '50.010.030', body: '국외 이전을 통지하는가?', maxScore: 2, allowNa: false }],
          [{ kind: 'modified', questionNo: '50.010.020', note: '배점 변경' }],
        ),
      },
    ],
    1,
    { year: 2026 },
  );
  cy27 = (await commitBatch(db, d27.batchId, 'overwrite', 1, {})).cycleId;
  Object.assign(q27, idsOf(cy27));
  expect(getActiveCycle(db)!.id).toBe(cy26);
  expect(cy27).not.toBe(cy26);
}, 30000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('기관 지표: 연도별 (cycle-scope-5, PRE-13)', () => {
  it('?cycle= 로 2027 지표를 만들고 2027 자동배점 문항에 연결할 수 있다', async () => {
    const m = await api('POST', `/api/org/metrics?cycle=${cy27}`, {
      metricKey: 'annual_test_count',
      label: '전년도 검사 건수',
      value: 1200,
    });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    const row = db.prepare('SELECT cycle_id FROM org_metric WHERE id = ?').get(m.body.id) as { cycle_id: number };
    expect(row.cycle_id).toBe(cy27);
    expect(
      (await api('PATCH', `/api/questions/${q27['50.010.010']}/scoring-mode`, { mode: 'auto', rowVersion: v(q27['50.010.010']) }))
        .status,
    ).toBe(200);
    const bind = await api('PUT', `/api/questions/${q27['50.010.010']}/auto-rule`, {
      sourceMetricKey: 'annual_test_count',
      bands: BANDS,
      rowVersion: v(q27['50.010.010']),
    });
    expect(bind.status, JSON.stringify(bind.body)).toBe(200);
    const computed = await api('POST', `/api/questions/${q27['50.010.010']}/auto-rule/compute`, {
      rowVersion: v(q27['50.010.010']),
    });
    expect(computed.status).toBe(200);
    expect(computed.body.autoState ?? computed.body).toBeTruthy();
    expect(isStale(q27['50.010.010'])).toBe(false);
  });

  it('GET /api/org 는 고른 연도의 지표를 주고, 현재 주기와 범위 주기를 따로 싣는다', async () => {
    const cur = await api('GET', '/api/org');
    expect(cur.body.activeCycle.id).toBe(cy26);
    expect(cur.body.cycle.id).toBe(cy26);
    expect(cur.body.metrics.map((m: any) => m.value)).toEqual(['500']);
    for (const qs of [`?cycle=${cy27}`, '?year=2027', `?question=${q27['50.010.010']}`]) {
      const r = await api('GET', `/api/org${qs}`);
      expect(r.status, qs).toBe(200);
      expect(r.body.activeCycle.id, qs).toBe(cy26);
      expect(r.body.cycle.id, qs).toBe(cy27);
      expect(r.body.metrics.map((m: any) => m.value), qs).toEqual(['1200']);
    }
    expect((await api('GET', '/api/org?cycle=abc')).status).toBe(400);
    expect((await api('POST', '/api/org/metrics?year=2030', { metricKey: 'x_count', label: '엑스' })).status).toBe(400);
  });

  it('2026 지표 값을 바꾸면 2026 자동배점 문항만 재계산 대상이 된다 (2027 은 그대로)', async () => {
    clearStale();
    const m26 = (await api('GET', '/api/org')).body.metrics[0];
    const r = await api('PATCH', `/api/org/metrics/${m26.id}`, { rowVersion: m26.rowVersion, value: 700 });
    expect(r.status).toBe(200);
    expect(isStale(q26['50.010.010'])).toBe(true);
    expect(isStale(q27['50.010.010'])).toBe(false);
  });

  it('2026 지표를 지우고 되살려도 2027 자동배점 문항은 재계산 대상이 되지 않는다', async () => {
    clearStale();
    const m26 = (await api('GET', '/api/org')).body.metrics[0];
    // R3-10: 삭제는 본 버전과 연도를 함께 보낸다
    expect((await api('DELETE', `/api/org/metrics/${m26.id}`, { rowVersion: m26.rowVersion, cycleId: cy26 })).status).toBe(200);
    expect(isStale(q26['50.010.010'])).toBe(true);
    expect(isStale(q27['50.010.010'])).toBe(false);
    clearStale();
    const restored = await api('POST', '/api/org/metrics', { metricKey: 'annual_test_count', label: '전년도 검사 건수', value: 700 });
    expect(restored.status).toBe(201);
    expect(isStale(q26['50.010.010'])).toBe(true);
    expect(isStale(q27['50.010.010'])).toBe(false);
  });

  it('텍스트형 복원 차단은 같은 연도의 자동배점 연결만 본다', async () => {
    // 2027 에만 연결된 키: 2026 에서 텍스트형으로 되살릴 수 있다
    expect((await api('POST', '/api/org/metrics', { metricKey: 'staff_count', label: '인원', value: 3 })).status).toBe(201);
    const m27 = await api('POST', `/api/org/metrics?cycle=${cy27}`, { metricKey: 'staff_count', label: '인원', value: 4 });
    expect(m27.status).toBe(201);
    expect(
      (await api('PATCH', `/api/questions/${q27['50.010.020']}/scoring-mode`, { mode: 'auto', rowVersion: v(q27['50.010.020']) }))
        .status,
    ).toBe(200);
    expect(
      (
        await api('PUT', `/api/questions/${q27['50.010.020']}/auto-rule`, {
          sourceMetricKey: 'staff_count',
          bands: BANDS,
          rowVersion: v(q27['50.010.020']),
        })
      ).status,
    ).toBe(200);
    const s26 = (await api('GET', '/api/org')).body.metrics.find((m: any) => m.metricKey === 'staff_count');
    expect((await api('DELETE', `/api/org/metrics/${s26.id}`, { rowVersion: s26.rowVersion, cycleId: cy26 })).status).toBe(200);
    const asText = await api('POST', '/api/org/metrics', { metricKey: 'staff_count', label: '인원', valueType: 'text', value: '셋' });
    expect(asText.status, JSON.stringify(asText.body)).toBe(201);
    // 같은 연도(2027)에 연결돼 있으면 여전히 막는다
    expect(
      (await api('DELETE', `/api/org/metrics/${m27.body.id}`, { rowVersion: m27.body.rowVersion, cycleId: cy27 })).status,
    ).toBe(200);
    const blocked = await api('POST', `/api/org/metrics?cycle=${cy27}`, {
      metricKey: 'staff_count',
      label: '인원',
      valueType: 'text',
      value: '넷',
    });
    expect(blocked.status).toBe(400);
  });
});

describe('확인 필요: 연도별 (cycle-scope-4, UI-04, PRE-13)', () => {
  it('?cycle=, ?year= 로 2027 재확인 문항을 보고, 기본은 현재 주기(2026)만', async () => {
    expect((db.prepare('SELECT needs_recheck AS n FROM question WHERE id = ?').get(q27['50.010.020']) as { n: number }).n).toBe(1);
    for (const qs of [`?cycle=${cy27}`, '?year=2027']) {
      const r = await api('GET', `/api/review/summary${qs}`);
      expect(r.status, qs).toBe(200);
      expect(r.body.cycle, qs).toMatchObject({ id: cy27, year: 2027 });
      expect(r.body.recheck.map((x: any) => x.questionId), qs).toContain(q27['50.010.020']);
    }
    const cur = await api('GET', '/api/review/summary');
    expect(cur.body.cycle).toMatchObject({ id: cy26 });
    const ids = new Set(Object.values(q27));
    expect(cur.body.recheck.some((x: any) => ids.has(x.questionId))).toBe(false);
    expect((await api('GET', '/api/review/summary?cycle=abc')).status).toBe(400);
  });

  it('자동배점 재계산 목록은 그 연도 문항만, 새 점수는 그 연도 지표로 계산한다', async () => {
    db.prepare('UPDATE auto_score_state SET stale = 1 WHERE question_id IN (?, ?)').run(q26['50.010.010']!, q27['50.010.010']!);
    const r27 = await api('GET', `/api/review/summary?cycle=${cy27}`);
    const stale27 = r27.body.autoStale.filter((x: any) => x.questionNo === '50.010.010');
    expect(stale27.map((x: any) => x.questionId)).toEqual([q27['50.010.010']]);
    expect(stale27[0]).toMatchObject({ metricValue: '1200', newScore: 3 });
    const r26 = await api('GET', '/api/review/summary');
    const stale26 = r26.body.autoStale.filter((x: any) => x.questionNo === '50.010.010');
    expect(stale26.map((x: any) => x.questionId)).toEqual([q26['50.010.010']]);
    expect(stale26[0]).toMatchObject({ metricValue: '700', newScore: 1 });
  });

  it('총계는 그 연도 준비도 진단의 reviewOpen 과 같다 (상단 배지 = 확인 필요 목록)', async () => {
    for (const cycleId of [cy26, cy27]) {
      const r = await api('GET', `/api/review/summary?cycle=${cycleId}`);
      expect(r.body.total).toBe(computeReadiness(db, cycleId).totals.reviewOpen);
    }
  });
});

describe('결과 요약: 연도별 (cycle-scope-6)', () => {
  it('?year=2027 이면 2027 주기 요약', async () => {
    const r = await api('GET', '/api/summary?year=2027');
    expect(r.status).toBe(200);
    expect(r.body.activeCycle).toMatchObject({ id: cy27, year: 2027 });
    expect((await api('GET', '/api/summary')).body.activeCycle).toMatchObject({ id: cy26 });
    expect((await api('GET', '/api/summary?year=2030')).status).toBe(400);
  });
});

describe('심사 준비도: 연도별 (V9-CLOCK2027-03)', () => {
  it('?year=2027 이면 2027 분야를 집계한다 (?cycle= 과 같은 값). 없는 연도는 다른 연도 값을 주지 않고 400', async () => {
    const byYear = await api('GET', '/api/readiness?year=2027');
    expect(byYear.status).toBe(200);
    expect(byYear.body).toEqual(computeReadiness(db, cy27));
    expect(byYear.body).toEqual((await api('GET', `/api/readiness?cycle=${cy27}`)).body);
    const cur = await api('GET', '/api/readiness');
    expect(cur.body).toEqual(computeReadiness(db, cy26));
    expect(cur.body.categories[0].id).not.toBe(byYear.body.categories[0].id);
    for (const qs of ['?year=2030', '?year=1999', '?year=x', '?cycle=abc', '?cycle=9999']) {
      expect((await api('GET', `/api/readiness${qs}`)).status, qs).toBe(400);
    }
  });
});

describe('없는 연도, 주기: 사유를 화면이 보이는 자리(details)에 준다 (V3-CYCLE-07)', () => {
  it('요약, 확인 필요, 기관 정보, 준비도가 같은 모양으로 답한다', async () => {
    const noYear = { error: 'validation', details: '2030년 주기가 없습니다.' };
    for (const p of ['/api/summary', '/api/review/summary', '/api/org', '/api/readiness']) {
      const byYear = await api('GET', `${p}?year=2030`);
      expect(byYear, p).toEqual({ status: 400, body: noYear });
      const byId = await api('GET', `${p}?cycle=9999`);
      expect(byId, p).toEqual({ status: 400, body: { error: 'validation', details: '잘못된 주기입니다.' } });
    }
    const metric = await api('POST', '/api/org/metrics?year=2030', { metricKey: 'x_count', label: '엑스' });
    expect(metric).toEqual({ status: 400, body: noYear });
  });

  it('fallback=1: 상단 배지의 확인 필요 집계만 현재 주기로 대신하고, 고른 연도의 화면과 지표 저장은 대신하지 않는다 (V3-CYCLE-04)', async () => {
    const badge = await api('GET', '/api/review/summary?year=2030&fallback=1');
    expect(badge.status).toBe(200);
    expect(badge.body).toEqual((await api('GET', '/api/review/summary')).body);
    expect(badge.body.cycle.id).toBe(cy26);
    for (const p of ['/api/summary', '/api/org', '/api/readiness']) {
      expect((await api('GET', `${p}?year=2030&fallback=1`)).status, p).toBe(400);
    }
    const metric = await api('POST', '/api/org/metrics?year=2030&fallback=1', { metricKey: 'x_count', label: '엑스' });
    expect(metric.status).toBe(400);
  });
});

describe('현재 주기 지정: 관리자만, change_log 기록 (UI-04)', () => {
  it('편집자, 열람자는 403', async () => {
    expect((await api('PUT', '/api/org/active-cycle', { cycleId: cy27 }, 'editor')).status).toBe(403);
    expect((await api('PUT', '/api/org/active-cycle', { cycleId: cy27 }, 'viewer')).status).toBe(403);
    expect(getActiveCycle(db)!.id).toBe(cy26);
  });

  it('없는 주기, 잘못된 값은 400', async () => {
    for (const body of [{ cycleId: 9999 }, { cycleId: 'x' }, {}, { cycleId: 1.5 }]) {
      expect((await api('PUT', '/api/org/active-cycle', body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('관리자가 2027 을 현재 주기로 지정하면 기본 범위가 2027 이 되고 change_log 에 앞뒤가 남는다', async () => {
    const r = await api('PUT', '/api/org/active-cycle', { cycleId: cy27 });
    expect(r.status).toBe(200);
    expect(r.body.activeCycle).toMatchObject({ id: cy27, year: 2027 });
    expect(getActiveCycle(db)!.id).toBe(cy27);
    expect((await api('GET', '/api/review/summary')).body.cycle.id).toBe(cy27);
    const log = db
      .prepare(
        `SELECT actor_id, actor_kind, before_json, after_json FROM change_log
         WHERE entity = 'app_setting' AND action = 'update' ORDER BY id DESC LIMIT 1`,
      )
      .get() as { actor_id: number; actor_kind: string; before_json: string; after_json: string };
    expect(log).toMatchObject({ actor_id: USERS.admin, actor_kind: 'user' });
    expect(JSON.parse(log.before_json)).toMatchObject({ activeCycleId: cy26 });
    expect(JSON.parse(log.after_json)).toMatchObject({ activeCycleId: cy27 });
    // 같은 주기를 다시 지정하면 기록 없이 그대로
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n;
    expect((await api('PUT', '/api/org/active-cycle', { cycleId: cy27 })).status).toBe(200);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM change_log`).get() as { n: number }).n).toBe(n);
    // 되돌리기
    expect((await api('PUT', '/api/org/active-cycle', { cycleId: cy26 })).status).toBe(200);
    expect(getActiveCycle(db)!.id).toBe(cy26);
  });
});

// 통합(G2 + G3): G2 가 다시 쓴 확인 필요 질의(계산 전 규칙, rowVersion, blocker, 해소 버전 확인)와 G3 의 연도 범위가
// 한 응답에서 함께 동작하는가. 앞 시험들이 만든 두 주기(2026 현재, 2027 이월) 상태를 이어 쓴다.
describe('확인 필요: 연도 범위와 확인 대기 정의, 해소 버전 확인을 함께 (통합)', () => {
  const BANDS2 = [
    { lower: null, upper: 1000, score: 1 },
    { lower: 1000, upper: null, score: 2 },
  ];

  it('2027 문항의 첫 계산 전 직접 입력한 점수는 2027 목록에만 오르고, 새 점수는 2027 지표로 계산한다', async () => {
    const qid = q27['50.010.030']!; // 2027 신규 문항(배점 2)
    expect(
      (await api('PATCH', `/api/questions/${qid}/scoring-mode`, { mode: 'auto', rowVersion: v(qid) })).status,
    ).toBe(200);
    const put = await api('PUT', `/api/questions/${qid}/auto-rule`, {
      sourceMetricKey: 'annual_test_count',
      bands: BANDS2,
      rowVersion: v(qid),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const manual = await api('POST', `/api/questions/${qid}/scoring-override`, {
      score: 0, reason: '직접 채점', rowVersion: v(qid),
    });
    expect(manual.status).toBe(200);
    const r27 = await api('GET', `/api/review/summary?cycle=${cy27}`);
    const item = r27.body.autoStale.find((x: any) => x.questionId === qid);
    expect(item).toMatchObject({ currentScore: 0, scoreOverridden: true });
    // 2027 지표(1200) → 1000 이상 구간 2점. 2026 지표(700)로 계산했다면 1점이다
    expect(item).toMatchObject({ pending: 'uncomputed', newScore: 2, metricValue: '1200', rowVersion: v(qid), problem: null });
    const r26 = await api('GET', '/api/review/summary');
    expect(r26.body.cycle.id).toBe(cy26);
    expect(r26.body.autoStale.some((x: any) => x.questionId === qid)).toBe(false);
    for (const cycleId of [cy26, cy27]) {
      const r = await api('GET', `/api/review/summary?cycle=${cycleId}`);
      expect(r.body.total, `cycle ${cycleId}`).toBe(computeReadiness(db, cycleId).totals.reviewOpen);
    }

    // 목록이 준 값으로 확정하면 2027 목록에서 빠진다
    const done = await api('POST', `/api/questions/${qid}/auto-rule/compute`, {
      override: 'replace',
      rowVersion: item.rowVersion,
      expectedScore: item.newScore,
      expectedMetricValue: item.metricValue,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.score).toBe(2);
    const after = await api('GET', `/api/review/summary?cycle=${cy27}`);
    expect(after.body.autoStale.some((x: any) => x.questionId === qid)).toBe(false);
  });

  it('2027 재확인 문항: 그 연도 목록이 rowVersion 과 blocker 를 주고, 옛 버전의 해소는 409, 목록의 버전이면 해소된다', async () => {
    const qid = q27['50.010.020']!;
    const r27 = await api('GET', `/api/review/summary?year=2027`);
    const item = r27.body.recheck.find((x: any) => x.questionId === qid);
    expect(item).toMatchObject({ rowVersion: v(qid), blocker: null });
    expect((await api('GET', '/api/review/summary')).body.recheck.some((x: any) => x.questionId === qid)).toBe(false);

    const stale = await api('POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: item.rowVersion - 1 });
    expect(stale.status).toBe(409);
    expect((db.prepare('SELECT needs_recheck AS n FROM question WHERE id = ?').get(qid) as { n: number }).n).toBe(1);
    expect((await api('POST', `/api/questions/${qid}/recheck-resolve`, { rowVersion: item.rowVersion })).status).toBe(200);
    const after = await api('GET', `/api/review/summary?cycle=${cy27}`);
    expect(after.body.recheck.some((x: any) => x.questionId === qid)).toBe(false);
    expect(after.body.total).toBe(computeReadiness(db, cy27).totals.reviewOpen);
  });
});
