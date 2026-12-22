/**
 * 로그인 (설계서 §4 #1)
 * - 사용자가 없으면 관리자 비밀번호를 만들고 바로 들어간다.
 * - 아이디/비밀번호 → POST /api/auth/login. 실패 시 한국어 메시지.
 * - 이미 로그인 상태면 원래 가려던 경로(state.from)로 이동.
 */
import { useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { ApiError } from '../api';
import { useAuth } from '../auth';
import { errorMessage } from '../util';

export default function Login() {
  const { user, settings, loading, login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? '/';

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (loading) return <div className="page-status">로그인 상태 확인 중…</div>;
  if (user) return <Navigate to={from} replace />;
  if (settings.needsSetup) return <Setup />;

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError('아이디와 비밀번호를 입력하세요.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await login(username.trim(), password);
      navigate(from, { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={onSubmit}>
        <h1 className="login-title">{settings.systemName || '우수검사실 신임인증 웹 바인더'}</h1>
        {settings.orgName && <p className="login-org">{settings.orgName}</p>}
        <label className="field">
          <span className="field-label">아이디</span>
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field-label">비밀번호</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
        {error && <div className="form-error" role="alert">{error}</div>}
        <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
          {submitting ? '로그인 중…' : '로그인'}
        </button>
        {settings.hasInitialAdminPassword && (
          <p className="login-hint">
            처음 설치한 서버입니다. 아이디는 <strong>admin</strong>이고, 초기 비밀번호는 서버 PC의{' '}
            <code>data/initial-admin-password.txt</code> 파일에 있습니다. 로그인한 뒤 비밀번호를
            바꾸면 이 파일은 자동으로 지워집니다.
          </p>
        )}
      </form>
    </div>
  );
}

function Setup() {
  const { settings, setup } = useAuth();
  const [needsCode, setNeedsCode] = useState(!settings.setupLocal);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    if (needsCode && !code.trim()) {
      setError('설치 번호를 입력하세요.');
      return;
    }
    if (password.length < 8 || password.length > 200) {
      setError('비밀번호는 8자 이상 200자 이하로 입력하세요.');
      return;
    }
    if (password !== confirm) {
      setError('비밀번호가 서로 다릅니다. 두 칸에 같은 비밀번호를 입력하세요.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await setup(password, needsCode ? code : undefined);
    } catch (err) {
      // 화면을 열 때와 달리 만들기 요청에만 설치 번호가 필요할 수도 있다.
      if (err instanceof ApiError && err.body?.error === 'setup_code_required') setNeedsCode(true);
      setError(err instanceof ApiError && typeof err.body?.details === 'string' ? err.body.details : errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card setup-card" onSubmit={onSubmit}>
        <h1 className="login-title">관리자 비밀번호 만들기</h1>
        <p className="login-org">아이디는 <strong>admin</strong>입니다.</p>
        {needsCode && (
          <>
            <p className="login-hint">
              서버 PC에서 여는 것이 가장 쉽습니다. 여기서 계속하려면 서버 실행 창이나 서버 PC의{' '}
              <code>data/setup-code.txt</code> 파일에서 설치 번호를 확인하세요.
            </p>
            <label className="field">
              <span className="field-label">설치 번호</span>
              <input
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="one-time-code"
                autoFocus
              />
            </label>
          </>
        )}
        <label className="field">
          <span className="field-label">비밀번호</span>
          <input
            type={show ? 'text' : 'password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            placeholder="8자 이상 200자 이하"
            autoFocus={!needsCode}
          />
        </label>
        <label className="field">
          <span className="field-label">비밀번호 확인</span>
          <input
            type={show ? 'text' : 'password'}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
          />
        </label>
        <label className="setup-show">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
          비밀번호 보기
        </label>
        {error && <div className="form-error" role="alert">{error}</div>}
        <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
          {submitting ? '만드는 중…' : '비밀번호 만들고 시작하기'}
        </button>
        <p className="login-hint">
          비밀번호를 잊으면 서버 PC에서 새로 정할 수 있습니다.<br />
          설치 폴더에서 Windows는 <strong>관리자 비밀번호 다시 만들기.bat</strong>를,<br />
          Linux는 <code>reset-admin-password.sh</code>를 실행하세요.<br />
          로그인한 뒤 [사용자 계정 관리]에서 만료일 없는 관리자를 한 명 더 만들어 두세요.
        </p>
      </form>
    </div>
  );
}
