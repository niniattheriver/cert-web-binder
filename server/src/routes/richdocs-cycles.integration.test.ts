// 자유형식 문서의 삭제 충돌(ANC-07)과 연도 사이 공유(PRE-23, cycle-scope-3) 통합 테스트
// - 이전 화면에서 삭제: 화면이 본 rowVersion 과 연결 문항 목록을 함께 보내고, 그사이 바뀌었으면 409
// - 이월로 두 연도 문항이 한 문서를 함께 쓰면, 한 연도에서 고치거나 지울 때 다른 연도 연결은 지금 내용의 사본으로 옮긴다
// - 본문 변경 이력: 고치기 전 본문을 change_log 에 남긴다(같은 사람이 이어서 고치는 자동 저장은 10분에 한 번)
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
let actor = 1; // 요청마다 바꿔 끼우는 사용자 id
let q26 = 0; // 2026 주기 문항
let q26b = 0;
let q27 = 0; // 2027 주기 문항(이월)
let q27b = 0;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-rich-cycles-'));
  db = openDatabase(path.join(tmpDir, 'test.db'));
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자1','editor',1)`).run();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor2','x','편집자2','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2026년 심사','active',?,2026)`).run(now);
  db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2027년 심사','active',?,2027)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'60','보안',1)`).run();
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (2,'60','보안',1)`).run();
  const insertQ = db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at, carried_from_id)
     VALUES (?, ?, ?, '복구 시험을 하는가?', 3, 0, ?, ?)`,
  );
  q26 = Number(insertQ.run(1, '60.060.020', 1, now, null).lastInsertRowid);
  q26b = Number(insertQ.run(1, '60.060.030', 2, now, null).lastInsertRowid);
  q27 = Number(insertQ.run(2, '60.060.020', 1, now, q26).lastInsertRowid);
  q27b = Number(insertQ.run(2, '60.060.030', 2, now, q26b).lastInsertRowid);
  // 2027 개정판을 가져와 이월해도 현재 연도는 2026 그대로다(가져오기는 현재 연도를 바꾸지 않는다)
  db.prepare(`INSERT OR REPLACE INTO app_setting (key, value) VALUES ('activeCycleId', '1')`).run();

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

/** 문항에 연결된 (지워지지 않은) 자유형식 문서 */
function richdocsOf(questionId: number): { id: number; title: string; content_plain: string | null }[] {
  return db
    .prepare(
      `SELECT r.id, r.title, r.content_plain FROM question_richdoc qr
       JOIN rich_doc r ON r.id = qr.rich_doc_id AND r.deleted_at IS NULL
       WHERE qr.question_id = ? ORDER BY r.id`,
    )
    .all(questionId) as { id: number; title: string; content_plain: string | null }[];
}

/** 이월 SQL(import/question-pdf-service.ts carryRichdocs)과 같이 2027 문항이 같은 문서를 가리키게 한다 */
function carry(docId: number, from: number, to: number): void {
  db.prepare(
    `INSERT INTO question_richdoc (question_id, rich_doc_id, sort, note)
     SELECT ?, rich_doc_id, sort, note FROM question_richdoc WHERE question_id = ? AND rich_doc_id = ?`,
  ).run(to, from, docId);
}

async function sharedDoc(title: string, plain: string): Promise<number> {
  const r = await api('POST', '/api/richdocs', { title, contentJson: para(plain), contentPlain: plain, questionId: q26 });
  expect(r.status).toBe(201);
  carry(r.body.id, q26, q27);
  return r.body.id;
}

