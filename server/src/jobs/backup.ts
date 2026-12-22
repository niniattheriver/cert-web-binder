/**
 * 야간 자동 백업 + 즉시 백업 번들 (설계서 §7 배포·백업)
 * - 앱 자체가 매일 03:00 SQLite 온라인 백업(VACUUM INTO)으로 data/backups/app-YYYYMMDD.db 생성.
 *   cron/작업 스케줄러 설정 불요 — process 로컬 타이머로 등록한다.
 * - 보존: 일 30개 + 월 12개. 초과분은 정리한다(하드삭제 대상은 도메인 데이터가 아닌 백업 파일이므로 허용).
 * - POST /api/admin/backup = 즉시 DB 스냅샷 + 파일 매니페스트를 ZIP 번들로 산출.
 * - 회사 측 실제 파일 백업 절차는 "data/ 폴더 복사"(내용주소·불변이라 자연 증분) — 이 잡은 DB 중심.
 * - 모든 백업은 같은 폴더의 임시 이름(.tmp-…)에 쓴 뒤 다 쓰고 나서야 정식 이름으로 옮긴다. 디스크가 차거나
 *   도중에 꺼져도 열리지 않는 반쪽 파일이 정식 이름(최근 백업)으로 남지 않는다. 실패하면 임시 파일과 SQLite 가
 *   곁에 만든 파일(-wal, -shm, -journal)을 지우고, 프로세스가 꺼져 남은 것은 기동 정리(sweepStaleBackupTemps)가 지운다.
 * - 같은 초에 만든 백업은 -2, -3 … 을 붙여 서로 덮어쓰지 않는다(야간 app-YYYYMMDD.db 는 하루 한 개라 같은 날 갱신).
 * - 전체 백업은 담는 원본의 SHA-256 을 이름(내용주소)과 대조한다. 원본이 빠졌거나 손상됐으면 complete:false 이고
 *   이름에 -incomplete 를 붙이며, manifest.json 에 누락, 손상 목록을 싣는다(자동 삭제, 자동 수정은 없다).
 *
 * (Date.now/new Date는 실제 서버 런타임 코드이므로 사용 가능 — 워크플로 스크립트 아님.)
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contentPath, contentRelPath, extForKind } from '../docs/store.js';
import { attachmentPath } from '../richdocs/service.js';
import { BackupError } from './backup-error.js';
import { zipEntries } from './zip.js';
import { createZipFileWriter } from './zip-stream.js';

const DAILY_KEEP = 30; // 최근 30일치 일일 백업 보존
const MONTHLY_KEEP = 12; // 월별 대표 백업 12개월 보존
const DAY_MS = 24 * 60 * 60 * 1000;
/** SQLite 스냅샷 파일과 그 곁에 생기는 파일 */
const DB_FILE_SUFFIXES = ['', '-wal', '-shm', '-journal'];
/** 결과에 싣는 손상 목록 상한(전체 목록은 ZIP 안 manifest.json) */
const MAX_LISTED = 50;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 로컬 시각 기준 YYYYMMDD */
export function yyyymmdd(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}

