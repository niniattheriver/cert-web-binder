/**
 * 공용 PC 에서 탭마다 다른 계정이 섞이지 않게 하는 장치 (서버: server/src/middleware/api-guards.ts)
 *
 * 쿠키는 탭이 함께 쓰므로, 한 탭에서 로그아웃하고 다른 계정으로 로그인하면 앞서 열어 둔 탭의 저장이 새 계정 이름으로
 * 기록됐다. 그래서
 * - 이 화면이 아는 로그인 사용자 id 를 같은 출처 /api 로 가는 변경 요청(GET, HEAD 외)마다 X-Binder-User 로 붙인다.
 *   fetch 를 한 곳에서 감싸므로 api*.ts 의 요청 함수, FormData 업로드, keepalive 요청이 모두 같은 규칙을 따른다.
 *   로그인 전의 요청까지 모든 변경 요청에는 X-Binder-Request 도 붙인다: Host 를 바꾸는 프록시 뒤에서도 서버가 이 화면의
 *   요청임을 확인하는 표시다(V8-AUTH-01). 변경 요청을 fetch 가 아닌 길(form 전송, sendBeacon)로 보내면 이 표시가 빠진다.
 * - 서버가 412 session_user_changed(계정이 바뀌어 저장하지 않음)로 답하면 SESSION_CHANGED_EVENT 를 알린다.
 *   auth.tsx 가 받아 지금 로그인 계정을 다시 확인하고 화면을 잠근다.
 * - 로그인, 로그아웃을 다른 탭에 알린다(BroadcastChannel). 받은 탭도 지금 계정을 다시 확인한다.
 * - 모든 요청이 지나는 곳이므로, 보내는 시간이 서버의 한도를 넘어 끊긴 요청(408)의 문구도 여기서 정한다(tooSlowResponse).
 */

/** 이 탭이 아는 로그인 사용자 (null 이면 헤더를 붙이지 않는다) */
let tabUserId: number | null = null;

export function setTabUser(id: number | null): void {
  tabUserId = id;
}

export const SESSION_USER_HEADER = 'X-Binder-User';
export const APP_REQUEST_HEADER = 'X-Binder-Request';
/** 서버가 '이 탭의 계정이 바뀌었다'고 답했을 때 window 에 보내는 이벤트 */
export const SESSION_CHANGED_EVENT = 'binder:session-changed';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isSameOriginApi(url: string): boolean {
  try {
    const u = new URL(url, window.location.href);
    return u.origin === window.location.origin && u.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

/**
 * 보내는 데 5분(Node 의 requestTimeout 기본값)이 넘은 업로드를 서버가 408 로 끊은 응답 대신 쓰는 것. 서버는 본문 없이 끊고,
 * 브라우저는 아직 보내던 중이라 응답을 읽다가 연결 오류가 난다: 그대로 두면 화면에 'Failed to fetch' 만 보인다.
 */
function tooSlowResponse(): Response {
  const details =
    '보내는 데 너무 오래 걸려 서버가 받기를 멈췄습니다. 저장되지 않았습니다. 네트워크가 빠른 자리(유선 연결)에서 다시 하거나, 큰 파일이면 나누어 올리세요.';
  return new Response(JSON.stringify({ error: 'request_timeout', details }), {
    status: 408,
    headers: { 'Content-Type': 'application/json' },
  });
}

let installed = false;

/** window.fetch 를 한 번 감싼다 (앱 시작 때) */
export function installSessionGuard(): void {
  if (installed || typeof window.fetch !== 'function') return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let nextInit = init;
    if (!SAFE_METHODS.has(method) && isSameOriginApi(requestUrl(input))) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set(APP_REQUEST_HEADER, '1');
      if (tabUserId != null) headers.set(SESSION_USER_HEADER, String(tabUserId));
      nextInit = { ...init, headers };
    }
    const res = await original(input, nextInit);
    if (res.status === 408 && isSameOriginApi(requestUrl(input))) return tooSlowResponse();
    if (res.status === 412) {
      // 본문은 부른 쪽이 읽으므로 복사본으로 본다
      res
        .clone()
        .json()
        .then((b: unknown) => {
          if ((b as { error?: unknown } | null)?.error === 'session_user_changed') {
            window.dispatchEvent(new Event(SESSION_CHANGED_EVENT));
          }
        })
        .catch(() => {});
    }
    return res;
  };
}

// ── 다른 탭에 로그인, 로그아웃 알리기 ──
const AUTH_CHANNEL = 'binder-auth';
let channel: BroadcastChannel | null = null;

function authChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  channel ??= new BroadcastChannel(AUTH_CHANNEL);
  return channel;
}

export function announceAuthChange(kind: 'login' | 'logout'): void {
  try {
    authChannel()?.postMessage({ type: kind });
  } catch {
    /* 알림 실패는 무시: 다른 탭은 초점을 얻을 때 다시 확인한다 */
  }
}

/** 다른 탭의 로그인, 로그아웃 알림 받기. 해제 함수를 돌려준다 */
export function onAuthChange(handler: () => void): () => void {
  const ch = authChannel();
  if (!ch) return () => {};
  const listener = () => handler();
  ch.addEventListener('message', listener);
  return () => ch.removeEventListener('message', listener);
}