describe('ANC-07: 이전 화면에서 자유형식 문서 삭제', () => {
  it('화면이 본 rowVersion 이나 연결 문항이 그사이 바뀌었으면 409 이고 아무것도 지우지 않는다', async () => {
    const created = await api('POST', '/api/richdocs', { title: '이전 제목', contentPlain: '본문', questionId: q26b });
    const id = created.body.id as number;
    // A 의 화면: [rowVersion 1, 이전 제목, 연결 q26b]
    const seen = { rowVersion: 1, questionIds: [q26b], cycleId: 1 }; // 연도(cycleId)도 필수가 됐다(ANC-07)
    // B: 제목 변경, 다른 문항에도 연결
    expect((await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 1, title: '변경 후' }, 2)).status).toBe(200);
    expect((await api('POST', `/api/richdocs/${id}/links`, { questionId: q27b }, 2)).status).toBe(201);

    const stale = await api('DELETE', `/api/richdocs/${id}`, seen);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('conflict');
    expect(stale.body.server.title).toBe('변경 후');
    expect(stale.body.server.questions.map((q: { questionId: number }) => q.questionId).sort()).toEqual([q26b, q27b].sort());
    expect(richdocsOf(q27b).map((d) => d.id)).toContain(id);

    // 제목은 새로 봤지만 연결 목록이 낡았다
    const staleLinks = await api('DELETE', `/api/richdocs/${id}`, { rowVersion: 2, questionIds: [q26b], cycleId: 1 });
    expect(staleLinks.status).toBe(409);
    expect(richdocsOf(q26b).map((d) => d.id)).toContain(id);
  });

  // v1.7.2 부터 값 없이 보내는 예전 호출은 받지 않는다: 무엇을 보고 지우는지 알 수 없어 그사이 이은 연결까지 지웠다(ANC-07)
  it('화면이 본 rowVersion, 연결 문항, 연도가 모두 있어야 지운다. 하나라도 없으면 400 으로 새로 고치라고 알리고 지우지 않는다', async () => {
    const a = await api('POST', '/api/richdocs', { title: '지울 문서', contentPlain: '본문', questionId: q26b });
    const url = `/api/richdocs/${a.body.id}`;
    for (const body of [
      undefined,
      {},
      { rowVersion: 1 },
      { rowVersion: 1, questionIds: [q26b] },
      { rowVersion: 1, cycleId: 1 },
      { questionIds: [q26b], cycleId: 1 },
      { rowVersion: 1, questionIds: [q26b], cycleId: null }, // 문항에 이어진 문서는 어느 연도에서 지울지 정해야 한다
    ]) {
      const r = await api('DELETE', url, body);
      expect([r.status, r.body.error], JSON.stringify(body)).toEqual([400, 'validation']);
      expect(r.body.details, JSON.stringify(body)).toContain('화면을 새로 고친 뒤 다시 삭제하세요');
    }
    expect(richdocsOf(q26b).map((d) => d.id)).toContain(a.body.id);

    const ok = await api('DELETE', url, { rowVersion: 1, questionIds: [q26b], cycleId: 1 });
    expect(ok.status).toBe(200);
    expect(richdocsOf(q26b).map((d) => d.id)).not.toContain(a.body.id);
    // 어느 문항에도 연결하지 않은 문서는 연도가 없다. 그사이 다른 사용자가 문항에 이었으면 409
    const b = await api('POST', '/api/richdocs', { title: '지울 문서 2', contentPlain: '본문' });
    expect((await api('POST', `/api/richdocs/${b.body.id}/links`, { questionId: q26b }, 2)).status).toBe(201);
    expect((await api('DELETE', `/api/richdocs/${b.body.id}`, { rowVersion: 1, questionIds: [], cycleId: null })).status).toBe(409);
    expect((await api('DELETE', `/api/richdocs/${b.body.id}/links/${q26b}`)).status).toBe(200);
    expect((await api('DELETE', `/api/richdocs/${b.body.id}`, { rowVersion: 1, questionIds: [], cycleId: null })).status).toBe(200);
  });
});

