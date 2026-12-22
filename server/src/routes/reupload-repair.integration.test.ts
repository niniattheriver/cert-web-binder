// V7-OPS-01: 저장된 파일이 없어지거나 손상됐을 때 같은 파일을 평소대로 다시 올리면 저장본이 되살아나야 한다.
// 예전에는 같은 이름(내용주소)의 파일이 있기만 하면 받은 바이트를 버려서, 전체 백업이 안내한 대로 다시 올려도 손상본이
// 그대로 남고 문항에는 같은 첨부가 두 줄이 됐으며 다음 전체 백업도 계속 불완전했다.
// 문항 첨부, 편집기 그림, 편집용 원본, 근거자료(다른 자료로 올린 같은 파일)를 실제 라우트로 확인한다.
import Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { contentPath } from '../docs/store.js';
import { buildTestPdf } from '../docs/test-pdf-util.js';
import { createFullBackupBundle } from '../jobs/backup.js';
import { checkFileHashes } from '../jobs/integrity.js';
import { attachmentPath } from '../richdocs/service.js';
import { createDocsRouter } from './docs.js';
import { createQuestionFilesRouter } from './question-files.js';
import { createRichDocsRouter } from './richdocs.js';

let db: Database.Database;
let root: string;
let filesDir: string;
let server: Server;
let base: string;
const Q1 = 1;
const Q2 = 2;

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('a','x','관리자','admin',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','개인정보보호',1)`).run();
  for (const [i, no] of ['50.010.010', '50.010.020'].entries()) {
    db.prepare(
      `INSERT INTO question (category_id, question_no, sort_key, body, max_score, allow_na, updated_at)
       VALUES (1,?,?,'가상 문항 본문',3,0,?)`,
    ).run(no, i + 1, now);
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-reupload-'));
  filesDir = path.join(root, 'files');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api/docs', createDocsRouter(db, { filesDir }));
  app.use('/api', createQuestionFilesRouter(db, { filesDir }));
  app.use('/api', createRichDocsRouter(db, { filesDir }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (b: Uint8Array): string => crypto.createHash('sha256').update(b).digest('hex');

async function post(
  url: string,
  name: string,
  bytes: Uint8Array,
  fields: Record<string, string> = {},
  mime = 'application/octet-stream',
): Promise<{ status: number; body: any }> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([bytes.slice().buffer], { type: mime }), name);
  const res = await fetch(`${base}${url}`, { method: 'POST', body: fd });
  return { status: res.status, body: await res.json() };
}

/** 저장본의 첫 바이트를 바꾼다: 크기는 같고 내용만 다르다(디스크 오류, 잘못된 덮어쓰기 흉내) */
function corrupt(file: string): Buffer {
  const b = fs.readFileSync(file);
  b[0] = b[0]! ^ 0xff;
  fs.writeFileSync(file, b);
  return b;
}

function quarantined(file: string): string[] {
  return fs
    .readdirSync(path.dirname(file))
    .filter((n) => n.startsWith(`${path.basename(file)}.corrupt-`))
    .map((n) => path.join(path.dirname(file), n));
}

function restoreLogs(entity: string, entityId?: number): { before: any; after: any }[] {
  return (
    db
      .prepare(
        `SELECT before_json AS b, after_json AS a FROM change_log
         WHERE entity = ? AND action = 'restore_file' AND (? IS NULL OR entity_id = ?) ORDER BY id`,
      )
      .all(entity, entityId ?? null, entityId ?? null) as { b: string; a: string }[]
  ).map((r) => ({ before: JSON.parse(r.b), after: JSON.parse(r.a) }));
}

async function attachmentsOf(qid: number): Promise<{ id: number; origName: string }[]> {
  const r = (await (await fetch(`${base}/api/questions/${qid}/files`)).json()) as {
    attachments: { id: number; origName: string }[];
  };
  return r.attachments;
}

describe('문항 첨부', () => {
  it('손상된 첨부를 같은 문항에 다시 올리면 저장본이 되살아나고 첨부는 한 줄 그대로다', async () => {
    const bytes = utf8('가상 정도관리 기록 A');
    const first = await post(`/api/questions/${Q1}/attachments`, 'qc-record.txt', bytes);
    expect(first.status).toBe(201);
    const stored = attachmentPath(filesDir, sha(bytes));
    const bad = corrupt(stored);

    const again = await post(`/api/questions/${Q1}/attachments`, 'qc-record.txt', bytes);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, origName: 'qc-record.txt', existing: true, repaired: true });
    expect(fs.readFileSync(stored).equals(Buffer.from(bytes))).toBe(true);
    expect((await attachmentsOf(Q1)).map((a) => a.id)).toEqual([first.body.id]);
    // 손상본은 지우지 않고 옆에 옮겨 둔다
    const moved = quarantined(stored);
    expect(moved).toHaveLength(1);
    expect(fs.readFileSync(moved[0]!).equals(bad)).toBe(true);
    const logs = restoreLogs('question_attachment', first.body.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.before.file).toBe('corrupt');
    expect(logs[0]!.before.quarantined).toBe(path.relative(filesDir, moved[0]!));
    expect(logs[0]!.after).toMatchObject({ file: 'restored', sha256: sha(bytes) });
    // 내려받은 내용이 원래 바이트와 같다
    const dl = await fetch(`${base}/api/questions/attachments/${first.body.id}/file?dl=1`);
    expect(Buffer.from(await dl.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
  });

  it('손상본으로 만든 미리보기가 캐시에 남아 있어도 되살린 뒤에는 원래 내용으로 보인다', async () => {
    const bytes = utf8('Preview source line for the repaired attachment');
    const first = await post(`/api/questions/${Q1}/attachments`, 'preview.txt', bytes);
    const preview = async (): Promise<string> =>
      await (await fetch(`${base}/api/questions/attachments/${first.body.id}/preview`)).text();
    const stored = attachmentPath(filesDir, sha(bytes));
    fs.writeFileSync(stored, 'xreview source line for the repaired attachment');
    expect(await preview()).toContain('xreview source line');
    await post(`/api/questions/${Q1}/attachments`, 'preview.txt', bytes);
    const after = await preview();
    expect(after).toContain('Preview source line');
    expect(after).not.toContain('xreview');
  }, 30_000);

  it('크기까지 달라진(잘린) 첨부, 없어진 첨부도 다시 올리면 되살아나고 한 줄 그대로다. 이름이 달라도 같은 내용이면 같다', async () => {
    const bytes = utf8('가상 정도관리 기록 B, 조금 더 긴 내용');
    const first = await post(`/api/questions/${Q1}/attachments`, 'qc-b.txt', bytes);
    const stored = attachmentPath(filesDir, sha(bytes));
    fs.truncateSync(stored, 5);
    const cut = await post(`/api/questions/${Q1}/attachments`, 'qc-b.txt', bytes);
    expect(cut.body).toMatchObject({ id: first.body.id, existing: true, repaired: true });
    expect(fs.readFileSync(stored).equals(Buffer.from(bytes))).toBe(true);

    fs.rmSync(stored);
    const gone = await post(`/api/questions/${Q1}/attachments`, 'qc-b (1).txt', bytes);
    expect(gone.body).toMatchObject({ id: first.body.id, origName: 'qc-b.txt', existing: true, repaired: true });
    expect(fs.readFileSync(stored).equals(Buffer.from(bytes))).toBe(true);
    expect((await attachmentsOf(Q1)).filter((a) => a.id === first.body.id)).toHaveLength(1);
    expect((await attachmentsOf(Q1)).filter((a) => a.origName.startsWith('qc-b'))).toHaveLength(1);
    expect(restoreLogs('question_attachment', first.body.id).map((l) => l.before.file)).toEqual(['corrupt', 'missing']);
  });

  it('멀쩡한 첨부를 같은 이름으로 다시 올리면 있던 줄을 돌려주고 저장본은 건드리지 않는다', async () => {
    const bytes = utf8('가상 정도관리 기록 C');
    const first = await post(`/api/questions/${Q1}/attachments`, 'qc-c.txt', bytes);
    const stored = attachmentPath(filesDir, sha(bytes));
    const mtime = fs.statSync(stored).mtimeMs;
    const again = await post(`/api/questions/${Q1}/attachments`, 'qc-c.txt', bytes);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, existing: true, repaired: false });
    expect(fs.statSync(stored).mtimeMs).toBe(mtime);
    expect(restoreLogs('question_attachment', first.body.id)).toHaveLength(0);
    // 같은 내용을 다른 이름으로 붙이는 것은 그대로 된다(사용자가 이름을 나눠 붙인 것)
    const other = await post(`/api/questions/${Q1}/attachments`, 'qc-c 사본.txt', bytes);
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);
  });

  it('손상된 파일과 같은 내용을 다른 문항에 새로 붙이면 새 줄이 생기고 두 문항의 저장본이 함께 되살아난다', async () => {
    const bytes = utf8('가상 정도관리 기록 D');
    const first = await post(`/api/questions/${Q1}/attachments`, 'qc-d.txt', bytes);
    const stored = attachmentPath(filesDir, sha(bytes));
    corrupt(stored);
    const other = await post(`/api/questions/${Q2}/attachments`, 'qc-d.txt', bytes);
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);
    expect(other.body.repaired).toBe(true);
    expect(fs.readFileSync(stored).equals(Buffer.from(bytes))).toBe(true);
    expect(await attachmentsOf(Q2)).toHaveLength(1);
    expect(restoreLogs('question_attachment', other.body.id)).toHaveLength(1);
  });

  it('지운 첨부는 있던 줄로 보지 않는다: 다시 올리면 새 줄이 생긴다', async () => {
    const bytes = utf8('가상 정도관리 기록 E');
    const first = await post(`/api/questions/${Q2}/attachments`, 'qc-e.txt', bytes);
    expect((await fetch(`${base}/api/questions/attachments/${first.body.id}`, { method: 'DELETE' })).status).toBe(200);
    const again = await post(`/api/questions/${Q2}/attachments`, 'qc-e.txt', bytes);
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(first.body.id);
  });
});

