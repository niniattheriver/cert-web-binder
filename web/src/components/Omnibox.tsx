/**
 * 옴니박스 (설계서 §4 마지막 행 — Day 2 그룹 확장)
 * - Ctrl+K 또는 / 로 열림(단축키 바인딩은 AppShell 담당), 300ms 디바운스로 GET /api/search.
 * - 문항은 지금 보는 화면의 연도에서 찾는다(/y/:year, /c/:id, /q/:id, ?year=, 그 밖에는 현재 주기,
 *   cycle-scope-2). 찾은 연도를 아래 줄과 문항 줄의 연도 칩으로 보인다. 그 연도에 아직 문항이 없으면
 *   현재 주기에서 찾고 그 사실을 아래 줄에 알린다(V3-CYCLE-04). 결과에 연도를 보인 뒤에는 닫을 때까지 그
 *   주기에서 찾는다: 그 사이 다른 곳에서 현재 연도가 바뀌어도 보이는 연도와 같다(R3-14).
 * - 번호 패스트패스: fastpath 가 있으면 첫 항목 "바로 이동" 강조 — Enter 즉시 이동.
 *   번호가 정확히 맞지 않으면(뒷번호만 같은 문항, 뒷번호가 여럿) 바로 이동 없이 후보로만 보이고
 *   아무것도 미리 고르지 않는다(FIND-02). 후보도 없으면 하이라이트, 본문, 문서 결과의 첫 줄을 고른다.
 * - Enter 는 지금 입력한 검색어의 결과에만 반응한다: 디바운스 중이면 바로 검색해 그 결과로 이동한다(FIND-01).
 *   한글 조합 중(IME)의 Enter 는 무시한다.
 * - 결과 그룹: 문항 / 발췌(passages) / 지침서 본문(pages) / 문서(docs) — 그룹 헤더와 함께 렌더.
 *   발췌 클릭 → /docs/:id?hl=앵커 (검색 응답에 좌표가 없어 클릭 시 해석 — api-day2-extra),
 *   지침서 본문 클릭 → /docs/:id?v=판본&page=쪽&q=검색어 (DocViewer 딥링크: Word, Excel 같은 판본은
 *   뷰어가 그 검색어를 찾아 깜빡인다), 문서 클릭 → /docs/:id.
 * - ↑↓ 탐색, Enter 이동, Esc 닫기.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { searchAll, type FileKind, type SearchResponse } from '../api';
import { resolvePassageTarget } from '../api-day2-extra';
import { scopeFromLocation, scopeQuery, searchYearNote } from '../cycleScope';
import { pageRefLabel } from '../office/pageLabel';
import { isSameNumber, numberNotice } from '../searchNumber';
import { errorMessage, fixBullets } from '../util';
import Icon from './Icon';

type OmniItem =
  | {
      kind: 'question';
      key: string;
      questionId: number;
      questionNo: string;
      categoryCode?: string;
      snippet?: string;
      fastpath: boolean;
      /** 바로 이동하지 않는 번호 후보: 뒷번호만 같음(FIND-02), 여러 분야에 있는 같은 번호(R2-24) */
      candidate?: 'similar' | 'same';
      year?: number | null;
    }
  | {
      kind: 'passage';
      key: string;
      passageId: number;
      quote: string;
      docTitle: string;
      questionNos: string[];
    }
  | {
      kind: 'page';
      key: string;
      documentId: number;
      versionId: number;
      docTitle: string;
      pageNo: number;
      year: number | null;
      /** 판본 원본 형식과 쪽 이름표 (쪽 표기용: 'p.N', '시트 이름', '슬라이드 N' 등) */
      fileKind?: FileKind;
      pageLabel?: string | null;
      snippet: string;
    }
  | { kind: 'doc'; key: string; docId: number; title: string; year?: number | null };

interface Props {
  open: boolean;
  onClose: () => void;
}

type OmniGroup = OmniItem['kind'] | 'similar' | 'same';

const GROUP_LABEL: Record<OmniGroup, string> = {
  question: '문항',
  similar: '뒷번호가 같은 문항',
  same: '번호가 같은 문항',
  passage: '하이라이트',
  page: '근거자료 본문',
  doc: '문서',
};

/** 그룹 머리 구분: 번호 후보는 문항과 따로 묶는다 */
function groupOf(item: OmniItem): OmniGroup {
  return (item.kind === 'question' && item.candidate) || item.kind;
}

