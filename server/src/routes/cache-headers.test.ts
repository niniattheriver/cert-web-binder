// 로그인해야 받는 응답(렌더 모델, 그림)이 브라우저 캐시에 남지 않아야 한다 (AS-01, PRE-26).
// 예전에는 1년(immutable) 또는 1시간 캐시를 허락해, 로그아웃이나 세션 만료 뒤에도 같은 PC 의 다음 사람이 서버 확인 없이
// 주소만으로 열 수 있었다(공용 PC). 라우트가 직접 정하는 다섯 곳을 본다. 나머지 API 는 index.ts 의 기본값(private, no-store).
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { makeDocx, PNG_1X1, pt, sectPr } from '../office/docx/testkit.js';
import { createAuthRouter } from './auth.js';
import { createDocsRouter } from './docs.js';
import { createQuestionFilesRouter } from './question-files.js';
import { createRichDocsRouter } from './richdocs.js';

let db: Database.Database;
let filesDir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','가상 분야',1)`).run();
  db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
     VALUES (1,'50.010.010',1,'가상 문항 본문',3,0,?)`,
  ).run(now);
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-cache-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const destroy = (cb: (e?: unknown) => void) => cb();
    (req as unknown as { session: { userId?: number; destroy: typeof destroy } }).session = { userId: 1, destroy };
    next();
  });
  app.use('/api/auth', createAuthRouter(db));
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  app.use('/api', createRichDocsRouter(db, { filesDir }));
  app.use('/api', createQuestionFilesRouter(db, { filesDir }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

async function upload(url: string, fields: Record<string, string>, name: string, bytes: Uint8Array, mime = ''): Promise<any> {
  const fd = new FormData();
  fd.append('file', new Blob([Uint8Array.from(bytes)], { type: mime }), name);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch(`${base}${url}`, { method: 'POST', body: fd });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
}

/** 그림 하나가 든 docx */
function docxWithImage(): Buffer {
  const blip =
    '<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><a:graphic><a:graphicData uri="x"><pic:pic>' +
    '<pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  return makeDocx({
    rels: [{ id: 'rImg', type: 'image', target: 'media/img.png' }],
    files: { 'word/media/img.png': PNG_1X1 },
    body: `<w:p>${blip}</w:p>` + pt('가상 절차 본문') + sectPr(),
  });
}

describe('로그인해야 받는 응답의 캐시 헤더', () => {
  it('렌더 모델, 판본 그림(그림 판본, docx 안 그림), 자유형식 문서 그림, 문항 첨부 그림은 저장하지 않는다(no-store)', async () => {
    const docx = await upload('/api/docs/auto', { year: '2026' }, '캐시 시험.docx', docxWithImage());
    const img = await upload('/api/docs/auto', { year: '2026' }, '캐시 시험 그림.png', PNG_1X1);
    const att = await upload('/api/attachments', {}, 'inline.png', PNG_1X1, 'image/png');
    const qatt = await upload('/api/questions/1/attachments', {}, '첨부 그림 문서.docx', docxWithImage());

    const urls = [
      `/api/docs/versions/${docx.versionId}/render`,
      `/api/docs/versions/${docx.versionId}/media/0`,
      `/api/docs/versions/${img.versionId}/media/0`,
      att.url as string,
      `/api/questions/attachments/${qatt.id}/media/0`,
    ];
    const seen: Record<string, string | null> = {};
    for (const u of urls) {
      const r = await fetch(`${base}${u}`);
      await r.arrayBuffer();
      expect(r.status, u).toBe(200);
      seen[u] = r.headers.get('cache-control');
    }
    for (const u of urls) expect(seen[u], u).toBe('private, no-store');
  });
});

describe('로그아웃 응답', () => {
  it('브라우저 캐시를 지우라는 Clear-Site-Data: "cache" 를 보낸다(예전 버전이 오래 캐시한 그림, 렌더 모델 정리)', async () => {
    const r = await fetch(`${base}/api/auth/logout`, { method: 'POST' });
    await r.text();
    expect(r.status).toBe(200);
    expect(r.headers.get('clear-site-data')).toBe('"cache"');
  });
});
