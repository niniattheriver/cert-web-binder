/**
 * 인증 라우트 (API 계약)
 * - POST /api/auth/setup  {password,code?} → {user} (첫 관리자만)
 * - POST /api/auth/login  {username,password} → {user} | 401 {error:'invalid_credentials'}
 * - POST /api/auth/logout → {ok:true}
 * - GET  /api/me          → {user|null, settings} (공개 — 로그인 화면이 시스템명을 표시해야 함)
 */
import type Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { dataDir } from '../config.js';
import { createInitialAdmin, initialAdminPasswordFile, needsSetup } from '../db/bootstrap.js';
import { logChange } from '../db/change-log.js';
import { deleteInitialAdminPasswordFile, destroyUserSessions } from '../db/password.js';
import { getSettings } from '../db/settings.js';
import { isSetupLocal } from '../middleware/api-guards.js';
import { loadSessionUser, requireAuth, type AuthUser } from '../middleware/auth.js';
import { SESSION_COOKIE_NAME } from '../middleware/session.js';
import { removeSetupCode, verifySetupCode } from '../setup-code.js';

// 길이 상한은 계정을 만들 때의 규칙과 같다(아이디 50자, 비밀번호 200자: routes/users.ts). 넘는 입력은 실패 기록에
// 들어가기 전에 400 으로 돌려보낸다. 상한이 없으면 아주 긴 아이디마다 실패 기록 키로 메모리에 남는다.
const loginSchema = z.object({
  username: z.string().min(1).max(50),
  password: z.string().min(1).max(200),
});

const setupSchema = z.object({
  password: z.string().min(8).max(200),
  code: z.unknown().optional(),
});
// 로그인은 빈 아이디를 받지 않으므로 설치 번호 실패만 따로 셀 수 있다.
const SETUP_KEY = '';

// ── 로그인 시도 제한 (무차별 대입 완화) ──
// 사용자명+IP 조합으로 연속 실패를 세고, 임계 초과 시 잠금 시간 동안 429 를 반환한다.
// 프로세스 메모리 기반(내부망 단일 프로세스 전제) — 재기동 시 초기화되는 것은 허용 범위.
const LOGIN_FAIL_LIMIT = 5;
const LOGIN_LOCK_MS = 60 * 1000;
interface FailState { count: number; lockedUntil: number }
const loginFails = new Map<string, FailState>();

function loginFailKey(username: string, ip: string | undefined): string {
  return `${username}|${ip ?? '?'}`;
}

/** 잠금 중이면 남은 ms, 아니면 0. 잠금이 만료된 항목은 카운터를 리셋(삭제)해 새로 5회를 부여한다. */
export function loginLockRemaining(username: string, ip: string | undefined, now = Date.now()): number {
  const key = loginFailKey(username, ip);
  const st = loginFails.get(key);
  if (!st) return 0;
  if (st.lockedUntil > now) return st.lockedUntil - now;
  if (st.lockedUntil !== 0) loginFails.delete(key); // 잠금 만료 → 실패 카운터 리셋
  return 0;
}

export function recordLoginFailure(username: string, ip: string | undefined, now = Date.now()): void {
  const key = loginFailKey(username, ip);
  const prev = loginFails.get(key);
  // 잠금이 만료된 채 남은 항목은 새 시도로 취급(카운터 리셋)
  const st = prev && !(prev.lockedUntil !== 0 && prev.lockedUntil < now) ? prev : { count: 0, lockedUntil: 0 };
  st.count += 1;
  if (st.count >= LOGIN_FAIL_LIMIT) st.lockedUntil = now + LOGIN_LOCK_MS;
  loginFails.set(key, st);
  // 무한 성장 방지 — 잠금이 만료됐거나 잠긴 적 없는 항목은 전부 정리 대상
  if (loginFails.size > 10_000) {
    for (const [k, v] of loginFails) {
      if (v.lockedUntil < now) loginFails.delete(k);
    }
  }
}

export function clearLoginFailures(username: string, ip: string | undefined): void {
  loginFails.delete(loginFailKey(username, ip));
}

