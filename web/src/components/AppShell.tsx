/**
 * 앱 셸(설계서 §4): 상단 메뉴와 검색, 사용자 메뉴, 콘텐츠 영역.
 * 열람자에게는 편집용 메뉴(인증문항, 확인 필요)를 숨긴다.
 * 전역 단축키: Ctrl+K(또는 ⌘K), 입력창 밖에서의 / → 옴니박스 열기.
 */
import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { fetchReviewBadge } from '../api-phase1';
import { useAuth } from '../auth';
import type { Role } from '../api';
import { isEmptyScope, scopeFromLocation, scopeQuery, yearHref, type CycleRef } from '../cycleScope';
import { withParen } from '../util';
import ChangePasswordModal from './ChangePasswordModal';
import Omnibox from './Omnibox';
import Icon from './Icon';

function roleLabel(role: Role | undefined): string {
  switch (role) {
    case 'admin':
      return '관리자';
    case 'editor':
      return '편집자';
    case 'viewer':
      return '열람자';
    default:
      return '';
  }
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable;
}

/** 연도 대시보드, 문항 목록과 상세, 자유문서는 '인증심사' 소속 */
function navActive(menu: string, pathname: string): boolean {
  switch (menu) {
    case '/':
      return (
        pathname === '/' ||
        pathname.startsWith('/y/') ||
        pathname.startsWith('/c/') ||
        pathname.startsWith('/q/') ||
        pathname.startsWith('/rich/')
      );
    default:
      return pathname === menu || pathname.startsWith(`${menu}/`);
  }
}

