// 무결성 점검이 저장된 파일의 '있음'만이 아니라 내용(SHA-256)까지 대조하는지(g6 OB-4, PRE-28).
// 내용주소 저장소라 파일 이름이 곧 올릴 때 계산한 SHA-256 이다. 바이트가 바뀌면 이름과 어긋난다.
// 해시는 비동기 스트리밍(서버 요청을 막지 않는다)으로, 수동 실행, 기동 실행, 주간 실행 모두에서 돈다.
import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { contentPath } from '../docs/store.js';
import { attachmentPath } from '../richdocs/service.js';
import { createAdminRouter } from '../routes/admin.js';
import {
  getLastIntegrityResult,
  runAndPersistFull,
  runIntegrityCheckFull,
  startIntegrityScheduler,
  type IntegrityResult,
} from './integrity.js';

let tmp: string;
let filesDir: string;
let db: Database.Database;
let server: Server | null = null;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const HASH_CHECK = 'SHA-256';

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-integrity-hash-'));
  filesDir = path.join(tmp, 'files');
  db = openDatabase(':memory:');
  db.prepare(`INSERT INTO document (code, title) VALUES ('D1','지침')`).run();
});
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function addVersionFile(content: string, label = 'v1'): string {
  const h = sha(content);
  db.prepare(
    `INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at)
     VALUES (1,?,?,'지침.pdf',?,'active',?,?)`,
  ).run(label, h, Buffer.byteLength(content), label === 'v1' ? 1 : 0, new Date().toISOString());
  const p = contentPath(filesDir, h);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return h;
}

function addEditorImage(content: string): string {
  const h = sha(content);
  db.prepare(`INSERT INTO attachment (sha256, mime, orig_name, size) VALUES (?,?,?,?)`).run(h, 'image/png', '그림.png', content.length);
  const p = attachmentPath(filesDir, h);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return h;
}

function hashCheck(r: IntegrityResult) {
  const c = r.checks.find((x) => x.name.includes(HASH_CHECK));
  if (!c) throw new Error('파일 내용(SHA-256) 대조 항목이 없음');
  return c;
}

describe('파일 내용(SHA-256) 대조', () => {
  it('내용이 이름과 맞으면 통과', async () => {
    addVersionFile('%PDF-1.4 가상 지침서 본문');
    addEditorImage('PNG 가상 그림');
    const r = await runIntegrityCheckFull(db, filesDir);
    expect(hashCheck(r).ok).toBe(true);
    expect(r.ok).toBe(true);
  });

  it('판본 원본의 바이트가 바뀌면 이상으로 잡고 어느 파일인지 알린다', async () => {
    const h = addVersionFile('%PDF-1.4 가상 지침서 본문');
    fs.writeFileSync(contentPath(filesDir, h), '%PDF-1.4 가상 지침서 본뭇'); // 한 글자 손상
    const r = await runIntegrityCheckFull(db, filesDir);
    const c = hashCheck(r);
    expect(r.ok).toBe(false);
    expect(c.ok).toBe(false);
    expect(c.offenderCount).toBe(1);
    expect(c.offenders[0]).toMatchObject({ sha256: h, fileName: '지침.pdf' });
  });

  it('첨부 저장소(편집기 그림, 문항 첨부, 편집용 원본)의 손상도 잡는다', async () => {
    const h = addEditorImage('PNG 가상 그림');
    fs.writeFileSync(attachmentPath(filesDir, h), 'PNG 가상 그린');
    const c = hashCheck(await runIntegrityCheckFull(db, filesDir));
    expect(c.ok).toBe(false);
    expect(c.offenders[0]).toMatchObject({ sha256: h });
  });

  it('없는 파일은 존재 점검이 맡고 내용 대조에서 다시 세지 않는다', async () => {
    const h = addVersionFile('%PDF-1.4 가상 지침서 본문');
    fs.rmSync(contentPath(filesDir, h));
    const r = await runIntegrityCheckFull(db, filesDir);
    expect(r.ok).toBe(false);
    expect(hashCheck(r).ok).toBe(true);
    expect(r.checks.find((x) => x.name.includes('버전의 원본 파일'))!.ok).toBe(false);
  });

  it('지금 점검 실행(POST /integrity/run)과 마지막 결과(GET /integrity)가 내용 대조를 포함하고 보존한다', async () => {
    const h = addVersionFile('%PDF-1.4 가상 지침서 본문');
    fs.writeFileSync(contentPath(filesDir, h), '%PDF-1.4 가상 지침서 본뭇');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRouter(db, { dataDir: tmp, filesDir, backupsDir: path.join(tmp, 'backups') }));
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', r);
    });
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/admin`;
    const run = (await (await fetch(`${base}/integrity/run`, { method: 'POST' })).json()) as IntegrityResult;
    expect(run.ok).toBe(false);
    expect(hashCheck(run).ok).toBe(false);
    const last = (await (await fetch(`${base}/integrity`)).json()) as IntegrityResult;
    expect(hashCheck(last).ok).toBe(false);
    const status = (await (await fetch(`${base}/status`)).json()) as { integrity: { ok: boolean } };
    expect(status.integrity.ok).toBe(false);
  });

  it('보존한 결과가 없을 때 GET /integrity 도 내용 대조까지 해서 답한다', async () => {
    const h = addVersionFile('%PDF-1.4 가상 지침서 본문');
    fs.writeFileSync(contentPath(filesDir, h), '%PDF-1.4 가상 지침서 본뭇');
    const app = express();
    app.use('/api/admin', createAdminRouter(db, { dataDir: tmp, filesDir, backupsDir: path.join(tmp, 'backups') }));
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', r);
    });
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/admin`;
    const first = (await (await fetch(`${base}/integrity`)).json()) as IntegrityResult;
    expect(hashCheck(first).ok).toBe(false);
  });

  it('기동 점검(스케줄러 첫 실행)도 내용 대조를 하고 결과를 보존한다', async () => {
    const h = addVersionFile('%PDF-1.4 가상 지침서 본문');
    fs.writeFileSync(contentPath(filesDir, h), '%PDF-1.4 가상 지침서 본뭇');
    const s = startIntegrityScheduler(db, filesDir);
    try {
      let saved: IntegrityResult | null = null;
      for (let i = 0; i < 100 && !saved; i++) {
        await new Promise((r) => setTimeout(r, 20));
        saved = getLastIntegrityResult(db);
      }
      expect(saved).not.toBeNull();
      expect(hashCheck(saved!).ok).toBe(false);
    } finally {
      s.stop();
    }
  });

  it('동시에 여러 번 실행해도 차례로 돌고 각자 결과를 돌려준다', async () => {
    addVersionFile('%PDF-1.4 가상 지침서 본문');
    const [a, b] = await Promise.all([runAndPersistFull(db, filesDir), runAndPersistFull(db, filesDir)]);
    expect(hashCheck(a).ok).toBe(true);
    expect(hashCheck(b).ok).toBe(true);
    expect(getLastIntegrityResult(db)!.checks.length).toBe(a.checks.length);
  });
});