describe('편집기 그림', () => {
  const png = Uint8Array.from(
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  );

  it('손상된 그림, 없어진 그림을 다시 넣으면 저장본이 되살아난다', async () => {
    const up = await post('/api/attachments', '구성도.png', png, {}, 'image/png');
    expect(up.status).toBe(201);
    const stored = attachmentPath(filesDir, sha(png));
    corrupt(stored);
    const again = await post('/api/attachments', '구성도.png', png, {}, 'image/png');
    expect(again.status).toBe(201);
    expect(again.body.url).toBe(up.body.url);
    expect(fs.readFileSync(stored).equals(Buffer.from(png))).toBe(true);
    expect(quarantined(stored)).toHaveLength(1);

    fs.rmSync(stored);
    expect((await post('/api/attachments', '구성도.png', png, {}, 'image/png')).status).toBe(201);
    expect(fs.readFileSync(stored).equals(Buffer.from(png))).toBe(true);
    const id = (db.prepare('SELECT id FROM attachment WHERE sha256 = ?').get(sha(png)) as { id: number }).id;
    expect(restoreLogs('attachment', id).map((l) => l.before.file)).toEqual(['corrupt', 'missing']);
    // 멀쩡하면 손대지 않는다
    await post('/api/attachments', '구성도.png', png, {}, 'image/png');
    expect(restoreLogs('attachment', id)).toHaveLength(2);
  });
});

