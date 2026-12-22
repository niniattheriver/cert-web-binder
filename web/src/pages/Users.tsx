/**
 * 사용자 계정 관리 /users (v1.5 — admin 전용)
 * 목록 + 생성(초기 비밀번호 1회 표시) + 역할/활성 변경 + 비밀번호 재설정.
 * 하드삭제 없음(비활성화로 이력 보존). 서버가 자기 잠금·마지막 admin 보호를 강제한다.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import {
  createUser,
  fetchUsers,
  patchUser,
  resetUserPassword,
  type ManagedUser,
  type UserRole,
} from '../api-phase1';
import { useAuth } from '../auth';
import { errorMessage, fmtDate } from '../util';

const ROLE_LABEL: Record<UserRole, string> = {
  admin: '관리자',
  editor: '편집자',
  viewer: '열람자',
};

/** 서버 자작 오류 메시지(409 포함)를 우선 노출 */
function apiMessage(e: unknown): string {
  if (e instanceof ApiError && typeof e.body?.details === 'string') return e.body.details;
  return errorMessage(e);
}

/** 날짜 입력값(YYYY-MM-DD) → 그 날 23:59:59(로컬)의 ISO 문자열 — "만료일 당일까지 사용 가능" */
function dateToEndOfDayIso(d: string): string | undefined {
  if (!d) return undefined;
  const [y, m, day] = d.split('-').map(Number);
  if (!y || !m || !day) return undefined;
  return new Date(y, m - 1, day, 23, 59, 59).toISOString();
}

/** 저장된 만료 ISO → 날짜 입력값(YYYY-MM-DD, 로컬) — 인라인 수정 프리필용 */
function isoToDateInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isExpired(iso: string | null): boolean {
  return iso != null && Date.parse(iso) < Date.now();
}

/** 내일(로컬) YYYY-MM-DD — 만료일 입력의 최소값(과거 날짜로 즉시 잠기는 실수 방지) */
function tomorrowDateInput(): string {
  return dateInputAfterDays(1);
}

/** 오늘(로컬)부터 n일 뒤 YYYY-MM-DD */
function dateInputAfterDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 열람자(심사위원 임시 계정)의 기본 만료: 7일 뒤(설계서 '심사위원 열람 모드') */
const VIEWER_DEFAULT_DAYS = 7;

/**
 * 글을 클립보드에 넣는다. http://IP 로 연 화면(보안 연결이 아님)에는 navigator.clipboard 가 없으므로
 * 화면 밖 textarea 를 골라 execCommand('copy') 로 넣는다(ConflictDialog 의 내 내용 복사와 같은 방식).
 * @returns 넣었으면 true
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 아래 방식으로 다시 시도 */
  }
  const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
    prev?.focus();
  }
}