/** 검색 응답 → 목록 항목 (바로 이동, 번호 후보, 문항, 하이라이트, 본문, 문서 순) */
function buildOmniItems(result: SearchResponse | null): OmniItem[] {
  if (!result) return [];
  const out: OmniItem[] = [];
  const seen = new Set<number>();
  if (result.fastpath) {
    seen.add(result.fastpath.questionId);
    out.push({
      kind: 'question',
      key: `fp-${result.fastpath.questionId}`,
      questionId: result.fastpath.questionId,
      questionNo: result.fastpath.questionNo,
      fastpath: true,
      year: result.fastpath.year ?? result.cycle?.year ?? null,
    });
  }
  for (const q of result.similar ?? []) {
    if (seen.has(q.id)) continue;
    seen.add(q.id);
    out.push({
      kind: 'question',
      key: `s-${q.id}`,
      questionId: q.id,
      questionNo: q.questionNo,
      categoryCode: q.categoryCode,
      snippet: q.snippet,
      fastpath: false,
      candidate: isSameNumber(result, q.questionNo) ? 'same' : 'similar',
      year: q.year ?? null,
    });
  }
  for (const q of result.questions ?? []) {
    if (seen.has(q.id)) continue; // 중복 제거
    seen.add(q.id);
    out.push({
      kind: 'question',
      key: `q-${q.id}`,
      questionId: q.id,
      questionNo: q.questionNo,
      categoryCode: q.categoryCode,
      snippet: q.snippet,
      fastpath: false,
      year: q.year ?? null,
    });
  }
  for (const p of result.passages ?? []) {
    out.push({
      kind: 'passage',
      key: `p-${p.passageId}`,
      passageId: p.passageId,
      quote: p.quote,
      docTitle: p.docTitle,
      questionNos: p.questionNos ?? [],
    });
  }
  for (const pg of result.pages ?? []) {
    out.push({
      kind: 'page',
      key: `pg-${pg.versionId}-${pg.pageNo}`,
      documentId: pg.documentId,
      versionId: pg.versionId,
      docTitle: pg.docTitle,
      pageNo: pg.pageNo,
      year: pg.year,
      fileKind: pg.fileKind,
      pageLabel: pg.pageLabel,
      snippet: pg.snippet,
    });
  }
  for (const d of result.docs ?? []) {
    out.push({ kind: 'doc', key: `d-${d.id}`, docId: d.id, title: d.title, year: d.year ?? null });
  }
  return out;
}

/**
 * 처음 고를 항목. 번호를 입력했는데 바로 이동할 문항이 없으면 다른 문항을 미리 고르지 않는다(FIND-02):
 * 번호 후보가 있으면 아무것도 고르지 않고(-1), 후보도 없으면 하이라이트, 본문, 문서 결과의 첫 줄을 고른다(V3-CYCLE-03).
 */
function defaultOmniIndex(result: SearchResponse, items: OmniItem[]): number {
  if (!result.number || result.fastpath) return 0;
  return (result.similar ?? []).length > 0 ? -1 : items.findIndex((it) => it.kind !== 'question');
}

