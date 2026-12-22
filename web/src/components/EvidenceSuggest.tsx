/**
 * 문항의 핵심 단어로 현재 버전에서 근거가 될 만한 쪽을 찾는다.
 * 누르면 문항 옆 칸이나 분리한 창에 그 쪽을 연다. 근거 연결은 사람이 글을 끌어 직접 한다.
 * Ctrl+클릭과 가운데 단추는 새 탭으로 연다. 어느 쪽이든 Office 뷰어에는 처음 일치한 검색어도 넘긴다.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { fetchVersionMeta } from '../api';
import {
  suggestEvidence,
  type EvidenceSuggestHit,
  type EvidenceSuggestResponse,
} from '../api-phase1';
import { pageRefLabel } from '../office/pageLabel';
import { errorMessage } from '../util';
import Icon from './Icon';

/**
 * 이 히트에서 실제로 일치한 첫 검색어. 서버는 쪽마다 처음 일치한 검색어로 스니펫을 만들므로
 * 검색어 순서대로 스니펫에 든 것을 고른다. 스니펫에서 못 찾으면 null (링크에 q 를 붙이지 않음).
 */
function firstMatchedKeyword(hit: EvidenceSuggestHit, keywords: string[]): string | null {
  const snippet = hit.snippet.toLowerCase();
  return keywords.find((kw) => kw.trim() !== '' && snippet.includes(kw.toLowerCase())) ?? null;
}

/** 지침서 뷰어 딥링크: 판본, 쪽, (있으면) 깜빡일 검색어 */
function hitHref(hit: EvidenceSuggestHit, keywords: string[]): string {
  const kw = firstMatchedKeyword(hit, keywords);
  const q = kw ? `&q=${encodeURIComponent(kw)}` : '';
  return `/docs/${hit.documentId}?v=${hit.versionId}&page=${hit.pageNo}${q}`;
}

export default function EvidenceSuggest({
  questionId,
  pane,
  onPick,
}: {
  questionId: number;
  pane: { versionId: number; page?: number } | { kind: 'none' | 'rich' };
  onPick: (hit: EvidenceSuggestHit, page: number, query?: string) => void;
}) {
  const [data, setData] = useState<EvidenceSuggestResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const current = 'versionId' in pane ? pane : null;

  // 문항을 떠나거나 다른 자료를 연 뒤에 끝난 버전 확인은 무시한다.
  const pickSeq = useRef(0);
  useLayoutEffect(() => {
    return () => { pickSeq.current += 1; };
  }, [pane]);

  const pick = async (hit: EvidenceSuggestHit, keywords: string[]) => {
    const seq = ++pickSeq.current;
    setError(null);
    try {
      const version = await fetchVersionMeta(hit.versionId);
      if (seq !== pickSeq.current) return;
      if (!version.isCurrent) {
        setOpen(false);
        setError('자료에 새 버전이 올라왔습니다. [근거 추천]을 다시 눌러 주세요.');
        return;
      }
      onPick(hit, hit.pageNo, firstMatchedKeyword(hit, keywords) ?? undefined);
    } catch (e) {
      if (seq === pickSeq.current) setError(errorMessage(e));
    }
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await suggestEvidence(questionId);
      setData(r);
      setOpen(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="evd-suggest">
      <div className="evd-suggest-head">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            pickSeq.current += 1;
            if (open) setOpen(false);
            else void run();
          }}
          disabled={busy}
          title="문항에서 핵심 단어를 뽑아, 올려 둔 근거자료에서 근거가 될 만한 쪽을 찾아 줍니다."
        >
          {busy ? '검색 중…' : open && data ? '추천 닫기' : (
              <>
                <Icon name="search" size={14} /> 근거 추천
              </>
            )}
        </button>
        {open && data && data.keywords.length > 0 && (
          <span className="evd-suggest-kws">검색어: {data.keywords.join(', ')}</span>
        )}
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
      {open && data && (
        <div className="evd-suggest-body">
          {data.hits.length === 0 ? (
            <p className="dim">
              추천할 쪽을 찾지 못했습니다. 근거자료를 올렸는지 확인하거나,
              검색창(Ctrl+K)에서 직접 찾아보세요.
            </p>
          ) : (
            <ul className="evd-suggest-list">
              {data.hits.map((h) => (
                <li key={`${h.versionId}-${h.pageNo}`}>
                  <a
                    href={hitHref(h, data.keywords)}
                    target="_blank"
                    rel="noreferrer"
                    aria-current={current?.versionId === h.versionId && current.page === h.pageNo ? 'true' : undefined}
                    onClick={(e) => {
                      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      void pick(h, data.keywords);
                    }}
                    title="근거자료 칸에서 이 쪽을 엽니다. Ctrl 키를 누른 채 클릭하면 새 탭에서 열립니다."
                  >
                    <span className="evd-suggest-meta">
                      {h.docTitle}, {pageRefLabel(h.fileKind, h.pageNo, h.pageLabel)}
                      {h.matched > 1 ? `, 검색어 ${h.matched}개 일치` : ''}
                    </span>
                    {/* 스니펫은 평문 렌더(문서 내용 XSS 방지) */}
                    <span className="evd-suggest-snippet">{h.snippet}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
