import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, deletePractice, previewPracticeDeletion } from '../api';
import { errorMessage } from '../util';

interface Props {
  categories: { id: number; name: string }[];
  onRemoved: () => void;
}

export default function PracticeNotice({ categories, onRemoved }: Props) {
  const button = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    setError('');
    setBusy(true);
    try {
      const p = await previewPracticeDeletion();
      if (!button.current) return;
      const lines = [
        '연습 자료를 지울까요?',
        '',
        `문항 PDF ${p.fileCount}개, 연습 문항 ${p.questionCount}개와 답변, 점수 ${p.scoreCount}건, 예시 근거자료 ${p.documentCount}개가 화면에서 사라집니다.`,
        `근거 연결 ${p.evidenceCount}건과 연습 문항에 직접 추가한 첨부 파일 ${p.attachmentCount}개, 링크 ${p.linkCount}개도 사라집니다.`,
      ];
      if (p.realQuestionCount) {
        lines.push(`이 중 기관 문항 ${p.realQuestionCount}개에 연결한 예시 근거 ${p.realEvidenceCount}건도 사라집니다.`);
      }
      lines.push('', '기관 문항과 점수, 별도로 올린 근거자료는 그대로 남습니다. 연습 자료는 다시 만들어지지 않습니다.');
      if (!window.confirm(lines.join('\n'))) return;
      await deletePractice(p.revision);
      if (button.current) onRemoved();
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) onRemoved();
      else setError(e instanceof ApiError && typeof e.body?.details === 'string' ? e.body.details : errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card setup-card" aria-label="연습용 예시">
      <div className="setup-card-head">
        <h2 className="card-title">연습용 예시</h2>
        <button ref={button} type="button" className="btn btn-sm" onClick={remove} disabled={busy}>
          연습 자료 지우기
        </button>
      </div>
      <p>
        {categories.length === 0 ? '연습 문항을 모두 지웠습니다. 남은 연습 자료는 [연습 자료 지우기]로 정리할 수 있습니다.' : (
          <>
            {categories.length === 2 ? '가상 기관의 개인정보 보호 문항 50.010.010을' : '남은 연습 문항을'} 열어
            근거를 연결하고 채점해 보세요. 연습 점수는 실제 심사에 반영되지 않습니다.
          </>
        )}
      </p>
      {error && <div role="alert" className="error-inline">{error}</div>}
      <div className="head-actions">
        {categories.map((c, i) => (
          <Link key={c.id} to={`/c/${c.id}`} title={c.name} className={i === 0 ? 'btn btn-primary' : 'btn'}>
            {i === 0 ? '연습 문항 열기' : '정보보안 문항 열기'}
          </Link>
        ))}
        <Link to="/docs" className="btn">근거자료 보기</Link>
      </div>
    </section>
  );
}
