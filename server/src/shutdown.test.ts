// 종료 신호 처리(g6 SR-07): Windows 실행 창 닫기(SIGHUP), Ctrl+Break(SIGBREAK)도 Ctrl+C(SIGINT), 서비스 중지(SIGTERM)처럼
// 새 연결을 닫고, 진행 중 백업의 임시 파일을 지우고, DB 를 닫아(WAL 체크포인트) 끝내는지.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installShutdownHandlers, shutdownSignals } from './shutdown.js';

const here = path.dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  vi.useRealTimers();
});

function fakeProc(platform: string) {
  const em = new EventEmitter() as EventEmitter & { exit: ReturnType<typeof vi.fn>; platform: string };
  em.exit = vi.fn();
  em.platform = platform;
  return em;
}

function setup(platform = 'win32', closeImmediately = true) {
  const proc = fakeProc(platform);
  const order: string[] = [];
  let closeCb: (() => void) | undefined;
  const server = {
    close: vi.fn((cb?: () => void) => {
      order.push('server.close');
      closeCb = cb;
      if (closeImmediately) cb?.();
    }),
  };
  const db = { close: vi.fn(() => order.push('db.close')) };
  const cleanup = vi.fn(() => order.push('cleanup'));
  const logs: string[] = [];
  proc.exit.mockImplementation((code: number) => order.push(`exit(${code})`));
  installShutdownHandlers({
    server,
    db,
    cleanup,
    proc: proc as unknown as Pick<NodeJS.Process, 'on' | 'exit' | 'platform'>,
    log: (m) => logs.push(m),
  });
  return { proc, server, db, cleanup, order, logs, finishClose: () => closeCb?.() };
}

describe('종료 신호', () => {
  it('Windows 에서는 SIGINT, SIGTERM 에 더해 SIGHUP(창 닫기), SIGBREAK(Ctrl+Break)도 받는다', () => {
    expect(shutdownSignals('win32')).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']);
    expect(shutdownSignals('linux')).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
    const { proc } = setup('win32');
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) expect(proc.listenerCount(s)).toBe(1);
    const posix = setup('darwin');
    expect(posix.proc.listenerCount('SIGHUP')).toBe(1);
    expect(posix.proc.listenerCount('SIGBREAK')).toBe(0);
  });

  it('창을 닫으면(SIGHUP) 진행 중 작업 정리, 연결 닫기, DB 닫기 뒤 종료 코드 0', () => {
    const t = setup('win32');
    t.proc.emit('SIGHUP');
    expect(t.order).toEqual(['cleanup', 'server.close', 'db.close', 'exit(0)']);
    expect(t.logs[0]).toContain('SIGHUP');
  });

  it('신호가 거듭 와도 한 번만 정리한다', () => {
    const t = setup('win32');
    t.proc.emit('SIGBREAK');
    t.proc.emit('SIGHUP');
    t.proc.emit('SIGINT');
    expect(t.db.close).toHaveBeenCalledTimes(1);
    expect(t.server.close).toHaveBeenCalledTimes(1);
  });

  it('열린 연결 때문에 연결 닫기가 늦어도 3초 뒤 DB 를 닫고(WAL 체크포인트) 끝낸다: Windows 는 창을 닫은 뒤 5초면 강제로 끝낸다', () => {
    vi.useFakeTimers();
    const t = setup('win32', false);
    t.proc.emit('SIGHUP');
    expect(t.db.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(t.order).toEqual(['cleanup', 'server.close', 'db.close', 'exit(0)']);
    // 늦게 연결 닫기가 끝나도 DB 를 두 번 닫지 않는다
    t.finishClose();
    expect(t.db.close).toHaveBeenCalledTimes(1);
  });

  it('정리나 DB 닫기가 실패해도 종료는 계속한다', () => {
    const proc = fakeProc('linux');
    installShutdownHandlers({
      server: { close: (cb?: () => void) => cb?.() },
      db: {
        close: () => {
          throw new Error('이미 닫힘');
        },
      },
      cleanup: () => {
        throw new Error('잠김');
      },
      proc: proc as unknown as Pick<NodeJS.Process, 'on' | 'exit' | 'platform'>,
      log: () => undefined,
    });
    proc.emit('SIGTERM');
    expect(proc.exit).toHaveBeenCalledWith(0);
  });

  it('서버 진입점이 이 처리기를 설치하고(진행 중 백업 임시 파일 정리 포함) SIGINT, SIGTERM 만 따로 받지 않는다', () => {
    const src = fs.readFileSync(path.join(here, 'index.ts'), 'utf8');
    expect(src).toContain('installShutdownHandlers({ server, db, cleanup: removeInProgressBackupTemps })');
    expect(src).not.toMatch(/process\.on\('SIG/);
  });
});