describe('근거자료와 편집용 원본', () => {
  const pdf = buildTestPdf([['Fictional guideline for the reupload repair test']]);
  const source = utf8('가상 편집용 원본 HWP');
  let versionId = 0;

  it('손상된 편집용 원본을 [원본 교체]로 같은 파일을 다시 올리면 저장본이 되살아난다', async () => {
    const doc = await post('/api/docs', 'g.pdf', pdf, { title: '가상 지침', versionLabel: 'v1', year: '2026' }, 'application/pdf');
    expect(doc.status).toBe(201);
    versionId = doc.body.versionId;
    expect((await post(`/api/docs/versions/${versionId}/source-file`, 'g.hwp', source)).status).toBe(201);
    const stored = attachmentPath(filesDir, sha(source));
    corrupt(stored);
    const again = await post(`/api/docs/versions/${versionId}/source-file`, 'g.hwp', source, {
      replace: '1',
      expectedSourceSha256: sha(source),
    });
    expect(again.status).toBe(201);
    expect(fs.readFileSync(stored).equals(Buffer.from(source))).toBe(true);
    expect(quarantined(stored)).toHaveLength(1);
    const logs = restoreLogs('document_version', versionId);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.before.file).toBe('corrupt');
    expect(logs[0]!.after).toMatchObject({ file: 'restored', sha256: sha(source) });
    const dl = await fetch(`${base}/api/docs/versions/${versionId}/source-file`);
    expect(Buffer.from(await dl.arrayBuffer()).equals(Buffer.from(source))).toBe(true);
  });

  it('첨부와 내용이 같은 편집용 원본을 [원본 교체]로 되살려도 첨부 미리보기가 원래 내용으로 보인다', async () => {
    // 같은 내용은 파일 하나를 함께 쓰므로, 어느 화면에서 되살리든 손상본으로 만들어 둔 첨부 미리보기를 버려야 한다
    const bytes = utf8('Shared source line used by an attachment');
    const att = await post(`/api/questions/${Q2}/attachments`, 'shared.txt', bytes);
    expect(att.status).toBe(201);
    const doc = await post('/api/docs', 's.pdf', buildTestPdf([['Fictional guideline with a shared source']]), { title: '가상 공용 원본 지침', versionLabel: 'v1', year: '2026' }, 'application/pdf');
    expect(doc.status).toBe(201);
    const sourceUrl = `/api/docs/versions/${doc.body.versionId}/source-file`;
    expect((await post(sourceUrl, 'shared.hwp', bytes)).status).toBe(201);
    const preview = async (): Promise<string> =>
      await (await fetch(`${base}/api/questions/attachments/${att.body.id}/preview`)).text();
    fs.writeFileSync(attachmentPath(filesDir, sha(bytes)), 'xhared source line used by an attachment');
    expect(await preview()).toContain('xhared source line');
    expect((await post(sourceUrl, 'shared.hwp', bytes, { replace: '1', expectedSourceSha256: sha(bytes) })).status).toBe(201);
    const after = await preview();
    expect(after).toContain('Shared source line');
    expect(after).not.toContain('xhared');
  }, 30_000);

  it('손상된 근거자료와 같은 파일을 다른 자료로 새로 올려도 함께 쓰는 저장본이 되살아난다', async () => {
    const stored = contentPath(filesDir, sha(pdf), 'pdf');
    corrupt(stored);
    const other = await post(
      '/api/docs',
      'g2.pdf',
      pdf,
      { title: '가상 지침 다른 이름', versionLabel: 'v1', year: '2026' },
      'application/pdf',
    );
    expect(other.status).toBe(201);
    expect(fs.readFileSync(stored).equals(Buffer.from(pdf))).toBe(true);
    expect(quarantined(stored)).toHaveLength(1);
    // V5-REANCHOR-06: 되살린 기록은 새로 만든 버전이 아니라 그 저장본을 쓰고 있던 버전에 남는다(없어진 파일도 같은 규칙)
    const logs = restoreLogs('document_version', versionId).filter((l) => l.after.sha256 === sha(pdf));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.before.file).toBe('corrupt');
    expect(restoreLogs('document_version', other.body.versionId)).toHaveLength(0);
  });

  it('모두 다시 올린 뒤의 전체 백업은 완전하고 파일 내용 대조도 통과한다', async () => {
    const check = await checkFileHashes(db, filesDir);
    expect(check.offenders).toEqual([]);
    const full = await createFullBackupBundle(db, path.join(root, 'backups'), filesDir);
    expect(full).toMatchObject({ complete: true, missingCount: 0, corruptCount: 0 });
    expect(full.zipFile).not.toContain('incomplete');
  }, 30_000);
});
