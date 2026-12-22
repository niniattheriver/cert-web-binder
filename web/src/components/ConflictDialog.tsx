/**
 * 동시편집 409 충돌 다이얼로그 (설계서 §5)
 * - 내 텍스트 / 서버 텍스트 좌우 비교.
 * - [최신 불러오기(권장)] / [내 내용으로 덮어쓰기(명시적)] / [내 내용 복사해두기].
 *   권장 표시는 다른 사람이 그 글을 실제로 바꿨을 때만 붙인다(V1-EDIT-01).
 * - 지는 쪽 텍스트는 서버가 change_log 에 보존한다(거절된 뒤 이어 쓴 글은 [최신 불러오기]를 고를 때 남긴다, R2-17).
 * - 어느 문항의 충돌인지 제목에 문항 번호를 적는다. 뜨면 포커스를 창 안(버튼이 아닌 창 자체)으로 옮기고 Tab 을 창 안에
 *   가둔다: 이어 치던 글자가 창 뒤의 칸에 들어가거나, Enter, 스페이스가 버튼을 누르지 않게(v1.7.2, CS-06).
 *   Esc 는 [닫기]와 같다. 창 안의 키는 화면 단축키(j/k 등)로 넘기지 않는다.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

export interface ConflictInfo {
  /** '답변' | '지적/권장사항' 등 */
  fieldLabel: string;
  /** 어느 문항의 충돌인가(예: '60.010.030') */
  questionNo?: string | null;
  mine: string;
  server: string;
  /** "김담당, 2026-07-13 10:32" 등 귀속 표시 */
  serverMeta?: string | null;
  /** 먼저 저장한 것이 지금 로그인한 계정인가(다른 탭이나 PC, 답을 받지 못한 앞 저장): '다른 사용자'라 하지 않는다 */
  sameAccount: boolean;
  /** 서버의 글이 내 글의 기준값과 다른가. 다른 사람이 실제로 바꿨을 때만 [최신 내용 불러오기]를 권한다 */
  serverChanged: boolean;
}

interface Props {
  info: ConflictInfo;
  busy?: boolean;
  /** 고른 것을 처리하지 못한 까닭. 두 글은 그대로 있어 다시 고를 수 있다 */
  error?: string;
  onLoadServer: () => void;
  onOverwrite: () => void;
  onClose: () => void;
}

export default function ConflictDialog({ info, busy, error, onLoadServer, onOverwrite, onClose }: Props) {
  const [copied, setCopied] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // 뜰 때 창으로 포커스를 옮기고, 닫히면 원래 자리(지적 칸 등)로 돌려준다
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => {
      if (before && before.isConnected) before.focus();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!busy) onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const items = Array.from(panel.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const copyMine = async () => {
    try {
      await navigator.clipboard.writeText(info.mine);
      setCopied(true);
    } catch {
      // 클립보드 API 실패(권한 등) — 임시 textarea 폴백
      const ta = document.createElement('textarea');
      ta.value = info.mine;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        setCopied(true);
      } finally {
        document.body.removeChild(ta);
      }
      panelRef.current?.focus();
    }
  };

  return (
    <div
      className="conflict-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="저장 충돌"
      onKeyDown={onKeyDown}
      // 창 밖(어두운 바탕)을 눌러도 포커스가 창 뒤로 가지 않게 한다
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
      <div className="conflict-panel" ref={panelRef} tabIndex={-1}>
        <h2 className="conflict-title">
          {info.sameAccount ? '이 계정으로 먼저 저장한 내용이 있습니다' : '다른 사용자가 먼저 저장했습니다'}:{' '}
          {info.questionNo ? `${info.questionNo} ` : ''}
          {info.fieldLabel}
        </h2>
        <p className="conflict-sub">
          {info.sameAccount ? '다른 탭이나 다른 PC에서 이 계정으로 저장한 내용' : '다른 사용자가 저장한 내용'}
          {info.serverMeta ? `(${info.serverMeta})` : ''}이 있습니다.{' '}
          아래에서 두 내용을 비교해 고르세요. 고르지 않은 쪽은 서버의 변경 기록에만 남고 화면에서는 다시 볼 수 없으니,
          필요하면 먼저 복사해 두세요.
        </p>
        <div className="conflict-cols">
          <div className="conflict-col">
            <div className="conflict-col-head">내 내용(저장 안 됨)</div>
            <div className="conflict-text">{info.mine || <span className="dim">(비어 있음)</span>}</div>
          </div>
          <div className="conflict-col">
            <div className="conflict-col-head conflict-col-server">
              {info.sameAccount ? '먼저 저장된 내용' : '다른 사용자가 저장한 내용'}
            </div>
            <div className="conflict-text">
              {info.server || <span className="dim">(비어 있음)</span>}
            </div>
          </div>
        </div>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="conflict-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onLoadServer}>
            최신 내용 불러오기{info.serverChanged && !info.sameAccount ? '(권장)' : ''}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={onOverwrite}>
            내 내용으로 덮어쓰기
          </button>
          <button type="button" className="btn" onClick={() => void copyMine()}>
            {copied ? '복사됨 ✓' : '내 내용 복사'}
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}
