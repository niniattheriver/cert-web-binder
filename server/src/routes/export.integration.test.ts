// 엑셀 내보내기 라우트: 파일 이름과 시트가 심사 연도를 담고(OUT-01), 내려받기 이름(filename*)이 RFC 8187 attr-char 만
// 써서 작은따옴표, 괄호가 든 한글 이름도 브라우저가 버리지 않는다(WP-05).
import type Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { createExportRouter } from './export.js';

let tmpDir: string;
let db: Database.Database;
let server: Server;
let base: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-export-route-'));
  db = openDatabase(path.join(tmpDir, 'test.db'));
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('ed','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(now);
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2027년 심사','active',2027,?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','개인정보보호',1)`).run();
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (2,'50',?,1)`).run("개인정보 '보호'(개정)");
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (2,'60','정보보안',2)`).run();
  const insQ = db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, max_score, updated_at) VALUES (?, ?, 1, '본문', 3, ?)`,
  );
  insQ.run(1, '50.010.010', now);
  insQ.run(2, '50.010.010', now);
  insQ.run(3, '60.010.010', now);

  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api', createExportRouter(db));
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

/** filename*=UTF-8''<값> 의 값 부분. RFC 8187 attr-char 와 퍼센트 인코딩만 허용 */
function extValue(disposition: string | null): string {
  const m = /filename\*=UTF-8''([^;]+)$/.exec(disposition ?? '');
  if (!m) throw new Error(`filename* 없음: ${disposition}`);
  return m[1]!;
}
const ATTR_CHARS = /^(?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-F]{2})+$/;

async function download(url: string): Promise<{ name: string; raw: string; wb: ExcelJS.Workbook }> {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  const raw = extValue(res.headers.get('content-disposition'));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await res.arrayBuffer());
  return { name: decodeURIComponent(raw), raw, wb };
}

describe('엑셀 내보내기 파일 이름과 시트의 심사 연도', () => {
  it('같은 날 받은 연도별 전체 내보내기가 파일 이름으로 구분된다', async () => {
    const a = await download(`${base}/api/export/all.xlsx?cycle=1`);
    const b = await download(`${base}/api/export/all.xlsx?cycle=2`);
    expect(a.name).toMatch(/^2026년_전체_문항내보내기_\d{8}\.xlsx$/);
    expect(b.name).toMatch(/^2027년_전체_문항내보내기_\d{8}\.xlsx$/);
  });

  it('모든 시트의 인쇄 머리글에 심사 주기와 범위가 있다', async () => {
    const { wb } = await download(`${base}/api/export/all.xlsx?cycle=2`);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['문항', '준비도 요약']);
    for (const ws of wb.worksheets) {
      expect(ws.headerFooter.oddHeader ?? '').toContain('2027년 심사, 전체');
      expect(ws.headerFooter.oddFooter ?? '').toContain('&P');
    }
  });

  it('분야 내보내기도 파일 이름과 머리글에 그 분야의 심사 연도가 있다', async () => {
    const { name, raw, wb } = await download(`${base}/api/export/category/1.xlsx`);
    expect(name).toMatch(/^2026년_50_개인정보보호_문항내보내기_\d{8}\.xlsx$/);
    expect(raw).toMatch(ATTR_CHARS);
    expect(wb.getWorksheet('문항')!.headerFooter.oddHeader ?? '').toContain('2026년 심사, 50 개인정보보호');
  });
});

describe('내려받기 이름(filename*) 인코딩', () => {
  it("작은따옴표, 괄호가 든 이름도 attr-char 만 써서 인코딩하고 원래 이름으로 풀린다", async () => {
    const { name, raw } = await download(`${base}/api/export/category/2.xlsx`);
    expect(raw).toMatch(ATTR_CHARS);
    expect(name).toMatch(/^2027년_50_개인정보 '보호'\(개정\)_문항내보내기_\d{8}\.xlsx$/);
  });
});
