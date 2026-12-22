/**
 * 연도별 홈 — 로그인 첫 화면 (설계서 §4)
 * 주기(문항을 가져온 연도)마다 카드 하나를 보여 주고, 카드를 누르면 그 해의 대시보드(/y/:year)로 이동한다.
 * 문항이 없는 연도는 목록에 두지 않는다. 새 연도는 [+ 새 문항 PDF 가져오기]에서 가져올 연도를
 * 골라 시작하고, 첫 기동 때 올해 주기가 자동으로 만들어지므로 카드가 하나도 없는 홈은 생기지 않는다.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchBootstrap, type BootstrapResponse, type CycleSummary } from '../api';
import ChangePasswordModal from '../components/ChangePasswordModal';
import PracticeNotice from '../components/PracticeNotice';
import { errorMessage, percentOf } from '../util';

/** 처음 설정 안내 카드 닫음 표시 (이 PC 브라우저에 저장) */
const SETUP_CARD_KEY = 'setup-card-dismissed';

const SETUP_STEPS: { label: string; to?: string; desc: string }[] = [
  { label: '관리자 비밀번호 바꾸기', desc: '처음 받은 비밀번호 대신 새 비밀번호를 정합니다.' },
  { label: '기관 정보 입력', to: '/org', desc: '기관 이름을 넣으면 화면과 출력물에 표시됩니다.' },
  { label: '문항 PDF 가져오기', to: '/import', desc: '올해 인증심사 문항 PDF를 올립니다. 미리보기 후 반영됩니다.' },
  {
    label: '근거자료 올리기',
    to: '/docs',
    desc: '기관 문서 파일(PDF, Word, Excel, PowerPoint, 한글, 텍스트)을 올려 두면 문항과 연결할 수 있습니다.',
  },
  { label: '직원 계정 만들기', to: '/users', desc: '함께 준비할 직원의 계정을 만듭니다.' },
  { label: '백업 확인', to: '/admin', desc: '운영 점검 화면에서 백업이 만들어지는지 확인합니다.' },
];

export default function Home() {
  const [data, setData] = useState<BootstrapResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [setupDismissed, setSetupDismissed] = useState(
    () => localStorage.getItem(SETUP_CARD_KEY) === '1',
  );
  const [pwOpen, setPwOpen] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchBootstrap()
      .then(setData)
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  if (loading) return <div className="page-status">불러오는 중…</div>;

  if (error) {
    return (
      <div className="page">
        <div className="error-card">
          <p>{error}</p>
          <button type="button" className="btn" onClick={load}>
            다시 시도
          </button>
        </div>
      </div>
    );
  }

  if (!data) return null;

  const canEdit = data.user.role === 'editor' || data.user.role === 'admin';

  // 처음 설정 안내 카드 — 관리자이면서 아직 문항이 하나도 없을 때만(문항이 생기면 자동 소멸)
  const totalQuestions = (data.cycles ?? []).reduce((s, c) => s + c.questionCount, 0);
  const showSetupCard = data.user.role === 'admin' && totalQuestions === 0 && !setupDismissed;

  // 연도 → 주기 매핑 (bootstrap.cycles 는 연도 내림차순 — 같은 연도 중복 시 최신 주기 우선)
  const byYear = new Map<number, CycleSummary>();
  for (const cy of data.cycles ?? []) {
    if (cy.year != null && !byYear.has(cy.year)) byYear.set(cy.year, cy);
  }
  const yearList = [...byYear.keys()].sort((a, b) => a - b);

  return (
    <div className="page page-narrow">
      <div className="page-head">
        <h1>연도별 인증심사</h1>
        <div className="head-actions">
          {canEdit && (
            <Link
              to="/import"
              className="btn"
              title="새해 개정 문항 PDF를 올립니다. 분야별로 하나씩 올려도 되고 여러 파일을 한 번에 올려도 됩니다. 미리보기에서 변경, 신규 문항을 확인한 뒤 반영합니다. 새 연도는 지난 연도의 근거 연결과 첨부를 물려받고, 예/아니오 선택과 점수는 새로 시작합니다."
            >
              + 새 문항 PDF 가져오기
            </Link>
          )}
        </div>
      </div>
      <p className="page-desc">
        연도를 선택하면 그해의 인증심사 준비 화면으로 이동합니다. 해마다 개정된 문항 PDF를 올려
        새 연도를 시작할 수 있습니다.
      </p>

      {data.user.role === 'admin' && data.practice && (
        <PracticeNotice categories={data.practice.categories} onRemoved={load} />
      )}

      {showSetupCard && (
        <div className="card setup-card">
          <div className="setup-card-head">
            <h2 className="card-title">처음 설정 순서</h2>
            <button
              type="button"
              className="btn btn-sm"
              title="이 안내를 닫습니다. 문항을 등록하면 자동으로 사라집니다."
              onClick={() => {
                localStorage.setItem(SETUP_CARD_KEY, '1');
                setSetupDismissed(true);
              }}
            >
              닫기
            </button>
          </div>
          <p className="dim">
            처음 설치했다면 아래 순서대로 진행하세요. 문항을 등록하면 이 안내는 자동으로
            사라집니다.
          </p>
          <ol className="setup-steps">
            {SETUP_STEPS.map((s, i) => (
              <li key={s.label}>
                {s.to ? (
                  <Link to={s.to} className="setup-step-link">
                    {i + 1}. {s.label}
                  </Link>
                ) : (
                  <button type="button" className="setup-step-link" onClick={() => setPwOpen(true)}>
                    {i + 1}. {s.label}
                  </button>
                )}
                <span className="dim">: {s.desc}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}

      {/* 주기가 있는 연도마다 카드 하나(그리드) */}
      <div className="year-grid">
        {yearList.map((y) => {
          const cy = byYear.get(y)!;
          const isCurrent = data.activeCycle != null && cy.id === data.activeCycle.id;
          const pct = percentOf(cy.answeredCount, cy.questionCount) ?? 0;
          return (
            <Link
              key={y}
              to={`/y/${y}`}
              className={'year-card' + (isCurrent ? ' is-current' : '')}
            >
              <div className="year-card-head">
                <span className="year-row-title">{y}년 심사</span>
                {isCurrent && <span className="year-now">현재</span>}
              </div>
              <div className="year-card-n">
                {cy.questionCount.toLocaleString()}
                <span className="year-card-unit">문항</span>
              </div>
              <div className="year-card-sub">
                채점 {cy.answeredCount.toLocaleString()}/{cy.questionCount.toLocaleString()} ({pct}%)
              </div>
              <div
                className="progress year-progress"
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <span className="year-card-go">심사 준비 화면 →</span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