export default function AppShell() {
  const { user, settings, logout, logoutFailed, setLogoutFailed } = useAuth();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [omniOpen, setOmniOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [reviewCount, setReviewCount] = useState(0);
  /** 배지가 센 주기: 지금 보는 연도가 따로 있으면 그 연도 (메뉴가 그 연도 확인 필요로 간다) */
  const [reviewCycle, setReviewCycle] = useState<CycleRef | null>(null);
  // 지금 보는 화면의 연도 (/y/:year, /c/:id, /q/:id, ?year=): 배지와 '확인 필요' 메뉴가 따른다 (cycle-scope-4)
  const viewScope = scopeFromLocation(pathname, search);
  const viewScopeKey = scopeQuery(viewScope);
  const viewScopeRef = useRef(viewScope);
  viewScopeRef.current = viewScope;
  // 사용자 메뉴(사람 아이콘) 드롭다운 — 외부 클릭/Esc 로 닫힘
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  // 로그아웃 요청이 실패하면(logoutFailed) 화면을 잠그고 다시 시도하게 한다(세션이 살아 있으므로 로그인 화면으로 가지 않는다)
  const [loggingOut, setLoggingOut] = useState(false);
  const userMenuRef = useRef<HTMLDivElement | null>(null);

  const canEdit = user?.role === 'editor' || user?.role === 'admin';

  useEffect(() => {
    if (!userMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setUserMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onEsc);
    };
  }, [userMenuOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOmniOpen(true);
        return;
      }
      // 입력창 밖에서만 / 반응
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target)) {
        e.preventDefault();
        setOmniOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 검수 큐 미처리 배지: 경로를 옮길 때와 확인 필요 건수가 바뀌는 처리 뒤(review:changed: 확인 필요 화면의 확정,
  // 근거의 새 위치 지정과 연결 해제, 새 버전 업로드) 갱신.
  // pathname만 의존하면 /review에 머무는 동안 해소해도 배지가 stale하게 남는다(⑩).
  // 지금 보는 연도의 수를 센다(그 연도 확인 필요 목록과 같은 수, 연도 화면 밖이나 주기가 없는 연도에서는 현재 주기).
  useEffect(() => {
    if (!canEdit) return;
    let alive = true;
    let last = 0; // 잇달아 처리하면 마지막 요청의 수만 쓴다
    const refresh = (): void => {
      const n = ++last;
      fetchReviewBadge(viewScopeRef.current)
        .then((r) => {
          if (!alive || n !== last) return;
          setReviewCount(r.total);
          setReviewCycle(r.cycle ?? null);
        })
        .catch(() => {
          // 모르면 배지를 지운다: 앞 화면(다른 연도)의 수와 연도를 남기지 않는다(V3-CYCLE-04)
          if (!alive || n !== last) return;
          setReviewCount(0);
          setReviewCycle(null);
        });
    };
    refresh();
    window.addEventListener('review:changed', refresh);
    return () => {
      alive = false;
      window.removeEventListener('review:changed', refresh);
    };
  }, [canEdit, pathname, viewScopeKey]);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await logout();
    } catch {
      setLogoutFailed(true);
      setLoggingOut(false);
      return;
    }
    // 로그인 화면을 새로 불러온다: 메모리에 남은 문서 내용(렌더 모델 캐시 등)까지 비운다(공용 PC)
    window.location.replace('/login');
  };

  if (logoutFailed) {
    return (
      <div className="login-page" role="alertdialog" aria-labelledby="logout-failed-title">
        <div className="login-card">
          <h1 id="logout-failed-title" className="login-title">
            로그아웃하지 못했습니다
          </h1>
          <p>
            서버에 연결하지 못해 로그아웃을 마치지 못했습니다. 아직 <b>{user?.displayName}</b> 계정으로 로그인되어
            있어, 이대로 두면 이 PC의 다음 사람이 새로 고침만으로 이 계정을 쓸 수 있습니다.
          </p>
          <p>서버 PC와 네트워크 연결을 확인한 뒤 [다시 로그아웃]을 눌러 주세요.</p>
          <div className="btn-row">
            <button type="button" className="btn btn-primary" disabled={loggingOut} onClick={() => void handleLogout()}>
              {loggingOut ? '로그아웃 중…' : '다시 로그아웃'}
            </button>
            <button type="button" className="btn" disabled={loggingOut} onClick={() => setLogoutFailed(false)}>
              닫고 계속 쓰기
            </button>
          </div>
        </div>
      </div>
    );
  }

  const menus: { to: string; label: string; badge?: number }[] = [
    { to: '/', label: '인증심사' },
    ...(canEdit ? [{ to: '/import', label: '인증문항' }] : []),
    { to: '/docs', label: '근거자료' },
    { to: '/summary', label: '결과 요약' },
  ];
  // 연도 화면에서는 그 연도의 확인 필요로 (배지 수와 같은 목록)
  const reviewTo = !isEmptyScope(viewScope) && reviewCycle ? yearHref('/review', reviewCycle) : '/review';
  if (canEdit) menus.push({ to: reviewTo, label: '확인 필요', badge: reviewCount });
  menus.push({ to: '/org', label: '기관 정보' });
  menus.push({ to: '/guide', label: '사용 안내' });

  return (
    <div className="app-shell">
      <header className="topbar">
        <Link to="/" className="topbar-brand">
          {settings.systemName || '우수검사실 신임인증 웹 바인더'}
        </Link>
        <nav className="topbar-nav" aria-label="주 메뉴">
          {menus.map((m) => (
            <Link
              key={m.label}
              to={m.to}
              className={'topbar-nav-link' + (navActive(m.to.split('?')[0]!, pathname) ? ' is-active' : '')}
            >
              {m.label}
              {m.badge != null && m.badge > 0 && (
                <span
                  className="nav-badge"
                  title={`${m.label === '확인 필요' && reviewCycle ? `${reviewCycle.name} ` : ''}미처리 ${m.badge}건`}
                >
                  {m.badge > 99 ? '99+' : m.badge}
                </span>
              )}
            </Link>
          ))}
        </nav>
        <button
          type="button"
          className="omni-trigger"
          onClick={() => setOmniOpen(true)}
          title="검색(Ctrl+K 또는 /)"
        >
          <Icon name="search" size={15} />
          <span className="omni-trigger-text">번호 또는 검색어</span>
          <kbd className="omni-trigger-kbd">Ctrl+K</kbd>
        </button>
        {/* 사용자 메뉴 — 사람 아이콘 하나로 통합 (계정 관리·비밀번호 변경·로그아웃) */}
        <div className="user-menu" ref={userMenuRef}>
          <button
            type="button"
            className={'user-menu-btn' + (userMenuOpen ? ' is-open' : '')}
            onClick={() => setUserMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
            aria-label="사용자 메뉴"
            title={withParen(user?.displayName ?? '', roleLabel(user?.role))}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="8" r="4" fill="currentColor" />
              <path d="M4 20c0-3.6 3.6-6 8-6s8 2.4 8 6" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" fill="none" />
            </svg>
          </button>
          {userMenuOpen && (
            <div className="user-menu-pop" role="menu">
              <div className="user-menu-head">
                <span className="topbar-username">{user?.displayName}</span>
                <span className="role-chip">{roleLabel(user?.role)}</span>
              </div>
              {user?.role === 'admin' && (
                <button
                  type="button"
                  className="user-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setUserMenuOpen(false);
                    navigate('/admin');
                  }}
                >
                  운영 점검(백업, 자료 점검)
                </button>
              )}
              {user?.role === 'admin' && (
                <button
                  type="button"
                  className="user-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setUserMenuOpen(false);
                    navigate('/users');
                  }}
                >
                  사용자 계정 관리
                </button>
              )}
              <button
                type="button"
                className="user-menu-item"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  setPwOpen(true);
                }}
              >
                비밀번호 변경
              </button>
              <button
                type="button"
                className="user-menu-item"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  void handleLogout();
                }}
              >
                로그아웃
              </button>
            </div>
          )}
        </div>
      </header>
      <main className="app-content">
        <Outlet />
      </main>
      <Omnibox open={omniOpen} onClose={() => setOmniOpen(false)} />
      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}
    </div>
  );
}
