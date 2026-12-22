// V7-OPS-01: 운영 점검의 [원본 다시 올리기](POST /api/admin/files/restore). 없어졌거나 손상된 저장 파일의 원본을 한곳에서
// 되살린다. 내용(SHA-256)이 저장된 파일과 같은 것만 받아 그 내용이 있어야 할 자리 모두에 둔다: 이전 버전의 편집용 원본처럼
// 다시 올릴 화면이 따로 없는 파일도 되살릴 수 있어야 '원본을 다시 올리라'는 안내를 따를 수 있다.
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { contentPath } from '../docs/store.js';
import { attachmentPath } from '../richdocs/service.js';
import { createAdminRouter } from './admin.js';
import { createQuestionFilesRouter } from './question-files.js';

const NOW = new Date().toISOString();
const bytes = (s: string): Buffer => Buffer.from(s, 'utf8');
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

let db: Database.Database;
let root: string;
let filesDir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-file-restore-'));
});
beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','관리자','admin',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(NOW);
  db.prepare(`INSERT INTO category (cycle_id, code, name) VALUES (1,'50','개인정보')`).run();
  db.prepare(
    `INSERT INTO question (category_id, question_no, body, allow_na, updated_at) VALUES (1,'50.010.010','본문',0,?)`,
  ).run(NOW);
  db.prepare(`INSERT INTO document (id, code, title) VALUES (7,'D7','가상 지침')`).run();
  filesDir = fs.mkdtempSync(path.join(root, 'files-'));
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { user: { id: number; role: string } }).user = { id: 1, role: 'admin' };
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api/admin', createAdminRouter(db, { dataDir: root, filesDir, backupsDir: path.join(root, 'backups') }));
  app.use('/api', createQuestionFilesRouter(db, { filesDir }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function put(target: string, content: string): string {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function version(id: number, label: string, text: string, current: number, sourceText: string | null = null): void {
  db.prepare(
    `INSERT INTO document_version (id, document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at, year,
       source_sha256, source_name, source_size)
     VALUES (?,7,?,?,?,?,?,?,?,2026,?,?,?)`,
  ).run(
    id, label, sha(text), `${label}.pdf`, bytes(text).length, current ? 'active' : 'superseded', current, NOW,
    sourceText == null ? null : sha(sourceText), sourceText == null ? null : `${label}.hwp`, sourceText == null ? null : bytes(sourceText).length,
  );
}

async function restore(name: string, content: string | null): Promise<{ status: number; body: any }> {
  const fd = new FormData();
  if (content != null) fd.append('file', new Blob([Uint8Array.from(bytes(content)).buffer]), name);
  else fd.append('x', '1');
  const res = await fetch(`${base}/api/admin/files/restore`, { method: 'POST', body: fd });
  return { status: res.status, body: await res.json() };
}

function logs(): { entity: string; entity_id: number; before: any }[] {
  return (
    db.prepare(`SELECT entity, entity_id, before_json FROM change_log WHERE action = 'restore_file' ORDER BY id`).all() as {
      entity: string;
      entity_id: number;
      before_json: string;
    }[]
  ).map((r) => ({ entity: r.entity, entity_id: r.entity_id, before: JSON.parse(r.before_json) }));
}

function leftoverTemps(): string[] {
  const dir = path.join(filesDir, 'tmp');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

describe('POST /api/admin/files/restore', () => {
  it('같은 내용이 있어야 할 자리(근거자료, 첨부)를 모두 되살리고 손상본은 옆에 옮겨 둔다. 다시 올리면 손대지 않는다', async () => {
    const text = '함께 쓰는 가상 문서';
    version(11, 'v1', text, 1);
    db.prepare(
      `INSERT INTO question_attachment (id, question_id, sha256, orig_name, mime, size, uploaded_at) VALUES (3,1,?,'붙임.pdf','application/pdf',?,?)`,
    ).run(sha(text), bytes(text).length, NOW);
    const doc = put(contentPath(filesDir, sha(text)), '손상');
    const att = attachmentPath(filesDir, sha(text)); // 첨부 저장본은 없어짐

    const r = await restore('내 PC의 문서.pdf', text);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, fileName: '내 PC의 문서.pdf', restored: 2, intact: 0 });
    expect(fs.readFileSync(doc, 'utf8')).toBe(text);
    expect(fs.readFileSync(att, 'utf8')).toBe(text);
    const moved = fs.readdirSync(path.dirname(doc)).filter((n) => n.includes('.corrupt-'));
    expect(moved).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(doc), moved[0]!), 'utf8')).toBe('손상');
    expect(logs()).toEqual([
      { entity: 'document_version', entity_id: 11, before: expect.objectContaining({ file: 'corrupt' }) },
      { entity: 'question_attachment', entity_id: 3, before: { file: 'missing' } },
    ]);

    const again = await restore('내 PC의 문서.pdf', text);
    expect(again.body).toMatchObject({ ok: true, restored: 0, intact: 2 });
    expect(logs()).toHaveLength(2);
    await expect.poll(leftoverTemps).toEqual([]);
  });

  it('이전 버전의 편집용 원본, 바꾸기 전 원본, 편집기 그림처럼 다시 올릴 화면이 없는 파일도 되살린다', async () => {
    version(11, 'v1', '첫 버전', 0, '이전 버전의 원본');
    db.prepare(`INSERT INTO attachment (id, sha256, mime, orig_name, size) VALUES (4,?,'application/x-hwp','옛 원본.hwp',?)`).run(
      sha('바꾸기 전 원본'),
      bytes('바꾸기 전 원본').length,
    );
    expect((await restore('v1.hwp', '이전 버전의 원본')).body).toMatchObject({ restored: 1 });
    expect((await restore('옛 원본.hwp', '바꾸기 전 원본')).body).toMatchObject({ restored: 1 });
    expect(fs.readFileSync(attachmentPath(filesDir, sha('이전 버전의 원본')), 'utf8')).toBe('이전 버전의 원본');
    expect(logs().map((l) => [l.entity, l.entity_id])).toEqual([
      ['document_version', 11],
      ['attachment', 4],
    ]);
  });

  it('내용이 같은 저장 파일이 없으면(고친 파일, 이름만 같은 파일, 더 큰 파일) 받지 않고 이유를 알린다', async () => {
    version(11, 'v1', '첫 버전', 1);
    const target = contentPath(filesDir, sha('첫 버전'));
    for (const content of ['첫 버전 고침', '첫 버', `첫 버전${'길다'.repeat(200)}`]) {
      const r = await restore('v1.pdf', content);
      expect(r.status).toBe(404);
      expect(r.body.error).toBe('not_stored');
      expect(r.body.details).toContain("'v1.pdf'");
      expect(r.body.details).toContain('내용이 같은');
    }
    expect(fs.existsSync(target)).toBe(false);
    expect(logs()).toEqual([]);
    await expect.poll(leftoverTemps).toEqual([]);
  });

  it('손상본으로 미리보기를 열었던 첨부도 되살린 뒤에는 원래 내용으로 보인다(손상본이 있을 때, 그 뒤 없어졌을 때)', async () => {
    for (const state of ['corrupt', 'missing']) {
      const text = `RIGHT 가상 기록 ${state}`;
      const id = db
        .prepare(
          `INSERT INTO question_attachment (question_id, sha256, orig_name, mime, size, uploaded_at) VALUES (1,?,'기록.txt','text/plain',?,?)`,
        )
        .run(sha(text), bytes(text).length, NOW).lastInsertRowid;
      const preview = async (): Promise<string> =>
        await (await fetch(`${base}/api/questions/attachments/${id}/preview`)).text();
      const file = put(attachmentPath(filesDir, sha(text)), `WRONG 가상 기록 ${state}`);
      expect(await preview(), state).toContain('WRONG');
      if (state === 'missing') fs.rmSync(file);
      expect((await restore('기록.txt', text)).body, state).toMatchObject({ restored: 1 });
      expect(await preview(), state).toContain('RIGHT');
    }
  });

  it('파일이 없으면 400', async () => {
    version(11, 'v1', '첫 버전', 1);
    expect((await restore('x', null)).status).toBe(400);
  });

  // 임시 폴더(files/tmp)를 만들지 못한 오류를 multer 의 destination 이 던지면 서버가 통째로 꺼졌다
  it.each([
    ['ENOSPC', 507, 'storage_full'],
    ['EACCES', 500, 'storage_denied'],
  ])('업로드 임시 폴더를 만들 수 없으면(%s) %i 응답을 보내고 서버는 계속 답한다', async (code, status, error) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const realMkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
      if (String(p) === path.join(filesDir, 'tmp')) throw Object.assign(new Error(`${code}: mkdir '${p}'`), { code });
      return realMkdir(p, o);
    }) as typeof fs.mkdirSync);
    version(11, 'v1', '첫 버전', 1);
    const r = await restore('v1.pdf', '첫 버전');
    expect(r.status).toBe(status);
    expect(r.body.error).toBe(error);
    expect((await fetch(`${base}/api/admin/status`)).status).toBe(200);
  });
});