// ── IP 단위 로그인 실패 상한 ──
// 없는 아이디도 bcrypt 비교를 하므로(응답 시간으로 계정 존재를 알 수 없게) 아이디를 바꿔 가며 넣으면 시도마다
// 비교 비용(약 50 ms, 동기)이 든다. 아이디별 잠금은 이를 막지 못하므로 아이디와 무관하게 IP 하나에서 1분 안에
// 30번 틀리면, 마지막 실패에서 1분이 지날 때까지 그 IP 의 시도를 2초에 하나씩만 확인한다(추측은 1분에 30번까지).
// 아예 막지 않는 까닭: 프록시, 공유기, 원격 데스크톱 서버 뒤의 여러 직원은 IP 하나로 보인다. 막으면 남의 실패 때문에
// 맞는 비밀번호까지 거절된다(V8-AUTH-02). 차례가 오면 맞는 비밀번호는 로그인되고, 줄이 길 때만 429 다.
const IP_FAIL_LIMIT = 30;
const IP_FAIL_WINDOW_MS = 60 * 1000;
const IP_SLOW_MS = 60 * 1000;
const IP_TURN_INTERVAL_MS = 2000;
/** 차례가 이보다 멀면 기다리게 하지 않고 429 */
const IP_TURN_MAX_WAIT_MS = 10 * 1000;
interface IpFailState { count: number; windowStart: number; slowUntil: number; nextTurnAt: number }
const ipLoginFails = new Map<string, IpFailState>();

/** 이 IP 의 시도가 기다릴 ms (0 이면 바로). 기다리는 줄이 길어 받지 않으면 null */
export function takeIpLoginTurn(ip: string | undefined, now = Date.now()): number | null {
  const st = ipLoginFails.get(ip ?? '?');
  if (!st || st.slowUntil <= now) return 0;
  const at = Math.max(now, st.nextTurnAt);
  if (at - now > IP_TURN_MAX_WAIT_MS) return null;
  st.nextTurnAt = at + IP_TURN_INTERVAL_MS;
  return at - now;
}

export function recordIpLoginFailure(ip: string | undefined, now = Date.now()): void {
  const key = ip ?? '?';
  const prev = ipLoginFails.get(key);
  if (prev && prev.slowUntil > now) {
    prev.slowUntil = now + IP_SLOW_MS; // 계속 틀리는 동안에는 계속 천천히
    return;
  }
  // 창이 지났거나 천천히 받기가 끝난 항목은 새로 센다
  const fresh = !prev || prev.slowUntil !== 0 || now - prev.windowStart > IP_FAIL_WINDOW_MS;
  const st = fresh ? { count: 0, windowStart: now, slowUntil: 0, nextTurnAt: 0 } : prev;
  st.count += 1;
  if (st.count >= IP_FAIL_LIMIT) {
    st.slowUntil = now + IP_SLOW_MS;
    console.warn(
      `[로그인 제한] ${key} 에서 1분 안에 로그인을 ${IP_FAIL_LIMIT}번 실패했습니다. 마지막 실패에서 1분이 지날 때까지 이 주소의 ` +
        `로그인은 ${IP_TURN_INTERVAL_MS / 1000}초에 하나씩 확인합니다. 이 주소의 PC에서 누가 계속 틀리는지 확인하세요. 웹 바인더 앞에 ` +
        '프록시가 있어 여러 PC가 이 주소로 보이면, config.json 의 trustProxy 에 프록시 주소를 적어야 PC마다 따로 셉니다.',
    );
  }
  ipLoginFails.set(key, st);
  if (ipLoginFails.size > 10_000) {
    for (const [k, v] of ipLoginFails) {
      if (v.slowUntil < now && now - v.windowStart > IP_FAIL_WINDOW_MS) ipLoginFails.delete(k);
    }
  }
}

// ── 비밀번호 변경의 현재 비밀번호 확인 제한 ──
// 공용 PC 에 남은 로그인 화면을 얻은 사람이 현재 비밀번호를 무제한으로 맞혀 보지 못하게, 로그인과 같은 규칙
// (연속 5회 실패 → 60초 잠금)을 사용자별로 둔다. 로그인 실패 기록과는 따로 센다.
const pwChangeFails = new Map<number, FailState>();

