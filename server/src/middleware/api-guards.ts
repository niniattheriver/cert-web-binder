/**
 * /api 공통 방어 (index.ts 에서 라우터보다 먼저 단다)
 *
 * - noStoreApiResponses: API 응답은 브라우저 캐시에 저장하지 않는다(Cache-Control: private, no-store). 로그인해야 받는
 *   응답(문서 내용, 그림, 파일)이 공용 PC 의 브라우저 캐시에 남으면, 로그아웃이나 세션 만료 뒤에도 같은 PC 의 다음 사람이
 *   서버를 거치지 않고 열 수 있다. 라우트가 필요하면 덮어쓴다.
 * - rejectCrossOriginWrites: 다른 출처에서 보낸 변경 요청(CSRF)을 거부한다. 세션 쿠키는 SameSite=Lax 라 다른 사이트에서는
 *   실리지 않지만, 같은 사이트의 다른 출처(같은 서버의 다른 포트, 같은 상위 도메인의 다른 내부 서비스)에서는 실린다.
 *   multipart 업로드와 본문 없는 POST 는 사전 요청(preflight) 없이 바로 가므로 서버가 출처를 확인해야 한다.
 *   Sec-Fetch-Site 가 있으면 그것을 보고(same-origin, none 만 통과), 없으면 Origin 을 요청 주소(Host, 프록시의
 *   X-Forwarded-Host)와 대조한다. 기본 배포(http://내부망IP)는 보안 연결이 아니라 브라우저가 Sec-Fetch-Site 를 보내지
 *   않으므로 Origin 대조가 주 방어선이다. 둘 다 없는 요청(서버 도구, 시험)은 통과시킨다: 브라우저는 다른 출처로 보내는
 *   변경 요청에 Origin 을 반드시 붙인다.
 *   Host 를 바꾸고 X-Forwarded-Host 도 주지 않는 http 프록시(nginx 의 기본 proxy_pass) 뒤에서는 우리 화면의 요청도 Origin
 *   대조가 어긋난다(V8-AUTH-01). 그래서 화면이 변경 요청마다 붙이는 X-Binder-Request 도 우리 화면의 증거로 받는다: 다른
 *   출처의 페이지는 사전 요청을 허락받아야만 이 헤더를 붙일 수 있고, 이 서버는 허락하지 않는다. 그러므로 이 서버에 CORS
 *   허용(Access-Control-Allow-*)을 추가하면 안 된다. 거부는 서버 창에 Origin 과 Host 를 함께 남겨 프록시 설정을 찾게 한다.
 * - rejectStaleTabWrites: 화면이 아는 로그인 사용자(X-Binder-User)와 지금 세션의 사용자가 다르면 변경 요청을 거부한다.
 *   쿠키는 탭이 함께 쓰므로, 다른 탭에서 로그아웃하고 다른 계정으로 로그인하면 이전 탭의 저장이 새 계정 이름으로
 *   기록됐다(공용 PC). 헤더가 없는 요청은 통과시킨다.
 */
import type { Express, Request, RequestHandler } from 'express';
import { isIPv4, isIPv6, SocketAddress } from 'node:net';
import os from 'node:os';
import { TRUST_PROXY_HINT } from '../config.js';
import { createLogThrottle } from '../log-throttle.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via'];

/** IPv6 표기를 통일하고 IPv4를 나타내는 ::ffff: 접두어를 뗀다. */
function normalizedIp(address: string | undefined): string | undefined {
  if (!address) return undefined;
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return undefined;
  return new SocketAddress({ address, family: 'ipv6' }).address.replace(/^::ffff:/, '');
}

function loopback(ip: string): boolean {
  return ip === '::1' || (isIPv4(ip) && ip.startsWith('127.'));
}

/** 이름과 포트만 받는다. 사용자 정보, 경로, 여러 출처가 섞인 값은 거부한다. */
function serverHost(host: string | undefined, local: string | undefined): boolean {
  const match = /^(?:\[([a-f\d:.]+)\]|([\w.-]+))(?::(\d{1,5}))?$/i.exec(host ?? '');
  if (!match || Number(match[3]) > 65535) return false;
  if (match[1] && !isIPv6(match[1])) return false; // 대괄호는 IPv6 주소에만 쓴다.
  const name = match[2]?.toLowerCase();
  if (name === 'localhost' || name === os.hostname().toLowerCase()) return true;
  const ip = normalizedIp(match[1] ?? name);
  return !!ip && (loopback(ip) || ip === local);
}

