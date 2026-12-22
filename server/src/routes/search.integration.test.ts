// /api/search 옴니 검색 통합 테스트 — pages 그룹(지침서 PDF 본문 ⑤)·docs 그룹 year(④)
// :memory: DB + 실제 업로드 파이프라인(uploadGuideline)으로 page_text/FTS를 실제 경로로 채운다.
// (questions·passages 그룹 계약은 anchors.integration.test.ts 가 검증 — 여기서는 pages/docs만)
import type Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { buildTestPdf } from '../docs/test-pdf-util.js';
import { uploadGuideline } from '../docs/service.js';
import { createSearchRouter } from './search.js';

let db: Database.Database;
let server: Server;
let base: string;
let filesDir: string;
let docId = 0;
let versionId = 0;

beforeAll(async () => {
  db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자','editor',1)`,
  ).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','보안',1)`).run();
  // 문항 본문에는 PDF 본문 문구가 없다 — pages 그룹이 문항과 무관하게 히트하는지 검증용
  db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, updated_at)
     VALUES (1,'50.100.100',1,'출입 통제 절차가 있는가?',?)`,
  ).run(now);

  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-search-rt-'));
  const pdf = buildTestPdf([
    [
      'Fictional security manual page one.',
      'The zq-marker quarterly firewall inspection log must be retained.',
    ],
  ]);
  const up = await uploadGuideline(db, {
    buffer: pdf,
    fileName: '가상 보안 지침.pdf',
    title: '가상 보안 지침',
    versionLabel: 'v1',
    year: 2030,
    userId: 1,
    filesDir,
  });
  if (up.duplicate) throw new Error('unexpected duplicate');
  docId = up.documentId;
  versionId = up.versionId;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api/search', createSearchRouter(db));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve); // 임시 포트 — 종료 시 반드시 닫음
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

async function search(q: string): Promise<any> {
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}`);
  expect(res.status).toBe(200);
  return res.json();
}

describe('GET /api/search — pages 그룹 (지침서 PDF 본문)', () => {
  it('PDF 본문에만 있는 문구 → pages 히트, questions는 빈 배열', async () => {
    const body = await search('firewall inspection');
    expect(body.questions).toEqual([]);
    expect(body.pages.length).toBe(1);
    expect(body.pages[0]).toMatchObject({
      documentId: docId,
      versionId,
      docTitle: '가상 보안 지침',
      pageNo: 1,
      year: 2030,
    });
    expect(String(body.pages[0].snippet)).toContain('firewall');
  });

  it('3자 미만 → LIKE 폴백으로도 pages 히트', async () => {
    const body = await search('zq');
    expect(body.pages.some((p: any) => p.versionId === versionId)).toBe(true);
  });

  it('일치 없는 질의 → pages 빈 배열 (응답에 그룹은 항상 존재)', async () => {
    const body = await search('존재하지않는문구');
    expect(body.pages).toEqual([]);
  });
});

describe('GET /api/search — docs 그룹에 year(현재 판본)', () => {
  it('제목 일치 문서 행에 year 포함', async () => {
    const body = await search('보안 지침');
    expect(body.docs).toEqual([{ id: docId, title: '가상 보안 지침', year: 2030 }]);
  });
});

// R2-24: 한 연도의 두 분야에 같은 완전 번호가 있으면 어느 쪽인지 정할 수 없다. 예전에는 후보에서도 빠져 '없는 문항'으로 보였다
describe('GET /api/search: 같은 완전 번호가 여러 분야에 있을 때', () => {
  const ids: number[] = [];
  beforeAll(() => {
    const now = new Date().toISOString();
    for (const [code, name, sort] of [
      ['60', '개인정보', 3],
      ['55', '환경', 2],
    ] as const) {
      const cat = db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1, ?, ?, ?)`).run(code, name, sort)
        .lastInsertRowid;
      ids.push(
        Number(
          db
            .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (?, '50.200.010', 1, ?, ?)`)
            .run(cat, `${name} 분야의 같은 번호 문항`, now).lastInsertRowid,
        ),
      );
    }
  });

  it('바로 이동 없이 두 문항을 모두 후보로 준다 (분야 순서대로, 점이 있든 없든)', async () => {
    for (const typed of ['50200010', '50.200.010']) {
      const body = await search(typed);
      expect(body.number, typed).toEqual({ kind: 'full', canonical: '50.200.010' });
      expect(body.fastpath, typed).toBeNull();
      expect(body.similar.map((r: any) => [r.id, r.categoryCode]), typed).toEqual([
        [ids[1], '55'],
        [ids[0], '60'],
      ]);
    }
  });

  it('뒷번호로 찾아도 둘 다 후보이고, 하나뿐인 완전 번호는 그대로 바로 이동한다', async () => {
    const bySuffix = await search('200010');
    expect(bySuffix.fastpath).toBeNull();
    expect(bySuffix.similar.map((r: any) => r.id).sort()).toEqual([...ids].sort());
    const single = await search('50100100');
    expect(single.fastpath).toMatchObject({ questionNo: '50.100.100' });
    expect(single.similar).toEqual([]);
  });
});