function pwChangeLockRemaining(userId: number, now = Date.now()): number {
  const st = pwChangeFails.get(userId);
  if (!st) return 0;
  if (st.lockedUntil > now) return st.lockedUntil - now;
  if (st.lockedUntil !== 0) pwChangeFails.delete(userId); // 잠금 만료 → 실패 카운터 리셋
  return 0;
}

function recordPwChangeFailure(userId: number, now = Date.now()): void {
  const prev = pwChangeFails.get(userId);
  const st = prev && !(prev.lockedUntil !== 0 && prev.lockedUntil < now) ? prev : { count: 0, lockedUntil: 0 };
  st.count += 1;
  if (st.count >= LOGIN_FAIL_LIMIT) st.lockedUntil = now + LOGIN_LOCK_MS;
  pwChangeFails.set(userId, st);
}

/** 없는 아이디, 비활성, 만료 계정의 로그인에도 bcrypt 비교를 한 번 하게 하는 비교 대상(실제 계정과 같은 비용 10) */
const DUMMY_PW_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

export { deleteInitialAdminPasswordFile, destroyUserSessions };

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8, '새 비밀번호는 8자 이상이어야 합니다.').max(200),
});

/** 라우터 옵션 — initialPwFile 을 명시 주입한 경우에만 초기 비밀번호 파일 자동 삭제가 동작한다(opt-in).
 *  기본값을 두지 않는 이유: 테스트가 admin 비밀번호 변경을 실호출하므로, 기본 경로 삭제로 구현하면
 *  테스트 실행이 개발 장비의 실파일을 지운다. 실서버(index.ts)에서만 경로를 주입한다. */
export interface AuthRouterOpts {
  initialPwFile?: string;
  setupCodeFile?: string;
}

interface LoginUserRow {
  id: number;
  username: string;
  pw_hash: string;
  display_name: string;
  role: AuthUser['role'];
  expires_at: string | null;
  active: number;
}

/** 로그인과 첫 설정 모두 세션을 새로 만들어 세션 고정 공격을 막는다. */
function startSession(
  req: Request, res: Response, next: NextFunction, user: AuthUser, passwordIsCurrent?: () => boolean,
): void {
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId = user.id;
    req.session.save((saveErr) => {
      if (saveErr) return next(saveErr);
      // 비밀번호를 확인한 뒤 서버 PC에서 복구가 끝났다면, 뒤늦게 저장한 세션도 쿠키를 보내기 전에 없앤다.
      if (passwordIsCurrent && !passwordIsCurrent()) {
        return req.session.destroy((err) => {
          if (err) return next(err);
          res.status(401).json({ error: 'invalid_credentials' });
        });
      }
      res.json({ user });
    });
  });
}

