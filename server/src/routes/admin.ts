/**
 * 관리 라우트 (설계서 §7 백업·무결성·저장공간, API 계약)
 * 마운트는 index.ts에서 requireAdmin으로 감싸므로 이 라우터의 모든 엔드포인트는 admin 전용이다.
 *  - POST /api/admin/backup       즉시 DB 스냅샷 + 파일 매니페스트 ZIP 번들 생성
 *  - GET  /api/admin/integrity    마지막 무결성 점검 결과(없으면 즉석 실행)
 *  - POST /api/admin/integrity/run 무결성 점검 즉시 실행 + 보존
 *  - POST /api/admin/files/restore 없어졌거나 손상된 저장 파일을 같은 내용의 원본으로 되살림(V7-OPS-01)
 *  - GET  /api/admin/status       대시보드용: 디스크 게이지 + 백업/무결성 요약 + 실효 설정
 *    백업 요약은 종류(DB만, 원본 포함 전체)와 완전성(원본 누락, 손상)을 나눠 보이고, 마지막 야간 백업 실패를 싣는다.
 */
import type Database from 'better-sqlite3';
import { Router, type NextFunction, type Response } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, isPermissionError } from '../config.js';
import { logChange } from '../db/change-log.js';
import { largestStoredFile, restoreStoredFile } from '../files/file-restore.js';
import { decodeFileName, sha256OfFile, uploadTmpDestination } from '../files/upload-util.js';
import { createBackupBundle, createFullBackupBundle, getLastDailyBackupFailure } from '../jobs/backup.js';
import { BackupError } from '../jobs/backup-error.js';
import { getLastIntegrityResult, runAndPersistFull } from '../jobs/integrity.js';
import { zipDirectoryIntact } from '../jobs/zip.js';
import { isStorageFull, sendIfCannotStore } from '../middleware/storage-error.js';
import { describeTimeZone } from '../timezone.js';

export interface AdminRouterDeps {
  dataDir: string;
  filesDir: string;
  backupsDir: string;
}

// 파일시스템이 이보다 크다고 보고하면 허위값으로 본다(Docker Desktop bind mount가
// 수십 TB대 가짜 용량을 반환하는 사례 실측 — 내부망 단일 서버에서 비상식 규모).
const DISK_SANITY_LIMIT = 64 * 1024 * 1024 * 1024 * 1024; // 64TiB

/** statfs 원시값 → 게이지 값. 비상식 값이면 null(화면은 "확인 불가"로 표시). */
export function computeDiskUsage(s: {
  blocks: number;
  bsize: number;
  bavail: number;
}): { totalBytes: number; freeBytes: number; usedPct: number } | null {
  const totalBytes = s.blocks * s.bsize;
  const freeBytes = s.bavail * s.bsize;
  if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) return null;
  if (totalBytes <= 0 || freeBytes < 0 || freeBytes > totalBytes) return null;
  if (totalBytes > DISK_SANITY_LIMIT) return null;
  const usedPct = Math.round(((totalBytes - freeBytes) / totalBytes) * 100);
  return { totalBytes, freeBytes, usedPct };
}

function diskUsage(dir: string): { totalBytes: number; freeBytes: number; usedPct: number } | null {
  try {
    return computeDiskUsage(fs.statfsSync(dir));
  } catch {
    return null; // statfs 미지원 플랫폼 → 게이지 생략
  }
}

interface BackupFileInfo {
  file: string;
  bytes: number;
  at: string;
}

/**
 * 전체 백업 ZIP 파일 자체의 이상(R2-01): 만든 뒤 크기가 바뀜, ZIP 목록을 읽을 수 없음, 생성 기록이 없음(이 서버가 만들었는지,
 * 원본이 다 들었는지 모름: 다른 곳에서 가져온 파일이거나 DB 를 예전 백업으로 되돌린 뒤의 파일)
 */
type FullBackupProblem = 'size_changed' | 'not_zip' | 'no_record';

