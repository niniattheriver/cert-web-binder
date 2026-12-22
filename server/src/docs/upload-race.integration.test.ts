// 같은 파일 업로드의 동시성과 원본 복구 (1.7.2): :memory: DB + 실제 근거자료 라우터.
// ANC-04: 같은 파일을 동시에 올려도 문서나 같은 내용의 버전이 둘 생기지 않는다. 추출(작업 스레드)만 감싸 두 요청이
//   모두 추출에 들어선 뒤 함께 풀어 준다(먼저 끝난 쪽이 저장하는 사이 다른 쪽이 준비를 마친 상태를 만든다).
// ANC-12: 저장 원본이 빠졌거나 손상된 판본에 같은 파일을 다시 올리면 새 버전 없이 원본을 되살린다.
// V5-REANCHOR-06, R2-09: 새 연도 버전, 다른 이름의 새 자료처럼 새 판본이 생기는 등록에서도 되살린다.
import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { runIntegrityCheck, runIntegrityCheckFull } from '../jobs/integrity.js';
import { closeIdleWorkers } from '../jobs/isolated.js';
import { createDocsRouter } from '../routes/docs.js';
import { contentPath, sha256Hex } from './store.js';

/** need: 이만큼의 추출이 모이면 함께 푼다(0 이면 막지 않는다). 3초가 지나면 모인 것만 푼다(시험이 멈추지 않게) */
const gate = vi.hoisted(() => ({ need: 0, waiting: [] as (() => void)[], arrived: 0 }));

vi.mock('../office/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../office/index.js')>();
  const release = (): void => {
    gate.need = 0;
    for (const w of gate.waiting.splice(0)) w();
  };
  return {
    ...real,
    extractOfficeIsolated: async (...args: Parameters<typeof real.extractOfficeIsolated>) => {
      if (gate.need > 0) {
        gate.arrived += 1;
        await new Promise<void>((resolve) => {
          gate.waiting.push(resolve);
          if (gate.waiting.length >= gate.need) release();
          else setTimeout(release, 3000);
        });
      }
      return real.extractOfficeIsolated(...args);
    },
  };
});

