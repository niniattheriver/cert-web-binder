// 서버 로그 줄 앞의 시각(g6 SR-10): Windows 실행 창과 서비스 로그(WinSW)에는 시각이 붙지 않아 백업, 업로드 실패가
// 언제 났는지 알 수 없었다. console.log/info/warn/error 의 줄 앞에 로컬 시각을 붙인다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installLogTimestamps, logStamp } from './log-time.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function fakeConsole() {
  const lines: { method: string; args: unknown[] }[] = [];
  const c = {
    log: (...args: unknown[]) => lines.push({ method: 'log', args }),
    info: (...args: unknown[]) => lines.push({ method: 'info', args }),
    warn: (...args: unknown[]) => lines.push({ method: 'warn', args }),
    error: (...args: unknown[]) => lines.push({ method: 'error', args }),
  };
  return { c, lines };
}

describe('로그 시각', () => {
  it('로컬 시각을 YYYY-MM-DD HH:mm:ss 로 쓴다', () => {
    expect(logStamp(new Date(2026, 11, 21, 3, 4, 5))).toBe('2026-12-21 03:04:05');
  });

  it('log, info, warn, error 의 첫 글자열 앞에 시각을 붙이고 나머지 인자(오류 객체 등)는 그대로 둔다', () => {
    const { c, lines } = fakeConsole();
    installLogTimestamps(c as unknown as Console, () => new Date(2026, 11, 21, 3, 0, 0));
    const err = new Error('database or disk is full');
    c.error('[백업] 실패:', err);
    c.log('[백업] app-20261221.db (1.0MB)');
    c.warn({ a: 1 });
    c.info('%s 건', 3);
    expect(lines[0]).toEqual({ method: 'error', args: ['2026-12-21 03:00:00 [백업] 실패:', err] });
    expect(lines[1]!.args).toEqual(['2026-12-21 03:00:00 [백업] app-20261221.db (1.0MB)']);
    expect(lines[2]!.args).toEqual(['2026-12-21 03:00:00', { a: 1 }]);
    expect(lines[3]!.args).toEqual(['2026-12-21 03:00:00 %s 건', 3]);
  });

  it('두 번 설치해도 시각은 한 번만 붙는다', () => {
    const { c, lines } = fakeConsole();
    installLogTimestamps(c as unknown as Console, () => new Date(2026, 11, 21, 3, 0, 0));
    installLogTimestamps(c as unknown as Console, () => new Date(2026, 11, 21, 3, 0, 0));
    c.log('한 줄');
    expect(lines[0]!.args).toEqual(['2026-12-21 03:00:00 한 줄']);
  });

  it('서버 진입점이 시각 모듈을 맨 먼저 불러온다(ESM 은 import 를 먼저 평가하므로 설정, DB 모듈의 기동 로그에도 붙게)', () => {
    const src = fs.readFileSync(path.join(here, 'index.ts'), 'utf8');
    const firstImport = /^import\s.+$/m.exec(src)?.[0] ?? '';
    expect(firstImport).toBe("import './log-time-install.js';");
  });
});