/** 첫 관리자 설정만의 조건. 프록시가 정하는 req.ip나 화면 요청 표시를 신뢰하지 않는다. */
export function isSetupLocal(req: Request): boolean {
  const remote = normalizedIp(req.socket.remoteAddress);
  const local = normalizedIp(req.socket.localAddress);
  if (!remote || (!loopback(remote) && remote !== local)) return false;
  if (PROXY_HEADERS.some((key) => req.headers[key] !== undefined)) return false;
  if (!serverHost(req.headers.host, local)) return false;
  const origin = req.headers.origin;
  return origin === undefined || serverHost(/^https?:\/\/(.+)$/i.exec(origin)?.[1], local);
}

/** 화면이 변경 요청에 붙이는 '이 탭이 아는 로그인 사용자 id' 헤더 (web/src/session-guard.ts) */
export const SESSION_USER_HEADER = 'X-Binder-User';
/** 화면이 모든 변경 요청에 붙이는 '웹 바인더 화면이 보냈다'는 고정 헤더, 값은 '1' (web/src/session-guard.ts) */
export const APP_REQUEST_HEADER = 'X-Binder-Request';

/** 같은 Origin, Host 짝의 거부는 10분에 한 번, 짝이 많아도 10분에 20줄까지만 남긴다 */
const REFUSAL_LOG_INTERVAL_MS = 10 * 60_000;
const REFUSAL_LOG_MAX = 20;

export function noStoreApiResponses(): RequestHandler {
  return (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  };
}

/** 'host[:port]' 를 출처의 scheme 기준으로 정규화(소문자, 기본 포트 생략). 해석할 수 없으면 null */
function normalizeHost(scheme: string, host: string): string | null {
  try {
    return new URL(`${scheme}//${host.trim()}`).host;
  } catch {
    return null;
  }
}

/** Origin 이 요청을 받은 주소(Host 또는 프록시가 알려 준 X-Forwarded-Host)와 같은 출처인지 */
function originMatchesRequest(origin: string, req: Request): boolean {
  let o: URL;
  try {
    o = new URL(origin); // 'null' 같은 불투명 출처는 여기서 예외
  } catch {
    return false;
  }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  const candidates: string[] = [];
  const host = req.get('Host');
  if (host) candidates.push(host);
  // 프록시 뒤에서는 Host 가 내부 주소로 바뀔 수 있다. X-Forwarded-Host 는 브라우저가 다른 출처로 보내는 요청에
  // 붙일 수 없는 헤더라(사전 요청이 필요) 공격 페이지가 위조할 수 없다
  const fwd = req.get('X-Forwarded-Host');
  if (fwd) candidates.push(fwd.split(',')[0]!);
  return candidates.some((h) => normalizeHost(o.protocol, h) === o.host);
}

/**
 * config.json 의 trustProxy 를 홉 수로 적은 설치에 시작할 때 알릴 문장, 알릴 것이 없으면 null (V8-AUTH-04).
 * 홉 수는 '바로 앞에서 접속한 쪽은 프록시다' 라는 뜻이다. 앱 포트에 직접 접속한 사람도 프록시로 믿으므로, 그 사람이 적은
 * X-Forwarded-For 가 로그인 시도 제한이 세는 주소가 된다. 프록시의 주소로 적으면 그 주소에서 온 것만 믿는다.
 * 따옴표로 감싼 숫자("1")는 Express 가 주소 0.0.0.1 로 읽어 아무도 믿지 않는다. 켜지기는 하므로 알리기만 한다.
 */
