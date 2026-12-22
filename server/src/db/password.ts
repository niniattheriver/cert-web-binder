// 웹 화면과 서버 PC에서 비밀번호를 바꿀 때 같은 세션 정리 규칙을 쓴다.
import type Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import { createInitialAdmin } from './bootstrap.js';
import { logChange } from './change-log.js';

/** 해당 사용자의 세션을 모두 무효화(현재 세션 sid는 예외 가능) */
export function destroyUserSessions(db: Database.Database, userId: number, exceptSid?: string): void {
  if (exceptSid !== undefined) {
    db.prepare("DELETE FROM session WHERE json_extract(sess, '$.userId') = ? AND sid <> ?").run(userId, exceptSid);
  } else {
    db.prepare("DELETE FROM session WHERE json_extract(sess, '$.userId') = ?").run(userId);
  }
}

/** admin 계정의 비밀번호를 바꾼 뒤에만 예전 안내 파일을 지운다. */
export function deleteInitialAdminPasswordFile(pwFile: string): void {
  try {
    if (fs.existsSync(pwFile)) {
      fs.rmSync(pwFile);
      console.log('[안내] 초기 비밀번호 파일을 삭제했습니다(비밀번호 변경 완료).');
    }
  } catch {
    console.warn(`[안내] 초기 비밀번호 파일을 지우지 못했습니다. 직접 지워 주세요: ${pwFile}`);
  }
}

export class ResetError extends Error {}

export function listAdmins(db: Database.Database) {
  const rows = db.prepare(
    `SELECT id, username, display_name, active, expires_at FROM user WHERE role = 'admin' ORDER BY username`,
  ).all() as { id: number; username: string; display_name: string; active: number; expires_at: string | null }[];
  const now = new Date().toISOString();
  return rows.map((r) => ({
    id: r.id, username: r.username, displayName: r.display_name, active: r.active === 1,
    expired: r.expires_at !== null && r.expires_at <= now,
  }));
}

interface Target {
  username: string;
  id: number | null; // 관리자가 한 명도 없어 새로 만드는 경우만 null
}

export function selectAdmin(db: Database.Database, username: string): Target {
  const admins = listAdmins(db);
  const target = admins.find((a) => a.username === username);
  if (target) return { username, id: target.id };
  if (admins.length) throw new ResetError('관리자 목록에 없는 아이디입니다. 아이디를 확인해 주세요.');
  if (username !== 'admin') throw new ResetError('관리자가 없을 때는 admin 계정만 새로 만들 수 있습니다.');
  if (db.prepare("SELECT 1 FROM user WHERE username = 'admin'").get()) {
    throw new ResetError('admin 아이디를 관리자가 아닌 사용자가 쓰고 있어 계정을 만들 수 없습니다. 기존 계정은 그대로 두었습니다.');
  }
  return { username, id: null };
}

export function resetAdminPassword(db: Database.Database, target: Target, password: string): void {
  if (password.length < 8 || password.length > 200) {
    throw new ResetError('새 비밀번호는 8자 이상 200자 이하로 입력해 주세요.');
  }
  // 입력을 기다리는 동안에는 잠그지 않는다. 저장 직전에 권한과 첫 설정 여부를 다시 확인한다.
  db.transaction(() => {
    const { username, id } = selectAdmin(db, target.username);
    if (id !== target.id) throw new ResetError('관리자 계정이 달라졌습니다. 처음부터 다시 실행해 주세요.');
    const userId = id ?? createInitialAdmin(db, password).id;
    if (id !== null) {
      db.prepare(
        `UPDATE user SET pw_hash = ?, active = 1,
           expires_at = CASE WHEN expires_at > ? THEN expires_at END
         WHERE id = ?`,
      ).run(bcrypt.hashSync(password, 10), new Date().toISOString(), id);
    }
    destroyUserSessions(db, userId);
    logChange(db, {
      actorKind: 'system', entity: 'user', entityId: userId, action: 'reset_password',
      after: { username, note: '서버 PC에서 관리자 비밀번호를 다시 만들었습니다.' },
    });
  }).immediate();
}
