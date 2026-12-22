/**
 * 서버 시간대 (V9-CLOCK2027-01)
 * - 자동 백업 시각(매일 03:00), 백업과 내보내기 파일 이름의 날짜, 엑셀의 시각, 자동 버전 이름, 첫 심사 주기의 연도, 로그 시각은
 *   서버 프로세스의 현지 시각으로 만든다. 시간대를 정하지 않은 Docker 이미지와 Linux 서버는 UTC 라 모두 9시간 어긋났다.
 * - 한국 기관이 쓰는 제품이므로, 환경변수 TZ 가 없고 서버 PC 의 시간대도 UTC 면 Asia/Seoul 로 정한다. TZ 로 정한 시간대(UTC
 *   포함)와 UTC 가 아닌 서버 PC 시간대는 그대로 둔다. 알아볼 수 없는 TZ 값은 Node 가 말없이 UTC 로 바꾸므로 없는 것으로 본다.
 * - 날짜 함수보다 먼저 정해야 하므로 index.ts 의 첫 import 인 log-time-install.ts 가 부른다.
 */
import { logStamp } from './log-time.js';

const DEFAULT_TIME_ZONE = 'Asia/Seoul';
const UTC_NAME = /^:?(Etc\/)?(UTC0?|UCT|GMT([+-]?0)?|Greenwich|Universal|Zulu)$/i;

/** env: 환경변수 TZ, system: 서버 PC 설정, default: 정해지지 않아(UTC) 한국 시간으로 */
export type TimeZoneSource = 'env' | 'system' | 'default';

interface Clock {
  /** Node 가 알리는 이름. UTC 도 'UTC', '+00:00'(GMT), 'Etc/Unknown'(빈 TZ), undefined(모르는 TZ)로 다르게 나온다 */
  zone: string | undefined;
  /** UTC 와의 차이(분, 동쪽이 +) */
  offsetMinutes: number;
}

function currentClock(at = new Date()): Clock {
  return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, offsetMinutes: -at.getTimezoneOffset() };
}

let source: TimeZoneSource = 'system';
/** 알아볼 수 없어 쓰지 않은 TZ 값 */
let ignoredTz = '';

/** 서버가 쓸 시간대를 정하고(필요하면 env.TZ 를 채운다) 어디서 온 것인지 돌려준다 */
export function installTimeZone(env: NodeJS.ProcessEnv = process.env, clock: Clock = currentClock()): TimeZoneSource {
  const tz = (env.TZ ?? '').trim();
  // 이름이 지역(Europe/London 등)이면 겨울에 시차가 0 이어도 그 지역 시간대다
  const plainUtc =
    clock.offsetMinutes === 0 &&
    (clock.zone === undefined || clock.zone === '+00:00' || clock.zone === 'Etc/Unknown' || UTC_NAME.test(clock.zone));
  if (UTC_NAME.test(tz)) source = 'env';
  else if (plainUtc) source = 'default';
  else source = tz ? 'env' : 'system';
  ignoredTz = source === 'default' ? tz : '';
  if (source === 'default') env.TZ = DEFAULT_TIME_ZONE;
  return source;
}

export interface TimeZoneInfo {
  zone: string;
  /** 'UTC+9' 처럼 */
  offset: string;
  source: TimeZoneSource;
  /** 서버의 현지 시각 'YYYY-MM-DD HH:mm' */
  now: string;
}

/** 지금 쓰는 시간대 (운영 점검 화면) */
export function describeTimeZone(at = new Date()): TimeZoneInfo {
  const clock = currentClock(at);
  const min = Math.abs(clock.offsetMinutes);
  const hours = `${Math.floor(min / 60)}${min % 60 ? `:${String(min % 60).padStart(2, '0')}` : ''}`;
  return {
    zone: clock.zone ?? process.env.TZ ?? 'UTC',
    offset: min === 0 ? 'UTC' : `UTC${clock.offsetMinutes > 0 ? '+' : '-'}${hours}`,
    source,
    now: logStamp(at).slice(0, 16),
  };
}

/** 기동 로그 한 줄 */
export function timeZoneLogLine(): string {
  const { zone, offset } = describeTimeZone();
  const head = `[시간대] ${zone} (${offset})`;
  if (source === 'env') return `${head}: 환경변수 TZ`;
  if (source === 'system') return `${head}: 서버 PC 설정`;
  const why = ignoredTz ? `환경변수 TZ 의 값 "${ignoredTz}" 을 알아볼 수 없고` : '환경변수 TZ 가 없고';
  return `${head}: ${why} 서버 PC의 시간대가 UTC라 한국 시간으로 정했습니다. 다른 시간대를 쓰려면 환경변수 TZ 를 정하세요(예: TZ=Asia/Tokyo).`;
}