export function trustProxyWarning(trustProxy: boolean | number | string | undefined): string | null {
  if (typeof trustProxy === 'string' && /^\s*\d+\s*$/.test(trustProxy)) {
    return `config.json 의 trustProxy 에 적은 "${trustProxy.trim()}" 은 따옴표 때문에 홉 수가 아니라 주소로 읽혀, 어떤 프록시도 믿지 않습니다. ${TRUST_PROXY_HINT}`;
  }
  if (typeof trustProxy !== 'number' || trustProxy < 1) return null;
  return (
    `config.json 의 trustProxy 가 홉 수(${trustProxy})입니다. 프록시를 거치지 않고 웹 바인더 포트에 직접 접속한 사람이 X-Forwarded-For 로 ` +
    '주소를 지어내, 로그인 시도 제한을 피하거나 다른 PC 의 로그인을 제한에 걸리게 할 수 있습니다. 홉 수 대신 프록시의 주소를 적으세요. ' +
    TRUST_PROXY_HINT
  );
}

/**
 * config.json 의 trustProxy 를 Express 에 넣고 null. Express 가 주소로 읽지 못하는 값(호스트 이름, 'IP:포트', 빈 문자열)이면
 * 영어 TypeError 대신 고치는 방법을 담은 문장을 돌려준다.
 */
export function applyTrustProxy(app: Express, trustProxy: boolean | number | string): string | null {
  try {
    app.set('trust proxy', trustProxy);
    return null;
  } catch {
    return `config.json의 trustProxy 값(${JSON.stringify(trustProxy)})을 주소로 읽을 수 없습니다. ${TRUST_PROXY_HINT}`;
  }
}

/** 거부한 요청의 Origin 과 서버가 받은 Host (주소의 물음표 뒤와 쿠키는 싣지 않는다) */
function logRefusal(req: Request, throttle: (key: string) => number | null): void {
  const show = (name: string): string => (req.get(name) ?? '없음').slice(0, 200);
  const addresses = `Origin ${show('Origin')}, 받은 Host ${show('Host')}, X-Forwarded-Host ${show('X-Forwarded-Host')}`;
  if (throttle(addresses) === null) return;
  console.warn(
    `[요청 거부] 웹 바인더 화면이 보낸 것으로 확인되지 않은 변경 요청을 막았습니다: ${req.method} ${req.baseUrl}${req.path} ` +
      `(${addresses}, Sec-Fetch-Site ${show('Sec-Fetch-Site')}). Origin 이 직원이 여는 주소인데 받은 Host 가 다르면 앞단 ` +
      '프록시가 주소를 바꾸는 것입니다. 원래 주소를 넘기게 설정하세요(nginx: proxy_set_header Host $http_host;).',
  );
}

export function rejectCrossOriginWrites(): RequestHandler {
  const throttle = createLogThrottle(REFUSAL_LOG_INTERVAL_MS, REFUSAL_LOG_MAX);
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const site = req.get('Sec-Fetch-Site');
    const origin = req.get('Origin');
    let ok: boolean;
    if (site !== undefined) ok = site === 'same-origin' || site === 'none';
    else if (origin !== undefined) ok = originMatchesRequest(origin, req) || req.get(APP_REQUEST_HEADER) === '1';
    else ok = true;
    if (ok) return next();
    logRefusal(req, throttle);
    res.status(403).json({
      error: 'cross_site',
      details:
        '웹 바인더 화면이 보낸 요청인지 확인할 수 없어 처리하지 않았습니다. 화면을 새로 고친 뒤(F5) 다시 하세요. 계속 같으면 ' +
        '관리자에게 알리세요: 웹 바인더 앞의 프록시가 접속 주소(Host)를 바꾸고 있을 수 있습니다.',
    });
  };
}

/** 세션 미들웨어 뒤에 단다 */
export function rejectStaleTabWrites(): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const claimed = req.get(SESSION_USER_HEADER);
    if (claimed === undefined) return next();
    // 로그인, 로그아웃은 어느 탭에서든 할 수 있다(로그아웃은 권한을 줄이기만 한다)
    if (req.path === '/auth/login' || req.path === '/auth/logout') return next();
    const actual = req.session?.userId;
    if (actual === undefined) return next(); // 로그인 안 됨: 뒤의 권한 검사가 401
    if (String(actual) === claimed.trim()) return next();
    res.status(412).json({
      error: 'session_user_changed',
      details:
        '이 탭이 열린 뒤 다른 탭이나 창에서 로그인 계정이 바뀌어 저장하지 않았습니다. 화면을 다시 불러온 뒤 지금 계정으로 다시 하세요.',
    });
  };
}
