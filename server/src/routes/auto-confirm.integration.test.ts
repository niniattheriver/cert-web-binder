// 자동배점 확정(POST auto-rule/compute)과 확인 필요 목록: 사용자가 보고 고른 것만 확정한다.
//   R2-14  직접 입력한 점수(첫 계산 전이든, 계산 뒤 지표가 바뀐 때든)는 목록에 점수와 사유가 보이고,
//          계산값으로 바꿀지 그대로 둘지 고르지 않은 계산 요청은 거부한다
//   R2-15  확정은 화면이 본 바로 그 지표(id, 버전, 단위)일 때만: 같은 코드와 숫자로 바꿔치기된 지표는 409
// 지표값의 구간: 5 미만 1점, 5 이상 5점(배점 5).
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { createOrgRouter } from './org.js';
import { computeReadiness } from './readiness.js';
import { createReviewRouter } from './review.js';
import { createScoringRouter } from './scoring.js';

let db: Database.Database;
let server: Server;
let base: string;
let seq = 0;

/** 시험마다 새 문항과 새 지표 */
let q: number;
let metric: { id: number; key: string };

const row = () =>
  db.prepare('SELECT score, score_overridden AS overridden, row_version AS rowVersion, needs_recheck AS needsRecheck FROM question WHERE id = ?').get(q) as {
    score: number | null;
    overridden: number;
    rowVersion: number;
    needsRecheck: number;
  };
const state = () =>
  db.prepare('SELECT computed_score AS computed, stale, metric_snapshot_json AS snapshot FROM auto_score_state WHERE question_id = ?').get(q) as
    | { computed: number | null; stale: number; snapshot: string }
    | undefined;
const lastLog = (action = 'update') => {
  const r = db
    .prepare(`SELECT after_json FROM change_log WHERE entity = 'question' AND entity_id = ? AND action = ? ORDER BY id DESC LIMIT 1`)
    .get(q, action) as { after_json: string } | undefined;
  return r ? (JSON.parse(r.after_json) as Record<string, unknown>) : null;
};

async function call(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
async function ok(method: string, p: string, body?: unknown): Promise<any> {
  const r = await call(method, p, body);
  expect(r.status, `${method} ${p}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  return r.body;
}

const listed = async (): Promise<any> =>
  (await ok('GET', '/api/review/summary')).autoStale.find((s: { questionId: number }) => s.questionId === q);
const metricRow = async (): Promise<any> => (await ok('GET', '/api/org')).metrics.find((m: { id: number }) => m.id === metric.id);
const patchMetric = async (input: Record<string, unknown>): Promise<any> =>
  ok('PATCH', `/api/org/metrics/${metric.id}`, { rowVersion: (await metricRow()).rowVersion, ...input });
/** 화면처럼 목록에서 본 버전과 연도로 지운다(R3-10) */
const dropMetric = async (): Promise<void> => {
  const { cycle, metrics } = await ok('GET', '/api/org');
  const { rowVersion } = metrics.find((m: { id: number }) => m.id === metric.id);
  await ok('DELETE', `/api/org/metrics/${metric.id}`, { rowVersion, cycleId: cycle.id });
};
const override = (score: number, reason: string) =>
  ok('POST', `/api/questions/${q}/scoring-override`, { score, reason, rowVersion: row().rowVersion });
const compute = (body: Record<string, unknown> = {}) =>
  call('POST', `/api/questions/${q}/auto-rule/compute`, { rowVersion: row().rowVersion, ...body });
/** 화면이 목록에서 본 그대로 보내는 확정 요청 */
const confirmBody = (s: any) => ({
  rowVersion: s.rowVersion,
  expectedScore: s.newScore,
  expectedMetricId: s.metricId,
  expectedMetricVersion: s.metricVersion,
  expectedMetricUnit: s.metricUnit,
  expectedMetricValue: s.metricValue,
});

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,'now')`).run();
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1, '50', '가상', 1)`).run();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  for (const make of [createScoringRouter, createOrgRouter, createReviewRouter]) app.use('/api', make(db));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  db.close();
});

/** 지표(기본 8)에 규칙만 저장하고 아직 계산하지 않은 자동배점 문항 */
beforeEach(async () => {
  seq += 1;
  q = Number(
    db
      .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, max_score, updated_at) VALUES (1, ?, ?, '가상 문항', 5, 'now')`)
      .run(`50.010.${String(seq).padStart(3, '0')}`, seq).lastInsertRowid,
  );
  const key = `count_${seq}`;
  metric = { key, id: (await ok('POST', '/api/org/metrics', { metricKey: key, label: '건수', valueType: 'number', value: 8 })).id };
  await ok('PATCH', `/api/questions/${q}/scoring-mode`, { mode: 'auto', rowVersion: row().rowVersion });
  await ok('PUT', `/api/questions/${q}/auto-rule`, {
    sourceMetricKey: key,
    bands: [
      { lower: null, upper: 5, score: 1 },
      { lower: 5, upper: null, score: 5 },
    ],
    rowVersion: row().rowVersion,
  });
});

