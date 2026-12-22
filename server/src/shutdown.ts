/**
 * 종료 신호 처리(g6 SR-07)
 * - SIGINT(Ctrl+C), SIGTERM(서비스 중지)에 더해 SIGHUP(Windows 실행 창 닫기, 터미널 끊김)과 SIGBREAK(Windows
 *   Ctrl+Break)도 받는다. 예전에는 창을 닫으면 정리 없이 끝나 WAL 이 체크포인트되지 않았고(그 상태에서 app.db
 *   하나만 복사하면 최근 변경이 빠진다), 진행 중 전체 백업의 임시 파일이 수백 MB 남았다.
 * - 진행 중 작업의 임시 파일을 지우고(cleanup), 새 연결을 닫고, DB 를 닫은 뒤(WAL 체크포인트) 끝낸다.
 * - 열린 연결 때문에 연결 닫기가 늦으면 graceMs(3초) 뒤에 DB 를 닫고 끝낸다. Windows 는 창을 닫은 뒤 5초
 *   (CTRL_CLOSE_EVENT 의 기본 제한)가 지나면 프로세스를 강제로 끝내므로 그 전에 마친다.
 */
export interface ShutdownDeps {
  server: { close(cb?: (err?: Error) => void): unknown };
  db: { close(): unknown };
  /** 진행 중 작업의 임시 파일 정리 등. 실패해도 종료는 계속한다 */
  cleanup?: () => void;
  /** 시험용 주입(기본 process) */
  proc?: Pick<NodeJS.Process, 'on' | 'exit' | 'platform'>;
  graceMs?: number;
  log?: (msg: string) => void;
}

/** 받을 종료 신호. SIGBREAK 는 Windows 에만 있다 */
export function shutdownSignals(platform: string): NodeJS.Signals[] {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (platform === 'win32') signals.push('SIGBREAK');
  return signals;
}

/** 종료 신호 처리기를 단다. 돌려주는 함수는 같은 정리를 직접 시작한다 */
export function installShutdownHandlers(deps: ShutdownDeps): (signal: string) => void {
  const proc = deps.proc ?? process;
  const graceMs = deps.graceMs ?? 3000;
  const log = deps.log ?? ((m: string) => console.log(m));
  let shuttingDown = false;
  let dbClosed = false;

  const closeDbAndExit = () => {
    if (!dbClosed) {
      dbClosed = true;
      try {
        deps.db.close(); // WAL 체크포인트 후 닫힘
      } catch {
        /* 이미 닫힘 */
      }
    }
    proc.exit(0);
  };

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`[종료] ${signal} 신호를 받아 정리한 뒤 끝냅니다.`);
    try {
      deps.cleanup?.();
    } catch {
      /* 정리 실패는 종료를 막지 않는다(남은 임시 파일은 기동 정리가 지운다) */
    }
    const timer = setTimeout(closeDbAndExit, graceMs); // 열린 연결이 남아도 DB 는 닫고 끝낸다
    timer.unref?.();
    deps.server.close(() => {
      clearTimeout(timer);
      closeDbAndExit();
    });
  };

  for (const signal of shutdownSignals(proc.platform)) proc.on(signal, () => shutdown(signal));
  return shutdown;
}
