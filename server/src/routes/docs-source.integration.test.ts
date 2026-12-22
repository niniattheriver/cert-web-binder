// 지침서 PDF 버전의 편집용 원본(hwp, docx 등) 첨부와 교체 규칙 (ANC-05, ROLE-01, PRE-22, IMPDOC-07, OB-6)
// - 이전 버전의 원본은 바꾸지 않는다(409). 중복 PDF 로 '새 버전 업로드'를 해도 이전 버전 원본이 바뀌지 않는다
// - 이미 있는 원본의 교체는 명시적인 교체 요청(replace=1)이고 관리자만 한다(설계서 §5 '판본 교체')
// - 교체 직전에 판본 행을 다시 읽어 그사이 바뀌었으면 409, 변경 이력의 before 는 실제 직전 원본이다
// - 교체된 이전 원본도 백업 매니페스트(attachment 등록)에 남는다
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { buildTestPdf } from '../docs/test-pdf-util.js';
import { buildFileManifest } from '../jobs/backup.js';
import { createDocsRouter } from './docs.js';

// 해시 계산 중에 다른 요청이 원본을 바꾸는 경합을 재현하려고, 해시 직전에 끼어들 자리를 둔다
const hooks = vi.hoisted(() => ({ beforeHash: null as null | (() => void) }));
vi.mock('../files/upload-util.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../files/upload-util.js')>();
  return {
    ...mod,
    sha256OfFile: async (p: string) => {
      const h = hooks.beforeHash;
      hooks.beforeHash = null;
      h?.();
      return mod.sha256OfFile(p);
    },
  };
});

const EDITOR = 1;
const VIEWER = 2;
const ADMIN = 3;

let db: Database.Database;
let filesDir: string;
let server: Server;
let base: string;
let docId = 0;
let v1 = 0;
let v2 = 0;

const PDF_V1 = buildTestPdf([['Version one of the fictional guideline.']]);
const PDF_V2 = buildTestPdf([['Version two of the fictional guideline, revised.']]);

function pdfForm(fields: Record<string, string>, pdf: Uint8Array): FormData {
  const fd = new FormData();
  fd.append('file', new Blob([pdf.slice().buffer], { type: 'application/pdf' }), 'guide.pdf');
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function postDoc(fd: FormData, user: number): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api/docs`, { method: 'POST', headers: { 'x-test-user': String(user) }, body: fd });
  return { status: res.status, body: await res.json() };
}

async function postSource(
  vid: number,
  name: string,
  text: string,
  user: number,
  fields: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const fd = new FormData();
  fd.append('file', new Blob([new TextEncoder().encode(text)]), name);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch(`${base}/api/docs/versions/${vid}/source-file`, {
    method: 'POST',
    headers: { 'x-test-user': String(user) },
    body: fd,
  });
  return { status: res.status, body: await res.json() };
}

function sourceOf(vid: number): { source_sha256: string | null; source_name: string | null } {
  return db.prepare('SELECT source_sha256, source_name FROM document_version WHERE id = ?').get(vid) as {
    source_sha256: string | null;
    source_name: string | null;
  };
}

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active)
     VALUES ('editor1','x','편집자','editor',1), ('viewer1','x','열람자','viewer',1), ('admin1','x','관리자','admin',1)`,
  ).run();
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-docs-src-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const uid = Number(req.headers['x-test-user']);
    (req as unknown as { session: { userId?: number } }).session = Number.isInteger(uid) && uid > 0 ? { userId: uid } : {};
    next();
  });
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const r1 = await postDoc(pdfForm({ title: '가상 지침', versionLabel: 'v1', year: '2026' }, PDF_V1), EDITOR);
  expect(r1.status).toBe(201);
  docId = r1.body.documentId;
  v1 = r1.body.versionId;
  expect((await postSource(v1, 'one.xlsx', '원본 하나', EDITOR)).status).toBe(201);
  const r2 = await postDoc(pdfForm({ documentId: String(docId), versionLabel: 'v2', year: '2026' }, PDF_V2), EDITOR);
  expect(r2.status).toBe(201);
  v2 = r2.body.versionId;
}, 60000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