describe('R2-14: 직접 입력한 점수는 목록에 보이고, 고르기 전에는 계산값으로 바뀌지 않는다', () => {
  it('첫 계산 전에는 점수를 직접 입력해야 점수와 사유가 목록에 실린다', async () => {
    expect(await listed()).toBeUndefined();
    await override(3, '첫 판단');
    await override(2, '수기 판단');
    expect(await listed()).toMatchObject({
      currentScore: 2,
      newScore: 5,
      pending: 'uncomputed',
      scoreOverridden: true,
      overrideReason: '수기 판단', // 마지막 직접 입력의 사유
    });
    // 문항 화면도 같은 사유를 보여 준다
    expect(await ok('GET', `/api/questions/${q}/scoring`)).toMatchObject({ scoreOverridden: true, overrideReason: '수기 판단' });
  });

  it('어떻게 할지 고르지 않은 계산 요청은 거부하고 점수, 표시, 스냅샷, 버전을 그대로 둔다', async () => {
    await override(2, '수기 판단');
    const before = row();
    const r = await compute(confirmBody(await listed()));
    expect(r.status).toBe(400);
    expect(String(r.body.details)).toContain('직접 입력한 점수');
    expect(row()).toEqual(before);
    expect(row()).toMatchObject({ score: 2, overridden: 1 });
    expect(state()).toBeUndefined();
  });

  it('입력한 점수로 확정하면 점수는 그대로 두고 지금 지표를 본 것으로 기록해 목록에서 빠진다', async () => {
    await override(2, '수기 판단');
    const open = computeReadiness(db).totals.reviewOpen;
    const s = await listed();
    const r = await compute({ ...confirmBody(s), override: 'keep' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ score: 2, scoreOverridden: true, overrideReason: '수기 판단' });
    expect(row()).toMatchObject({ score: 2, overridden: 1, rowVersion: s.rowVersion + 1 });
    expect(state()).toMatchObject({ computed: 5, stale: 0 });
    expect(JSON.parse(state()!.snapshot)).toMatchObject({ metricKey: metric.key, value: '8' });
    expect(lastLog()).toMatchObject({ score: 2, via: 'override_kept', computedScore: 5, metricValue: '8' });
    expect(await listed()).toBeUndefined();
    expect(computeReadiness(db).totals.reviewOpen).toBe(open - 1);

    // 지표가 또 바뀌면 다시 묻는다: 입력한 점수와 처음 적은 사유가 그대로 보인다
    await patchMetric({ value: 2 });
    expect(await listed()).toMatchObject({ currentScore: 2, newScore: 1, pending: 'stale', scoreOverridden: true, overrideReason: '수기 판단' });
  });

  it('계산값으로 확정하면 점수를 바꾸고 직접 입력 표시를 지운다. 전 점수와 사유는 이력에 남는다', async () => {
    await override(2, '수기 판단');
    const r = await compute({ ...confirmBody(await listed()), override: 'replace' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ score: 5, scoreOverridden: false, overrideReason: null });
    expect(lastLog()).toMatchObject({ score: 5, via: 'auto_compute', overrideCleared: true });
    expect(await listed()).toBeUndefined();
    const reasons = db
      .prepare(`SELECT after_json FROM change_log WHERE entity = 'question' AND entity_id = ? AND after_json LIKE '%수기 판단%'`)
      .all(q);
    expect(reasons).toHaveLength(1);
  });

  it('계산한 뒤 직접 고치고 지표가 바뀐 문항도 같다', async () => {
    expect((await compute()).body.score).toBe(5);
    await override(3, '현장 확인');
    await patchMetric({ value: 2 });
    const s = await listed();
    expect(s).toMatchObject({ currentScore: 3, newScore: 1, pending: 'stale', scoreOverridden: true, overrideReason: '현장 확인' });
    expect((await compute(confirmBody(s))).status).toBe(400);
    expect(row().score).toBe(3);
    expect((await compute({ ...confirmBody(s), override: 'keep' })).status).toBe(200);
    expect(row()).toMatchObject({ score: 3, overridden: 1 });
  });

  it('지표 미입력: 계산값으로 확정하면 미채점이 되고, 입력한 점수로 확정하면 점수가 남는다', async () => {
    await patchMetric({ value: null });
    await override(2.5, '지표 미입력이라 수기');
    const s = await listed();
    expect(s).toMatchObject({ currentScore: 2.5, newScore: null, metricValue: null, scoreOverridden: true });
    expect((await compute(confirmBody(s))).status).toBe(400);
    expect((await compute({ ...confirmBody(s), override: 'keep' })).body.score).toBe(2.5);
    expect(state()).toMatchObject({ computed: null, stale: 0 });
    expect((await compute({ override: 'replace' })).body).toMatchObject({ score: null, scoreOverridden: false });
  });

  it('본 뒤 지표가 바뀌었으면 입력한 점수로 확정하는 것도 409 로 새 값을 먼저 보여 준다', async () => {
    await override(2, '수기 판단');
    const s = await listed();
    await patchMetric({ value: 2 });
    const before = row();
    for (const choice of ['keep', 'replace']) {
      const r = await compute({ ...confirmBody(s), override: choice });
      expect(r.status, choice).toBe(409);
      expect(r.body).toMatchObject({ computedScore: 1, metricValue: '2' });
    }
    expect(row()).toEqual(before);
    expect(state()).toBeUndefined();
  });

  it('구간표가 배점을 넘어 계산값을 저장할 수 없어도 입력한 점수로는 확정된다', async () => {
    await override(2, '수기 판단');
    db.prepare('UPDATE question SET max_score = 3 WHERE id = ?').run(q); // 새 문항 PDF 로 배점이 줄어든 상태
    const s = await listed();
    expect(s.problem).toContain('넘습니다');
    expect((await compute({ ...confirmBody(s), override: 'replace' })).status).toBe(400);
    expect(row().score).toBe(2);
    expect((await compute({ ...confirmBody(s), override: 'keep' })).status).toBe(200);
    expect(row().score).toBe(2);
    expect(state()).toMatchObject({ computed: null, stale: 0 }); // 저장할 수 없는 계산값은 남기지 않는다
  });

  it('입력한 점수가 배점을 벗어났으면 그 점수로 확정할 수 없다', async () => {
    await override(4, '수기 판단');
    db.prepare('UPDATE question SET max_score = 3 WHERE id = ?').run(q);
    const r = await compute({ ...confirmBody(await listed()), override: 'keep' });
    expect(r.status).toBe(400);
    expect(String(r.body.details)).toContain('점수(4)가 문항 배점(3)을 넘습니다');
    expect(state()).toBeUndefined();
  });

  it('직접 입력한 점수가 없는 문항에 그대로 두라는 요청은 거부한다(계산하지 않는다)', async () => {
    const r = await compute({ override: 'keep' });
    expect(r.status).toBe(400);
    expect(row().score).toBeNull();
    expect(state()).toBeUndefined();
    // 미채점 문항은 확인 필요에 없으므로 문항에서 본 지표로 한 번에 확정한다.
    const m = (await ok('GET', `/api/questions/${q}/scoring`)).autoRule.metric;
    const result = await compute({
      expectedMetricId: m.id, expectedMetricVersion: m.rowVersion, expectedMetricUnit: m.unit, expectedMetricValue: m.value,
    });
    expect(result.body.score).toBe(5);
  });
});