/** 로컬 시각 기준 YYYYMMDD-HHMMSS */
export function timestampLabel(d: Date): string {
  return `${yyyymmdd(d)}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function dailyBackupName(d: Date): string {
  return `app-${yyyymmdd(d)}.db`;
}

export interface BackupResult {
  file: string;
  filePath: string;
  sizeBytes: number;
  createdAt: string;
}

/**
 * VACUUM INTO 로 온라인 스냅샷을 만든다(WAL 반영·조각모음된 단일 파일).
 * 대상 파일이 이미 있으면 먼저 지운다(VACUUM INTO는 기존 파일에 실패).
 */
export function vacuumInto(db: Database.Database, targetPath: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  for (const suffix of DB_FILE_SUFFIXES) {
    const p = targetPath + suffix;
    if (fs.existsSync(p)) fs.rmSync(p);
  }
  // 빈 파일을 먼저 만든다: 저장 공간이 없거나 폴더에 쓸 권한이 없으면 여기서 ENOSPC, EACCES 로 드러난다(SQLite 는 원인 없이
  // SQLITE_CANTOPEN 만 준다). VACUUM INTO 는 빈 파일에는 쓴다. 실패한 뒤의 정리는 부른 쪽의 finally 가 한다
  fs.closeSync(fs.openSync(targetPath, 'wx'));
  const escaped = targetPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
}

/** 정리용 삭제: 실패해도 원래 오류를 가리지 않는다(남은 것은 기동 정리가 지운다) */
function removeQuietly(p: string): void {
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* Windows 잠금 등: sweepStaleBackupTemps 가 다음 기동에서 지운다 */
  }
}

/** 임시 스냅샷과 SQLite 가 곁에 만든 파일(-wal, -shm, -journal)을 지운다 */
function removeDbFiles(p: string): void {
  for (const suffix of DB_FILE_SUFFIXES) removeQuietly(p + suffix);
}

/** 지금 만드는 중인 전체 백업의 임시 파일. 종료 신호 때 지운다(SR-07: 창을 닫으면 수백 MB 가 남았다) */
const inProgressTemps = new Set<string>();

/**
 * 종료 신호 처리(shutdown.ts)가 부른다: 진행 중인 전체 백업의 임시 파일을 지운다. 그 백업은 다음 단계에서
 * 실패하고 정식 이름의 ZIP 을 내지 않는다. 지운 대상 수를 돌려준다(Windows 에서 열린 파일은 기동 정리가 지운다).
 */
export function removeInProgressBackupTemps(): number {
  const n = inProgressTemps.size;
  for (const p of inProgressTemps) removeDbFiles(p);
  inProgressTemps.clear();
  return n;
}

/**
 * 다 쓴 임시 파일을 같은 폴더의 정식 이름으로 올린다. 같은 이름이 이미 있으면(같은 초에 만든 백업)
 * stem-2, stem-3 … 을 쓴다(BKP-01: 앞 백업을 덮어쓰지 않는다). 확인과 이동 사이에 await 가 없어
 * 이 프로세스 안에서는 다른 백업이 끼어들 수 없다(백업 폴더에 쓰는 것은 이 서버뿐이다).
 */
function publishUnique(tmpPath: string, dir: string, stem: string, suffix: string): string {
  for (let n = 1; n <= 999; n++) {
    const name = n === 1 ? `${stem}${suffix}` : `${stem}-${n}${suffix}`;
    const target = path.join(dir, name);
    if (fs.existsSync(target)) continue;
    fs.renameSync(tmpPath, target);
    return name;
  }
  throw new BackupError('같은 시각에 만든 백업이 너무 많아 이름을 정하지 못했습니다. 잠시 뒤 다시 시도하세요.');
}

/**
 * 야간 스냅샷: data/backups/app-YYYYMMDD.db (같은 날 재실행 시 갱신).
 * 임시 이름(.tmp-daily-…)에 만든 뒤 옮긴다. 실패하면 임시 파일만 지우고, 같은 날 앞서 만든 정상 백업은 그대로 둔다.
 */
export function runDailyBackup(
  db: Database.Database,
  backupsDir: string,
  now: Date = new Date(),
): BackupResult {
  const file = dailyBackupName(now);
  const filePath = path.join(backupsDir, file);
  const tmpPath = path.join(backupsDir, `.tmp-daily-${yyyymmdd(now)}-${process.pid}.db`);
  try {
    vacuumInto(db, tmpPath);
    fs.renameSync(tmpPath, filePath);
  } finally {
    removeDbFiles(tmpPath); // 성공했으면 본 파일은 이미 옮겨졌고 곁 파일만 남을 수 있다
  }
  const sizeBytes = fs.statSync(filePath).size;
  return { file, filePath, sizeBytes, createdAt: now.toISOString() };
}

/** 마지막 야간 백업 실패(그 뒤 성공하면 지워진다). 운영 점검 화면이 빨갛게 보인다 */
export interface DailyBackupFailure {
  at: string;
  code: string | null;
  message: string;
}

const DAILY_FAILURE_KEY = 'backup:lastDailyFailure';
/** 백업 폴더별 마지막 실패. 디스크가 가득 차 app_setting 기록마저 실패해도 화면에 보이게 메모리를 먼저 본다 */
const dailyFailureMemo = new Map<string, DailyBackupFailure | null>();

export function getLastDailyBackupFailure(db: Database.Database, backupsDir: string): DailyBackupFailure | null {
  const memo = dailyFailureMemo.get(path.resolve(backupsDir));
  if (memo !== undefined) return memo;
  try {
    const row = db.prepare('SELECT value FROM app_setting WHERE key = ?').get(DAILY_FAILURE_KEY) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as DailyBackupFailure) : null;
  } catch {
    return null;
  }
}

export type DailyBackupJobResult =
  | { ok: true; backup: BackupResult; prune: PruneResult | null }
  | { ok: false; failure: DailyBackupFailure };

/**
 * 예약(03:00) 실행 한 번: 야간 백업 + 보존 정리. 백업 실패는 던지지 않고 기록한다(콘솔만이 아니라
 * 운영 점검의 /status 가 보여 준다. SR-03). 보존 정리 실패는 백업 실패가 아니므로 경고만 남긴다.
 */
export function runDailyBackupJob(
  db: Database.Database,
  backupsDir: string,
  now: Date = new Date(),
): DailyBackupJobResult {
  const key = path.resolve(backupsDir);
  let backup: BackupResult;
  try {
    backup = runDailyBackup(db, backupsDir, now);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const failure: DailyBackupFailure = {
      at: now.toISOString(),
      code: typeof code === 'string' ? code : null,
      message: err instanceof Error ? err.message : String(err),
    };
    dailyFailureMemo.set(key, failure);
    try {
      db.prepare('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?, ?)').run(
        DAILY_FAILURE_KEY,
        JSON.stringify(failure),
      );
    } catch {
      /* 디스크가 가득 찬 바로 그때는 이 기록도 실패한다: 메모리 값으로 보인다 */
    }
    return { ok: false, failure };
  }
  dailyFailureMemo.set(key, null);
  try {
    db.prepare('DELETE FROM app_setting WHERE key = ?').run(DAILY_FAILURE_KEY);
  } catch {
    /* 지난 실패 표시는 메모리 값(null)이 덮는다 */
  }
  let prune: PruneResult | null = null;
  try {
    prune = pruneBackups(backupsDir, now);
  } catch (err) {
    console.warn('[백업] 오래된 백업 정리 실패:', err instanceof Error ? err.message : err);
  }
  return { ok: true, backup, prune };
}

/** 이름 속의 숫자는 만든 프로세스의 PID: .tmp-full-<시각>-<pid>.db(-journal), <파일>.tmp-<pid>-<ms> */
const BACKUP_TEMP_RE = /^\.tmp-(?:backup|full|full-backup|daily)-.*?(?:-(\d+)\.(?:db|zip)(?:-\w+)?)?$/;
const STORE_TEMP_RE = /\.tmp-(\d+)-\d+$/;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // 신호를 보내지 않고 있는지만 본다
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'; // EPERM: 다른 사용자의 살아 있는 프로세스
  }
}

function readdirQuietly(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * 기동 정리(SR-04): 프로세스가 백업, 저장 도중 꺼져 남은 임시 파일을 지운다. 대상은
 *  - backups/.tmp-(backup|full|full-backup|daily)-* (스냅샷, ZIP, -journal 등)
 *  - files/sha256/<2>/*.tmp-<pid>-<ms>, files/attachments/<2>/*.tmp-<pid>-<ms> (내용주소 저장의 임시 파일)
 * 가운데 만든 프로세스가 이미 끝난 것이다(V7-OPS-04: 강제 종료가 남긴 수백 MB 의 ZIP 을 다시 켤 때 바로 지운다). 살아 있는
 * 프로세스의 것은 지금 쓰는 중일 수 있어 하루(maxAgeMs) 지난 것만 지운다. PID 는 다시 쓰이므로, 이 프로세스의 PID 라도
 * 시작하기 전에 만든 것(Docker 는 매번 같은 PID)과 이 PC 를 켜기 전에 만든 것은 지난 실행이 남긴 것으로 본다.
 * 정식 백업, pre-import-*.db, 저장된 원본은 건드리지 않는다(임시 파일이라 하드삭제 금지 대상이 아니다).
 * 지운 개수를 돌려준다.
 */
export function sweepStaleBackupTemps(backupsDir: string, filesDir: string, maxAgeMs = DAY_MS): number {
  const cutoff = Date.now() - maxAgeMs;
  const startedAt = Date.now() - process.uptime() * 1000;
  let bootedAt = -Infinity; // 이 PC 를 켠 시각을 읽지 못하면(제한된 실행 환경) 이 판단만 건너뛴다: 정리 때문에 서버가 못 켜지면 안 된다
  try {
    bootedAt = Date.now() - os.uptime() * 1000;
  } catch {
    /* 남은 파일은 만든 프로세스와 하루 기준으로만 고른다 */
  }
  const alive = new Map<number, boolean>();
  const abandoned = (pid: number, mtimeMs: number): boolean => {
    if (mtimeMs < bootedAt) return true;
    if (pid === process.pid) return mtimeMs < startedAt;
    if (!alive.has(pid)) alive.set(pid, processAlive(pid));
    return !alive.get(pid);
  };
  let removed = 0;
  const removeIfStale = (p: string, pid: string | undefined) => {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && (st.mtimeMs < cutoff || (pid !== undefined && abandoned(Number(pid), st.mtimeMs)))) {
        fs.rmSync(p, { force: true });
        removed += 1;
      }
    } catch {
      /* 다음 기동에서 다시 */
    }
  };
  for (const name of readdirQuietly(backupsDir)) {
    const m = BACKUP_TEMP_RE.exec(name);
    if (m) removeIfStale(path.join(backupsDir, name), m[1]);
  }
  for (const top of ['sha256', 'attachments']) {
    const root = path.join(filesDir, top);
    for (const sub of readdirQuietly(root)) {
      const dir = path.join(root, sub);
      for (const name of readdirQuietly(dir)) {
        const m = STORE_TEMP_RE.exec(name);
        if (m) removeIfStale(path.join(dir, name), m[1]);
      }
    }
  }
  return removed;
}

interface DatedFile {
  name: string;
  date: Date;
  ym: string;
  day: number;
}

function listDailyBackups(backupsDir: string): DatedFile[] {
  if (!fs.existsSync(backupsDir)) return [];
  const result: DatedFile[] = [];
  for (const name of fs.readdirSync(backupsDir)) {
    const m = /^app-(\d{4})(\d{2})(\d{2})\.db$/.exec(name);
    if (!m) continue; // pre-import-*.db 등은 정리 대상 아님
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    result.push({
      name,
      date: new Date(y, mo - 1, d),
      ym: `${m[1]}${m[2]}`,
      day: d,
    });
  }
  return result;
}

export interface PruneResult {
  kept: string[];
  deleted: string[];
}

/**
 * 보존 정책 적용: 최근 30일치 전부 유지 + 그보다 오래된 것은 월별 최신 1개만(12개월) 유지.
 * app-YYYYMMDD.db 형식만 대상 — pre-import 스냅샷·수동 파일은 건드리지 않는다.
 */
export function pruneBackups(backupsDir: string, now: Date = new Date()): PruneResult {
  const files = listDailyBackups(backupsDir);
  const keep = new Set<string>();
  const older: DatedFile[] = [];

  for (const f of files) {
    const ageDays = (now.getTime() - f.date.getTime()) / DAY_MS;
    if (ageDays < DAILY_KEEP) keep.add(f.name);
    else older.push(f);
  }

  // 월별 대표(그 달의 최신 일자) 선정 → 최근 12개월치만 유지
  const byMonth = new Map<string, DatedFile>();
  for (const f of older) {
    const cur = byMonth.get(f.ym);
    if (!cur || f.day > cur.day) byMonth.set(f.ym, f);
  }
  const reps = [...byMonth.values()].sort((a, b) => b.date.getTime() - a.date.getTime());
  for (const rep of reps.slice(0, MONTHLY_KEEP)) keep.add(rep.name);

  const deleted: string[] = [];
  for (const f of files) {
    if (!keep.has(f.name)) {
      fs.rmSync(path.join(backupsDir, f.name));
      deleted.push(f.name);
    }
  }
  return { kept: [...keep].sort(), deleted: deleted.sort() };
}

export interface FileManifestRow {
  sha256: string;
  fileName: string;
  sizeBytes: number;
  relPath: string;
  exists: boolean;
}

export interface FileManifest {
  generatedAt: string;
  fileCount: number;
  totalBytes: number;
  missingCount: number;
  missing: { sha256: string; fileName: string }[];
  files: FileManifestRow[];
}

/**
 * 내용주소 파일 매니페스트 — document_version 원본(PDF, Office, 텍스트) + (Phase 2) 문항 첨부·지침서 원본.
 * (PDF 외 판본의 렌더 모델은 DB 의 document_render 에 있어 DB 스냅샷에 함께 들어간다.)
 * data/ 폴더를 다른 장비로 복사·복원한 뒤 근거 파일 누락 여부를 검증하는 용도.
 */
export function buildFileManifest(
  db: Database.Database,
  filesDir: string,
  now: Date = new Date(),
): FileManifest {
  const rows = db
    .prepare(
      `SELECT file_sha256 AS sha256, MIN(file_name) AS fileName, MAX(file_size) AS sizeBytes,
              MIN(file_kind) AS fileKind, MIN(extractor) AS extractor
       FROM document_version GROUP BY file_sha256 ORDER BY file_sha256`,
    )
    .all() as { sha256: string; fileName: string; sizeBytes: number; fileKind: string; extractor: string | null }[];
  // 첨부 저장소(files/attachments/) 참조분 — 문항 첨부(soft delete 포함: 파일은 보존 대상)
  // + 지침서 원본파일 + 자유문서 에디터 이미지(attachment 테이블) (Phase 2)
  const attachRows = db
    .prepare(
      `SELECT sha256, MIN(fileName) AS fileName, MAX(sizeBytes) AS sizeBytes FROM (
         SELECT sha256, orig_name AS fileName, size AS sizeBytes
         FROM question_attachment
         UNION ALL
         SELECT source_sha256, source_name, source_size
         FROM document_version WHERE source_sha256 IS NOT NULL
         UNION ALL
         SELECT sha256, orig_name, size FROM attachment
       ) GROUP BY sha256 ORDER BY sha256`,
    )
    .all() as { sha256: string; fileName: string; sizeBytes: number }[];

  const files: FileManifestRow[] = [];
  const missing: { sha256: string; fileName: string }[] = [];
  let totalBytes = 0;
  for (const r of rows) {
    const ext = extForKind(r.fileKind, r.extractor); // 그림은 추출기 라벨이 확장자를 정한다
    const exists = fs.existsSync(contentPath(filesDir, r.sha256, ext));
    if (exists) totalBytes += r.sizeBytes ?? 0;
    else missing.push({ sha256: r.sha256, fileName: r.fileName });
    files.push({
      sha256: r.sha256,
      fileName: r.fileName,
      sizeBytes: r.sizeBytes ?? 0,
      relPath: contentRelPath(r.sha256, ext),
      exists,
    });
  }
  for (const r of attachRows) {
    const abs = attachmentPath(filesDir, r.sha256);
    const exists = fs.existsSync(abs);
    if (exists) totalBytes += r.sizeBytes ?? 0;
    else missing.push({ sha256: r.sha256, fileName: r.fileName });
    files.push({
      sha256: r.sha256,
      fileName: r.fileName,
      sizeBytes: r.sizeBytes ?? 0,
      relPath: path.relative(filesDir, abs),
      exists,
    });
  }
  return {
    generatedAt: now.toISOString(),
    fileCount: files.length,
    totalBytes,
    missingCount: missing.length,
    missing,
    files,
  };
}

export interface BundleResult {
  zipFile: string;
  zipPath: string;
  zipBytes: number;
  snapshotBytes: number;
  manifest: { fileCount: number; totalBytes: number; missingCount: number };
  createdAt: string;
}

/**
 * 즉시 백업 번들: VACUUM 스냅샷 + 파일 매니페스트(JSON)를 한 ZIP으로 묶어 backups/에 저장.
 * 스냅샷은 임시 파일로 만든 뒤 ZIP에 담고 삭제 — 루즈 .db 파일이 쌓이지 않는다.
 * ZIP 도 임시 이름에 다 쓴 뒤 정식 이름(같은 초면 -2 …)으로 옮긴다.
 */
export function createBackupBundle(
  db: Database.Database,
  backupsDir: string,
  filesDir: string,
  now: Date = new Date(),
): BundleResult {
  fs.mkdirSync(backupsDir, { recursive: true });
  const label = timestampLabel(now);
  const tmpSnapshot = path.join(backupsDir, `.tmp-backup-${label}-${process.pid}.db`);
  const tmpZip = path.join(backupsDir, `.tmp-backup-${label}-${process.pid}.zip`);
  try {
    vacuumInto(db, tmpSnapshot);
    const snapshotBuf = fs.readFileSync(tmpSnapshot);
    const manifest = buildFileManifest(db, filesDir, now);
    const zipBuf = zipEntries([
      { name: `app-${label}.db`, data: snapshotBuf, date: now },
      {
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
        date: now,
      },
    ]);
    fs.writeFileSync(tmpZip, zipBuf);
    const zipFile = publishUnique(tmpZip, backupsDir, `backup-${label}`, '.zip');
    const zipPath = path.join(backupsDir, zipFile);
    return {
      zipFile,
      zipPath,
      zipBytes: zipBuf.length,
      snapshotBytes: snapshotBuf.length,
      manifest: {
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        missingCount: manifest.missingCount,
      },
      createdAt: now.toISOString(),
    };
  } finally {
    removeDbFiles(tmpSnapshot);
    removeQuietly(tmpZip);
  }
}

/** 내용이 이름(SHA-256)과 다른 원본 */
export interface CorruptFile {
  sha256: string;
  fileName: string;
  relPath: string;
  actualSha256: string;
}

export interface FullBundleResult extends BundleResult {
  /** ZIP에 담긴 원본 파일 수(스냅샷·manifest 제외) */
  fileCount: number;
  /** 원본이 없어 담지 못한 파일 수 */
  missingCount: number;
  /** 담았지만 내용이 이름(SHA-256)과 달라 손상으로 본 파일 수(손상본도 그대로 담는다) */
  corruptCount: number;
  /** 손상 목록(앞 50개, 전체는 ZIP 안 manifest.json) */
  corrupt: CorruptFile[];
  /** 누락도 손상도 없을 때만 true. false 면 ZIP 이름에 -incomplete 가 붙는다 */
  complete: boolean;
}

const FULL_ZIP_LIMIT = 0xffffffff; // ZIP64 미지원 — 4GB 한계(zip-stream.ts와 동일 전제)

/**
 * 전체 백업(PDF 포함): VACUUM 스냅샷 + data/files/ 원본 전부 + manifest.json 을 한 ZIP으로.
 * ZIP 내부를 data/ 폴더 구조 그대로(data/app.db, data/files/…) 담아
 * "압축 해제 → data 폴더 배치"만으로 복원되게 한다(복원 절차는 운영런북).
 * 큰 PDF는 스트리밍(STORE)으로 담아 메모리를 쓰지 않고, async로 이벤트 루프도 막지 않는다.
 */
export async function createFullBackupBundle(
  db: Database.Database,
  backupsDir: string,
  filesDir: string,
  now: Date = new Date(),
): Promise<FullBundleResult> {
  fs.mkdirSync(backupsDir, { recursive: true });
  const label = timestampLabel(now);
  const tmpSnapshot = path.join(backupsDir, `.tmp-full-${label}-${process.pid}.db`);
  const tmpZip = path.join(backupsDir, `.tmp-full-backup-${label}-${process.pid}.zip`);
  inProgressTemps.add(tmpSnapshot);
  inProgressTemps.add(tmpZip);
  try {
    vacuumInto(db, tmpSnapshot);
    const snapshotBytes = fs.statSync(tmpSnapshot).size;
    const manifest = buildFileManifest(db, filesDir, now);

    const estimated = snapshotBytes + manifest.totalBytes + 1024 * 1024;
    if (estimated >= FULL_ZIP_LIMIT) {
      throw new BackupError(
        '전체 백업이 ZIP 형식 한계(4GB)를 넘어 만들 수 없습니다. data 폴더 복사 방식을 사용하세요.',
      );
    }
    try {
      const s = fs.statfsSync(backupsDir);
      const freeBytes = s.bavail * s.bsize;
      if (Number.isFinite(freeBytes) && freeBytes > 0 && freeBytes < estimated * 1.05) {
        throw new BackupError('저장 공간이 부족해 전체 백업을 만들 수 없습니다. 오래된 백업을 정리해 주세요.');
      }
    } catch (err) {
      if (err instanceof BackupError) throw err;
      // statfs 미지원 플랫폼 — 여유 공간 검사만 생략
    }

    const writer = await createZipFileWriter(tmpZip);
    let fileCount = 0;
    let zipBytes = 0;
    const corrupt: CorruptFile[] = [];
    try {
      await writer.addFile('data/app.db', tmpSnapshot, now);
      const seen = new Set<string>();
      for (const row of manifest.files) {
        if (!row.exists) continue;
        const rel = row.relPath.split(path.sep).join('/');
        if (seen.has(rel)) continue;
        seen.add(rel);
        // 담으면서 계산한 SHA-256 을 내용주소(파일 이름)와 대조한다: 따로 다시 읽지 않는다(OB-4)
        const { sha256 } = await writer.addFile(`data/files/${rel}`, path.join(filesDir, row.relPath), now);
        fileCount++;
        if (sha256 !== row.sha256.toLowerCase()) {
          corrupt.push({ sha256: row.sha256, fileName: row.fileName, relPath: rel, actualSha256: sha256 });
        }
      }
      const verified = manifest.missingCount === 0 && corrupt.length === 0;
      await writer.addBuffer(
        'manifest.json',
        Buffer.from(
          JSON.stringify({ ...manifest, complete: verified, corruptCount: corrupt.length, corrupt }, null, 2),
          'utf8',
        ),
        now,
      );
      ({ zipBytes } = await writer.finalize());
    } catch (err) {
      await writer.abort(); // finalize 실패 포함 — 핸들을 닫아야 finally의 임시 ZIP 삭제가 가능(Windows)
      throw err;
    }

    // 종료 신호로 임시 파일이 지워졌으면 정식 이름으로 내지 않는다
    if (!inProgressTemps.has(tmpZip)) {
      throw new BackupError('서버를 끄는 중이라 전체 백업을 마치지 못했습니다. 다시 켠 뒤 다시 만드세요.');
    }
    // 원본이 빠졌거나 손상된 백업은 이름부터 다르게: 폴더나 USB 에서도 완전본과 섞이지 않는다(OB-5)
    const complete = manifest.missingCount === 0 && corrupt.length === 0;
    const zipFile = publishUnique(tmpZip, backupsDir, `full-backup-${label}`, complete ? '.zip' : '-incomplete.zip');
    const zipPath = path.join(backupsDir, zipFile);
    return {
      zipFile,
      zipPath,
      zipBytes,
      snapshotBytes,
      fileCount,
      missingCount: manifest.missingCount,
      corruptCount: corrupt.length,
      corrupt: corrupt.slice(0, MAX_LISTED),
      complete,
      manifest: {
        fileCount: manifest.fileCount,
        totalBytes: manifest.totalBytes,
        missingCount: manifest.missingCount,
      },
      createdAt: now.toISOString(),
    };
  } finally {
    inProgressTemps.delete(tmpSnapshot);
    inProgressTemps.delete(tmpZip);
    removeDbFiles(tmpSnapshot);
    removeQuietly(tmpZip);
  }
}

/** 다음 지정 시각(로컬)까지 남은 ms */
export function msUntilNext(hour: number, minute: number, now: Date = new Date()): number {
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

export interface Scheduler {
  stop(): void;
}

/**
 * 매일 03:00 백업 + 보존 정리를 등록한다(process 로컬 타이머, cron 불요).
 * 타이머는 unref — 백업 스케줄이 프로세스 종료를 막지 않는다.
 */
export function startBackupScheduler(
  db: Database.Database,
  backupsDir: string,
  opts: { hour?: number; minute?: number } = {},
): Scheduler {
  const hour = opts.hour ?? 3;
  const minute = opts.minute ?? 0;
  let interval: ReturnType<typeof setInterval> | null = null;

  const runOnce = () => {
    const r = runDailyBackupJob(db, backupsDir);
    if (r.ok) {
      console.log(
        `[백업] ${r.backup.file} (${(r.backup.sizeBytes / 1024 / 1024).toFixed(1)}MB)` +
          (r.prune?.deleted.length ? `, 정리 ${r.prune.deleted.length}개` : ''),
      );
    } else {
      console.error('[백업] 실패:', r.failure.message);
    }
  };

  const firstDelay = msUntilNext(hour, minute);
  const startTimer = setTimeout(() => {
    runOnce();
    interval = setInterval(runOnce, DAY_MS);
    interval.unref?.();
  }, firstDelay);
  startTimer.unref?.();

  console.log(
    `[백업] 매일 ${pad2(hour)}:${pad2(minute)} 자동 백업 예약됨 (다음 실행까지 ${Math.round(firstDelay / 60000)}분)`,
  );

  return {
    stop() {
      clearTimeout(startTimer);
      if (interval) clearInterval(interval);
    },
  };
}
