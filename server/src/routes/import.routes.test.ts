// 문항 가져오기 라우트의 응답: 저장 공간 부족은 507 과 원인 문장(근거자료, 첨부 라우트와 같게), 표지와 이름이 다른
// 분야는 확인(confirm)하기 전에 실행을 거부. 라우트가 공용 db 와 dataDir 를 직접 가져다 쓰므로 두 모듈을 바꿔 끼운다.
import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { dryRunFromParsed } from '../import/question-pdf-service.js';
import { STORAGE_FULL_MESSAGE } from '../middleware/storage-error.js';

const h = vi.hoisted(() => ({
  db: null as unknown as import('better-sqlite3').Database,
  dataDir: '',
}));
vi.mock('../db/index.js', () => ({
  get db() {
    return h.db;
  },
}));
vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>();
  return Object.defineProperty({ ...real }, 'dataDir', { enumerable: true, get: () => h.dataDir });
});

const DEMO_DIR = fileURLToPath(new URL('../../../seed/demo-pdfs/2027/', import.meta.url));
const demoPdf = () =>
  fs.readFileSync(path.join(DEMO_DIR, fs.readdirSync(DEMO_DIR).find((n) => n.normalize('NFC').startsWith('가상문항-'))!));

let real: Database.Database;
let server: Server;
let base: string;

const full = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });

/** 고른 메서드만 바꿔 끼운 DB */
function patched(over: Record<string, unknown>): Database.Database {
  return new Proxy(real, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in over) return over[prop];
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

beforeAll(async () => {
  real = new Database(':memory:');
  real.pragma('foreign_keys = ON');
  runMigrations(real);
  real
    .prepare(`INSERT INTO user (username, pw_hash, display_name, role) VALUES ('tester', 'x', '테스터', 'editor')`)
    .run();
  h.db = real;
  h.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-routes-'));
  const { default: importRouter } = await import('./import.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api/import', importRouter);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/import/question-pdfs`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  real.close();
  fs.rmSync(h.dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  h.db = real;
});

const count = (table: string) => (real.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('문항 가져오기: 저장 공간 부족', () => {
  it('실행 중 스냅샷을 뜨지 못하면 507 과 원인을 알리고, 가져오지 않으며 파일도 남기지 않는다', async () => {
    const dry = dryRunFromParsed(
      real,
      [
        {
          fileName: '가상.pdf',
          parse: {
            categoryCode: null,
            categoryName: '가상 분야',
            editionYear: 2026,
            revisionSummary: [],
            questions: [{ questionNo: '50.010.010', body: '가상 문항인가?', maxScore: 5, allowNa: false }],
            warnings: [],
          },
        },
      ],
      1,
    );
    h.db = patched({
      backup: async (dest: string) => {
        fs.writeFileSync(dest, Buffer.alloc(0));
        throw full();
      },
    });
    const r = await fetch(`${base}/${dry.batchId}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'keep_existing' }),
    });
    expect(r.status).toBe(507);
    expect(await r.json()).toEqual({ error: 'storage_full', details: STORAGE_FULL_MESSAGE });
    expect(count('question')).toBe(0);
    expect(fs.readdirSync(path.join(h.dataDir, 'backups'))).toEqual([]);
  });

  it('미리보기를 적지 못해도, 취소를 적지 못해도 507 로 알린다', async () => {
    h.db = patched({
      prepare: (sql: string) => {
        const st = real.prepare(sql);
        if (!/^\s*(INSERT INTO|UPDATE) import_batch/.test(sql)) return st;
        return { run: () => { throw full(); } };
      },
    });
    const fd = new FormData();
    fd.append('files', new Blob([new Uint8Array(demoPdf())], { type: 'application/pdf' }), 'demo.pdf');
    const preview = await fetch(base, { method: 'POST', body: fd });
    expect(preview.status).toBe(507);
    expect(await preview.json()).toEqual({ error: 'storage_full', details: STORAGE_FULL_MESSAGE });
    const cancel = await fetch(`${base}/1`, { method: 'DELETE' });
    expect(cancel.status).toBe(507);
  });
});

// 데모 PDF 를 작업 스레드에서 여러 번 읽는다: 느린 PC 에서는 기본 제한 5초가 빠듯하다
describe('문항 가져오기: 표지와 이름이 다른 분야의 확인', { timeout: 60_000 }, () => {
  const upload = async (confirm: string[]) => {
    const fd = new FormData();
    fd.append('files', new Blob([new Uint8Array(demoPdf())], { type: 'application/pdf' }), 'demo.pdf');
    fd.append('year', '2027');
    for (const c of confirm) fd.append('confirm', c);
    const r = await fetch(base, { method: 'POST', body: fd });
    return {
      status: r.status,
      body: (await r.json()) as {
        batchId: number;
        details?: string;
        files: Array<{ categoryName: string; nameConflict: { key: string; target: { name: string } | null; confirmed: boolean } | null }>;
      },
    };
  };
  const commit = (batchId: number) =>
    fetch(`${base}/${batchId}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'keep_existing' }),
    });

  it('확인하지 않은 미리보기의 실행은 400 category_unconfirmed, confirm 을 준 미리보기는 실행된다', async () => {
    // 데모 표지 분야명과 코드만 같고 이름이 다른 2027년 분야를 만들어 둔다
    const cover = (await upload([])).body.files[0]!.categoryName;
    const cycle = real
      .prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2027년 심사', 'active', 2027, '2027-01-01')`)
      .run().lastInsertRowid;
    real.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (?, ?, '이름이 다른 가상 분야', 1)`).run(cycle, cover);

    const ask = await upload([]);
    expect(ask.body.files[0]!.nameConflict).toMatchObject({ target: { name: '이름이 다른 가상 분야' }, confirmed: false });
    const refused = await commit(ask.body.batchId);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: 'category_unconfirmed',
      details: expect.stringContaining('이름이 다른 가상 분야') as unknown,
    });
    expect(count('question')).toBe(0);

    // R3-11: 분야코드가 아니라 미리보기가 준 확인 값으로 확인한다. 여러 번 준 값을 모두 읽는다
    expect((await upload([cover])).body.files[0]!.nameConflict).toMatchObject({ confirmed: false });
    const yes = await upload([cover, ask.body.files[0]!.nameConflict!.key]);
    expect(yes.body.files[0]!.nameConflict).toMatchObject({ confirmed: true });
    expect((await commit(yes.body.batchId)).status).toBe(200);
    expect(count('question')).toBeGreaterThan(0);

    expect((await upload(['x'.repeat(201)])).status).toBe(400);
  });
});
