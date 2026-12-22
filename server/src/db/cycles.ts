/**
 * 현재 주기(연도) 해석 — 단일 원천 헬퍼.
 * 라우트(routes/questions.ts)와 가져오기 서비스(import/question-pdf-service.ts)가 함께 쓴다.
 * (중립 모듈로 분리 — 서비스가 라우트를 import 하는 순환을 피한다)
 */
import type Database from 'better-sqlite3';
import { logChange } from './change-log.js';

export interface ActiveCycle {
  id: number;
  name: string;
  status: string;
  year: number | null;
}

/**
 * 현재 주기 — app_setting 'activeCycleId'에 고정한다.
 * 미래 연도 주기(가져오기 연도 지정)를 만들어도 기관이 전환하기 전까지 현재 주기가
 * 바뀌면 안 되므로, 설정이 없을 때의 폴백(최신 active)도 즉시 설정에 고정해 sticky 하게 만든다.
 */
export function getActiveCycle(db: Database.Database): ActiveCycle | null {
  const selectCycle = db.prepare('SELECT id, name, status, year FROM cycle WHERE id = ? AND is_practice = 0');
  const setting = db
    .prepare("SELECT value FROM app_setting WHERE key = 'activeCycleId'")
    .get() as { value: string } | undefined;
  if (setting) {
    const id = Number.parseInt(setting.value, 10);
    if (Number.isInteger(id)) {
      const pinned = selectCycle.get(id) as ActiveCycle | undefined;
      if (pinned) return pinned;
    }
  }
  const fallback = db
    .prepare(
      "SELECT id, name, status, year FROM cycle WHERE status = 'active' AND is_practice = 0 ORDER BY id DESC LIMIT 1",
    )
    .get() as ActiveCycle | undefined;
  if (!fallback) return null;
  db.prepare("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('activeCycleId', ?)").run(
    String(fallback.id),
  );
  return fallback;
}

/**
 * 그 연도의 주기: 현재 주기가 그 연도면 현재 주기, 아니면 가장 나중에 만든 주기. 없으면 null.
 * 같은 연도의 주기가 여럿이어도 화면과 가져오기가 같은 주기를 고르도록, 연도로 주기를 찾는 곳은 모두 이것을 쓴다.
 */
export function cycleOfYear(db: Database.Database, year: number): ActiveCycle | null {
  const current = getActiveCycle(db);
  if (current?.year === year) return current;
  const newest = db
    .prepare('SELECT id, name, status, year FROM cycle WHERE year = ? ORDER BY id DESC LIMIT 1')
    .get(year) as ActiveCycle | undefined;
  return newest ?? null;
}

function selectCycle(db: Database.Database, id: number): ActiveCycle | undefined {
  return db.prepare('SELECT id, name, status, year FROM cycle WHERE id = ? AND is_practice = 0').get(id) as
    | ActiveCycle
    | undefined;
}

/**
 * 주기에 살아 있는 분야가 하나도 없으면 빈 주기다. 문항 파일을 다 지운 연도는 처음 만든 빈 주기가 아니다.
 * 새로 올린 문항의 연도로 기관 지표까지 따라가면 지웠던 문항을 복원해도 그해 지표를 쓸 수 없게 된다.
 * 기관 지표만 있는 주기도 빈 주기다: 처음 설정 카드 순서대로 하면 문항보다 지표가 먼저 들어간다(V3-CYCLE-01).
 */
export function isCycleEmpty(db: Database.Database, cycleId: number): boolean {
  return !db
    .prepare(
      `SELECT 1 FROM category c WHERE c.cycle_id = ?
       AND (c.deleted_at IS NULL OR EXISTS (SELECT 1 FROM question_pdf f WHERE f.category_id = c.id)) LIMIT 1`,
    )
    .get(cycleId);
}

/** 현재 주기를 바꾼 주체 (change_log 기록용) */
export interface CycleChangeActor {
  actorId: number | null;
  actorKind: 'user' | 'import' | 'system';
  batchId?: number | null;
}

/** 현재 주기 핀을 to 로 바꾸고 change_log 에 앞뒤 값을 남긴다 */
function writeActivePin(
  db: Database.Database,
  from: ActiveCycle | null,
  to: ActiveCycle,
  actor: CycleChangeActor,
): void {
  db.prepare("INSERT OR REPLACE INTO app_setting (key, value) VALUES ('activeCycleId', ?)").run(
    String(to.id),
  );
  logChange(db, {
    actorId: actor.actorId,
    actorKind: actor.actorKind,
    batchId: actor.batchId ?? null,
    entity: 'app_setting',
    entityId: 0,
    action: 'update',
    before: { activeCycleId: from?.id ?? null, activeCycleName: from?.name ?? null },
    after: { activeCycleId: to.id, activeCycleName: to.name },
  });
}

