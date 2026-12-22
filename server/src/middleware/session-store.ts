/**
 * better-sqlite3 세션 스토어 (설계서 §5)
 * - session 테이블(001_init.sql)에 sid/sess(JSON)/expire(epoch ms) 저장.
 * - 만료 세션은 조회 시 걸러내고, 주기 청소(기본 10분)로 물리 삭제한다.
 * - now 주입은 테스트용(만료 검증).
 */
import type Database from 'better-sqlite3';
import session from 'express-session';
import { createLogThrottle } from '../log-throttle.js';
import { isStorageFull } from './storage-error.js';

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000; // 12시간 유휴 만료
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const TOUCH_LOG_INTERVAL_MS = 10 * 60 * 1000;

interface SessionRow {
  sid: string;
  sess: string;
  expire: number;
}

export interface SqliteSessionStoreOptions {
  /** 청소 주기(ms). 0이면 주기 청소 비활성(테스트용). */
  cleanupIntervalMs?: number;
  /** 현재 시각 함수 주입(테스트용) */
  now?: () => number;
}

export class SqliteSessionStore extends session.Store {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly timer: ReturnType<typeof setInterval> | null = null;
  private readonly touchLog = createLogThrottle(TOUCH_LOG_INTERVAL_MS, 1);

  constructor(db: Database.Database, options: SqliteSessionStoreOptions = {}) {
    super();
    this.db = db;
    this.now = options.now ?? Date.now;
    const interval = options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS;
    if (interval > 0) {
      // 청소 실패(다른 연결이 쓰기 잠금을 오래 쥠, 디스크 부족 등)는 기록만 하고 다음 주기에 다시 한다.
      // 타이머 콜백의 예외는 잡는 곳이 없어 서버 프로세스가 끝나기 때문이다.
      this.timer = setInterval(() => {
        try {
          this.cleanupExpired();
        } catch (err) {
          console.error('[세션] 만료 세션 정리 실패(다음 주기에 다시 시도):', (err as Error).message);
        }
      }, interval);
      this.timer.unref?.();
    }
  }

  /** 세션의 만료 시각(epoch ms) 계산 — cookie.maxAge 우선, 없으면 기본 12h */
  private expireAt(sess: session.SessionData): number {
    const maxAge = sess.cookie?.maxAge;
    const ttl = typeof maxAge === 'number' ? maxAge : DEFAULT_TTL_MS;
    return this.now() + ttl;
  }

  override get(
    sid: string,
    callback: (err?: unknown, session?: session.SessionData | null) => void,
  ): void {
    try {
      const row = this.db
        .prepare('SELECT sid, sess, expire FROM session WHERE sid = ?')
        .get(sid) as SessionRow | undefined;
      if (!row) return callback(undefined, null);
      if (row.expire <= this.now()) {
        this.db.prepare('DELETE FROM session WHERE sid = ?').run(sid);
        return callback(undefined, null);
      }
      callback(undefined, JSON.parse(row.sess) as session.SessionData);
    } catch (err) {
      callback(err);
    }
  }

  override set(
    sid: string,
    sess: session.SessionData,
    callback?: (err?: unknown) => void,
  ): void {
    try {
      this.db
        .prepare(
          `INSERT INTO session (sid, sess, expire) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire`,
        )
        .run(sid, JSON.stringify(sess), this.expireAt(sess));
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  override destroy(sid: string, callback?: (err?: unknown) => void): void {
    try {
      this.db.prepare('DELETE FROM session WHERE sid = ?').run(sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  /**
   * rolling 세션의 유휴 만료 연장. 요청마다 돌므로, 디스크가 가득 차 연장하지 못한 것은 요청의 실패로 넘기지 않는다:
   * 응답은 이미 정상으로 나갔고 세션은 앞서 받은 만료 시각까지 그대로 쓰인다(V7-OPS-05)
   */
  override touch(
    sid: string,
    sess: session.SessionData,
    callback?: (err?: unknown) => void,
  ): void {
    try {
      this.db
        .prepare('UPDATE session SET expire = ? WHERE sid = ?')
        .run(this.expireAt(sess), sid);
      callback?.();
    } catch (err) {
      if (!isStorageFull(err)) return callback?.(err);
      if (this.touchLog('touch') !== null) {
        console.warn(
          '[저장 공간 부족] 로그인 유지 시간을 늘리지 못하고 있습니다(화면은 그대로 쓸 수 있음). 서버 PC의 저장 공간을 확보하세요.',
        );
      }
      callback?.();
    }
  }

  override length(callback: (err?: unknown, length?: number) => void): void {
    try {
      const row = this.db
        .prepare('SELECT COUNT(*) AS n FROM session WHERE expire > ?')
        .get(this.now()) as { n: number };
      callback(undefined, row.n);
    } catch (err) {
      callback(err);
    }
  }

  override clear(callback?: (err?: unknown) => void): void {
    try {
      this.db.prepare('DELETE FROM session').run();
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  /** 만료 세션 물리 삭제. @returns 삭제 행 수 */
  cleanupExpired(): number {
    const info = this.db.prepare('DELETE FROM session WHERE expire <= ?').run(this.now());
    return info.changes;
  }

  /** 주기 청소 타이머 중지(테스트·종료 시) */
  stopCleanup(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
