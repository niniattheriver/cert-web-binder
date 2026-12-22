// 백업이 실패하거나 같은 초에 겹치거나 원본이 손상, 누락돼도 백업 폴더가 거짓말을 하지 않는지(g6 수정 확인).
//  - SR-03: 03:00 자동 백업이 실패하면 정식 이름(app-YYYYMMDD.db)의 반쪽 파일을 남기지 않고, 실패를 기록한다.
//  - SR-04: 빠른 백업, 전체 백업, 내용주소 저장이 실패해도 .tmp- 파일을 남기지 않고, 기동 정리가 오래된 것을 지운다.
//  - BKP-01: 같은 초에 만든 두 백업이 서로를 덮어쓰지 않는다.
//  - OB-4, PRE-28: 전체 백업이 담는 원본의 SHA-256 을 대조해 손상을 집계한다.
//  - OB-5: 원본이 빠지거나 손상된 전체 백업은 complete:false 이고 이름에 -incomplete 가 붙는다.
// 디스크 가득 참 흉내: 대상 파일에 일부만 쓰고 SQLITE_FULL/ENOSPC 로 실패(실제 가득 찬 볼륨에서 본 결과와 같다).
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { contentPath, saveContentAddressed } from '../docs/store.js';
import { attachmentPath, saveAttachmentFile } from '../richdocs/service.js';
import {
  createBackupBundle,
  createFullBackupBundle,
  getLastDailyBackupFailure,
  removeInProgressBackupTemps,
  runDailyBackup,
  runDailyBackupJob,
  sweepStaleBackupTemps,
} from './backup.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-backup-safety-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sha = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

