// 서버 시간대(V9-CLOCK2027-01): 시간대를 정하지 않은 Docker, Linux 서버(UTC)에서 백업 시각, 파일 이름의 날짜, 엑셀의 시각,
// 첫 주기 연도가 한국 시각과 9시간 어긋나지 않게 Asia/Seoul 로 정한다. 정해 둔 시간대는 바꾸지 않는다.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeTimeZone, installTimeZone, timeZoneLogLine } from './timezone.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const UTC = { zone: 'UTC', offsetMinutes: 0 };
const KST = { zone: 'Asia/Seoul', offsetMinutes: 540 };

let savedTz: string | undefined;
beforeEach(() => {
  savedTz = process.env.TZ;
});
afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
  installTimeZone({}, KST); // 모듈이 기억하는 출처를 처음 상태로
});

/** 정한 뒤의 TZ 와 출처 */
function decide(tz: string | undefined, clock: { zone: string | undefined; offsetMinutes: number }): [string | undefined, string] {
  const env: NodeJS.ProcessEnv = tz === undefined ? {} : { TZ: tz };
  const source = installTimeZone(env, clock);
  return [env.TZ, source];
}

describe('서버 시간대 정하기', () => {
  it('TZ 가 없고 서버 PC 가 UTC 면 Asia/Seoul', () => {
    // Node 가 UTC 를 알리는 이름은 여러 가지다: Docker 'UTC', GMT 설정 '+00:00', 빈 TZ 'Etc/Unknown'
    for (const zone of ['UTC', 'Etc/UTC', 'GMT', '+00:00', 'Etc/Unknown', undefined]) {
      expect(decide(undefined, { zone, offsetMinutes: 0 }), String(zone)).toEqual(['Asia/Seoul', 'default']);
    }
    expect(decide('', { zone: 'Etc/Unknown', offsetMinutes: 0 })).toEqual(['Asia/Seoul', 'default']);
  });

  it('환경변수 TZ 로 정한 시간대는 UTC 라도 그대로 둔다', () => {
    for (const tz of ['UTC', 'Etc/UTC', 'GMT', 'UTC0', 'Etc/GMT']) expect(decide(tz, UTC), tz).toEqual([tz, 'env']);
    expect(decide('America/New_York', { zone: 'America/New_York', offsetMinutes: -300 })).toEqual(['America/New_York', 'env']);
    expect(decide('KST-9', { zone: undefined, offsetMinutes: 540 })).toEqual(['KST-9', 'env']);
  });

  it('UTC 가 아닌 서버 PC 시간대는 그대로 둔다(겨울에 UTC 와 시각이 같은 지역 포함)', () => {
    expect(decide(undefined, KST)).toEqual([undefined, 'system']);
    expect(decide(undefined, { zone: 'Europe/London', offsetMinutes: 0 })).toEqual([undefined, 'system']);
  });

  it('알아볼 수 없는 TZ 값(node 는 UTC 로 바꾼다)은 정하지 않은 것으로 보고, 기동 로그가 그 값을 알린다', () => {
    expect(decide('Korea/Seoul', { zone: undefined, offsetMinutes: 0 })).toEqual(['Asia/Seoul', 'default']);
    expect(timeZoneLogLine()).toContain('Korea/Seoul');
  });

  it('정한 시간대는 이 프로세스의 날짜 함수에 바로 쓰인다', () => {
    process.env.TZ = 'UTC';
    const newYear = new Date('2026-12-31T23:30:00Z');
    expect(newYear.getFullYear()).toBe(2026);
    // TZ 를 정하지 않은 UTC 서버: 읽을 때는 TZ 가 없고, 쓰면 실제 환경변수에 들어간다
    const unset = new Proxy(process.env, {
      get: (t, k) => (k === 'TZ' ? undefined : t[k as string]),
      set: (t, k, v) => ((t[k as string] = v), true),
    });
    expect(installTimeZone(unset)).toBe('default');
    expect([newYear.getFullYear(), newYear.getMonth(), newYear.getDate(), newYear.getHours()]).toEqual([2027, 0, 1, 8]);
    expect(describeTimeZone(newYear)).toEqual({ zone: 'Asia/Seoul', offset: 'UTC+9', source: 'default', now: '2027-01-01 08:30' });
    expect(timeZoneLogLine()).toMatch(/^\[시간대\] Asia\/Seoul \(UTC\+9\): .*UTC.*환경변수 TZ/);
  });

  it('시차를 사람이 읽는 글로 적는다', () => {
    const at = new Date('2026-12-21T00:00:00Z');
    for (const [tz, offset] of [['UTC', 'UTC'], ['Asia/Kolkata', 'UTC+5:30'], ['America/New_York', 'UTC-5']] as const) {
      process.env.TZ = tz;
      installTimeZone();
      expect(describeTimeZone(at)).toMatchObject({ offset, source: 'env' });
    }
  });

  it('서버의 첫 import 가 시간대를 먼저 정해 첫 로그 줄의 시각부터 한국 시각이다', () => {
    // import() 에는 file:// 주소로 준다: Windows 의 절대 경로(C:\...)는 'c:' 주소로 읽혀 거절된다(ERR_UNSUPPORTED_ESM_URL_SCHEME)
    const script = `
      process.env.TZ = 'UTC';
      const real = process.env;
      process.env = new Proxy(real, { get: (t, k) => (k === 'TZ' ? undefined : t[k]), set: (t, k, v) => ((t[k] = v), true) });
      await import(${JSON.stringify(pathToFileURL(path.join(here, 'log-time-install.ts')).href)});
      console.log('첫 줄', new Date().getTimezoneOffset());
    `;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: path.resolve(here, '..'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(r.stderr).toBe('');
    expect(r.stdout).toMatch(/첫 줄 -540/);
    const stamp = r.stdout.slice(0, 16); // 'YYYY-MM-DD HH:mm'
    const kst = new Date(Date.now() + 9 * 3600_000).toISOString().replace('T', ' ');
    expect(Math.abs(Date.parse(`${stamp}:00Z`.replace(' ', 'T')) - Date.parse(`${kst.slice(0, 16)}:00Z`.replace(' ', 'T')))).toBeLessThanOrEqual(120_000);
  }, 30_000);
});
