/**
 * SQLite 연결 (설계서 §1, §2 서두)
 * - better-sqlite3 동기 API, WAL, 외래키 강제.
 * - 기동 시 마이그레이션(PRAGMA user_version 추적) 자동 적용 — 실패하면 여기서 예외로 기동 중단.
 */
import path from 'node:path';
import { dataDir } from '../config.js';
import { openDatabaseWithStatus } from './migrate.js';
import { corruptDbMessage } from './open-failure.js';

export const dbPath = path.join(dataDir, 'app.db');

function openOrExit() {
  try {
    return openDatabaseWithStatus(dbPath);
  } catch (err) {
    const message = corruptDbMessage(err, dbPath);
    if (!message) throw err;
    console.error(`[기동 실패] ${message}`);
    process.exit(1);
  }
}

export const { db, fresh } = openOrExit();