export function createAuthRouter(db: Database.Database, opts: AuthRouterOpts = {}): Router {
  const router = Router();

  // 번호 파일이 이미 지워졌어도 두 번째 요청에는 항상 409로 답한다.
  const setup = db.transaction((req: Request) => {
    if (!needsSetup(db)) return { status: 409, error: 'already_setup' };
    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, error: 'validation', details: '비밀번호는 8자 이상 200자 이하로 입력하세요.' };
    }
    const { password, code } = parsed.data;
    if (!isSetupLocal(req)) {
      if (code == null || (typeof code === 'string' && !code.trim())) {
        return { status: 403, error: 'setup_code_required', details: '서버 PC에서 열거나 설치 번호를 입력하세요.' };
      }
      const ip = req.socket.remoteAddress;
      const retrySec = Math.ceil(loginLockRemaining(SETUP_KEY, ip) / 1000);
      if (retrySec > 0) {
        return {
          status: 429, error: 'too_many_attempts', retrySec,
          details: `설치 번호를 여러 번 틀렸습니다. ${retrySec}초 후 다시 시도하세요.`,
        };
      }
      if (!opts.setupCodeFile || typeof code !== 'string' || !verifySetupCode(opts.setupCodeFile, code)) {
        recordLoginFailure(SETUP_KEY, ip);
        return { status: 403, error: 'setup_code_invalid', details: '설치 번호가 맞지 않습니다. 서버 PC에서 번호를 확인하세요.' };
      }
      clearLoginFailures(SETUP_KEY, ip);
    }
    return { user: createInitialAdmin(db, password) };
  });

  router.post('/setup', (req, res, next) => {
    // BEGIN IMMEDIATE로 쓰기 잠금을 잡은 뒤 사용자 확인과 생성을 한 번에 한다.
    const result = setup.immediate(req);
    if (!result.user) {
      if (result.retrySec) res.setHeader('Retry-After', String(result.retrySec));
      res.status(result.status).json({ error: result.error, details: result.details });
      return;
    }
    if (opts.setupCodeFile) removeSetupCode(opts.setupCodeFile);
    // 이전 버전이 안내 파일을 쓴 뒤 계정을 만들기 전에 꺼졌다면 그 파일도 이제 쓸 수 없다.
    if (opts.initialPwFile) deleteInitialAdminPasswordFile(opts.initialPwFile);
    startSession(req, res, next, result.user);
  });

  /** 로그인 시도 제한: 아이디 잠금과 IP 의 차례 기다리기. 여기를 지난 요청만 비밀번호를 비교한다 */
  const limitLogin: RequestHandler = (req, res, next) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const { username } = parsed.data;
    res.locals.login = parsed.data;
    const refuse = (retrySec: number, details: string): void => {
      res.setHeader('Retry-After', String(retrySec));
      res.status(429).json({ error: 'too_many_attempts', details });
    };
    /** 이 아이디가 잠겨 있으면 429 로 답하고 true */
    const refuseIfLocked = (): boolean => {
      const lockSec = Math.ceil(loginLockRemaining(username, req.ip) / 1000);
      if (lockSec > 0) refuse(lockSec, `로그인 시도가 너무 많습니다. ${lockSec}초 후 다시 시도하세요.`);
      return lockSec > 0;
    };
    if (refuseIfLocked()) return;
    const waitMs = takeIpLoginTurn(req.ip);
    if (waitMs === null) {
      const retrySec = Math.ceil(IP_TURN_MAX_WAIT_MS / 1000);
      refuse(
        retrySec,
        `같은 네트워크 주소에서 로그인 실패가 많아 로그인을 천천히 받고 있습니다. ${retrySec}초 후 다시 시도하세요. ` +
          '계속되면 관리자에게 알리세요.',
      );
      return;
    }
    if (waitMs === 0) return next();
    setTimeout(() => {
      // 기다리는 사이 연결이 끊겼거나(창을 닫음) 같은 아이디가 잠겼으면 비밀번호를 비교하지 않는다
      if (!res.destroyed && !refuseIfLocked()) next();
    }, waitMs);
  };

  router.post('/login', limitLogin, (req, res, next) => {
    const { username, password } = res.locals.login as z.infer<typeof loginSchema>;

    const row = db
      .prepare(
        'SELECT id, username, pw_hash, display_name, role, expires_at, active FROM user WHERE username = ?',
      )
      .get(username) as LoginUserRow | undefined;

    // 비밀번호 비교를 먼저, 언제나 한 번 한다: 없는 아이디나 비활성, 만료 계정만 비교를 건너뛰면 응답 시간(약 50 ms 차이)으로
    // 계정이 있는지 알 수 있다
    const pwOk = bcrypt.compareSync(password, row?.pw_hash ?? DUMMY_PW_HASH);
    const valid =
      row !== undefined &&
      row.active === 1 &&
      (!row.expires_at || row.expires_at > new Date().toISOString()) &&
      pwOk;

    if (!valid) {
      recordLoginFailure(username, req.ip);
      recordIpLoginFailure(req.ip);
      res.status(401).json({ error: 'invalid_credentials' });
      return;
    }
    clearLoginFailures(username, req.ip);

    const passwordIsCurrent = () => !!db.prepare('SELECT 1 FROM user WHERE id = ? AND pw_hash = ?').get(row.id, row.pw_hash);
    startSession(req, res, next, {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
    }, passwordIsCurrent);
  });

  router.post('/logout', (req, res, next) => {
    req.session.destroy((err) => {
      if (err) return next(err);
      res.clearCookie(SESSION_COOKIE_NAME);
      // 예전 버전이 오래 캐시하게 한 문서 그림, 렌더 모델이 공용 PC 에 남아 있으면 지운다. 브라우저는 보안 연결
      // (https, localhost)에서만 이 헤더를 따른다. http://내부망IP 에서는 무시되므로 운영 안내의 캐시 삭제가 필요하다
      res.setHeader('Clear-Site-Data', '"cache"');
      res.json({ ok: true });
    });
  });

  // 내 비밀번호 변경 — 모든 로그인 사용자. 현재 비밀번호 확인 후 교체(세션 유지).
  router.post('/change-password', requireAuth(db), (req, res) => {
    const parsed = changePasswordSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'validation', details: parsed.error.issues });
      return;
    }
    const me = req.user!;
    const lockMs = pwChangeLockRemaining(me.id);
    if (lockMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(lockMs / 1000)));
      res.status(429).json({
        error: 'too_many_attempts',
        details: `현재 비밀번호를 여러 번 틀렸습니다. ${Math.ceil(lockMs / 1000)}초 후 다시 시도하세요.`,
      });
      return;
    }
    const row = db.prepare('SELECT pw_hash FROM user WHERE id = ?').get(me.id) as
      | { pw_hash: string }
      | undefined;
    if (!row || !bcrypt.compareSync(parsed.data.currentPassword, row.pw_hash)) {
      recordPwChangeFailure(me.id);
      res.status(400).json({ error: 'invalid_current_password', details: '현재 비밀번호가 올바르지 않습니다.' });
      return;
    }
    pwChangeFails.delete(me.id);
    const pwHash = bcrypt.hashSync(parsed.data.newPassword, 10);
    // 비밀번호 교체, 세션 무효화, 변경 이력은 함께 남거나 함께 취소된다
    const changed = db.transaction(() => {
      // 서버 PC에서 그사이 다시 만든 비밀번호를 이전 비밀번호로 덮어쓰지 않는다.
      const result = db.prepare('UPDATE user SET pw_hash = ? WHERE id = ? AND pw_hash = ?').run(pwHash, me.id, row.pw_hash);
      if (!result.changes) return false;
      // 다른 기기·브라우저에 남아 있던 세션은 모두 무효화 (현재 세션만 유지)
      destroyUserSessions(db, me.id, req.sessionID);
      logChange(db, {
        actorId: me.id,
        actorKind: 'user',
        entity: 'user',
        entityId: me.id,
        action: 'change_password', // 값 미기록
      });
      return true;
    })();
    if (!changed) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    // 부트스트랩 admin 계정의 비밀번호가 바뀌면 초기 비밀번호 안내 파일은 더 이상 유효하지 않다(커밋 뒤에만)
    if (opts.initialPwFile && me.username === 'admin') {
      deleteInitialAdminPasswordFile(opts.initialPwFile);
    }
    res.json({ ok: true });
  });

  return router;
}

/** GET /api/me — 미로그인도 접근 가능(user:null), 설정은 항상 반환 */
export function createMeHandler(db: Database.Database, pwFile = initialAdminPasswordFile(dataDir)): RequestHandler {
  return (req, res) => {
    const user = loadSessionUser(db, req);
    const setup = needsSetup(db);
    res.json({
      user,
      settings: {
        ...getSettings(db),
        needsSetup: setup,
        ...(setup ? { setupLocal: isSetupLocal(req) } : {}),
        // 초기 비밀번호 파일이 아직 있으면 로그인 화면이 안내 문구를 띄운다 (최초 설치 UX)
        hasInitialAdminPassword: fs.existsSync(pwFile),
      },
    });
  };
}