interface FullBackupInfo extends BackupFileInfo {
  /** 원본 누락도 손상도 없고, 만든 때의 크기 그대로이며 ZIP 목록이 온전한 전체 백업 */
  complete: boolean;
  problem: FullBackupProblem | null;
  /** 변경 기록에 남은 누락, 손상 수(기록이 없으면 null) */
  missingCount: number | null;
  corruptCount: number | null;
}

export interface BackupSummary {
  /** 백업 파일 수와 가장 최근 백업(종류 불문, 예전 화면과 같은 값) */
  count: number;
  latest: string | null;
  latestBytes: number | null;
  latestAt: string | null;
  /** 가장 최근 백업이 불완전하거나 손상된 전체 백업인가(생성 기록만 없는 것은 아니다) */
  latestIncomplete: boolean;
  /** DB 만 담은 백업(야간 app-*.db, 빠른 백업 backup-*.zip) 가운데 최신 */
  latestDb: BackupFileInfo | null;
  /** 원본 파일까지 담은 전체 백업 가운데 최신(완전 여부 포함) */
  latestFull: FullBackupInfo | null;
  /** 가장 최근의 완전한 전체 백업 */
  latestCompleteFull: BackupFileInfo | null;
  /** 마지막 야간 자동 백업 실패(그 뒤 성공하면 null) */
  lastDailyFailure: { at: string; details: string } | null;
}