function seedDb(): Database.Database {
  const db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name) VALUES (1,'50','개인정보')`).run();
  db.prepare(`INSERT INTO question (category_id, question_no, body, updated_at) VALUES (1,'50.010.010','처음 본문',?)`).run(now);
  db.prepare(`INSERT INTO document (code, title) VALUES ('D1','지침')`).run();
  return db;
}

/** 판본 PDF 하나(내용주소 이름 = 실제 SHA-256)를 디스크와 DB 에 둔다 */
function addVersionFile(db: Database.Database, filesDir: string, content: string): string {
  const h = sha(content);
  db.prepare(
    `INSERT INTO document_version (document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at)
     VALUES (1,'v1',?,'지침.pdf',?,'active',1,?)`,
  ).run(h, Buffer.byteLength(content), new Date().toISOString());
  const p = contentPath(filesDir, h);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return h;
}

/** VACUUM INTO 가 대상 파일에 일부만 쓰고 SQLITE_FULL 로 실패하는 DB */
function diskFullOnVacuum(real: Database.Database): Database.Database {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          const m = /^VACUUM INTO '([\s\S]*)'$/.exec(sql.trim());
          if (m) {
            const out = m[1]!.replace(/''/g, "'");
            fs.writeFileSync(out, Buffer.alloc(64 * 1024, 0x41));
            fs.writeFileSync(out + '-journal', Buffer.alloc(1024, 0x42));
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

function listAll(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String);
}

/** ZIP 로컬 헤더를 훑어 이름별 내용을 꺼낸다 */
function unzip(zipPath: string): Map<string, Buffer> {
  const buf = fs.readFileSync(zipPath);
  const out = new Map<string, Buffer>();
  let i = 0;
  while (i + 4 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8);
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.toString('utf8', i + 30, i + 30 + nameLen);
    const start = i + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + size);
    out.set(name, method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw));
    i = start + size;
  }
  return out;
}

function bodyInSnapshot(bytes: Buffer): string {
  const p = path.join(tmp, `restore-${crypto.randomUUID()}.db`);
  fs.writeFileSync(p, bytes);
  const snap = new Database(p, { readonly: true });
  const row = snap.prepare('SELECT body FROM question WHERE id = 1').get() as { body: string };
  snap.close();
  return row.body;
}

describe('SR-03: 자동 백업 실패', () => {
  it('실패하면 정식 이름의 반쪽 파일과 임시 파일, -journal 을 남기지 않는다', () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const now = new Date(2026, 11, 21, 3, 0, 0);
    expect(() => runDailyBackup(diskFullOnVacuum(db), backupsDir, now)).toThrow(/full/);
    expect(listAll(backupsDir)).toEqual([]);
    db.close();
  });

  it('실패해도 같은 날 앞서 만든 정상 백업은 그대로 둔다', () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const now = new Date(2026, 11, 21, 3, 0, 0);
    const ok = runDailyBackup(db, backupsDir, now);
    const before = fs.readFileSync(ok.filePath);
    expect(() => runDailyBackup(diskFullOnVacuum(db), backupsDir, now)).toThrow(/full/);
    expect(listAll(backupsDir)).toEqual(['app-20261221.db']);
    expect(fs.readFileSync(ok.filePath).equals(before)).toBe(true);
    db.close();
  });

  it('예약 실행의 실패는 기록되어 운영 점검이 볼 수 있고, 다음 성공에서 지워진다', () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const failed = runDailyBackupJob(diskFullOnVacuum(db), backupsDir, new Date(2026, 11, 21, 3, 0, 0));
    expect(failed.ok).toBe(false);
    const f = getLastDailyBackupFailure(db, backupsDir);
    expect(f).not.toBeNull();
    expect(f!.code).toBe('SQLITE_FULL');
    expect(f!.at).toBe(new Date(2026, 11, 21, 3, 0, 0).toISOString());
    // 재기동 뒤(메모리 값 없음)에도 남도록 app_setting 에도 적는다
    const saved = db.prepare(`SELECT value FROM app_setting WHERE key = 'backup:lastDailyFailure'`).get() as { value: string };
    expect(JSON.parse(saved.value).code).toBe('SQLITE_FULL');

    const ok = runDailyBackupJob(db, backupsDir, new Date(2026, 11, 22, 3, 0, 0));
    expect(ok.ok).toBe(true);
    expect(getLastDailyBackupFailure(db, backupsDir)).toBeNull();
    db.close();
  });
});

describe('임시 파일을 만들지도 못할 때', () => {
  it.each(['ENOSPC', 'EACCES'])('%s 가 원인으로 남는다(SQLite 는 원인 없이 CANTOPEN 만 준다)', async (code) => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (path.basename(String(p)).startsWith('.tmp-')) throw Object.assign(new Error(`${code}: open`), { code });
      return (realOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    const r = runDailyBackupJob(db, backupsDir, new Date(2026, 11, 23, 3, 0, 0));
    expect(r.ok === false && r.failure.code).toBe(code);
    expect(() => createBackupBundle(db, backupsDir, path.join(tmp, 'files'))).toThrow(code);
    await expect(createFullBackupBundle(db, backupsDir, path.join(tmp, 'files'))).rejects.toThrow(code);
    expect(listAll(backupsDir)).toEqual([]);
    db.close();
  });
});

describe('SR-04: 실패한 백업, 저장의 임시 파일', () => {
  it('빠른 백업이 실패하면 .tmp- 파일(-journal 포함)을 남기지 않는다', () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    expect(() => createBackupBundle(diskFullOnVacuum(db), backupsDir, path.join(tmp, 'files'))).toThrow(/full/);
    expect(listAll(backupsDir)).toEqual([]);
    db.close();
  });

  it('전체 백업이 실패하면 .tmp- 파일(-journal 포함)을 남기지 않는다', async () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    await expect(createFullBackupBundle(diskFullOnVacuum(db), backupsDir, path.join(tmp, 'files'))).rejects.toThrow(/full/);
    expect(listAll(backupsDir)).toEqual([]);
    db.close();
  });

  it('빠른 백업 ZIP 쓰기가 실패하면 반쪽 ZIP 을 정식 이름으로 남기지 않는다', () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: unknown, ...rest: unknown[]) => {
      if (typeof file === 'string' && file.endsWith('.zip')) {
        realWrite(file, Buffer.alloc(512, 0x41));
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return (realWrite as (...a: unknown[]) => void)(file, data, ...rest);
    }) as typeof fs.writeFileSync);
    expect(() => createBackupBundle(db, backupsDir, path.join(tmp, 'files'))).toThrow(/ENOSPC/);
    expect(listAll(backupsDir)).toEqual([]);
    db.close();
  });

  it('내용주소 저장(근거자료, 첨부)이 쓰기에 실패하면 임시 파일을 남기지 않는다', () => {
    const filesDir = path.join(tmp, 'files');
    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: unknown, ...rest: unknown[]) => {
      if (typeof file === 'string' && file.includes('.tmp-')) {
        realWrite(file, Buffer.alloc(1024, 0x41));
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return (realWrite as (...a: unknown[]) => void)(file, data, ...rest);
    }) as typeof fs.writeFileSync);
    const buf = Buffer.from('가상 근거자료');
    expect(() => saveContentAddressed(filesDir, sha(buf), buf)).toThrow(/ENOSPC/);
    expect(() => saveAttachmentFile(filesDir, sha(buf), buf)).toThrow(/ENOSPC/);
    expect(listAll(filesDir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('기동 정리는 하루 지난 백업, 저장 임시 파일만 지우고 정식 파일과 최근 임시 파일, 가져오기 스냅샷은 둔다', () => {
    const backupsDir = path.join(tmp, 'backups');
    const filesDir = path.join(tmp, 'files');
    const h = 'ab' + 'c'.repeat(62);
    const old = [
      path.join(backupsDir, '.tmp-full-20261220-051336-35224.db'),
      path.join(backupsDir, '.tmp-full-20261220-051336-35224.db-journal'),
      path.join(backupsDir, '.tmp-full-backup-20261220-051336-35224.zip'),
      path.join(backupsDir, '.tmp-backup-20261220-051031-71921.db'),
      path.join(backupsDir, '.tmp-backup-20261220-051031-71921.zip'),
      path.join(backupsDir, '.tmp-daily-20261220-71921.db'),
      path.join(filesDir, 'sha256', 'ab', `${'c'.repeat(62)}.pdf.tmp-71921-1797797386779`),
      path.join(filesDir, 'attachments', 'ab', `${'c'.repeat(62)}.tmp-71921-1797797386779`),
    ];
    const keep = [
      path.join(backupsDir, 'app-20261220.db'),
      path.join(backupsDir, 'full-backup-20261220-051336.zip'),
      path.join(backupsDir, 'pre-import-20261220-051336.db'),
      // 최근: 지금 도는 백업일 수 있다. V7-OPS-04 부터는 살아 있는 프로세스의 것만 그렇게 보므로 PID 를 실제 것으로 바꿨다
      path.join(backupsDir, `.tmp-full-20261221-090000-${process.ppid}.db`),
      contentPath(filesDir, h),
      attachmentPath(filesDir, h),
    ];
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    for (const p of [...old, ...keep]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
    }
    for (const p of [...old, ...keep.filter((k) => !k.includes('20261221'))]) fs.utimesSync(p, dayAgo, dayAgo);
    const removed = sweepStaleBackupTemps(backupsDir, filesDir);
    expect(removed).toBe(old.length);
    for (const p of old) expect(fs.existsSync(p)).toBe(false);
    for (const p of keep) expect(fs.existsSync(p)).toBe(true);
  });

  // V7-OPS-04: 강제로 꺼진 서버가 남긴 반쪽 ZIP(수백 MB)이 다시 켠 뒤에도 하루 넘게, 다시 켤 일이 드문 서비스에서는 몇 주씩 남았다
  it('강제로 꺼진 프로세스가 방금 남긴 임시 파일은 다시 켜자마자 지우고, 살아 있는 다른 프로세스의 것은 둔다', () => {
    const backupsDir = path.join(tmp, 'backups');
    const filesDir = path.join(tmp, 'files');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid; // 끝난 프로세스의 PID
    const alive = process.ppid;
    const files = (pid: number): string[] => [
      path.join(backupsDir, `.tmp-full-20261221-110914-${pid}.db`),
      path.join(backupsDir, `.tmp-full-20261221-110914-${pid}.db-journal`),
      path.join(backupsDir, `.tmp-full-backup-20261221-110914-${pid}.zip`),
      path.join(backupsDir, `.tmp-backup-20261221-110914-${pid}.zip`),
      path.join(backupsDir, `.tmp-daily-20261221-${pid}.db`),
      path.join(filesDir, 'sha256', 'ab', `${'c'.repeat(62)}.pdf.tmp-${pid}-1797797386779`),
      path.join(filesDir, 'attachments', 'ab', `${'c'.repeat(62)}.tmp-${pid}-1797797386779`),
    ];
    for (const p of [...files(dead), ...files(alive)]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
    }
    expect(sweepStaleBackupTemps(backupsDir, filesDir)).toBe(files(dead).length);
    for (const p of files(dead)) expect(fs.existsSync(p), p).toBe(false);
    for (const p of files(alive)) expect(fs.existsSync(p), p).toBe(true);
  });

  it('PID 가 우연히 같아도 이 프로세스가 시작하기 전(Docker)이나 PC 를 켜기 전(정전)에 만든 것은 지난 실행이 남긴 것이다', () => {
    const backupsDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const put = (name: string, mtimeMs: number): string => {
      const p = path.join(backupsDir, name);
      fs.writeFileSync(p, 'x');
      fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
      return p;
    };
    const started = Date.now() - process.uptime() * 1000;
    const booted = Date.now() - os.uptime() * 1000;
    const mineBefore = put(`.tmp-full-backup-20261221-110914-${process.pid}.zip`, started - 60_000);
    const mineNow = put(`.tmp-full-backup-20261221-120000-${process.pid}.zip`, Date.now());
    const otherBeforeBoot = put(`.tmp-full-backup-20261221-110914-${process.ppid}.zip`, booted - 60_000);
    expect(sweepStaleBackupTemps(backupsDir, path.join(tmp, 'files'), Infinity)).toBe(2); // 나이로는 지우지 않게
    expect(fs.existsSync(mineBefore)).toBe(false);
    expect(fs.existsSync(otherBeforeBoot)).toBe(false);
    expect(fs.existsSync(mineNow)).toBe(true);
  });

  it('PC 를 켠 시각을 읽지 못하는 환경이어도 멈추지 않고, 끝난 프로세스의 것만 지운다(정리 때문에 서버가 못 켜지면 안 된다)', () => {
    const backupsDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const spy = vi.spyOn(os, 'uptime').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    try {
      const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
      const dead = path.join(backupsDir, `.tmp-full-backup-20261221-110914-${deadPid}.zip`);
      const live = path.join(backupsDir, `.tmp-full-backup-20261221-110914-${process.ppid}.zip`);
      for (const p of [dead, live]) fs.writeFileSync(p, 'x');
      expect(sweepStaleBackupTemps(backupsDir, path.join(tmp, 'files'))).toBe(1);
      expect(fs.existsSync(dead)).toBe(false);
      expect(fs.existsSync(live)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('BKP-01: 같은 초에 만든 백업', () => {
  it('빠른 백업 둘은 서로 다른 이름이고, 앞의 것을 덮어쓰지 않으며 각각 그때의 DB 를 담는다', () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const filesDir = path.join(tmp, 'files');
    const t = new Date(2026, 11, 21, 9, 30, 15, 0);
    const a = createBackupBundle(db, backupsDir, filesDir, t);
    const aBytes = fs.readFileSync(a.zipPath);
    db.prepare(`UPDATE question SET body = '바뀐 본문' WHERE id = 1`).run();
    const b = createBackupBundle(db, backupsDir, filesDir, new Date(t.getTime() + 555));
    expect(a.zipFile).toBe('backup-20261221-093015.zip');
    expect(b.zipFile).not.toBe(a.zipFile);
    expect(b.zipFile).toMatch(/^backup-20261221-093015.*\.zip$/);
    expect(fs.readFileSync(a.zipPath).equals(aBytes)).toBe(true);
    const snapA = [...unzip(a.zipPath).entries()].find(([n]) => n.endsWith('.db'))![1];
    const snapB = [...unzip(b.zipPath).entries()].find(([n]) => n.endsWith('.db'))![1];
    expect(bodyInSnapshot(snapA)).toBe('처음 본문');
    expect(bodyInSnapshot(snapB)).toBe('바뀐 본문');
    db.close();
  });

  it('전체 백업 둘도 서로 다른 이름으로 남는다', async () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const filesDir = path.join(tmp, 'files');
    addVersionFile(db, filesDir, '%PDF-1.4 가상 지침서');
    const t = new Date(2026, 11, 21, 9, 30, 15);
    const a = await createFullBackupBundle(db, backupsDir, filesDir, t);
    const b = await createFullBackupBundle(db, backupsDir, filesDir, t);
    expect(a.zipFile).toBe('full-backup-20261221-093015.zip');
    expect(b.zipFile).not.toBe(a.zipFile);
    expect(fs.existsSync(a.zipPath)).toBe(true);
    expect(fs.existsSync(b.zipPath)).toBe(true);
    db.close();
  });
});

describe('OB-4, PRE-28, OB-5: 전체 백업의 원본 검증과 불완전 표시', () => {
  it('원본이 모두 있고 내용이 이름(SHA-256)과 맞으면 complete:true, 보통 이름', async () => {
    const db = seedDb();
    const filesDir = path.join(tmp, 'files');
    addVersionFile(db, filesDir, '%PDF-1.4 가상 지침서 본문');
    const res = await createFullBackupBundle(db, path.join(tmp, 'backups'), filesDir, new Date(2026, 11, 21, 5, 0, 0));
    expect(res.complete).toBe(true);
    expect(res.corruptCount).toBe(0);
    expect(res.zipFile).toBe('full-backup-20261221-050000.zip');
    db.close();
  });

  it('바이트가 손상된 원본은 손상으로 집계되고, ZIP 이름과 manifest.json 이 불완전을 알린다', async () => {
    const db = seedDb();
    const filesDir = path.join(tmp, 'files');
    const h = addVersionFile(db, filesDir, '%PDF-1.4 가상 지침서 본문');
    fs.writeFileSync(contentPath(filesDir, h), '%PDF-1.4 가상 지침서 본뭇'); // 한 글자 손상
    const res = await createFullBackupBundle(db, path.join(tmp, 'backups'), filesDir, new Date(2026, 11, 21, 5, 0, 0));
    expect(res.corruptCount).toBe(1);
    expect(res.corrupt[0]!.sha256).toBe(h);
    expect(res.complete).toBe(false);
    expect(res.zipFile).toBe('full-backup-20261221-050000-incomplete.zip');
    const manifest = JSON.parse(unzip(res.zipPath).get('manifest.json')!.toString('utf8'));
    expect(manifest.complete).toBe(false);
    expect(manifest.corruptCount).toBe(1);
    expect(manifest.corrupt[0].sha256).toBe(h);
    db.close();
  });

  it('원본이 빠진 전체 백업은 complete:false 이고 이름에 -incomplete 가 붙는다', async () => {
    const db = seedDb();
    const filesDir = path.join(tmp, 'files');
    const h = addVersionFile(db, filesDir, '%PDF-1.4 가상 지침서 본문');
    fs.rmSync(contentPath(filesDir, h));
    const res = await createFullBackupBundle(db, path.join(tmp, 'backups'), filesDir, new Date(2026, 11, 21, 5, 0, 0));
    expect(res.missingCount).toBe(1);
    expect(res.complete).toBe(false);
    expect(res.zipFile).toBe('full-backup-20261221-050000-incomplete.zip');
    db.close();
  });
});

describe('SR-07: 종료 신호 때 진행 중인 전체 백업', () => {
  it('진행 중 임시 파일을 지우면 그 백업은 반쪽 ZIP 을 정식 이름으로 내지 않고 실패하며 임시 파일도 남지 않는다', async () => {
    const db = seedDb();
    const backupsDir = path.join(tmp, 'backups');
    const filesDir = path.join(tmp, 'files');
    addVersionFile(db, filesDir, '%PDF-1.4 가상 지침서');
    const running = createFullBackupBundle(db, backupsDir, filesDir, new Date(2026, 11, 21, 9, 0, 0));
    // 첫 await 전까지 스냅샷이 만들어져 있다: 이때 종료 신호가 왔다고 본다
    expect(listAll(backupsDir).some((f) => f.startsWith('.tmp-full-'))).toBe(true);
    expect(removeInProgressBackupTemps()).toBeGreaterThan(0);
    await expect(running).rejects.toThrow();
    expect(listAll(backupsDir)).toEqual([]);
    db.close();
  });
});
