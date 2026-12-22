// R2-05(PRE-23, cycle-scope-3): 여러 연도가 함께 쓰던 자유형식 문서에서 화면이 고른 연도(cycleId)의 연결이 그사이 사라졌으면
// (다른 사용자가 다른 연도로 저장해 문서가 나뉘었거나, 그 연도 문항의 연결을 풀었다) 남은 연도에 쓰지 않고 409 로 멈춘다.
import type Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { createRichDocsRouter } from './richdocs.js';

let tmpDir: string;
let db: Database.Database;
let server: Server;
let base: string;
let actor = 1;
const C26 = 1;
const C27 = 2;
/** 시험마다 하나씩 쓰는 문항 쌍(같은 번호의 2026, 2027 문항) */
const pairs: { q26: number; q27: number }[] = [];
let nextPair = 0;
const pair = () => pairs[nextPair++]!;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-rich-yeargone-'));
  db = openDatabase(path.join(tmpDir, 'test.db'));
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자1','editor',1)`).run();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor2','x','편집자2','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2026년 심사','active',?,2026)`).run(now);
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2027년 심사','active',?,2027)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'60','보안',1)`).run();
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (2,'60','보안',1)`).run();
  const insertQ = db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, ?, ?, '가상 문항', ?)`,
  );
  for (let i = 1; i <= 12; i++) {
    const no = `60.070.${String(i).padStart(3, '0')}`;
    pairs.push({ q26: Number(insertQ.run(1, no, i, now).lastInsertRowid), q27: Number(insertQ.run(2, no, i, now).lastInsertRowid) });
  }
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: actor };
    next();
  });
  app.use('/api', createRichDocsRouter(db, { filesDir: path.join(tmpDir, 'files') }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method: string, urlPath: string, bodyObj?: unknown, as = 1): Promise<{ status: number; body: any }> {
  actor = as;
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: bodyObj !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const edit = (t: string, extra: Record<string, unknown>) => ({ title: t, contentJson: para(t), contentPlain: t, ...extra });

/** 문항의 근거 문서 제목 (지우지 않은 것) */
function titlesOf(questionId: number): string[] {
  return (
    db
      .prepare(
        `SELECT r.title FROM question_richdoc qr JOIN rich_doc r ON r.id = qr.rich_doc_id AND r.deleted_at IS NULL
         WHERE qr.question_id = ? ORDER BY r.id`,
      )
      .all(questionId) as { title: string }[]
  ).map((r) => r.title);
}

/** 이월(carryRichdocs)처럼 2027 문항이 같은 문서 행을 가리키는 공유 문서 */
async function sharedDoc(p: { q26: number; q27: number }): Promise<number> {
  const r = await api('POST', '/api/richdocs', { title: '공유본', contentJson: para('공유본'), contentPlain: '공유본', questionId: p.q26 });
  expect(r.status).toBe(201);
  db.prepare(
    `INSERT INTO question_richdoc (question_id, rich_doc_id, sort, note)
     SELECT ?, rich_doc_id, sort, note FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ?`,
  ).run(p.q27, p.q26, r.body.id);
  return r.body.id as number;
}

/** 409 응답이 '고른 연도의 연결이 사라짐'인지 본다 */
function expectYearGone(r: { status: number; body: any }, yearLabel: string): void {
  expect(r.status).toBe(409);
  expect(r.body.error).toBe('conflict');
  expect(r.body.reason).toBe('edit_year_not_linked');
  expect(r.body.details).toContain(`${yearLabel} 문항은 이제 이 문서를 근거로 쓰지 않습니다`);
  expect(r.body.server).toBeTruthy();
}

describe('R2-05: 고른 연도의 연결이 사라지면 다른 연도에 저장하지 않는다', () => {
  it('2027 로 먼저 저장돼 문서가 나뉜 뒤, 2026 을 고른 화면이 [내 내용으로 덮어쓰기] 로 다시 보내도 409 이고 2027 근거는 그대로', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('PATCH', `/api/richdocs/${id}`, edit('A 2027용', { rowVersion: 1, cycleId: C27 }), 1)).status).toBe(200);
    const first = await api('PATCH', `/api/richdocs/${id}`, edit('B 2026용', { rowVersion: 1, cycleId: C26 }), 2);
    expectYearGone(first, '2026년'); // 첫 거절부터 까닭을 알려 화면이 [내 내용으로 덮어쓰기] 를 내놓지 않는다
    expect(first.body.details).toContain('저장하지 않았습니다');
    const retry = await api('PATCH', `/api/richdocs/${id}`, edit('B 2026용', { rowVersion: first.body.server.rowVersion, cycleId: C26 }), 2);
    expectYearGone(retry, '2026년');
    expect(titlesOf(p.q27)).toEqual(['A 2027용']);
    expect(titlesOf(p.q26)).toEqual(['공유본']);
  });

  it('다른 연도로 먼저 저장돼 나뉜 문서의 연결까지 모두 풀려도, 같은 글을 저장했다고 하지 않고 까닭을 알린다(G2-13)', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('PATCH', `/api/richdocs/${id}`, edit('같은 글', { rowVersion: 1, cycleId: C27 }), 1)).status).toBe(200);
    expect((await api('DELETE', `/api/richdocs/${id}/links/${p.q27}`)).status).toBe(200);
    expectYearGone(await api('PATCH', `/api/richdocs/${id}`, edit('같은 글', { rowVersion: 1, cycleId: C26 }), 2), '2026년');
    expect(titlesOf(p.q26)).toEqual(['공유본']);
  });

  it('거울 경우: 2026 을 골라 먼저 저장한 뒤, 2027 화면의 덮어쓰기가 2026 근거를 바꾸지 않는다', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('PATCH', `/api/richdocs/${id}`, edit('A 2026용', { rowVersion: 1, cycleId: C26 }), 1)).status).toBe(200);
    const first = await api('PATCH', `/api/richdocs/${id}`, edit('B 2027용', { rowVersion: 1, cycleId: C27 }), 2);
    expectYearGone(first, '2027년');
    const retry = await api('PATCH', `/api/richdocs/${id}`, edit('B 2027용', { rowVersion: first.body.server.rowVersion, cycleId: C27 }), 2);
    expectYearGone(retry, '2027년');
    expect(titlesOf(p.q26)).toEqual(['A 2026용']);
    expect(titlesOf(p.q27)).toEqual(['공유본']);
  });

  it('다른 연도에 저장된 내용과 똑같은 내용이어도 저장된 것으로 답하지 않는다', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('PATCH', `/api/richdocs/${id}`, edit('같은 내용', { rowVersion: 1, cycleId: C27 }), 1)).status).toBe(200);
    expectYearGone(await api('PATCH', `/api/richdocs/${id}`, edit('같은 내용', { rowVersion: 2, cycleId: C26 }), 1), '2026년');
    expect(titlesOf(p.q26)).toEqual(['공유본']);
  });

  it('편집 중에 고른 연도 문항의 연결이 풀리면 자동 저장이 409 이고 남은 연도 근거는 그대로', async () => {
    for (const [gone, kept, cycleId, label] of [
      ['q26', 'q27', C26, '2026년'],
      ['q27', 'q26', C27, '2027년'],
    ] as const) {
      const p = pair();
      const id = await sharedDoc(p);
      expect((await api('DELETE', `/api/richdocs/${id}/links/${p[gone]}`)).status).toBe(200);
      const save = await api('PATCH', `/api/richdocs/${id}`, edit('B 고침', { rowVersion: 1, cycleId }), 2);
      expectYearGone(save, label);
      expect(save.body.server.rowVersion).toBe(1);
      expect(titlesOf(p[kept])).toEqual(['공유본']);
    }
  });

  it('고른 연도가 아직 이어져 있으면 저장하고 다른 연도는 사본으로 남는다. 같은 연도끼리의 충돌은 예전처럼 덮어쓸 수 있다', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('PATCH', `/api/richdocs/${id}`, edit('B 2026용', { rowVersion: 1, cycleId: C26 }), 2)).status).toBe(200);
    expect(titlesOf(p.q26)).toEqual(['B 2026용']);
    expect(titlesOf(p.q27)).toEqual(['공유본']);
    // 2026 끼리 충돌: reason 이 없고, 새 rowVersion 으로 다시 보내면 저장된다
    const stale = await api('PATCH', `/api/richdocs/${id}`, edit('C 2026용', { rowVersion: 1, cycleId: C26 }), 1);
    expect(stale.status).toBe(409);
    expect(stale.body.reason).toBeUndefined();
    const again = await api('PATCH', `/api/richdocs/${id}`, edit('C 2026용', { rowVersion: stale.body.server.rowVersion, cycleId: C26 }), 1);
    expect(again.status).toBe(200);
    expect(titlesOf(p.q26)).toEqual(['C 2026용']);
    expect(titlesOf(p.q27)).toEqual(['공유본']);
  });

  it('삭제도 고른 연도가 이 문서에 없으면 409 이고 아무것도 지우지 않는다', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('DELETE', `/api/richdocs/${id}/links/${p.q26}`)).status).toBe(200);
    // 화면이 본 문항 목록이 지금과 같아도(q27) 고른 연도(2026)가 없으면 멈춘다
    const del = await api('DELETE', `/api/richdocs/${id}`, { rowVersion: 1, questionIds: [p.q27], cycleId: C26 });
    expectYearGone(del, '2026년');
    expect(del.body.details).toContain('지우지 않았습니다');
    // 문서가 나뉜 뒤의 낡은 삭제 화면(두 연도를 본 화면)도 같은 까닭을 받는다
    const q = pair();
    const id2 = await sharedDoc(q);
    expect((await api('PATCH', `/api/richdocs/${id2}`, edit('A 2027용', { rowVersion: 1, cycleId: C27 }), 1)).status).toBe(200);
    expectYearGone(await api('DELETE', `/api/richdocs/${id2}`, { rowVersion: 1, questionIds: [q.q26, q.q27], cycleId: C26 }, 2), '2026년');
    expect(titlesOf(p.q27)).toEqual(['공유본']);
    expect(titlesOf(q.q27)).toEqual(['A 2027용']);
    expect(titlesOf(q.q26)).toEqual(['공유본']);
  });

  it('남은 연도가 동결되어 있어도 까닭은 고른 연도의 연결이 사라진 것이다', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('DELETE', `/api/richdocs/${id}/links/${p.q27}`)).status).toBe(200);
    db.prepare(`UPDATE cycle SET status = 'frozen', frozen_at = ? WHERE id = ?`).run(new Date().toISOString(), C26);
    try {
      expectYearGone(await api('PATCH', `/api/richdocs/${id}`, edit('2027용', { rowVersion: 1, cycleId: C27 }), 2), '2027년');
    } finally {
      db.prepare(`UPDATE cycle SET status = 'active', frozen_at = NULL WHERE id = ?`).run(C26);
    }
    expect(titlesOf(p.q26)).toEqual(['공유본']);
  });

  it('거절한 저장은 고른 연도와 함께 change_log(conflict_lost)에 남는다', async () => {
    const p = pair();
    const id = await sharedDoc(p);
    expect((await api('DELETE', `/api/richdocs/${id}/links/${p.q26}`)).status).toBe(200);
    await api('PATCH', `/api/richdocs/${id}`, edit('거절될 제목', { rowVersion: 1, cycleId: C26 }), 2);
    const log = db
      .prepare(`SELECT actor_id, after_json FROM change_log WHERE entity='rich_doc' AND entity_id=? AND action='conflict_lost' ORDER BY id DESC LIMIT 1`)
      .get(id) as { actor_id: number; after_json: string } | undefined;
    expect(log?.actor_id).toBe(2);
    const sent = edit('거절될 제목', { rowVersion: 1, cycleId: C26 });
    // 거절된 글도 남긴다: 로그아웃하며 보낸 마지막 저장이 거절된 뒤 탭까지 닫으면 화면의 보관분이 없다
    expect(JSON.parse(log!.after_json).submitted).toMatchObject({ title: '거절될 제목', contentPlain: sent.contentPlain, rowVersion: 1, cycleId: C26 });
  });

  it('어느 문항에도 이어지지 않게 된 문서는 어느 연도 근거도 바꾸지 않으므로 고른 연도가 없어도 저장한다', async () => {
    const p = pair();
    const r = await api('POST', '/api/richdocs', { title: '한 연도', contentJson: para('한 연도'), contentPlain: '한 연도', questionId: p.q26 });
    expect((await api('DELETE', `/api/richdocs/${r.body.id}/links/${p.q26}`)).status).toBe(200);
    const save = await api('PATCH', `/api/richdocs/${r.body.id}`, edit('연결 없는 문서 고침', { rowVersion: 1, cycleId: C26 }), 2);
    expect(save.status).toBe(200);
    expect(save.body.questions).toEqual([]);
  });
});
