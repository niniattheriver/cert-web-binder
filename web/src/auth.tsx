/**
 * 인증 컨텍스트 + 라우트 가드 (설계서 §5)
 * - 최초 마운트 시 GET /api/me 로 세션 복원(쿠키 기반).
 * - settings(systemName/orgName)는 비로그인 상태에서도 내려오므로 함께 보관.
 * - RequireAuth: 미로그인 시 /login 으로 이동(원래 경로는 state.from 으로 보존).
 * - 공용 PC: 쿠키는 탭이 함께 쓰므로, 다른 탭의 로그인, 로그아웃 알림을 받거나 이 탭이 다시 보일 때, 서버가 '계정이
 *   바뀌었다'고 답할 때 지금 계정을 다시 확인한다. 다른 계정이면 화면을 잠그고(이 탭의 저장은 서버가 거부한다,
 *   session-guard.ts), 로그아웃됐으면 로그인 화면으로 새로 불러온다.
 * - 로그아웃은 서버가 세션을 끝냈다고 답했을 때만 로그아웃한 화면으로 바꾼다(실패하면 throw).
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { ApiError, apiLogin, apiLogout, apiSetup, fetchMe, type AppSettings, type User } from './api';
import { clearOldCacheOnce } from './old-cache';
import { flushSaves } from './saveQueue';
import {
  announceAuthChange,
  installSessionGuard,
  onAuthChange,
  SESSION_CHANGED_EVENT,
  setTabUser,
} from './session-guard';

installSessionGuard();

/** 로그아웃하기 전에 남은 자동 저장을 이만큼까지 기다린다 */
const LOGOUT_SAVE_WAIT_MS = 3_000;

const DEFAULT_SETTINGS: AppSettings = { orgName: '', systemName: '우수검사실 신임인증 웹 바인더' };

interface AuthContextValue {
  user: User | null;
  settings: AppSettings;
  /** 세션 복원(GET /api/me) 진행 중 여부 */
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  setup: (password: string, code?: string) => Promise<void>;
  logout: () => Promise<void>;
  /** 이 탭이 열린 뒤 다른 탭이나 창에서 로그인한 계정 (있으면 RequireAuth 가 화면을 잠근다) */
  switchedTo: User | null;
  /** 로그아웃하지 못해 AppShell 이 화면을 잠갔는가. 두 잠금 모두 그동안 저장하지 못한 입력 알림을 띄우지 않는다(PRE-16) */
  logoutFailed: boolean;
  setLogoutFailed: (failed: boolean) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * 떼어 낸 근거자료 창(/pane-window)이면 닫는다. 계정이 바뀌거나 로그아웃된 뒤 이전 계정의 문서를 띄운 채 남지 않게 한다.
 * 닫혔으면 true (스크립트가 연 창이 아니면 닫히지 않으므로 부른 쪽이 잠금이나 로그인 화면으로 바꾼다)
 */
function closeIfPaneWindow(): boolean {
  if (!window.location.pathname.startsWith('/pane-window')) return false;
  window.close();
  return window.closed;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<User | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [switchedTo, setSwitchedTo] = useState<User | null>(null);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const userRef = useRef<User | null>(null);

  /** 이 탭의 사용자를 바꾼다. 변경 요청에 붙는 X-Binder-User 도 같이 바뀐다 */
  const setUser = useCallback((u: User | null) => {
    userRef.current = u;
    setTabUser(u?.id ?? null);
    setUserState(u);
  }, []);

  // 지금 로그인 계정을 확인한다: 앱이 뜰 때(세션 복원), 다른 탭의 로그인, 로그아웃 알림, 이 탭이 다시 보일 때, 서버의
  // '계정 바뀜' 응답. 한 번에 하나만 묻고, 답을 받기 전에 알림이 또 오면 그 답은 알림 전의 계정일 수 있어 버리고 다시 묻는다(R2-03)
  const checking = useRef(false);
  const askAgain = useRef(false);
  const recheck = useCallback(() => {
    if (checking.current) {
      askAgain.current = true;
      return;
    }
    checking.current = true;
    const known = userRef.current;
    fetchMe()
      .then((me) => {
        // 다른 탭에서 첫 설정을 마치고 로그인했다면 이 탭도 다음 로그아웃부터 로그인 화면을 보인다.
        if (me.settings) setSettings((prev) => (prev === DEFAULT_SETTINGS || (prev.needsSetup && me.user) ? me.settings : prev));
        // 묻는 사이 이 탭이 스스로 로그인, 로그아웃했을 때도 버린다
        if (askAgain.current || userRef.current !== known) return;
        const now = me.user;
        if (!known) {
          if (now) setUser(now); // 세션 복원. 로그인 화면에 있던 탭은 다른 탭의 로그인을 그대로 따른다
          return;
        }
        if (!now) {
          // 다른 탭에서 로그아웃(또는 세션 만료): 메모리에 남은 문서 내용까지 비우도록 로그인 화면을 새로 불러온다
          if (closeIfPaneWindow()) return;
          window.location.replace('/login');
          return;
        }
        if (now.id !== known.id && closeIfPaneWindow()) return;
        // 다른 계정이면 잠근다. 다시 이 탭의 계정으로 로그인됐으면 잠금을 푼다
        setSwitchedTo(now.id !== known.id ? now : null);
      })
      .catch(() => {
        /* 서버에 닿지 못함: 다음 기회에 다시 확인. 앱이 뜰 때였으면 로그인 화면에서 로그인할 때 오류로 안내한다 */
      })
      .finally(() => {
        checking.current = false;
        if (askAgain.current) {
          askAgain.current = false;
          recheck();
        } else {
          setLoading(false);
        }
      });
  }, [setUser]);

  useEffect(() => recheck(), [recheck]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') recheck();
    };
    const off = onAuthChange(recheck);
    window.addEventListener(SESSION_CHANGED_EVENT, recheck);
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      off();
      window.removeEventListener(SESSION_CHANGED_EVENT, recheck);
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [recheck]);

