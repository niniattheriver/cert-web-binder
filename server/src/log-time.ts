/**
 * 서버 로그 줄 앞에 시각을 붙인다(g6 SR-10)
 * - Windows 실행 창(start-windows.bat)과 서비스 로그(WinSW, 출력을 그대로 덧붙인다)에는 시각이 붙지 않아,
 *   백업 실패나 업로드 실패가 언제 났는지 알 수 없었다. console.log/info/warn/error 의 첫 글자열 앞에 서버 PC 의
 *   로컬 시각 'YYYY-MM-DD HH:mm:ss' 를 붙인다(systemd journal 은 시각이 두 번 붙지만 해는 없다).
 * - 설치는 log-time-install.ts(부작용 모듈)가 하고, 그것을 index.ts 의 첫 import 로 둔다. ESM 은 import 를 먼저
 *   평가하므로 그래야 설정(config.ts), DB 모듈의 기동 로그에도 붙는다. 이 파일은 함수만 내보낸다(시험에서 부작용 없음).
 * - 작업 스레드(worker)는 console 이 따로라 영향이 없다.
 */
const INSTALLED = Symbol.for('webbinder.logTimestamps');
const METHODS = ['log', 'info', 'warn', 'error'] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 로컬 시각 'YYYY-MM-DD HH:mm:ss' */
export function logStamp(d: Date): string {
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

/** console 의 줄 앞에 시각을 붙인다. 두 번 불러도 한 번만 감싼다 */
export function installLogTimestamps(target: Console = console, now: () => Date = () => new Date()): void {
  const flagged = target as unknown as Record<symbol, boolean>;
  if (flagged[INSTALLED]) return;
  flagged[INSTALLED] = true;
  for (const method of METHODS) {
    const original = target[method].bind(target) as (...args: unknown[]) => void;
    target[method] = (...args: unknown[]) => {
      const stamp = logStamp(now());
      if (typeof args[0] === 'string') original(`${stamp} ${args[0]}`, ...args.slice(1));
      else original(stamp, ...args);
    };
  }
}