export default function Users() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<ManagedUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  // 새 계정/재설정 시 1회 표시되는 비밀번호
  const [issued, setIssued] = useState<{ username: string; password: string; kind: 'created' | 'reset' } | null>(null);
  // [복사] 결과 안내 (http://IP 처럼 보안 연결이 아닌 화면에서도 결과를 알려 준다)
  const [copyNote, setCopyNote] = useState<string | null>(null);

  // 생성 폼. expiryAuto: 만료일이 열람자를 고를 때 화면이 채운 값인지(직접 고른 날짜면 false)
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ username: '', displayName: '', role: 'editor' as UserRole, password: '', expiresAt: '', expiryAuto: false });
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // 만료일 인라인 수정 (행 단위)
  const [editingExpiryId, setEditingExpiryId] = useState<number | null>(null);
  const [expiryInput, setExpiryInput] = useState('');
  /** 목록에서 열람자로 바꿀 때 화면이 함께 정한 만료일(계정 id → 보낸 값). 역할을 되돌리면 이 값만 없앤다 */
  const autoExpiry = useRef(new Map<number, string>());

  const load = useCallback(() => {
    setError(null);
    fetchUsers()
      .then((r) => setUsers(r.users))
      .catch((e) => setError(apiMessage(e)));
  }, []);

  const isAdmin = me?.role === 'admin';
  // 관리자가 아니면 목록을 부르지 않는다(아래에서 '관리자만' 안내만 보인다. 부르면 403 이 콘솔에 찍힌다)
  useEffect(() => {
    if (!isAdmin) return;
    load();
  }, [load, isAdmin]);

  // 새로 보인 비밀번호마다 복사 안내를 지운다
  useEffect(() => {
    setCopyNote(null);
  }, [issued]);

  const copyIssued = async (password: string): Promise<void> => {
    const ok = await copyText(password);
    setCopyNote(ok ? '복사했습니다.' : '복사하지 못했습니다. 비밀번호를 직접 골라 복사하세요.');
  };

  const submitCreate = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (creating) return;
    setFormError(null);
    setCreating(true);
    try {
      const res = await createUser({
        username: form.username.trim(),
        displayName: form.displayName.trim(),
        role: form.role,
        password: form.password.trim() || undefined,
        expiresAt: dateToEndOfDayIso(form.expiresAt),
      });
      setIssued({ username: res.user.username, password: res.password, kind: 'created' });
      setShowForm(false);
      setForm({ username: '', displayName: '', role: 'editor', password: '', expiresAt: '', expiryAuto: false });
      load();
    } catch (e) {
      setFormError(apiMessage(e));
    } finally {
      setCreating(false);
    }
  };

  const doPatch = async (
    u: ManagedUser,
    patch: { role?: UserRole; active?: boolean; expiresAt?: string | null },
  ): Promise<boolean> => {
    setBusyId(u.id);
    setRowError(null);
    try {
      await patchUser(u.id, patch);
      load();
      return true;
    } catch (e) {
      setRowError(apiMessage(e));
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const saveExpiry = async (u: ManagedUser): Promise<void> => {
    const iso = dateToEndOfDayIso(expiryInput);
    if (!iso) {
      setRowError('만료일을 선택하세요.');
      return;
    }
    // 실패하면 편집을 닫지 않는다 — 입력값 유지 + 오류 표시
    if (await doPatch(u, { expiresAt: iso })) {
      autoExpiry.current.delete(u.id); // 이제 직접 정한 만료일이다
      setEditingExpiryId(null);
    }
  };

  const changeRole = async (u: ManagedUser, role: UserRole): Promise<void> => {
    if (role === 'viewer' && !u.expiresAt) {
      // 열람자로 바꿀 때 만료일이 없으면 기본 7일 뒤로 함께 정한다(열람자는 만료일 필수)
      const expiresAt = dateToEndOfDayIso(dateInputAfterDays(VIEWER_DEFAULT_DAYS))!;
      if (await doPatch(u, { role, expiresAt })) autoExpiry.current.set(u.id, expiresAt);
      return;
    }
    // 열람자에서 되돌릴 때는 위에서 함께 정한 만료일도 없앤다. 직접 정한 만료일은 그대로 둔다
    const auto = role !== 'viewer' && u.expiresAt != null && autoExpiry.current.get(u.id) === u.expiresAt;
    if (await doPatch(u, auto ? { role, expiresAt: null } : { role })) autoExpiry.current.delete(u.id);
  };

  // 표에서 줄을 잘못 누르면 동료의 비밀번호가 바뀌거나 계정이 꺼지므로, 누구의 계정이고 무엇이 달라지는지 먼저 묻는다
  const toggleActive = async (u: ManagedUser): Promise<void> => {
    const ok =
      !u.active ||
      window.confirm(
        `${u.displayName}(${u.username}) 계정을 비활성화할까요?\n\n이 계정으로 로그인할 수 없게 되고, 지금 열어 둔 화면도 더 쓸 수 없습니다. ` +
          '남긴 기록은 그대로이고, 나중에 다시 활성화할 수 있습니다.',
      );
    if (ok) await doPatch(u, { active: !u.active });
  };

  const doReset = async (u: ManagedUser): Promise<void> => {
    const ok = window.confirm(
      `${u.displayName}(${u.username}) 계정의 비밀번호를 새로 만들까요?\n\n지금 쓰는 비밀번호로는 로그인할 수 없게 되고, ` +
        (u.isSelf
          ? '이 화면을 뺀 다른 곳에서는 모두 로그아웃됩니다. 새 비밀번호는 한 번만 보이니 적어 두세요.'
          : '이 계정으로 열어 둔 화면은 모두 로그아웃됩니다. 새 비밀번호는 한 번만 보이니 적어서 본인에게 알려 주세요.'),
    );
    if (!ok) return;
    setBusyId(u.id);
    setRowError(null);
    try {
      const res = await resetUserPassword(u.id);
      setIssued({ username: u.username, password: res.password, kind: 'reset' });
    } catch (e) {
      setRowError(apiMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  if (me?.role !== 'admin') {
    return <div className="page-status">이 화면은 관리자만 볼 수 있습니다.</div>;
  }

  return (
    <div className="page page-narrow">
      <div className="page-head">
        <h1>사용자 계정 관리</h1>
        <span className="head-note">계정 만들기, 역할 지정, 비밀번호 재설정, 비활성화(관리자 전용)</span>
        <div className="head-actions">
          <button type="button" className="btn btn-primary" onClick={() => setShowForm((v) => !v)}>
            {showForm ? '취소' : '+ 계정 만들기'}
          </button>
        </div>
      </div>

      <p className="dim">
        만료일 없는 관리자를 한 명 더 지정해 두세요.<br />
        관리자 비밀번호를 잊으면 서버 PC의 설치 폴더에서 <strong>관리자 비밀번호 다시 만들기.bat</strong>
        (Linux는 <code>reset-admin-password.sh</code>)를 실행해 새로 정하세요.
      </p>

      {error && <div className="error-inline">{error}</div>}

      {issued && (
        <div className="card issued-pw">
          <p>
            <b>{issued.username}</b> 계정의 {issued.kind === 'created' ? '초기' : '새'} 비밀번호입니다.{' '}
            <b>이 화면을 벗어나면 다시 볼 수 없습니다.</b> 본인에게 안전한 방법으로 전달하세요.
          </p>
          <div className="issued-pw-row">
            <code>{issued.password}</code>
            <button type="button" className="btn btn-sm" onClick={() => void copyIssued(issued.password)}>
              복사
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setIssued(null)}>
              확인(닫기)
            </button>
            {copyNote && (
              <span className="dim" role="status">
                {copyNote}
              </span>
            )}
          </div>
        </div>
      )}

      {showForm && (
        <form className="card user-form" onSubmit={(e) => void submitCreate(e)}>
          <div className="user-form-grid">
            <label>
              아이디
              <input
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
                placeholder="영문, 숫자 3자 이상"
                autoComplete="off"
              />
            </label>
            <label>
              이름
              <input
                value={form.displayName}
                onChange={(e) => setForm({ ...form, displayName: e.target.value })}
                placeholder="홍길동"
              />
            </label>
            <label>
              역할
              <select
                value={form.role}
                onChange={(e) => {
                  const role = e.target.value as UserRole;
                  if (role === 'viewer' && form.expiresAt === '') {
                    // 열람자(심사위원 임시 계정)는 만료일 필수: 비어 있으면 기본 7일 뒤로 채운다
                    setForm({ ...form, role, expiresAt: dateInputAfterDays(VIEWER_DEFAULT_DAYS), expiryAuto: true });
                  } else if (role !== 'viewer' && form.expiryAuto) {
                    // 되돌리면 화면이 채운 날짜도 지운다: 남겨 두면 7일 뒤 로그인이 막히는 편집자가 된다
                    setForm({ ...form, role, expiresAt: '', expiryAuto: false });
                  } else {
                    setForm({ ...form, role });
                  }
                }}
              >
                <option value="editor">편집자(답변, 채점, 근거)</option>
                <option value="viewer">열람자(보기만)</option>
                <option value="admin">관리자(계정, 설정)</option>
              </select>
            </label>
            <label>
              초기 비밀번호(선택)
              <input
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                placeholder="비우면 자동 생성"
                autoComplete="new-password"
              />
            </label>
            <label>
              {form.role === 'viewer' ? '만료일(필수)' : '만료일(선택)'}
              <input
                type="date"
                min={tomorrowDateInput()}
                value={form.expiresAt}
                required={form.role === 'viewer'}
                onChange={(e) => setForm({ ...form, expiresAt: e.target.value, expiryAuto: false })}
                title="이 날까지만 로그인할 수 있습니다. 열람자는 꼭 정해야 하고, 다른 역할은 비우면 만료가 없습니다."
              />
            </label>
          </div>
          <p className="dim">
            만료일이 있는 계정은 그날까지만 로그인할 수 있습니다. 열람자는 심사위원 같은 임시 계정이라 만료일이 꼭
            있어야 하고 기본은 7일 뒤입니다. 다른 역할은 비우면 만료가 없습니다. 만료일이 있는 관리자는 만료일 없는
            관리자 계정을 바꿀 수 없습니다.
          </p>
          {formError && <div className="form-error">{formError}</div>}
          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={creating}>
              {creating ? '만드는 중…' : '계정 만들기'}
            </button>
          </div>
        </form>
      )}

      {rowError && <div className="error-inline">{rowError}</div>}

      {users === null ? (
        <div className="page-status">불러오는 중…</div>
      ) : (
        <table className="simple-table">
          <thead>
            <tr>
              <th>아이디</th>
              <th>이름</th>
              <th>역할</th>
              <th>상태</th>
              <th>만료</th>
              <th>작업</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={u.active ? '' : 'row-inactive'}>
                <td className="mono">
                  {u.username}
                  {u.isSelf && <span className="dim"> (나)</span>}
                </td>
                <td>{u.displayName}</td>
                <td>
                  <select
                    value={u.role}
                    disabled={busyId === u.id || u.isSelf}
                    title={u.isSelf ? '자기 역할은 스스로 변경할 수 없습니다.' : ''}
                    onChange={(e) => void changeRole(u, e.target.value as UserRole)}
                  >
                    {(['admin', 'editor', 'viewer'] as UserRole[]).map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                </td>
                <td>{u.active ? '활성' : <span className="dim">비활성</span>}</td>
                <td className="user-expiry">
                  {editingExpiryId === u.id ? (
                    <span className="user-expiry-edit">
                      <input
                        type="date"
                        min={tomorrowDateInput()}
                        value={expiryInput}
                        onChange={(e) => setExpiryInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyId === u.id}
                        onClick={() => void saveExpiry(u)}
                      >
                        저장
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setEditingExpiryId(null)}
                      >
                        취소
                      </button>
                    </span>
                  ) : (
                    <>
                      {u.expiresAt ? (
                        isExpired(u.expiresAt) ? (
                          <span className="user-expired" title="만료일이 지나 로그인할 수 없습니다.">
                            만료됨 {fmtDate(u.expiresAt)}
                          </span>
                        ) : (
                          <span className="dim">{fmtDate(u.expiresAt)}</span>
                        )
                      ) : (
                        <span className="dim">없음</span>
                      )}{' '}
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyId === u.id || u.isSelf}
                        title={u.isSelf ? '자기 계정의 만료일은 스스로 변경할 수 없습니다.' : ''}
                        onClick={() => {
                          setEditingExpiryId(u.id);
                          setExpiryInput(u.expiresAt ? isoToDateInput(u.expiresAt) : '');
                        }}
                      >
                        변경
                      </button>
                      {u.expiresAt && u.role !== 'viewer' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busyId === u.id}
                          title="만료일을 없애 계속 사용할 수 있게 합니다."
                          onClick={() => void doPatch(u, { expiresAt: null })}
                        >
                          해제
                        </button>
                      )}
                    </>
                  )}
                </td>
                <td className="user-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyId === u.id}
                    onClick={() => void doReset(u)}
                  >
                    비밀번호 재설정
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyId === u.id || u.isSelf}
                    title={u.isSelf ? '자기 계정은 비활성화할 수 없습니다.' : ''}
                    onClick={() => void toggleActive(u)}
                  >
                    {u.active ? '비활성화' : '활성화'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
