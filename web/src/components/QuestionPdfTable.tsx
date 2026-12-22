import { useEffect, useState } from 'react';
import { ApiError, deleteQuestionPdfs, fetchQuestionPdfs, type QuestionPdfFile, type QuestionPdfList, type QuestionPdfYear } from '../api';
import { errorMessage, fmtDate } from '../util';

function fileHeading(year: QuestionPdfYear) {
  return year === 'practice' ? '연습용 예시 문항 PDF' : `${year}년 심사에 등록한 문항 PDF`;
}

function deleteMessage(year: QuestionPdfYear, files: QuestionPdfFile[]): string {
  const sum = (field: 'questionCount' | 'evidenceCount' | 'scoreCount' | 'attachmentCount') =>
    files.reduce((n, file) => n + file[field], 0);
  return (
    `${fileHeading(year)} ${files.length}개를 삭제할까요?\n\n` +
    `문항 ${sum('questionCount')}개와 해당 문항의 근거 연결 ${sum('evidenceCount')}건, ` +
    `점수 ${sum('scoreCount')}건, 첨부파일 ${sum('attachmentCount')}개가 화면에서 사라집니다.\n` +
    '근거자료 메뉴의 원본과 다른 문항의 연결은 그대로 남습니다.\n\n' +
    files.map((file) => file.fileName).join('\n')
  );
}

/** 부모에서 연도를 key로 쓴다. 연도를 바꾸면 이전 선택과 늦게 온 목록을 모두 버린다. */
export default function QuestionPdfTable({ year, busy, setBusy, onDeleted }: {
  year: QuestionPdfYear;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onDeleted: () => void;
}) {
  const [list, setList] = useState<QuestionPdfList | null>(null);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    fetchQuestionPdfs(year)
      .then((r) => { if (alive) setList(r); })
      .catch((e) => { if (alive) setLoadError(errorMessage(e)); });
    return () => { alive = false; };
  }, [year, reload]);

  const files = list?.files ?? [];
  const checked = files.filter((file) => selected.includes(file.id));
  const all = files.length > 0 && checked.length === files.length;
  const locked = busy || list?.frozen;
  const remove = async () => {
    if (locked || list?.cycleId == null || !checked.length || !window.confirm(deleteMessage(year, checked))) return;
    setBusy(true);
    setDeleteError(null);
    setNotice('');
    try {
      const result = await deleteQuestionPdfs(year, list.cycleId, checked);
      setNotice(`문항 PDF ${result.deleted}개를 삭제했습니다.`);
      onDeleted();
    } catch (e) {
      setDeleteError(e instanceof ApiError && typeof e.body?.details === 'string' ? e.body.details : errorMessage(e));
    } finally {
      // 거절된 경우에도 바뀐 문항과 연결 수를 다시 확인한 뒤 선택하게 한다.
      setSelected([]);
      setList(null);
      setReload((n) => n + 1);
      setBusy(false);
    }
  };

  return (
    <section className="question-pdfs">
      <div className="page-head">
        <h2>{fileHeading(year)}</h2>
        {list && <span className="head-note">{files.length}개{checked.length > 0 && `, ${checked.length}개 선택`}</span>}
        <div className="head-actions">
          <button type="button" className="btn" disabled={locked || !checked.length} onClick={remove}>
            선택 삭제
          </button>
        </div>
      </div>
      {list?.frozen && <p className="dim">이 연도는 읽기 전용이라 문항을 삭제할 수 없습니다.</p>}
      {list && list.untrackedCount > 0 && (
        <p className="dim">
          어느 파일에서 가져왔는지 알 수 없는 문항 {list.untrackedCount}개는 이 목록에서 제외했습니다.
          인증심사에서 그대로 볼 수 있습니다.
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {deleteError && <div className="form-error" role="alert">{deleteError}</div>}
      {loadError ? (
        <div className="form-error" role="alert">
          {loadError}{' '}
          <button type="button" className="btn btn-sm" onClick={() => setReload((n) => n + 1)}>
            목록 다시 불러오기
          </button>
        </div>
      ) : !list ? (
        <p className="dim">목록을 불러오는 중…</p>
      ) : files.length === 0 ? (
        !list.untrackedCount && <p className="dim">
          {year === 'practice' ? '남은 연습 문항 PDF가 없습니다.' : '이 연도에 등록한 문항 PDF가 없습니다.'}
        </p>
      ) : (
        <div className="simple-table-wrap">
          <table className="simple-table" aria-label="등록한 문항 PDF">
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label="전체 선택"
                    checked={all}
                    ref={(el) => { if (el) el.indeterminate = !all && checked.length > 0; }}
                    disabled={locked}
                    onChange={() => setSelected(all ? [] : files.map((file) => file.id))}
                  />
                </th>
                <th>파일 이름</th>
                <th>분야</th>
                <th className="col-right">문항 수</th>
                <th>등록일</th>
                <th>등록한 사람</th>
              </tr>
            </thead>
            <tbody>
              {files.map((file) => (
                <tr key={file.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`${file.fileName} 선택`}
                      checked={selected.includes(file.id)}
                      disabled={locked}
                      onChange={(e) => setSelected(e.target.checked
                        ? [...selected, file.id]
                        : selected.filter((id) => id !== file.id))}
                    />
                  </td>
                  <td>{file.fileName}</td>
                  <td>{file.categoryName}</td>
                  <td className="col-right">{file.questionCount}</td>
                  <td>{fmtDate(file.uploadedAt)}</td>
                  <td>{year === 'practice' ? '처음 설치할 때 자동 등록' : file.uploadedBy ?? '기록 없음'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