/** 관리자가 [현재 연도로 지정]으로 직접 고른 현재 주기인가 (writeActivePin 이 남긴 마지막 기록으로 본다) */
function isChosenByUser(db: Database.Database, cycleId: number): boolean {
  const last = db
    .prepare(
      `SELECT actor_kind AS actorKind, json_extract(after_json, '$.activeCycleId') AS cycleId
       FROM change_log
       WHERE entity = 'app_setting' AND entity_id = 0 AND action = 'update'
         AND json_extract(after_json, '$.activeCycleId') IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get() as { actorKind: string; cycleId: number } | undefined;
  return last?.actorKind === 'user' && last.cycleId === cycleId;
}

/**
 * 문항이 없는 주기에 먼저 넣은 기관 지표를 새 현재 주기로 옮긴다: 자동배점은 문항이 속한 주기의 지표만 본다.
 * 대상 주기에 따로 넣은 지표가 있으면 옮기지 않는다(그 연도 값을 이미 넣었다). 같은 코드의 지운 행이 있는 지표는
 * UNIQUE (cycle_id, metric_key) 때문에 옮길 수 없어 그대로 둔다.
 */
function moveMetrics(
  db: Database.Database,
  fromId: number,
  toId: number,
  actor: CycleChangeActor,
): void {
  if (db.prepare('SELECT 1 FROM org_metric WHERE cycle_id = ? AND deleted_at IS NULL LIMIT 1').get(toId)) return;
  const rows = db
    .prepare(
      `SELECT * FROM org_metric m
       WHERE m.cycle_id = ? AND m.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM org_metric t WHERE t.cycle_id = ? AND t.metric_key = m.metric_key)
       ORDER BY m.id`,
    )
    .all(fromId, toId) as Array<{ id: number }>;
  const select = db.prepare('SELECT * FROM org_metric WHERE id = ?');
  const move = db.prepare(
    `UPDATE org_metric SET cycle_id = ?, row_version = row_version + 1, updated_at = ?, updated_by = ? WHERE id = ?`,
  );
  const now = new Date().toISOString();
  for (const before of rows) {
    move.run(toId, now, actor.actorId, before.id);
    logChange(db, {
      actorId: actor.actorId,
      actorKind: actor.actorKind,
      batchId: actor.batchId ?? null,
      entity: 'org_metric',
      entityId: before.id,
      action: 'update',
      before,
      after: select.get(before.id),
    });
  }
}

/**
 * 현재 주기가 비어 있으면(살아 있는 분야가 없음) cycleId 주기를 현재로 고정하고, 거기 먼저 넣은 기관 지표도 옮긴다.
 * 첫 설치 때 달력 연도로 만든 빈 주기가 현재로 남은 채, 문항은 PDF 개정판 연도의 다른 주기로 들어가
 * 검색, 결과 요약, 확인 필요, 기관 정보가 비어 보이는 것을 막는다(가져오기 커밋이 부른다).
 * 현재 주기에 문항이 있거나 관리자가 직접 고른 주기면 바꾸지 않는다: 연도 전환은 관리자가 setActiveCycle 로 한다.
 * 바꿨으면 true.
 */
export function pinActiveCycleIfEmpty(
  db: Database.Database,
  cycleId: number,
  actor: CycleChangeActor,
): boolean {
  const target = selectCycle(db, cycleId);
  if (!target) return false;
  const current = getActiveCycle(db);
  if (current) {
    if (current.id === target.id || !isCycleEmpty(db, current.id) || isChosenByUser(db, current.id)) return false;
  }
  writeActivePin(db, current, target, actor);
  if (current) moveMetrics(db, current.id, target.id, actor);
  return true;
}

/** 주기 범위 질의 값 (req.query 를 그대로 넘겨도 된다: 이 네 키만 읽는다) */
export interface CycleScopeQuery {
  /** 주기 id */
  cycle?: unknown;
  /** 주기 연도 */
  year?: unknown;
  /** 이 문항이 속한 주기 */
  question?: unknown;
  /** 이 분야가 속한 주기 */
  category?: unknown;
}

export type CycleScope = { ok: true; cycle: ActiveCycle | null } | { ok: false; error: string };

const BAD_CYCLE = '잘못된 주기입니다.';

/** 양의 정수 문자열(또는 수)만 받는다: 배열(?a=1&a=2), 빈 값, 소수, 지수 표기는 null */
function positiveInt(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).trim();
  if (!/^\d{1,15}$/.test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}

/**
 * 한 연도(주기)에 관한 화면과 API 의 주기 범위 (cycle-scope-2, -4, -5, -6).
 * 우선순위: cycle(주기 id) > year(연도) > question(그 문항의 주기) > category(그 분야의 주기) > 현재 주기.
 * cycle, year 는 사용자가 고른 값이라 형식이 틀리거나 그런 주기가 없으면 ok=false(라우트가 400).
 * question, category 는 화면 맥락에서 온 값이라 형식만 검사하고, 찾지 못하면 현재 주기로 둔다.
 * year 의 주기는 cycleOfYear 가 고른다.
 * opts.fallback: cycle, year 도 맥락에서 온 값일 때(검색 창, 상단 배지) 켠다. 그런 주기가 없으면 현재 주기로 둔다
 * (V3-CYCLE-04). 고른 연도를 보이거나 저장하는 API 는 켜지 않는다.
 */
export function resolveCycleScope(
  db: Database.Database,
  q: CycleScopeQuery,
  opts: { fallback?: boolean } = {},
): CycleScope {
  const missing = (error: string): CycleScope =>
    opts.fallback ? { ok: true, cycle: getActiveCycle(db) } : { ok: false, error };
  if (q.cycle !== undefined) {
    const id = positiveInt(q.cycle);
    // 연습 문항을 보고 있을 때 이어서 찾는 검색은 같은 주기에 머문다.
    const cycle = id != null ? db.prepare('SELECT id, name, status, year FROM cycle WHERE id = ? AND deleted_at IS NULL')
      .get(id) as ActiveCycle | undefined : undefined;
    return cycle ? { ok: true, cycle } : missing(BAD_CYCLE);
  }
  if (q.year !== undefined) {
    const year = positiveInt(q.year);
    if (year == null || year < 2000 || year > 2100) return missing(BAD_CYCLE);
    const cycle = cycleOfYear(db, year);
    return cycle ? { ok: true, cycle } : missing(`${year}년 주기가 없습니다.`);
  }
  if (q.question !== undefined) {
    const id = positiveInt(q.question);
    if (id == null) return { ok: false, error: '잘못된 문항입니다.' };
    const cycle = db
      .prepare(
        `SELECT cy.id, cy.name, cy.status, cy.year
         FROM question q
         JOIN category c ON c.id = q.category_id
         JOIN cycle cy ON cy.id = c.cycle_id
         WHERE q.id = ? AND cy.deleted_at IS NULL`,
      )
      .get(id) as ActiveCycle | undefined;
    return { ok: true, cycle: cycle ?? getActiveCycle(db) };
  }
  if (q.category !== undefined) {
    const id = positiveInt(q.category);
    if (id == null) return { ok: false, error: '잘못된 분야입니다.' };
    const cycle = db
      .prepare(
        `SELECT cy.id, cy.name, cy.status, cy.year
         FROM category c JOIN cycle cy ON cy.id = c.cycle_id
         WHERE c.id = ? AND cy.deleted_at IS NULL`,
      )
      .get(id) as ActiveCycle | undefined;
    return { ok: true, cycle: cycle ?? getActiveCycle(db) };
  }
  return { ok: true, cycle: getActiveCycle(db) };
}

/**
 * 관리자가 고른 기존 주기를 현재 주기로 지정한다 (UI-04: 새 연도로 넘어갈 때, 되돌릴 때).
 * 이미 현재 주기면 기록 없이 그대로 둔다(changed=false). 없는 주기면 ok=false.
 * 동결(frozen) 여부는 여기서 막지 않는다(동결 주기의 읽기 전용 강제는 아직 없다).
 */
export function setActiveCycle(
  db: Database.Database,
  cycleId: number,
  actor: CycleChangeActor,
): { ok: true; cycle: ActiveCycle; changed: boolean } | { ok: false } {
  return db.transaction(() => {
    const target = selectCycle(db, cycleId);
    if (!target) return { ok: false as const };
    const current = getActiveCycle(db);
    if (current?.id === target.id) return { ok: true as const, cycle: target, changed: false };
    writeActivePin(db, current, target, actor);
    return { ok: true as const, cycle: target, changed: true };
  })();
}