describe('ANC-05: 이전 버전의 편집용 원본', () => {
  it('중복 PDF 로 새 버전 업로드를 해도 이전 버전의 원본은 바뀌지 않는다(409)', async () => {
    // '새 버전 업로드'에서 v1 과 같은 PDF 를 고르면 서버는 기존 v1 을 돌려준다
    const dup = await postDoc(pdfForm({ documentId: String(docId), versionLabel: 'v3', year: '2026' }, PDF_V1), EDITOR);
    expect(dup.status).toBe(200);
    expect(dup.body).toMatchObject({ duplicate: true, versionId: v1 });
    // 화면이 이어서 보내던 원본 첨부
    for (const user of [EDITOR, ADMIN]) {
      const r = await postSource(v1, 'other.xlsx', '다른 원본', user, { replace: '1' });
      expect(r.status).toBe(409);
      expect(r.body.error).toBe('version_not_current');
    }
    expect(sourceOf(v1).source_name).toBe('one.xlsx');
    expect(sourceOf(v2).source_name).toBeNull();
  });
});

describe('ROLE-01, PRE-22, IMPDOC-07, OB-6: 현재 버전의 원본 교체', () => {
  let shaA = '';

  it('원본이 없는 현재 버전에는 편집자가 첨부한다', async () => {
    const r = await postSource(v2, 'a.hwp', '원본 A', EDITOR);
    expect(r.status).toBe(201);
    shaA = sourceOf(v2).source_sha256!;
    expect(sourceOf(v2).source_name).toBe('a.hwp');
  });

  it('이미 있는 원본은 교체 요청(replace=1) 없이 바꾸지 않고(409), 편집자의 교체는 403 이다', async () => {
    const implicit = await postSource(v2, 'b.hwp', '원본 B', ADMIN);
    expect(implicit.status).toBe(409);
    expect(implicit.body.error).toBe('source_exists');
    const editor = await postSource(v2, 'b.hwp', '원본 B', EDITOR, { replace: '1' });
    expect(editor.status).toBe(403);
    expect((await postSource(v2, 'b.hwp', '원본 B', VIEWER, { replace: '1' })).status).toBe(403);
    expect(sourceOf(v2).source_name).toBe('a.hwp');
  });

  it('화면이 본 원본(expectedSourceSha256)과 지금 원본이 다르면 409', async () => {
    const r = await postSource(v2, 'b.hwp', '원본 B', ADMIN, { replace: '1', expectedSourceSha256: 'f'.repeat(64) });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('source_changed');
    expect(sourceOf(v2).source_name).toBe('a.hwp');
  });

  it('관리자 교체: 변경 이력 before 는 직전 원본이고, 이전 원본은 백업 매니페스트에 남는다', async () => {
    const r = await postSource(v2, 'b.hwp', '원본 B', ADMIN, { replace: '1', expectedSourceSha256: shaA });
    expect(r.status).toBe(201);
    expect(sourceOf(v2).source_name).toBe('b.hwp');
    const log = db
      .prepare(
        `SELECT before_json FROM change_log WHERE entity='document_version' AND entity_id=? AND action='source_replace' ORDER BY id DESC LIMIT 1`,
      )
      .get(v2) as { before_json: string };
    expect(JSON.parse(log.before_json)).toMatchObject({ sourceSha256: shaA, sourceName: 'a.hwp' });
    const manifest = buildFileManifest(db, filesDir);
    const old = manifest.files.find((f) => f.sha256 === shaA);
    expect(old?.exists).toBe(true);
    expect(old?.fileName).toBe('a.hwp');
  });

  it('해시를 계산하는 사이 다른 요청이 원본을 바꿨으면 덮어쓰지 않고 409(이력이 끊기지 않는다)', async () => {
    const before = sourceOf(v2);
    hooks.beforeHash = () => {
      db.prepare(`UPDATE document_version SET source_sha256 = ?, source_name = ? WHERE id = ?`).run('e'.repeat(64), 'other-admin.hwp', v2);
    };
    try {
      const r = await postSource(v2, 'c.hwp', '원본 C', ADMIN, { replace: '1' });
      expect(r.status).toBe(409);
      expect(r.body.error).toBe('source_changed');
      expect(sourceOf(v2).source_name).toBe('other-admin.hwp');
    } finally {
      db.prepare(`UPDATE document_version SET source_sha256 = ?, source_name = ? WHERE id = ?`).run(
        before.source_sha256,
        before.source_name,
        v2,
      );
    }
  });

  it('버전 상세에 원본 해시가 실린다(교체 화면이 expectedSourceSha256 으로 보낸다)', async () => {
    const res = await fetch(`${base}/api/docs/${docId}`, { headers: { 'x-test-user': String(VIEWER) } });
    const body = (await res.json()) as { versions: { id: number; sourceSha256?: string | null }[] };
    expect(body.versions.find((v) => v.id === v2)?.sourceSha256).toBe(sourceOf(v2).source_sha256);
  });
});