let db: Database.Database;
let filesDir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e1','x','편집자1','editor',1)`).run();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e2','x','편집자2','editor',1)`).run();
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-race-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId?: number } }).session = { userId: Number(req.headers['x-test-user'] ?? 1) };
    next();
  });
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  closeIdleWorkers();
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function post(url: string, fields: Record<string, string>, fileName: string, body: string, user = 1): Promise<{ status: number; body: any }> {
  const fd = new FormData();
  fd.append('file', new Blob([Uint8Array.from(Buffer.from(body, 'utf8'))], { type: 'text/plain' }), fileName);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch(`${base}/api/docs${url}`, { method: 'POST', body: fd, headers: { 'x-test-user': String(user) } });
  return { status: res.status, body: await res.json() };
}

function docsTitled(title: string): { id: number }[] {
  return db.prepare('SELECT id FROM document WHERE title = ? AND deleted_at IS NULL ORDER BY id').all(title) as { id: number }[];
}

function versionsOf(documentId: number): { id: number; version_label: string; file_sha256: string; is_current: number }[] {
  return db
    .prepare('SELECT id, version_label, file_sha256, is_current FROM document_version WHERE document_id = ? ORDER BY id')
    .all(documentId) as { id: number; version_label: string; file_sha256: string; is_current: number }[];
}

describe('ANC-04: 같은 파일을 동시에 올려도 문서, 버전이 겹치지 않는다', () => {
  it('새 자료를 두 사람이 동시에 자동 등록: 문서 하나, 버전 하나, 나머지 요청은 중복', async () => {
    gate.need = 2;
    const rs = await Promise.all([1, 2].map((u) => post('/auto', { year: '2026' }, 'parallel.txt', '같은 자료 같은 파일', u)));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]);
    const docs = docsTitled('parallel');
    expect(docs).toHaveLength(1);
    expect(versionsOf(docs[0]!.id)).toHaveLength(1);
    expect(rs.find((r) => r.status === 200)!.body).toMatchObject({ duplicate: true, documentId: docs[0]!.id });
  }, 30_000);

  it('같은 제목의 다른 내용을 동시에 자동 등록: 한 문서의 두 버전(라벨 겹침은 접미사), 뒤 요청은 새 버전으로 알린다', async () => {
    gate.need = 2;
    const rs = await Promise.all([
      post('/auto', { year: '2026' }, 'two.txt', '첫째 내용', 1),
      post('/auto', { year: '2026' }, 'two.txt', '둘째 내용', 2),
    ]);
    expect(rs.map((r) => r.status)).toEqual([201, 201]);
    const docs = docsTitled('two');
    expect(docs).toHaveLength(1);
    const vs = versionsOf(docs[0]!.id);
    expect(vs).toHaveLength(2);
    expect(new Set(vs.map((v) => v.version_label)).size).toBe(2);
    expect(vs.filter((v) => v.is_current === 1)).toHaveLength(1);
    expect(rs.map((r) => r.body.newVersion).sort()).toEqual([false, true]);
  }, 30_000);

  it('ifExists=skip 요청이 겹치면 뒤 요청은 손대지 않고 skipped', async () => {
    gate.need = 2;
    const rs = await Promise.all([
      post('/auto', { year: '2026', ifExists: 'skip' }, 'skip.txt', '첨부 하나', 1),
      post('/auto', { year: '2026', ifExists: 'skip' }, 'skip.txt', '첨부 둘', 2),
    ]);
    const docs = docsTitled('skip');
    expect(docs).toHaveLength(1);
    expect(versionsOf(docs[0]!.id)).toHaveLength(1);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(rs.find((r) => r.status === 200)!.body).toMatchObject({ skipped: 'exists', documentId: docs[0]!.id });
  }, 30_000);

  it('기존 문서에 같은 수정본을 다른 버전 이름으로 동시에: 새 버전 하나, 나머지는 중복', async () => {
    const first = await post('/auto', { year: '2026' }, 'revise.txt', '같은 자료 수정 전');
    expect(first.status).toBe(201);
    gate.need = 2;
    const rs = await Promise.all(
      [1, 2].map((i) =>
        post('/', { documentId: String(first.body.documentId), versionLabel: `t${i}`, year: '2026' }, 'revise.txt', '같은 자료 2차 수정', i),
      ),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]);
    const vs = versionsOf(first.body.documentId);
    expect(vs).toHaveLength(2);
    expect(new Set(vs.map((v) => v.file_sha256)).size).toBe(2);
    expect(rs.find((r) => r.status === 200)!.body).toMatchObject({ duplicate: true, versionId: vs[1]!.id });
  }, 30_000);
});

describe('ANC-12: 원본이 빠진 판본에 같은 파일을 다시 올리면 원본을 되살린다', () => {
  const stored = (sha: string): string => contentPath(filesDir, sha, 'txt');

  it('저장 원본을 지운 뒤 같은 파일 자동 등록: 중복으로 답하고 원본 복구, 변경 이력', async () => {
    const body = '복원 시험';
    const up = await post('/auto', { year: '2026' }, 'recover.txt', body);
    expect(up.status).toBe(201);
    const sha = sha256Hex(Buffer.from(body, 'utf8'));
    fs.unlinkSync(stored(sha));
    const again = await post('/auto', { year: '2026' }, 'recover.txt', body);
    expect(again.body).toMatchObject({ duplicate: true, versionId: up.body.versionId });
    expect(fs.readFileSync(stored(sha), 'utf8')).toBe(body);
    const file = await fetch(`${base}/api/docs/versions/${up.body.versionId}/file`);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe(body);
    expect(runIntegrityCheck(db, filesDir).ok).toBe(true);
    const log = db
      .prepare(`SELECT action, after_json FROM change_log WHERE entity = 'document_version' AND entity_id = ? AND action = 'restore_file'`)
      .all(up.body.versionId) as { action: string; after_json: string }[];
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!.after_json)).toMatchObject({ sha256: sha });
    expect(versionsOf(up.body.documentId)).toHaveLength(1);
  }, 30_000);

  it('손상된 원본(내용이 다름)은 옆에 격리하고 같은 바이트로 되살린다(명시 업로드 경로)', async () => {
    const body = '손상 복구 시험';
    const up = await post('/auto', { year: '2026' }, 'corrupt.txt', body);
    const sha = sha256Hex(Buffer.from(body, 'utf8'));
    fs.writeFileSync(stored(sha), '망가진 내용');
    const again = await post('/', { documentId: String(up.body.documentId), versionLabel: 'again', year: '2026' }, 'corrupt.txt', body);
    expect(again.body).toMatchObject({ duplicate: true, versionId: up.body.versionId });
    expect(fs.readFileSync(stored(sha), 'utf8')).toBe(body);
    const quarantined = fs.readdirSync(path.dirname(stored(sha))).filter((n) => n.startsWith(path.basename(stored(sha)) + '.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(stored(sha)), quarantined[0]!), 'utf8')).toBe('망가진 내용');
  }, 30_000);

  it('ifExists=skip 경로의 중복에서도 되살린다, 원본이 멀쩡하면 손대지 않는다', async () => {
    const body = '첨부 복원 시험';
    const up = await post('/auto', { year: '2026' }, 'skip-recover.txt', body);
    const sha = sha256Hex(Buffer.from(body, 'utf8'));
    fs.unlinkSync(stored(sha));
    const again = await post('/auto', { year: '2026', ifExists: 'skip' }, 'skip-recover.txt', body);
    expect(again.body).toMatchObject({ duplicate: true, versionId: up.body.versionId });
    expect(fs.readFileSync(stored(sha), 'utf8')).toBe(body);
    const before = fs.statSync(stored(sha)).mtimeMs;
    await post('/auto', { year: '2026', ifExists: 'skip' }, 'skip-recover.txt', body);
    expect(fs.statSync(stored(sha)).mtimeMs).toBe(before);
    const n = db
      .prepare(`SELECT COUNT(*) AS n FROM change_log WHERE entity = 'document_version' AND entity_id = ? AND action = 'restore_file'`)
      .get(up.body.versionId) as { n: number };
    expect(n.n).toBe(1);
  }, 30_000);

  // V5-REANCHOR-06, R2-09: 중복이 아닌 등록(새 연도 버전, 다른 이름의 새 자료)도 같은 저장 파일을 함께 쓴다
  const restores = (versionId: number): { before_json: string; after_json: string }[] =>
    db
      .prepare(`SELECT before_json, after_json FROM change_log WHERE entity = 'document_version' AND entity_id = ? AND action = 'restore_file' ORDER BY id`)
      .all(versionId) as { before_json: string; after_json: string }[];
  const download = async (versionId: number): Promise<string> => (await fetch(`${base}/api/docs/versions/${versionId}/file`)).text();

  it('손상된 원본과 같은 파일을 새 연도 버전으로, 다른 이름의 새 자료로 올려도 되살린다', async () => {
    const body = 'fictional procedure GOOD body';
    const v26 = await post('/auto', { year: '2026' }, 'yearly.txt', body);
    expect(v26.status).toBe(201);
    const sha = sha256Hex(Buffer.from(body, 'utf8'));
    fs.writeFileSync(stored(sha), 'fictional procedure LOST body');
    const v27 = await post('/auto', { year: '2027' }, 'yearly.txt', body);
    expect(v27.status).toBe(201);
    expect(v27.body).toMatchObject({ documentId: v26.body.documentId, newVersion: true });
    expect(await download(v27.body.versionId)).toBe(body);
    expect(await download(v26.body.versionId)).toBe(body);
    // 되살린 기록은 그 원본을 쓰고 있던 판본에 남는다
    const log = restores(v26.body.versionId);
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!.before_json)).toMatchObject({ file: 'corrupt', quarantined: expect.stringContaining('.corrupt-') });
    expect(JSON.parse(log[0]!.after_json)).toEqual({ file: 'restored', sha256: sha, ext: 'txt' });
    expect(restores(v27.body.versionId)).toHaveLength(0);

    fs.writeFileSync(stored(sha), 'fictional procedure LOST body');
    const other = await post('/auto', { year: '2027' }, 'other name.txt', body);
    expect(other.status).toBe(201);
    expect(other.body.documentId).not.toBe(v26.body.documentId);
    expect(await download(other.body.versionId)).toBe(body);
    expect(restores(v27.body.versionId)).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(stored(sha))).filter((n) => n.includes('.corrupt-')).length).toBeGreaterThanOrEqual(2);
    expect((await runIntegrityCheckFull(db, filesDir)).ok).toBe(true);
  }, 30_000);

  it('빠진 원본도 새 연도 등록 때 되살리고 기록한다, 멀쩡한 원본은 기록 없이 함께 쓴다', async () => {
    const body = 'fictional yearly file';
    const v26 = await post('/auto', { year: '2026' }, 'yearly2.txt', body);
    const sha = sha256Hex(Buffer.from(body, 'utf8'));
    const mtime = fs.statSync(stored(sha)).mtimeMs;
    const v27 = await post('/auto', { year: '2027' }, 'yearly2.txt', body);
    expect(v27.status).toBe(201);
    expect(fs.statSync(stored(sha)).mtimeMs).toBe(mtime);
    expect([restores(v26.body.versionId), restores(v27.body.versionId)]).toEqual([[], []]);
    fs.unlinkSync(stored(sha));
    const v28 = await post('/auto', { year: '2028' }, 'yearly2.txt', body);
    expect(await download(v28.body.versionId)).toBe(body);
    expect(restores(v27.body.versionId).map((r) => JSON.parse(r.before_json))).toEqual([{ file: 'missing' }]);
  }, 30_000);
});
