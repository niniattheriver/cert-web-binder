// 세션 주기 청소(setInterval) 안에서 DB 오류가 나도 서버 프로세스가 죽지 않아야 한다 (SR-02).
// 다른 연결(명령행 도구, DB 열람 도구, 백신의 파일 잠금 등)이 쓰기 잠금을 busy timeout 보다 오래 쥐거나
// 디스크가 가득 차 DELETE 가 실패하는 순간 10분 주기 청소가 돌면, 잡지 않은 예외로 프로세스가 끝났다.
// 자식 프로세스에서 재현한다: 실제 마이그레이션 DB + SqliteSessionStore(청소 100ms) + 다른 연결이 쓰기 잠금을 1.5초 쥔다.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const BETTER_SQLITE3 = createRequire(import.meta.url).resolve('better-sqlite3');
/** 자식 스크립트의 import 에 적을 file:// 주소: Windows 의 절대 경로(C:\...)는 ESM import 가 받지 않는다 */
const importUrl = (file: string): string => JSON.stringify(pathToFileURL(file).href);

describe('세션 주기 청소의 DB 오류', () => {
  it('청소 중 SQLITE_BUSY 가 나도 프로세스가 죽지 않고, 실패는 기록만 한다', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-sesscrash-'));
    const script = path.join(tmpDir, 'child.ts');
    fs.writeFileSync(
      script,
      `
import Database from ${importUrl(BETTER_SQLITE3)};
import { openDatabase } from ${importUrl(path.join(here, '..', 'db', 'migrate.ts'))};
import { SqliteSessionStore } from ${importUrl(path.join(here, 'session-store.ts'))};
const file = ${JSON.stringify(path.join(tmpDir, 'app.db'))};
openDatabase(file).close();
const db = new Database(file, { timeout: 200 }); // 서버는 기본 5000ms. 시험을 빨리 끝내려고 줄였다
db.pragma('journal_mode = WAL');
const store = new SqliteSessionStore(db, { cleanupIntervalMs: 100 });
const other = new Database(file);
other.exec('BEGIN IMMEDIATE'); // 다른 연결의 쓰기 잠금
setTimeout(() => {
  other.exec('COMMIT');
  store.stopCleanup();
  console.log('ALIVE');
  process.exit(0);
}, 1500);
`,
    );
    const r = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: path.join(here, '..', '..'),
      encoding: 'utf8',
      timeout: 60_000,
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (r.status !== 0) console.log('[재현] 자식 프로세스 stderr:\n' + r.stderr.split('\n').slice(0, 12).join('\n'));
    expect(r.stdout).toContain('ALIVE');
    expect(r.status).toBe(0);
    // 실패는 조용히 삼키지 않고 운영 로그에 남긴다
    expect(r.stderr).toContain('만료 세션 정리 실패');
  }, 90_000);
});
