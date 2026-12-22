// 서버 PC 의 저장 공간이 가득 찼을 때 근거자료 업로드, 문항 첨부, 문항 저장, 로그인이 '서버 오류, 잠시 후 다시
// 시도'가 아니라 원인을 알리는 507 과 문장으로 답하고, 서버 창에 원래 오류를 남기는지(g6 SR-05).
// 디스크 가득 참 흉내: 해당 쓰기만 ENOSPC/SQLITE_FULL 로 실패시킨다.
import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { buildTestPdf } from '../docs/test-pdf-util.js';
import { createDocsRouter } from '../routes/docs.js';
import { createQuestionFilesRouter } from '../routes/question-files.js';
import { createRichDocsRouter } from '../routes/richdocs.js';
import { jsonErrorHandler } from './json-body.js';
import { isStorageFull, sendIfStorageFull, STORAGE_DENIED_MESSAGE, STORAGE_FULL_MESSAGE } from './storage-error.js';

const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
const sqliteFull = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });

describe('isStorageFull', () => {
  it('ENOSPC, SQLITE_FULL, EDQUOT 와 그것을 cause 로 감싼 오류는 저장 공간 부족', () => {
    expect(isStorageFull(enospc())).toBe(true);
    expect(isStorageFull(sqliteFull())).toBe(true);
    expect(isStorageFull(Object.assign(new Error('quota'), { code: 'EDQUOT' }))).toBe(true);
    expect(isStorageFull(new Error('저장 실패', { cause: enospc() }))).toBe(true);
  });
  it('그 밖의 오류는 아니다', () => {
    expect(isStorageFull(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(false);
    expect(isStorageFull(new Error('x'))).toBe(false);
    expect(isStorageFull(null)).toBe(false);
    expect(isStorageFull('ENOSPC')).toBe(false);
  });
});

let db: Database.Database;
let filesDir: string;
let server: Server;
let base: string;
let questionId: number;
let versionId: number;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','개인정보보호',1)`).run();
  questionId = Number(
    db
      .prepare(
        `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
         VALUES (1,'50.010.010',1,'가상 문항 본문',3,0,?)`,
      )
      .run(now).lastInsertRowid,
  );
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-storage-full-'));

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.post('/api/boom/sqlite-full', () => {
    throw sqliteFull();
  });
  app.post('/api/boom/other', () => {
    throw new Error('알 수 없는 실패');
  });
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  app.use('/api', createQuestionFilesRouter(db, { filesDir }));
  app.use('/api', createRichDocsRouter(db, { filesDir }));
  app.use(jsonErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 편집용 원본을 붙일 PDF 판본 하나(정상 업로드)
  const fd = new FormData();
  fd.append('title', '가상 지침');
  fd.append('versionLabel', 'v1');
  fd.append('file', new Blob([buildTestPdf([['Fictional guideline page one']]).slice().buffer], { type: 'application/pdf' }), 'g.pdf');
  const up = await fetch(`${base}/api/docs`, { method: 'POST', body: fd });
  expect(up.status).toBe(201);
  versionId = ((await up.json()) as { versionId: number }).versionId;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function fileForm(name: string, bytes: Uint8Array, mime = 'application/octet-stream', fields: Record<string, string> = {}): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([bytes.slice().buffer], { type: mime }), name);
  return fd;
}

/** 서버 창 기록 가로채기 */
function captureErrors(): unknown[][] {
  const calls: unknown[][] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    calls.push(args);
  });
  return calls;
}

async function expectStorageFull(res: Response): Promise<void> {
  expect(res.status).toBe(507);
  const body = (await res.json()) as { error: string; details: string };
  expect(body.error).toBe('storage_full');
  expect(body.details).toBe(STORAGE_FULL_MESSAGE);
  expect(body.details).not.toMatch(/[\\/]tmp|ENOSPC/); // 서버 경로와 원문은 화면에 싣지 않는다
}

describe('공통 오류 처리', () => {
  it('문항 저장, 로그인 세션 저장 같은 DB 쓰기의 SQLITE_FULL 은 507 과 원인 문장, 서버 창에 원래 오류', async () => {
    const logs = captureErrors();
    await expectStorageFull(await fetch(`${base}/api/boom/sqlite-full`, { method: 'POST' }));
    expect(logs.some((a) => a.some((x) => x instanceof Error && (x as { code?: string }).code === 'SQLITE_FULL'))).toBe(true);
  });

  it('모르는 오류는 그대로 500 internal', async () => {
    captureErrors();
    const res = await fetch(`${base}/api/boom/other`, { method: 'POST' });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe('internal');
  });
});

