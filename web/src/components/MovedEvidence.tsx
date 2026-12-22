/**
 * 새 버전을 올린 결과에 붙는 '옮긴 근거' 목록.
 *
 * 인용한 글이 새 버전에 하나뿐인 근거는 사람 확인 없이 새 자리로 옮겨진다. 어느 근거가 어디로 갔는지 여기서 보고, 눌러서
 * 새 버전의 그 자리를 열어 본다. 옮기지 못한 근거는 건수와 정하러 가는 길만 보인다.
 * 목록은 펼칠 때 그 버전의 근거 목록에서 읽는다: 새 버전의 resolved_auto 는 모두 이번 업로드가 옮긴 것이다.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchVersionAnchors, type AnchorsResponse } from '../api';
import { shortQuestionLabel } from '../office/linkedQuestions';
import { pageRefLabel } from '../office/pageLabel';
import { errorMessage } from '../util';

/** 근거가 걸린 자료의 새 버전 하나 */
export interface MovedUpload {
  documentId: number;
  versionId: number;
  title: string;
  auto: number;
  needsReview: number;
}

/** 목록에 보일 인용 길이 */
const QUOTE_CHARS = 80;

function MovedList({ up }: { up: MovedUpload }) {
  const [data, setData] = useState<AnchorsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    if (data) return;
    setError(null);
    fetchVersionAnchors(up.versionId).then(setData, (e: unknown) => setError(errorMessage(e)));
  };

  return (
    <details className="doclib-bulk-list" onToggle={(e) => e.currentTarget.open && load()}>
      <summary>
        '{up.title}'에서 자동으로 옮긴 근거 {up.auto}건
      </summary>
      {error && <p className="form-error">{error}</p>}
      {!data && !error && <p className="dim">불러오는 중…</p>}
      {data && (
        <ul className="doclib-bulk-skipped">
          {data.anchors
            .filter((a) => a.status === 'resolved_auto')
            .map((a) => {
              const quote = a.quote ?? '';
              const nos = [...new Set(a.questions.map(shortQuestionLabel))].sort();
              return (
                <li key={a.anchorId}>
                  <Link to={`/docs/${up.documentId}?v=${up.versionId}&hl=${a.anchorId}`}>
                    {pageRefLabel(data.fileKind, a.pageStart, a.pageLabel)}
                  </Link>
                  : {quote.length > QUOTE_CHARS ? `${quote.slice(0, QUOTE_CHARS)}…` : quote}
                  {nos.length > 0 && <span className="dim"> (문항 {nos.join(', ')})</span>}
                </li>
              );
            })}
        </ul>
      )}
    </details>
  );
}

export default function MovedEvidence({ uploads }: { uploads: MovedUpload[] }) {
  const waiting = uploads.reduce((n, u) => n + u.needsReview, 0);
  return (
    <div className="card doclib-moved">
      {uploads
        .filter((u) => u.auto > 0)
        .map((u) => (
          <MovedList key={u.versionId} up={u} />
        ))}
      {waiting > 0 && (
        <p>
          확인이 필요한 근거 {waiting}건은 <Link to="/review">확인 필요</Link> 메뉴에서 하나씩 확인합니다.
        </p>
      )}
    </div>
  );
}
