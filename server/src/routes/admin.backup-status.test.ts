// 운영 점검 /api/admin 의 백업 응답과 상태 요약이 백업의 종류와 완전성, 야간 백업 실패를 구분해 알리는지(g6 OB-5, PRE-28, SR-03).
import type Database from 'better-sqlite3';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { contentPath } from '../docs/store.js';
import { runDailyBackupJob } from '../jobs/backup.js';
import { createAdminRouter } from './admin.js';

let tmp: string;
let server: Server | null = null;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-admin-backup-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

interface Ctx {
  db: Database.Database;
  base: string;
  dataDir: string;
  filesDir: string;
  backupsDir: string;
  pdfSha: string;
}

async function setup(): Promise<Ctx> {
  const dataDir = path.join(tmp, 'data');
  const filesDir = path.join(dataDir, 'files');
  const backupsDir = path.join(dataDir, 'backups');
  const db = openDatabase(':memory:');
  db.prepare(`INSERT INTO document (code, title) VALUES ('D1','지침')`).run();
  const pdf = '%PDF-1.4 가상 지침서 본문';
  const pdfSha = sha(pdf);
  db.prepare(
    `INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at)
     VALUES (1,'v1',?,'지침.pdf',?,'active',1,?)`,
  ).run(pdfSha, Buffer.byteLength(pdf), new Date().toISOString());
  const p = contentPath(filesDir, pdfSha);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, pdf);
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(db, { dataDir, filesDir, backupsDir }));
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/admin`;
  return { db, base, dataDir, filesDir, backupsDir, pdfSha };
}

interface StatusBackups {
  latest: string | null;
  latestIncomplete: boolean;
  latestDb: { file: string } | null;
  latestFull: {
    file: string;
    complete: boolean;
    missingCount: number | null;
    corruptCount: number | null;
    problem: string | null;
  } | null;
  latestCompleteFull: { file: string } | null;
  lastDailyFailure: { at: string; details: string } | null;
}

async function status(base: string): Promise<StatusBackups> {
  const r = await fetch(`${base}/status`);
  expect(r.status).toBe(200);
  return ((await r.json()) as { backups: StatusBackups }).backups;
}

/** VACUUM INTO 가 반쯤 쓰고 SQLITE_FULL 로 실패하는 DB */
function diskFullOnVacuum(real: Database.Database): Database.Database {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          const m = /^VACUUM INTO '([\s\S]*)'$/.exec(sql.trim());
          if (m) {
            fs.writeFileSync(m[1]!.replace(/''/g, "'"), Buffer.alloc(4096, 0x41));
            throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
          }
          return target.exec(sql);
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe('전체 백업의 완전성(OB-5, PRE-28)', () => {
  it('원본이 빠진 전체 백업은 ok:false, complete:false 로 답하고, 상태 요약이 불완전으로 구분해 계속 보인다', async () => {
    const c = await setup();
    fs.rmSync(contentPath(c.filesDir, c.pdfSha)); // 원본 하나가 디스크에서 사라짐
    const made = await fetch(`${c.base}/backup/full`, { method: 'POST' });
    expect(made.status).toBe(200);
    const body = (await made.json()) as { ok: boolean; complete: boolean; missingCount: number; zipFile: string };
    expect(body.ok).toBe(false);
    expect(body.complete).toBe(false);
    expect(body.missingCount).toBe(1);
    expect(body.zipFile).toMatch(/^full-backup-\d{8}-\d{6}-incomplete\.zip$/);

    let s = await status(c.base);
    expect(s.latest).toBe(body.zipFile);
    expect(s.latestIncomplete).toBe(true);
    expect(s.latestFull).toMatchObject({ file: body.zipFile, complete: false, missingCount: 1, corruptCount: 0 });
    expect(s.latestCompleteFull).toBeNull();

    // 뒤에 빠른 백업(DB만)을 만들어도 원본 포함 전체 백업이 불완전하다는 표시는 사라지지 않는다
    const quick = (await (await fetch(`${c.base}/backup`, { method: 'POST' })).json()) as { zipFile: string };
    s = await status(c.base);
    expect(s.latestDb?.file).toBe(quick.zipFile);
    expect(s.latestFull).toMatchObject({ file: body.zipFile, complete: false });
    c.db.close();
  });

  it('원본 바이트가 손상된 전체 백업도 불완전이며 손상 수를 알린다', async () => {
    const c = await setup();
    fs.writeFileSync(contentPath(c.filesDir, c.pdfSha), '%PDF-1.4 가상 지침서 본뭇');
    const body = (await (await fetch(`${c.base}/backup/full`, { method: 'POST' })).json()) as {
      ok: boolean;
      complete: boolean;
      corruptCount: number;
    };
    expect(body).toMatchObject({ ok: false, complete: false, corruptCount: 1 });
    const s = await status(c.base);
    expect(s.latestFull).toMatchObject({ complete: false, missingCount: 0, corruptCount: 1 });
    c.db.close();
  });

  it('완전한 전체 백업은 ok:true, complete:true 이고 마지막 완전한 전체 백업으로 잡힌다', async () => {
    const c = await setup();
    const body = (await (await fetch(`${c.base}/backup/full`, { method: 'POST' })).json()) as {
      ok: boolean;
      complete: boolean;
      zipFile: string;
    };
    expect(body).toMatchObject({ ok: true, complete: true });
    expect(body.zipFile).toMatch(/^full-backup-\d{8}-\d{6}\.zip$/);
    const s = await status(c.base);
    expect(s.latestIncomplete).toBe(false);
    expect(s.latestFull).toMatchObject({ file: body.zipFile, complete: true });
    expect(s.latestCompleteFull?.file).toBe(body.zipFile);
    c.db.close();
  });

  it('이 버전 전에 만든, 누락이 있던 전체 백업(보통 이름)도 변경 기록의 누락 수로 불완전으로 본다', async () => {
    const c = await setup();
    fs.mkdirSync(c.backupsDir, { recursive: true });
    fs.writeFileSync(path.join(c.backupsDir, 'full-backup-20261201-090000.zip'), 'zip');
    c.db.prepare(
      `INSERT INTO change_log (ts, actor_kind, entity, entity_id, action, after_json) VALUES (?, 'user', 'backup', 0, 'create', ?)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ kind: 'full', zipFile: 'full-backup-20261201-090000.zip', fileCount: 3, missingCount: 2 }),
    );
    const s = await status(c.base);
    expect(s.latestFull).toMatchObject({ file: 'full-backup-20261201-090000.zip', complete: false, missingCount: 2 });
    c.db.close();
  });
});