describe('되풀이되는 저장 공간 부족의 기록(V7-OPS-05)', () => {
  it('같은 자리의 실패는 처음만 오류 전체(스택)를 남기고, 그 뒤로는 무엇이 실패했는지 한 줄만 남긴다', () => {
    const logs = captureErrors();
    const res = { headersSent: true } as express.Response;
    for (const id of [1, 2, 3]) sendIfStorageFull(res, sqliteFull(), `PATCH /api/boom-items/${id} 사용자 4`);
    sendIfStorageFull(res, enospc(), '다른 자리');
    const hasError = (a: unknown[]): boolean => a.some((x) => x instanceof Error);
    expect(logs.map(hasError)).toEqual([true, false, false, true]);
    expect(logs[1]).toEqual(['[저장 공간 부족] PATCH /api/boom-items/2 사용자 4: database or disk is full']);
  });
});

describe('업로드 경로', () => {
  it('근거자료 업로드가 파일 저장에서 디스크 부족으로 실패하면 507', async () => {
    const logs = captureErrors();
    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: unknown, ...rest: unknown[]) => {
      if (typeof file === 'string' && file.includes('.tmp-')) throw enospc();
      return (realWrite as (...a: unknown[]) => void)(file, data, ...rest);
    }) as typeof fs.writeFileSync);
    const pdf = buildTestPdf([['Another fictional guideline for disk full']]);
    const res = await fetch(`${base}/api/docs`, {
      method: 'POST',
      body: fileForm('full.pdf', pdf, 'application/pdf', { title: '가득 참', versionLabel: 'v1' }),
    });
    await expectStorageFull(res);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('문항 첨부의 임시 파일 쓰기가 디스크 부족으로 실패하면 400 이 아니라 507 이고 서버 창에 남는다', async () => {
    const logs = captureErrors();
    const realCreate = fs.createWriteStream;
    vi.spyOn(fs, 'createWriteStream').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).startsWith(filesDir)) {
        return new Writable({
          write(_chunk, _enc, cb) {
            cb(enospc());
          },
        }) as unknown as fs.WriteStream;
      }
      return (realCreate as (...a: unknown[]) => fs.WriteStream)(p, ...rest);
    }) as typeof fs.createWriteStream);
    const res = await fetch(`${base}/api/questions/${questionId}/attachments`, {
      method: 'POST',
      body: fileForm('근거.pdf', new TextEncoder().encode('%PDF-1.4 가상 첨부')),
    });
    await expectStorageFull(res);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('문항 첨부를 저장소로 옮기다 디스크 부족으로 실패하면 507 이고 서버 창에 원래 오류가 남는다', async () => {
    const logs = captureErrors();
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).includes(`${path.sep}attachments${path.sep}`)) throw enospc();
      return realRename(from, to);
    }) as typeof fs.renameSync);
    const res = await fetch(`${base}/api/questions/${questionId}/attachments`, {
      method: 'POST',
      body: fileForm('근거2.pdf', new TextEncoder().encode('%PDF-1.4 다른 가상 첨부')),
    });
    await expectStorageFull(res);
    expect(logs.some((a) => a.some((x) => x instanceof Error && (x as { code?: string }).code === 'ENOSPC'))).toBe(true);
  });

  it('편집용 원본 파일을 저장소로 옮기다 디스크 부족으로 실패하면 507', async () => {
    captureErrors();
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).includes(`${path.sep}attachments${path.sep}`)) throw enospc();
      return realRename(from, to);
    }) as typeof fs.renameSync);
    const res = await fetch(`${base}/api/docs/versions/${versionId}/source-file`, {
      method: 'POST',
      body: fileForm('지침.hwp', new TextEncoder().encode('HWP 가상 원본')),
    });
    await expectStorageFull(res);
  });
});