  // 1.7.1 까지의 버전이 이 브라우저에 남긴 문서 본문과 그림 지우기 (브라우저마다 한 번)
  useEffect(() => {
    if (user) clearOldCacheOnce();
  }, [user]);

  // 시스템 표시명을 브라우저 탭 제목에 반영
  useEffect(() => {
    if (settings.systemName) document.title = settings.systemName;
  }, [settings.systemName]);

  const finishLogin = useCallback(
    (user: User) => {
      setUser(user);
      setSwitchedTo(null);
      announceAuthChange('login');
      // 설정 최신화(기관명 등): 실패해도 무해
      fetchMe()
        .then((me) => {
          if (me.settings) setSettings(me.settings);
        })
        .catch(() => {});
    },
    [setUser],
  );

  const login = useCallback(
    async (username: string, password: string) => finishLogin((await apiLogin(username, password)).user),
    [finishLogin],
  );

  const setup = useCallback(
    async (password: string, code?: string) => {
      try {
        finishLogin((await apiSetup(password, code)).user);
      } catch (err) {
        // 다른 탭이나 PC에서 먼저 만들었다. 로그인 화면으로 돌아간다.
        if (!(err instanceof ApiError && err.status === 409)) throw err;
      }
      setSettings((prev) => ({ ...prev, needsSetup: false, setupLocal: undefined }));
    },
    [finishLogin],
  );

  // 서버가 세션을 끝냈다고 답했을 때만 로그아웃한 화면으로 바꾼다. 실패(연결 끊김 등)는 그대로 throw 해서
  // 부른 쪽이 '로그아웃하지 못했다'고 알리게 한다. 화면만 로그인 화면으로 가면 세션은 살아 있어, 공용 PC 의
  // 다음 사람이 새로 고치면 이전 계정으로 들어간다.
  // 세션이 끝나면 저장도 거부되므로, 입력이 멈추길 기다리던 저장(점수 0.6초, 글 1.5초, 자유형식 문서 1.2초)을 먼저 보낸다
  // (V1-EDIT-06).
  const logout = useCallback(async () => {
    await flushSaves(LOGOUT_SAVE_WAIT_MS);
    await apiLogout();
    setUser(null);
    setSwitchedTo(null);
    announceAuthChange('logout');
  }, [setUser]);

  const value = useMemo<AuthContextValue>(
    () => ({ user, settings, loading, login, setup, logout, switchedTo, logoutFailed, setLogoutFailed }),
    [user, settings, loading, login, setup, logout, switchedTo, logoutFailed],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 는 AuthProvider 내부에서만 사용할 수 있습니다.');
  return ctx;
}

/** 로그인 필수 구간 가드 — 하위 라우트는 <Outlet/> 으로 렌더 */
export function RequireAuth() {
  const { user, loading, switchedTo } = useAuth();
  const location = useLocation();

  if (loading) {
    return <div className="page-status">로그인 상태 확인 중…</div>;
  }
  if (!user) {
    return (
      <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />
    );
  }
  if (switchedTo) return <SessionSwitched was={user} now={switchedTo} />;
  return <Outlet />;
}

/**
 * 다른 탭이나 창에서 다른 계정으로 로그인한 탭: 이전 계정의 화면을 치우고 잠근다.
 * 이 탭의 변경 요청은 서버가 거부하므로(412) 새 계정 이름으로 잘못 기록되지 않는다.
 */
function SessionSwitched({ was, now }: { was: User; now: User }) {
  const { logout } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const logoutAll = async () => {
    setError(null);
    try {
      await logout();
      window.location.replace('/login');
    } catch {
      setError('로그아웃하지 못했습니다. 서버 연결을 확인한 뒤 다시 눌러 주세요.');
    }
  };
  return (
    <div className="login-page" role="alertdialog" aria-labelledby="session-switched-title">
      <div className="login-card">
        <h1 id="session-switched-title" className="login-title">
          로그인 계정이 바뀌었습니다
        </h1>
        <p>
          이 탭은 <b>{was.displayName}</b>({was.username}) 계정으로 열려 있었는데, 다른 탭이나 창에서{' '}
          <b>{now.displayName}</b>({now.username}) 계정으로 로그인했습니다. 이 탭에서 저장하지 않은 내용은 저장되지
          않았습니다.
        </p>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="btn-row">
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
            지금 계정으로 다시 불러오기
          </button>
          <button type="button" className="btn" onClick={() => void logoutAll()}>
            로그아웃
          </button>
        </div>
      </div>
    </div>
  );
}