describe('PRE-23, cycle-scope-3: 이월로 두 연도가 함께 쓰는 자유형식 문서', () => {
  // 기본으로 고칠 연도가 '가장 최근 연도'에서 '현재 연도(없으면 가장 최근 연도)'로 바뀌었다(V6-VIEWER-01)
  it('상세의 연결 문항에 연도가 붙고, 기본으로 고칠 연도(현재 연도)를 알려 준다', async () => {
    const id = await sharedDoc('연도 표시 문서', '본문');
    const r = await api('GET', `/api/richdocs/${id}`);
    expect(r.status).toBe(200);
    const years = r.body.questions.map((q: { questionId: number; year: number | null; cycleId: number }) => [q.questionId, q.year, q.cycleId]);
    expect(years).toEqual(expect.arrayContaining([[q26, 2026, 1], [q27, 2027, 2]]));
    expect(r.body.editCycleId).toBe(1);
  });

  it('기본으로 고칠 연도: 현재 연도 문항이 쓰지 않는 문서는 연결된 가장 최근 연도, 동결된 현재 연도는 고를 수 있는 다른 연도 (V6-VIEWER-01)', async () => {
    const id = await sharedDoc('기본 연도 문서', '본문');
    const setActive = (cycleId: number) =>
      db.prepare(`INSERT OR REPLACE INTO app_setting (key, value) VALUES ('activeCycleId', ?)`).run(String(cycleId));
    const editCycle = async (docId: number) => (await api('GET', `/api/richdocs/${docId}`)).body.editCycleId as number | null;
    try {
      setActive(2);
      expect(await editCycle(id)).toBe(2);
      // 현재 연도(2028)의 문항은 이 문서를 쓰지 않는다
      const c28 = Number(
        db.prepare(`INSERT INTO cycle (name, status, created_at, year) VALUES ('2028년 심사','active',?,2028)`).run(new Date().toISOString()).lastInsertRowid,
      );
      setActive(c28);
      expect(await editCycle(id)).toBe(2);
      setActive(1);
      db.prepare(`UPDATE cycle SET status = 'frozen' WHERE id = 1`).run();
      expect(await editCycle(id)).toBe(2);
      // 동결된 연도의 문항만 쓰는 문서는 그 연도다(고치면 403 으로 까닭을 알린다)
      const only26 = await api('POST', '/api/richdocs', { title: '한 해만', contentPlain: 'x', questionId: q26b });
      expect(await editCycle(only26.body.id)).toBe(1);
    } finally {
      db.prepare(`UPDATE cycle SET status = 'active' WHERE id = 1`).run();
      setActive(1);
    }
    const alone = await api('POST', '/api/richdocs', { title: '연결 없음', contentPlain: 'x' });
    expect(await editCycle(alone.body.id)).toBeNull();
  });

  it('기본으로 고칠 연도는 지운 문항의 연결로 정하지 않는다: 보이는 문항의 근거가 고친 내용을 받는다 (V6-VIEWER-01)', async () => {
    const now = new Date().toISOString();
    const add = (categoryId: number) =>
      Number(
        db.prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, '60.090.010', 90, '가상 문항', ?)`).run(categoryId, now)
          .lastInsertRowid,
      );
    const [gone26, live27] = [add(1), add(2)];
    const r = await api('POST', '/api/richdocs', { title: '지운 문항 문서', contentPlain: '처음', questionId: gone26 });
    const id = r.body.id as number;
    carry(id, gone26, live27);
    db.prepare('UPDATE question SET deleted_at = ? WHERE id = ?').run(now, gone26); // 현재 연도(2026) 문항이 개정으로 없어졌다
    const got = await api('GET', `/api/richdocs/${id}`);
    expect(got.body.questions.map((q: { questionId: number }) => q.questionId)).toEqual([live27]);
    expect(got.body.editCycleId).toBe(2);
    expect((await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 1, contentPlain: '고침' })).status).toBe(200);
    expect(richdocsOf(live27).map((d) => d.content_plain)).toEqual(['고침']);
  });

  it('나뉜 저장의 응답은 사본과 사본을 쓰는 문항(연도)을 알려 주고, 나뉘지 않은 저장은 split 이 null 이다 (V6-VIEWER-01)', async () => {
    const id = await sharedDoc('나뉨 알림 문서', '처음 본문');
    const u = await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 1, cycleId: 1, contentJson: para('2026 고침'), contentPlain: '2026 고침' });
    expect(u.status).toBe(200);
    const copyId = richdocsOf(q27).find((d) => d.title === '나뉨 알림 문서')!.id;
    expect(u.body.split.copyId).toBe(copyId);
    expect(u.body.split.questions.map((q: { questionId: number; year: number }) => [q.questionId, q.year])).toEqual([[q27, 2027]]);
    const again = await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 2, cycleId: 1, contentJson: para('2026 또 고침'), contentPlain: '2026 또 고침' });
    expect(again.status).toBe(200);
    expect(again.body.split).toBeNull();
    // 바뀐 것이 없는 저장도 나누지 않는다
    const same = await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 3, cycleId: 1, contentJson: para('2026 또 고침'), contentPlain: '2026 또 고침' });
    expect(same.body.split).toBeNull();
  });

  it('2027 에서 고치면 2026 문항 근거는 고치기 전 내용의 사본으로 남는다', async () => {
    const id = await sharedDoc('처리방침 공개 현황(2026 제출본)', '2026 제출본 본문');
    const u = await api('PATCH', `/api/richdocs/${id}`, {
      rowVersion: 1,
      cycleId: 2, // 기본 연도가 현재 연도(2026)로 바뀌어 2027 을 골라 보낸다(V6-VIEWER-01)
      title: '처리방침 공개 현황(2027 준비)',
      contentJson: para('2027 준비본 본문'),
      contentPlain: '2027 준비본 본문',
    });
    expect(u.status).toBe(200);
    expect(u.body.id).toBe(id);
    expect(u.body.questions.map((q: { questionId: number }) => q.questionId)).toEqual([q27]);

    const d26 = richdocsOf(q26).filter((d) => d.title.startsWith('처리방침'));
    expect(d26).toHaveLength(1);
    expect(d26[0]!.id).not.toBe(id);
    expect(d26[0]!.title).toBe('처리방침 공개 현황(2026 제출본)');
    expect(d26[0]!.content_plain).toBe('2026 제출본 본문');
    expect(richdocsOf(q27).filter((d) => d.title.startsWith('처리방침')).map((d) => d.title)).toEqual(['처리방침 공개 현황(2027 준비)']);
    // 사본은 2026 문항에서 그대로 열리고 본문도 그대로다
    const copy = await api('GET', `/api/richdocs/${d26[0]!.id}`);
    expect(JSON.parse(copy.body.contentJson)).toEqual(para('2026 제출본 본문'));
    const split = db
      .prepare(`SELECT after_json FROM change_log WHERE entity='rich_doc' AND entity_id=? AND action='split'`)
      .get(d26[0]!.id) as { after_json: string } | undefined;
    expect(JSON.parse(split!.after_json)).toMatchObject({ copiedFrom: id, questionIds: [q26] });
  });

  it('고칠 연도(cycleId)를 2026 으로 고르면 2026 문항이 고친 내용을 받고 2027 문항이 사본으로 남는다', async () => {
    const id = await sharedDoc('A 문서', '처음 본문');
    const u = await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 1, cycleId: 1, contentJson: para('2026 오타 수정'), contentPlain: '2026 오타 수정' });
    expect(u.status).toBe(200);
    expect(u.body.questions.map((q: { questionId: number }) => q.questionId)).toEqual([q26]);
    expect(richdocsOf(q26).find((d) => d.id === id)?.content_plain).toBe('2026 오타 수정');
    const d27 = richdocsOf(q27).filter((d) => d.title === 'A 문서');
    expect(d27).toHaveLength(1);
    expect(d27[0]!.id).not.toBe(id);
    expect(d27[0]!.content_plain).toBe('처음 본문');
  });

  it('2027 에서 지우면 2026 문항 근거는 사본으로 남는다', async () => {
    const id = await sharedDoc('B 문서', 'B 본문');
    // 기본 연도가 현재 연도(2026)로 바뀌어 2027 을 골라 보낸다(V6-VIEWER-01)
    const del = await api('DELETE', `/api/richdocs/${id}`, { rowVersion: 1, questionIds: [q26, q27], cycleId: 2 });
    expect(del.status).toBe(200);
    expect(richdocsOf(q27).filter((d) => d.title === 'B 문서')).toHaveLength(0);
    const kept = richdocsOf(q26).filter((d) => d.title === 'B 문서');
    expect(kept).toHaveLength(1);
    expect(kept[0]!.id).not.toBe(id);
    expect(kept[0]!.content_plain).toBe('B 본문');
  });

  it('한 연도에서만 쓰는 문서는 사본을 만들지 않는다', async () => {
    const before = (db.prepare('SELECT COUNT(*) AS n FROM rich_doc').get() as { n: number }).n;
    const r = await api('POST', '/api/richdocs', { title: '한 해 문서', contentPlain: 'x', questionId: q27b });
    const u = await api('PATCH', `/api/richdocs/${r.body.id}`, { rowVersion: 1, contentPlain: 'y', contentJson: para('y') });
    expect(u.status).toBe(200);
    expect((db.prepare('SELECT COUNT(*) AS n FROM rich_doc').get() as { n: number }).n).toBe(before + 1);
  });

  it('동결된 연도만 쓰는 문서는 고치거나 지울 수 없고(403), 함께 쓰는 다음 연도에서 고치면 동결된 연도 근거는 그대로다', async () => {
    const only26 = await api('POST', '/api/richdocs', { title: '동결 문서', contentJson: para('제출본'), contentPlain: '제출본', questionId: q26b });
    const shared = await sharedDoc('동결 공유 문서', '제출본');
    db.prepare(`UPDATE cycle SET status = 'frozen', frozen_at = ? WHERE id = 1`).run(new Date().toISOString());
    try {
      const u = await api('PATCH', `/api/richdocs/${only26.body.id}`, { rowVersion: 1, contentJson: para('고침'), contentPlain: '고침' });
      expect(u.status).toBe(403);
      expect(u.body.details).toContain('동결된 연도(2026년)');
      expect((await api('DELETE', `/api/richdocs/${only26.body.id}`, { rowVersion: 1, questionIds: [q26b], cycleId: 1 })).status).toBe(403);
      expect(richdocsOf(q26b).find((d) => d.id === only26.body.id)?.content_plain).toBe('제출본');
      // 2026 을 골라 고치는 것도 막는다
      const pick26 = await api('PATCH', `/api/richdocs/${shared}`, { rowVersion: 1, cycleId: 1, contentJson: para('고침'), contentPlain: '고침' });
      expect(pick26.status).toBe(403);
      // 다음 연도(기본)에서 고치면 2026 근거는 사본으로 그대로 남는다
      const ok = await api('PATCH', `/api/richdocs/${shared}`, { rowVersion: 1, contentJson: para('2027 고침'), contentPlain: '2027 고침' });
      expect(ok.status).toBe(200);
      expect(richdocsOf(q26).filter((d) => d.title === '동결 공유 문서').map((d) => d.content_plain)).toEqual(['제출본']);
    } finally {
      db.prepare(`UPDATE cycle SET status = 'active', frozen_at = NULL WHERE id = 1`).run();
    }
  });

  it('본문 변경 이력: 다른 사람이 고치거나 마지막 저장 뒤 10분이 지나면 고치기 전 본문을 change_log 에 남긴다', async () => {
    const r = await api('POST', '/api/richdocs', { title: '이력 문서', contentJson: para('첫 본문'), contentPlain: '첫 본문' });
    const id = r.body.id as number;
    const lastLog = () =>
      JSON.parse(
        (db.prepare(`SELECT before_json FROM change_log WHERE entity='rich_doc' AND entity_id=? AND action='update' ORDER BY id DESC LIMIT 1`).get(id) as {
          before_json: string;
        }).before_json,
      );
    // 같은 사람이 바로 이어 고침(자동 저장): 본문은 남기지 않는다
    await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 1, contentJson: para('둘째 본문'), contentPlain: '둘째 본문' });
    expect(lastLog().contentJson).toBeUndefined();
    // 다른 사람이 고침: 고치기 전 본문을 남긴다
    await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 2, contentJson: para('셋째 본문'), contentPlain: '셋째 본문' }, 2);
    expect(JSON.parse(lastLog().contentJson)).toEqual(para('둘째 본문'));
    // 마지막 저장 뒤 10분이 지남
    db.prepare(`UPDATE rich_doc SET updated_at = ? WHERE id = ?`).run(new Date(Date.now() - 11 * 60_000).toISOString(), id);
    await api('PATCH', `/api/richdocs/${id}`, { rowVersion: 3, contentJson: para('넷째 본문'), contentPlain: '넷째 본문' }, 2);
    expect(JSON.parse(lastLog().contentJson)).toEqual(para('셋째 본문'));
  });
});