// 통합(G6 SR-05 + G5b): 편집기(자유형식 문서) 그림 올리기도 다른 업로드처럼 디스크 부족을 507 과 원인 문장으로 알린다.
// G6 이 richdocs.ts(G5b 파일)를 고치지 않아 이 경로만 500 internal 로 남아 있었다.
describe('업로드 경로(통합)', () => {
  it('편집기 그림을 저장소로 옮기다 디스크 부족으로 실패하면 507 이고 서버 창에 원래 오류가 남는다', async () => {
    const logs = captureErrors();
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).includes(`${path.sep}attachments${path.sep}`)) throw enospc();
      return realRename(from, to);
    }) as typeof fs.renameSync);
    const png = Uint8Array.from(
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
    );
    const res = await fetch(`${base}/api/attachments`, { method: 'POST', body: fileForm('그림.png', png, 'image/png') });
    await expectStorageFull(res);
    expect(logs.some((a) => a.some((x) => x instanceof Error && (x as { code?: string }).code === 'ENOSPC'))).toBe(true);
  });
});

// 업로드가 자료 폴더에 쓰지 못할 때. 임시 폴더(files/tmp)는 첫 업로드 때 만드는데, 그때 난 오류를 multer 의 destination 이
// 던지면 Express 밖이라 서버가 통째로 꺼졌다(새로 설치했거나 전체 백업을 되살린 뒤의 첫 업로드). 권한이 없는 것은 원인을 말하지
// 않고 '업로드에 실패했습니다', '서버 오류'로만 답했다.
describe('업로드한 파일을 쓸 수 없을 때', () => {
  const text = (s: string): Uint8Array => new TextEncoder().encode(s);
  const attach = (): string => `/api/questions/${questionId}/attachments`;
  const source = (): string => `/api/docs/versions/${versionId}/source-file`;
  // 이름, 주소, 올리는 파일, 만들지 못하는 폴더(files 아래)
  const uploads: [string, () => string, () => FormData, string][] = [
    ['문항 첨부의 임시 폴더', attach, () => fileForm('근거3.pdf', text('가상 첨부 3')), 'tmp'],
    ['문항 첨부의 저장 폴더', attach, () => fileForm('근거4.pdf', text('가상 첨부 4')), 'attachments'],
    ['편집용 원본의 임시 폴더', source, () => fileForm('지침2.hwp', text('가상 원본 2')), 'tmp'],
    ['편집용 원본의 저장 폴더', source, () => fileForm('지침3.hwp', text('가상 원본 3')), 'attachments'],
    ['근거자료의 저장 폴더', () => '/api/docs/auto', () => fileForm('가상 메모.txt', text('가상 메모 한 줄'), 'text/plain'), 'sha256'],
    ['편집기 그림의 저장 폴더', () => '/api/attachments', () => fileForm('그림2.png', text('가상 그림'), 'image/png'), 'attachments'],
  ];

  describe.each(uploads)('%s', (_name, url, form, folder) => {
    it.each([
      ['ENOSPC', 507, 'storage_full', STORAGE_FULL_MESSAGE],
      ['EACCES', 500, 'storage_denied', STORAGE_DENIED_MESSAGE],
      ['EPERM', 500, 'storage_denied', STORAGE_DENIED_MESSAGE],
    ])('%s: %i 응답과 원인 문장을 보내고 서버는 계속 답한다', async (code, status, error, details) => {
      const logs = captureErrors();
      const realMkdir = fs.mkdirSync;
      vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
        if (`${p}${path.sep}`.startsWith(path.join(filesDir, folder) + path.sep)) throw Object.assign(new Error(`${code}: mkdir '${p}'`), { code });
        return realMkdir(p, o);
      }) as typeof fs.mkdirSync);
      const res = await fetch(base + url(), { method: 'POST', body: form() });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error, details });
      expect(logs.flat().join('\n')).toContain(`${code}: mkdir`); // 원래 오류는 서버 창에
      expect((await fetch(`${base}/api/questions/${questionId}/files`)).status).toBe(200);
    });
  });

  it('편집용 원본을 받은 뒤 DB 를 읽다 난 오류도 그 요청만 실패하고, 받은 임시 파일을 지운다', async () => {
    captureErrors();
    const realPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('dv.source_name, dv.file_kind')) throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
      return realPrepare(sql);
    }) as typeof db.prepare);
    const res = await fetch(base + source(), { method: 'POST', body: fileForm('지침4.hwp', text('가상 원본 4')) });
    expect(res.status).toBe(500);
    expect((await fetch(`${base}/api/questions/${questionId}/files`)).status).toBe(200);
    await expect.poll(() => fs.readdirSync(path.join(filesDir, 'tmp'))).toEqual([]);
  });
});