/** 전체 백업 ZIP 의 생성 기록(change_log, POST /backup/full 이 남긴다)에서 누락, 손상 수와 크기를 읽는다 */
function fullBackupLog(
  db: Database.Database,
  file: string,
): { missingCount?: unknown; corruptCount?: unknown; complete?: unknown; zipBytes?: unknown } | null {
  try {
    const row = db
      .prepare(
        `SELECT after_json AS afterJson FROM change_log
         WHERE entity = 'backup' AND json_extract(after_json, '$.zipFile') = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(file) as { afterJson: string | null } | undefined;
    return row?.afterJson ? (JSON.parse(row.afterJson) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function backupSummary(db: Database.Database, backupsDir: string): BackupSummary {
  const failure = getLastDailyBackupFailure(db, backupsDir);
  const lastDailyFailure = failure
    ? {
        at: failure.at,
        details:
          backupFailureMessage(Object.assign(new Error(failure.message), { code: failure.code ?? undefined })) ??
          '원인을 알 수 없는 오류입니다. 서버 창(로그)의 [백업] 줄을 확인해 주세요.',
      }
    : null;
  const empty: BackupSummary = {
    count: 0,
    latest: null,
    latestBytes: null,
    latestAt: null,
    latestIncomplete: false,
    latestDb: null,
    latestFull: null,
    latestCompleteFull: null,
    lastDailyFailure,
  };
  if (!fs.existsSync(backupsDir)) return empty;
  // 임시 이름(.tmp-…)은 다 쓰기 전 파일이라 세지 않는다
  const infos: (BackupFileInfo & { mtimeMs: number; full: boolean })[] = [];
  for (const f of fs.readdirSync(backupsDir)) {
    const isDb = /^app-\d{8}\.db$/.test(f) || /^backup-.*\.zip$/.test(f);
    const isFull = /^full-backup-.*\.zip$/.test(f);
    if (!isDb && !isFull) continue;
    try {
      const st = fs.statSync(path.join(backupsDir, f));
      infos.push({ file: f, bytes: st.size, at: new Date(st.mtimeMs).toISOString(), mtimeMs: st.mtimeMs, full: isFull });
    } catch {
      /* 읽는 사이 지워진 파일 */
    }
  }
  if (infos.length === 0) return empty;
  infos.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const plain = (i: BackupFileInfo): BackupFileInfo => ({ file: i.file, bytes: i.bytes, at: i.at });
  const fullInfo = (i: BackupFileInfo): FullBackupInfo => {
    const log = fullBackupLog(db, i.file);
    const missingCount = typeof log?.missingCount === 'number' ? log.missingCount : null;
    const corruptCount = typeof log?.corruptCount === 'number' ? log.corruptCount : null;
    // 크기 기록이 없는 오래된 백업은 ZIP 목록만 확인한다
    let problem: FullBackupProblem | null = null;
    if (typeof log?.zipBytes === 'number' && log.zipBytes !== i.bytes) problem = 'size_changed';
    else if (!zipDirectoryIntact(path.join(backupsDir, i.file))) problem = 'not_zip';
    else if (!log) problem = 'no_record';
    const complete =
      problem === null &&
      !/-incomplete\.zip$/.test(i.file) &&
      log?.complete !== false &&
      !(missingCount != null && missingCount > 0) &&
      !(corruptCount != null && corruptCount > 0);
    return { ...plain(i), complete, problem, missingCount, corruptCount };
  };
  const latest = infos[0]!;
  const fulls = infos.filter((i) => i.full);
  const latestDb = infos.find((i) => !i.full);
  const latestFull = fulls[0] ? fullInfo(fulls[0]) : null;
  // 완전한 것이 나올 때까지만 최신부터 확인한다(확인마다 ZIP 목록을 읽는다)
  let latestCompleteFull: BackupFileInfo | null = latestFull?.complete ? latestFull : null;
  for (let k = 1; k < fulls.length && !latestCompleteFull; k++) {
    if (fullInfo(fulls[k]!).complete) latestCompleteFull = fulls[k]!;
  }
  return {
    count: infos.length,
    latest: latest.file,
    latestBytes: latest.bytes,
    latestAt: latest.at,
    latestIncomplete:
      latest.full && latestFull?.file === latest.file && !latestFull.complete && latestFull.problem !== 'no_record',
    latestDb: latestDb ? plain(latestDb) : null,
    latestFull,
    latestCompleteFull: latestCompleteFull ? plain(latestCompleteFull) : null,
    lastDailyFailure,
  };
}

/**
 * 백업 실패 이유 → 관리자에게 보일 문장. 알려진 원인(ZIP 형식 한계, 저장 공간, 쓰기 권한)이 아니면 null
 * (그때는 공통 오류 처리가 '서버 오류'로 답하고 서버 창에 원문을 남긴다).
 */
export function backupFailureMessage(err: unknown): string | null {
  if (err instanceof BackupError) return err.message;
  if (isStorageFull(err)) {
    return '저장 공간이 부족해 백업을 만들지 못했습니다. 오래된 백업을 정리하거나 저장 공간을 확보해 주세요.';
  }
  if (isPermissionError(err)) {
    return '백업 폴더에 쓸 권한이 없어 백업을 만들지 못했습니다. 서버 PC에서 data 폴더의 권한을 확인해 주세요.';
  }
  return null;
}

/** 백업 라우트의 오류 처리: 알려진 원인은 500 과 이유(details), 그 밖은 공통 오류 처리로 */
function sendBackupFailure(err: unknown, res: Response, next: NextFunction): void {
  const message = backupFailureMessage(err);
  if (!message) {
    next(err);
    return;
  }
  console.error('[백업 실패]', err);
  res.status(500).json({ error: 'backup_failed', details: message });
}

export function createAdminRouter(db: Database.Database, deps: AdminRouterDeps): Router {
  const router = Router();

  // 즉시 백업 번들 — DB 스냅샷 + 파일 매니페스트 ZIP
  router.post('/backup', (req, res, next) => {
    try {
      const bundle = createBackupBundle(db, deps.backupsDir, deps.filesDir);
      logChange(db, {
        actorId: req.user?.id ?? null,
        actorKind: 'user',
        entity: 'backup',
        entityId: 0,
        action: 'create',
        after: { zipFile: bundle.zipFile, zipBytes: bundle.zipBytes, manifest: bundle.manifest },
      });
      res.json({ ok: true, ...bundle });
    } catch (err) {
      sendBackupFailure(err, res, next);
    }
  });

  // 전체 백업(PDF 포함) — 몇 분 걸릴 수 있어 동시 실행은 막는다(라우터 인스턴스 로컬 플래그)
  let fullBackupRunning = false;
  router.post('/backup/full', async (req, res, next) => {
    if (fullBackupRunning) {
      res.status(409).json({
        error: 'backup_in_progress',
        details: '이미 전체 백업이 진행 중입니다. 잠시 후 다시 시도하세요.',
      });
      return;
    }
    fullBackupRunning = true;
    try {
      const bundle = await createFullBackupBundle(db, deps.backupsDir, deps.filesDir);
      logChange(db, {
        actorId: req.user?.id ?? null,
        actorKind: 'user',
        entity: 'backup',
        entityId: 0,
        action: 'create',
        after: {
          kind: 'full',
          zipFile: bundle.zipFile,
          zipBytes: bundle.zipBytes,
          fileCount: bundle.fileCount,
          missingCount: bundle.missingCount,
          corruptCount: bundle.corruptCount,
          complete: bundle.complete,
        },
      });
      // ZIP 은 만들어졌지만 원본이 빠졌거나 손상됐으면 ok 가 아니다(complete:false, 이름 -incomplete)
      res.json({ ...bundle, ok: bundle.complete });
    } catch (err) {
      sendBackupFailure(err, res, next);
    } finally {
      fullBackupRunning = false;
    }
  });

  // 무결성 점검 즉시 실행(저장 파일 내용의 SHA-256 대조 포함: 파일이 많으면 수십 초)
  router.post('/integrity/run', async (_req, res, next) => {
    try {
      res.json(await runAndPersistFull(db, deps.filesDir));
    } catch (err) {
      next(err);
    }
  });

  // [원본 다시 올리기]: 저장된 파일과 내용이 똑같은 파일만 받아 제자리에 되살린다(디스크 스트리밍, 파일 하나씩)
  const tmpDir = path.join(deps.filesDir, 'tmp');
  const tmpStorage = multer.diskStorage({
    destination: uploadTmpDestination(tmpDir),
    filename: (_req, _file, cb) => cb(null, `up-${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`),
  });
  router.post('/files/restore', (req, res, next) => {
    let fileName = '';
    const upload = multer({
      storage: tmpStorage,
      // 저장한 파일 가운데 가장 큰 것보다 큰 파일은 같은 내용일 수 없으므로 끝까지 받지 않는다
      limits: { fileSize: largestStoredFile(db) + 1, files: 1 },
      fileFilter: (_req, file, cb) => {
        fileName = decodeFileName(file.originalname);
        cb(null, true);
      },
    }).single('file');
    const notStored = (): void => {
      res.status(404).json({
        error: 'not_stored',
        details: `'${fileName}'은(는) 저장된 파일 가운데 내용이 같은 것이 없어 받지 않았습니다. 올린 뒤에 고친 파일이거나 이름만 같은 파일일 수 있습니다.`,
      });
    };
    upload(req, res, (err: unknown) => {
      const tmpFile = req.file?.path;
      void (async () => {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return notStored();
        if (err) throw err;
        if (!tmpFile) {
          res.status(400).json({ error: 'validation', details: '파일이 없습니다.' });
          return;
        }
        const r = await restoreStoredFile(db, {
          filesDir: deps.filesDir,
          tmpFile,
          sha256: await sha256OfFile(tmpFile),
          actorId: req.user?.id ?? null,
        });
        if (!r) return notStored();
        res.json({ ok: true, fileName, ...r });
      })()
        .catch((e: unknown) => {
          if (!sendIfCannotStore(res, e, '저장 파일 되살리기')) next(e);
        })
        .finally(() => {
          if (tmpFile) fs.rm(tmpFile, { force: true }, () => {});
        });
    });
  });

  // 마지막 무결성 결과 (없으면 즉석 실행 후 보존)
  router.get('/integrity', async (_req, res, next) => {
    try {
      res.json(getLastIntegrityResult(db) ?? (await runAndPersistFull(db, deps.filesDir)));
    } catch (err) {
      next(err);
    }
  });

  // 대시보드 요약
  router.get('/status', (_req, res, next) => {
    try {
      const integrity = getLastIntegrityResult(db);
      res.json({
        disk: diskUsage(deps.dataDir),
        backups: backupSummary(db, deps.backupsDir),
        integrity: integrity ? { ok: integrity.ok, checkedAt: integrity.checkedAt } : null,
        config: { port: config.port, dataDir: deps.dataDir, maxPdfMB: config.maxPdfMB },
        timeZone: describeTimeZone(),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