export default function Omnibox({ open, onClose }: Props) {
  const navigate = useNavigate();
  const location = useLocation();
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResponse | null>(null);
  /** 지금 보이는 결과를 낸 검색어 (입력이 그 뒤에 바뀌었어도 결과와 짝이 맞는 값: 본문 이동의 ?q=) */
  const [resultQuery, setResultQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [resolving, setResolving] = useState(false);
  const seqRef = useRef(0);
  const listRef = useRef<HTMLUListElement | null>(null);
  const timerRef = useRef<number | null>(null);
  /** 결과가 오기 전에 누른 Enter: 이 검색어의 결과가 오면 그 결과로 이동한다 (FIND-01) */
  const pendingEnterRef = useRef<string | null>(null);
  /** 결과에 보인 주기와 그때의 화면 범위 */
  const shownRef = useRef<{ key: string; id: number } | null>(null);

  // 문항을 찾을 연도: 지금 보는 화면의 연도 (없으면 현재 주기)
  const scope = useMemo(
    () => scopeFromLocation(location.pathname, location.search),
    [location.pathname, location.search],
  );
  const scopeKey = scopeQuery(scope);

  // 닫힐 때 상태 초기화
  useEffect(() => {
    if (!open) {
      setQuery('');
      setResult(null);
      setResultQuery('');
      setError(null);
      setSearching(false);
      setActiveIndex(0);
      setResolving(false);
      pendingEnterRef.current = null;
      shownRef.current = null;
      seqRef.current += 1; // 진행 중 요청 무효화
    }
  }, [open]);

  /** 지금 검색어로 검색. 결과가 오기 전에 Enter 를 눌렀으면 그 결과의 첫 항목(바로 이동)으로 간다 */
  const runSearch = (q: string) => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setSearching(true);
    const seq = ++seqRef.current;
    const shown = shownRef.current?.key === scopeKey ? shownRef.current.id : null;
    searchAll(q, shown != null ? { cycle: shown } : scope)
      .then((r) => {
        if (seqRef.current !== seq) return;
        const nextItems = buildOmniItems(r);
        const idx = defaultOmniIndex(r, nextItems);
        setResult(r);
        setResultQuery(q);
        shownRef.current = r.cycle ? { key: scopeKey, id: r.cycle.id } : null;
        setError(null);
        setActiveIndex(idx);
        if (pendingEnterRef.current === q) {
          pendingEnterRef.current = null;
          // 보이던 연도와 다른 연도의 결과면 바로 가지 않고 목록과 연도를 먼저 보인다
          if (shown == null || r.cycle?.id === shown) go(nextItems[idx], q);
        }
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        pendingEnterRef.current = null;
        setResult(null);
        setError(errorMessage(e));
      })
      .finally(() => {
        if (seqRef.current === seq) setSearching(false);
      });
  };

  // 300ms 디바운스 검색
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    pendingEnterRef.current = null; // 검색어가 바뀌면 앞서 누른 Enter 는 무효
    if (!q) {
      seqRef.current += 1;
      setResult(null);
      setError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    seqRef.current += 1; // 앞 검색의 늦은 응답 무효화
    const timer = window.setTimeout(() => {
      timerRef.current = null;
      runSearch(q);
    }, 300);
    timerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (timerRef.current === timer) timerRef.current = null;
    };
    // runSearch 는 렌더마다 새로 만들어지지만 검색어, 열림, 범위가 같으면 다시 검색하지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, open, scopeKey]);

  const items = useMemo<OmniItem[]>(() => buildOmniItems(result), [result]);
  /** 보이는 결과가 지금 입력한 검색어의 것인가 (아니면 Enter 로 고르지 않는다) */
  const fresh = !searching && result != null && resultQuery === query.trim();

  // 활성 항목이 보이도록 스크롤 (그룹 헤더가 끼어 있어 data-idx 로 탐색)
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const el = list.querySelector(`[data-idx="${activeIndex}"]`);
    if (el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  function go(item: OmniItem | undefined, q: string = resultQuery) {
    if (!item || resolving) return;
    if (item.kind === 'question') {
      onClose();
      navigate(`/q/${item.questionId}`);
      return;
    }
    if (item.kind === 'doc') {
      onClose();
      navigate(`/docs/${item.docId}`);
      return;
    }
    if (item.kind === 'page') {
      // 지침서 본문 페이지: DocViewer 판본, 페이지 딥링크. 검색어(q)는 Office 뷰어가 찾아 깜빡인다
      const qs = q ? `&q=${encodeURIComponent(q)}` : '';
      onClose();
      navigate(`/docs/${item.documentId}?v=${item.versionId}&page=${item.pageNo}${qs}`);
      return;
    }
    // 발췌: 검색 응답에 문서/앵커 좌표가 없어 클릭 시 해석
    setResolving(true);
    setError(null);
    const seq = ++seqRef.current;
    resolvePassageTarget(item.passageId, item.docTitle)
      .then((target) => {
        if (seqRef.current !== seq) return;
        setResolving(false);
        if (!target) {
          setError('하이라이트 위치를 찾지 못했습니다. 문서가 지워졌거나 버전이 바뀌었을 수 있습니다.');
          return;
        }
        onClose();
        const qs = new URLSearchParams();
        if (target.versionId != null) qs.set('v', String(target.versionId));
        if (target.anchorId != null) qs.set('hl', String(target.anchorId));
        const suffix = qs.toString();
        navigate(`/docs/${target.documentId}${suffix ? `?${suffix}` : ''}`);
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        setResolving(false);
        setError(errorMessage(e));
      });
  }

  if (!open) return null;

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, Math.max(items.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      // 한글 조합 중의 Enter(조합 확정)는 이동이 아니다
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      const q = query.trim();
      if (!q) return;
      if (fresh) {
        go(items[activeIndex]);
        return;
      }
      // 앞 검색어의 결과가 보이는 중(디바운스, 요청 중): 지금 검색어로 바로 찾고 그 결과로 이동한다
      pendingEnterRef.current = q;
      runSearch(q);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  // 렌더 목록: 그룹 경계에 헤더 삽입
  const rendered: React.ReactNode[] = [];
  let prevGroup: OmniGroup | null = null;
  items.forEach((item, i) => {
    const group = groupOf(item);
    if (group !== prevGroup) {
      prevGroup = group;
      // 문항 그룹은 패스트패스 배지가 헤더 역할을 겸하므로 문항이 첫 그룹이면 생략
      if (!(group === 'question' && i === 0)) {
        rendered.push(
          <li key={`h-${group}`} className="omni-group-head" aria-hidden="true">
            {GROUP_LABEL[group]}
          </li>,
        );
      }
    }
    rendered.push(
      <li
        key={item.key}
        role="option"
        aria-selected={i === activeIndex}
        data-idx={i}
        className={
          'omni-item' +
          (i === activeIndex ? ' is-active' : '') +
          (item.kind === 'question' && item.fastpath ? ' is-fastpath' : '')
        }
        onMouseMove={() => setActiveIndex(i)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => go(item)}
      >
        {item.kind === 'question' && (
          <>
            <span className="omni-no">{item.questionNo}</span>
            {item.year != null && (
              <span className="year-chip" title={`${item.year}년 문항`}>
                {item.year}
              </span>
            )}
            {item.fastpath ? (
              <span className="omni-fastpath-badge">바로 이동 ⏎</span>
            ) : (
              <span className="omni-snippet">
                {item.categoryCode ? `[${item.categoryCode}] ` : ''}
                {fixBullets(item.snippet ?? '')}
              </span>
            )}
          </>
        )}
        {item.kind === 'passage' && (
          <span className="omni-passage">
            <span className="omni-snippet">“{fixBullets(item.quote)}”</span>
            <span className="omni-passage-meta">
              {item.docTitle}
              {item.questionNos.length > 0 && `, ${item.questionNos.join(', ')}`}
            </span>
          </span>
        )}
        {item.kind === 'page' && (
          <>
            <span className="omni-doc-icon" aria-hidden="true">
              <Icon name="file" size={15} />
            </span>
            <span className="omni-passage">
              <span className="omni-passage-meta">
                {item.docTitle}, {pageRefLabel(item.fileKind, item.pageNo, item.pageLabel)}
                {item.year != null && <span className="year-chip">{item.year}</span>}
              </span>
              {/* 스니펫은 평문 렌더(문서 내용 XSS 방지) */}
              <span className="omni-snippet">{fixBullets(item.snippet)}</span>
            </span>
          </>
        )}
        {item.kind === 'doc' && (
          <>
            <span className="omni-doc-icon" aria-hidden="true">
              <Icon name="book" size={15} />
            </span>
            <span className="omni-snippet">{item.title}</span>
            {item.year != null && <span className="year-chip">{item.year}</span>}
          </>
        )}
      </li>,
    );
  });

  return (
    <div
      className="omni-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="검색"
    >
      <div className="omni-panel">
        <input
          className="omni-input"
          type="text"
          value={query}
          placeholder="번호 또는 검색어(Ctrl+K)"
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          aria-label="번호 또는 검색어"
        />
        <div className="omni-body">
          {error && <div className="omni-msg omni-error">{error}</div>}
          {resolving && <div className="omni-msg">하이라이트 위치 확인 중…</div>}
          {!error && query.trim() === '' && (
            <div className="omni-msg">
              문항 번호(예: 50.210.420, 210420) 또는 검색어를 입력하세요.
            </div>
          )}
          {!error && query.trim() !== '' && searching && items.length === 0 && (
            <div className="omni-msg">검색 중…</div>
          )}
          {!error && query.trim() !== '' && !searching && items.length === 0 && !(fresh && numberNotice(result)) && (
            <div className="omni-msg">검색 결과가 없습니다.</div>
          )}
          {!error && fresh && numberNotice(result) && (
            <div className="omni-msg" role="status">
              {numberNotice(result)}
            </div>
          )}
          {items.length > 0 && (
            <ul className="omni-list" ref={listRef} role="listbox" aria-busy={!fresh}>
              {rendered}
            </ul>
          )}
        </div>
        <div className="omni-footer">
          {result?.cycle ? `${searchYearNote(scope, result.cycle)} ` : ''}↑↓ 이동, Enter 열기, Esc 닫기
        </div>
      </div>
    </div>
  );
}