// R2-01: 파일 이름과 만들 때의 기록만 보고 '완전'이라 해서, 만든 뒤 잘린 ZIP 이나 기록 없는 파일을 마지막 완전한 백업으로 권했다
describe('전체 백업 파일 자체의 확인(R2-01)', () => {
  async function makeFull(c: Ctx): Promise<string> {
    const r = (await (await fetch(`${c.base}/backup/full`, { method: 'POST' })).json()) as { zipFile: string; complete: boolean };
    expect(r.complete).toBe(true);
    return r.zipFile;
  }

  it('만든 뒤 크기가 바뀐 ZIP(절반, 0바이트)은 완전이 아니고, 마지막 완전한 백업으로는 그 전의 멀쩡한 것을 권한다', async () => {
    const c = await setup();
    const older = await makeFull(c);
    fs.utimesSync(path.join(c.backupsDir, older), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const newer = await makeFull(c);
    const zip = path.join(c.backupsDir, newer);
    const orig = fs.readFileSync(zip);
    for (const size of [Math.floor(orig.length / 2), 0]) {
      fs.writeFileSync(zip, orig.subarray(0, size));
      const s = await status(c.base);
      expect(s.latestFull).toMatchObject({ file: newer, complete: false, problem: 'size_changed' });
      expect(s.latestIncomplete).toBe(true);
      expect(s.latestCompleteFull?.file).toBe(older);
    }
    fs.writeFileSync(zip, orig);
    expect((await status(c.base)).latestFull).toMatchObject({ file: newer, complete: true, problem: null });
    c.db.close();
  });

  it('크기는 같아도 ZIP 목록(중앙 디렉토리)을 읽을 수 없으면 완전이 아니다', async () => {
    const c = await setup();
    const file = await makeFull(c);
    const zip = path.join(c.backupsDir, file);
    const orig = fs.readFileSync(zip);
    const eocd = orig.length - 22;
    const dir = orig.readUInt32LE(eocd + 16);
    const damages: Record<string, (b: Buffer) => void> = {
      '끝이 0 으로 채워짐(다 쓰기 전에 전원이 꺼진 복사본)': (b) => b.fill(0, Math.floor(b.length / 2)),
      '목록의 첫 항목이 깨짐': (b) => b.fill(0, dir, dir + 4),
      '목록 가운데가 깨짐': (b) => b.fill(0xff, dir + 60, eocd),
      '맨 앞이 깨짐': (b) => b.fill(0, 0, 4),
    };
    for (const [name, damage] of Object.entries(damages)) {
      const b = Buffer.from(orig);
      damage(b);
      fs.writeFileSync(zip, b);
      const s = await status(c.base);
      expect(s.latestFull, name).toMatchObject({ file, complete: false, problem: 'not_zip' });
      expect(s.latestCompleteFull, name).toBeNull();
    }
    c.db.close();
  });

  it('생성 기록이 없는 파일은 확인 전으로 두고(불완전이라고는 하지 않음) 마지막 완전한 백업으로 권하지 않는다', async () => {
    const c = await setup();
    const file = await makeFull(c);
    const copy = 'full-backup-20260101-000000.zip';
    fs.renameSync(path.join(c.backupsDir, file), path.join(c.backupsDir, copy)); // 다른 PC, USB 에서 가져온 ZIP 처럼
    let s = await status(c.base);
    expect(s.latestFull).toMatchObject({ file: copy, complete: false, problem: 'no_record', missingCount: null });
    expect(s.latestIncomplete).toBe(false);
    expect(s.latestCompleteFull).toBeNull();
    fs.writeFileSync(path.join(c.backupsDir, copy), 'partial');
    s = await status(c.base);
    expect(s.latestFull).toMatchObject({ file: copy, complete: false, problem: 'not_zip' });
    expect(s.latestCompleteFull).toBeNull();
    c.db.close();
  });

  it('크기 기록이 없는 오래된 백업은 크기 대조 없이 ZIP 목록만 확인한다', async () => {
    const c = await setup();
    const file = await makeFull(c);
    c.db.prepare(`UPDATE change_log SET after_json = json_remove(after_json, '$.zipBytes') WHERE entity = 'backup'`).run();
    const s = await status(c.base);
    expect(s.latestFull).toMatchObject({ file, complete: true, problem: null });
    expect(s.latestCompleteFull?.file).toBe(file);
    c.db.close();
  });
});

describe('야간 자동 백업 실패(SR-03)', () => {
  it('실패하면 상태 요약이 원인 문장과 시각을 보이고, 반쪽 파일을 최근 백업으로 잡지 않는다', async () => {
    const c = await setup();
    const at = new Date(2026, 11, 21, 3, 0, 0);
    const r = runDailyBackupJob(diskFullOnVacuum(c.db), c.backupsDir, at);
    expect(r.ok).toBe(false);
    const s = await status(c.base);
    expect(s.latest).toBeNull();
    expect(s.lastDailyFailure).not.toBeNull();
    expect(s.lastDailyFailure!.at).toBe(at.toISOString());
    expect(s.lastDailyFailure!.details).toContain('저장 공간이 부족');

    runDailyBackupJob(c.db, c.backupsDir, new Date(2026, 11, 22, 3, 0, 0));
    const after = await status(c.base);
    expect(after.lastDailyFailure).toBeNull();
    expect(after.latestDb?.file).toBe('app-20261222.db');
    c.db.close();
  });
});

// 백업 폴더에 임시 파일을 만들지도 못하면 SQLite 는 원인 없이 SQLITE_CANTOPEN 만 준다. 빠른 백업과 전체 백업은 '서버 오류'로만 답했고,
// 새벽 자동 백업의 까닭에는 영어 원문과 서버 경로가 보였다
describe('백업이 실패한 까닭', () => {
  const canDeny = process.platform !== 'win32' && process.getuid?.() !== 0; // Windows 와 root 는 폴더를 읽기 전용으로 막지 못한다
  it.skipIf(!canDeny)('백업 폴더에 쓸 권한이 없으면 빠른 백업, 전체 백업, 새벽 자동 백업이 모두 그렇게 알린다', async () => {
    const c = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.mkdirSync(c.backupsDir);
    fs.chmodSync(c.backupsDir, 0o555);
    const details: string[] = [];
    for (const kind of ['backup', 'backup/full']) {
      const res = await fetch(`${c.base}/${kind}`, { method: 'POST' });
      const body = (await res.json()) as { error: string; details: string };
      expect([res.status, body.error]).toEqual([500, 'backup_failed']);
      details.push(body.details);
    }
    runDailyBackupJob(c.db, c.backupsDir);
    details.push((await status(c.base)).lastDailyFailure!.details);
    fs.chmodSync(c.backupsDir, 0o755);
    for (const d of details) expect(d).toContain('백업 폴더에 쓸 권한이 없어');
    c.db.close();
  });

  it('까닭을 모르는 실패에는 오류 원문과 서버 경로를 싣지 않고 서버 창을 보라고 한다(이전 버전이 남긴 기록도)', async () => {
    const c = await setup();
    c.db.prepare('INSERT INTO app_setting (key, value) VALUES (?, ?)').run(
      'backup:lastDailyFailure',
      JSON.stringify({
        at: new Date().toISOString(),
        code: 'SQLITE_CANTOPEN',
        message: `unable to open database: ${c.backupsDir}/.tmp-daily-20261221-1.db`,
      }),
    );
    const { details } = (await status(c.base)).lastDailyFailure!;
    expect(details).not.toContain(c.dataDir);
    expect(details).not.toMatch(/unable|database/);
    expect(details).toContain('[백업]');
    c.db.close();
  });
});