describe('R2-15: 확정은 화면이 본 바로 그 지표일 때만', () => {
  /** 지표를 지우고 같은 코드로 다른 지표를 만든다(같은 행이 되살아나 문항 버전은 그대로다) */
  const replaceMetric = async (input: Record<string, unknown>): Promise<void> => {
    await dropMetric();
    metric.id = (await ok('POST', '/api/org/metrics', { metricKey: metric.key, valueType: 'number', ...input })).id;
  };

  it('같은 코드, 같은 숫자로 다른 지표를 만들면 옛 목록의 확정은 409 이고 스냅샷은 그대로다', async () => {
    expect((await compute()).body.score).toBe(5);
    await patchMetric({ value: 9 });
    const seen = await listed();
    expect(seen).toMatchObject({ metricLabel: '건수', metricUnit: null, metricValue: '9', newScore: 5 });
    await replaceMetric({ label: '시간', unit: '분', value: 9 });
    const before = { row: row(), state: state() };
    expect(before.row.rowVersion).toBe(seen.rowVersion); // 문항 버전과 숫자, 새 점수만으로는 가려낼 수 없다

    const r = await compute(confirmBody(seen));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ metricUnit: '분', metricValue: '9' });
    expect({ row: row(), state: state() }).toEqual(before);
    expect(JSON.parse(state()!.snapshot)).toMatchObject({ label: '건수', value: '8' });
    expect(lastLog('conflict_lost')).toMatchObject({ route: 'auto-rule/compute' });

    // 새 목록에서 바뀐 이름과 단위를 보고 확정하면 된다
    const fresh = await listed();
    expect(fresh).toMatchObject({ metricLabel: '시간', metricUnit: '분', metricValue: '9' });
    expect((await compute(confirmBody(fresh))).status).toBe(200);
    expect(JSON.parse(state()!.snapshot)).toMatchObject({ label: '시간', unit: '분', value: '9' });
    expect(await listed()).toBeUndefined();
  });

  it('지표 이름만 바뀌어도 옛 목록의 확정은 409 로 바뀐 이름을 먼저 보여 준다', async () => {
    await override(2, '직접 채점');
    const seen = await listed();
    await patchMetric({ label: '검사 시간' });
    expect((await compute({ ...confirmBody(seen), override: 'replace' })).status).toBe(409);
    expect(state()).toBeUndefined();
    expect((await compute({ ...confirmBody(await listed()), override: 'replace' })).status).toBe(200);
  });

  it('지표가 없다고 보고 확정하는 사이 지표가 생겼으면(값은 아직 비어 있어도) 409', async () => {
    expect((await compute()).body.score).toBe(5);
    await dropMetric();
    const seen = await listed();
    expect(seen).toMatchObject({ metricId: null, metricVersion: null, metricUnit: null, metricValue: null, newScore: null });
    await ok('POST', '/api/org/metrics', { metricKey: metric.key, label: '새 지표', valueType: 'number', value: null });
    expect((await compute(confirmBody(seen))).status).toBe(409);
    expect(row().score).toBe(5);
  });

  it('채점 패널에도 지표의 id, 버전, 단위가 실리고, 그대로 보내면 확정된다', async () => {
    await patchMetric({ unit: '건' });
    const m = (await ok('GET', `/api/questions/${q}/scoring`)).autoRule.metric;
    expect(m).toMatchObject({ id: metric.id, rowVersion: (await metricRow()).rowVersion, unit: '건', value: '8' });
    const body = { expectedMetricId: m.id, expectedMetricVersion: m.rowVersion, expectedMetricUnit: m.unit, expectedMetricValue: m.value };
    await patchMetric({ unit: '백 건' });
    expect((await compute(body)).status).toBe(409);
    await patchMetric({ unit: '건' });
    expect((await compute({ ...body, expectedMetricVersion: (await metricRow()).rowVersion })).body.score).toBe(5);
  });

  it('단위를 바꾸면 값이 그대로여도 확인 필요에 오른다. 이름만 고친 것은 오르지 않는다', async () => {
    expect((await compute()).body.score).toBe(5);
    await patchMetric({ label: '검사 건수' });
    expect(await listed()).toBeUndefined();
    await patchMetric({ unit: '천 건' });
    expect(await listed()).toMatchObject({ pending: 'stale', currentScore: 5, newScore: 5, metricUnit: '천 건' });
    expect(row().score).toBe(5); // 조용히 다시 계산하지 않는다
  });
});
