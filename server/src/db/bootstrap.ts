/**
 * 최초 기동 시드: 계정이 없으면 브라우저에서 관리자를 만든다.
 * 데모와 시험은 ADMIN_INITIAL_PASSWORD 로 바로 만든다.
 * 주기와 기관 설정 기본값은 첫 로그인 전에도 준비한다.
 */
import type Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { ensureSetupCode, removeSetupCode, setupCodeFile } from '../setup-code.js';
import { logChange } from './change-log.js';

/** 이전 버전의 초기 비밀번호 안내 파일. 비밀번호를 바꿀 때까지 안내한다. */
export function initialAdminPasswordFile(dataDir: string): string {
  return path.join(dataDir, 'initial-admin-password.txt');
}

export function needsSetup(db: Database.Database): boolean {
  return !db.prepare('SELECT 1 FROM user LIMIT 1').get();
}

/** 호출하는 쪽의 쓰기 트랜잭션 안에서 첫 계정과 이력을 함께 만든다. */
export function createInitialAdmin(db: Database.Database, password: string) {
  const info = db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active)
     VALUES ('admin', ?, '관리자', 'admin', 1)`,
  ).run(bcrypt.hashSync(password, 10));
  const id = Number(info.lastInsertRowid);
  logChange(db, {
    actorKind: 'system',
    entity: 'user',
    entityId: id,
    action: 'create',
    after: { username: 'admin', role: 'admin' },
  });
  return { id, username: 'admin', displayName: '관리자', role: 'admin' } as const;
}

// 서버를 두 번 켜도 설치 번호 준비와 계정 생성이 서로 끼어들지 않도록 먼저 쓰기 잠금을 잡는다.
export function ensureBootstrapData(db: Database.Database, dataDir: string): void {
  db.transaction(() => seedOnce(db, dataDir)).immediate();
}

function seedOnce(db: Database.Database, dataDir: string): void {
  const now = new Date().toISOString();

  // 1) 첫 관리자 설정 준비
  const empty = needsSetup(db);
  const envPw = process.env.ADMIN_INITIAL_PASSWORD;
  if (empty && envPw) {
    createInitialAdmin(db, envPw);
    console.log('[초기 설정] admin 계정 생성, 비밀번호는 ADMIN_INITIAL_PASSWORD 환경변수 값입니다.');
  }
  if (empty && !envPw) ensureSetupCode(setupCodeFile(dataDir));
  else removeSetupCode(setupCodeFile(dataDir));

  // 2) active 주기 시드
  const cycleCount = (db.prepare('SELECT COUNT(*) AS n FROM cycle').get() as { n: number }).n;
  if (cycleCount === 0) {
    const year = new Date().getFullYear();
    const name = `${year}년 심사`;
    const info = db
      .prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES (?, 'active', ?, ?)`)
      .run(name, year, now);
    logChange(db, {
      actorKind: 'system',
      entity: 'cycle',
      entityId: Number(info.lastInsertRowid),
      action: 'create',
      after: { name, status: 'active', year },
    });
    console.log(`[초기 설정] 감사 주기 생성: ${name}`);
  }
  // 현재 주기 고정 — 미래 연도 주기를 만들어도 현재 주기가 조용히 바뀌지 않도록 id를 설정에 고정
  const activeCycle = db
    .prepare(`SELECT id FROM cycle WHERE status = 'active' ORDER BY id DESC LIMIT 1`)
    .get() as { id: number } | undefined;
  if (activeCycle) {
    db.prepare(`INSERT OR IGNORE INTO app_setting (key, value) VALUES ('activeCycleId', ?)`).run(
      String(activeCycle.id),
    );
  }

  // 3) 기관 설정 기본값 (있으면 무시 — 기관명 하드코딩 금지, 관리 화면에서 수정)
  const insertSetting = db.prepare('INSERT OR IGNORE INTO app_setting (key, value) VALUES (?, ?)');
  insertSetting.run('systemName', '우수검사실 신임인증 웹 바인더');
  insertSetting.run('orgName', '');
  insertSetting.run('attachmentMaxMB', '200'); // 문항 첨부 파일당 상한 (Phase 2 — 재기동 없이 변경 가능)
}
