/**
 * 문항 퀵피커 — 번호/키워드 검색 후 대상 문항 지정 (설계서 §3.2 'PDF에서 출발' 경로).
 * 매핑 모드 대상 지정(DocViewer)과 "+ 다른 문항에도 연결"(PdfViewerPane 팝오버)에서 공용.
 * - 문항은 고른 연도에서 찾는다: 기본은 scope(부르는 쪽이 넘긴 맥락) 또는 지금 화면의 연도, 없으면 현재 주기.
 *   주기가 둘 이상이면 위쪽의 연도 고르기로 바꾼다. 모든 줄에 연도 칩 (cycle-scope-2: 다른 연도 문항에
 *   근거가 붙지 않게). 연도 고르기와 아래 줄은 첫 검색 전에도 실제로 찾을 연도를 보인다(V3-CYCLE-06).
 *   한 번 보인 뒤에는 그 주기에서만 찾는다: 그 사이 다른 곳에서 현재 연도가 바뀌어도 보이는 연도와 같다(R3-14).
 * - Enter 는 지금 입력한 검색어의 결과에만 반응하고(FIND-01), 한글 조합 중의 Enter 는 무시한다.
 *   번호가 정확히 맞지 않으면 바로 지정 없이 후보로만 보인다(FIND-02).
 * - 눌러 고르는 것도 지금 검색어와 연도의 결과일 때만 된다. 연도를 바꾸면 앞 연도의 줄은 바로 사라진다(R2-26).
 *   닫힌 뒤 늦게 온 결과로는 아무것도 고르지 않는다(R2-25).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { searchAll, type SearchResponse } from '../api';
import { cycleOptionLabel, useCycleList, withShownCycle } from '../components/CycleSelect';
import { scopeFromLocation, scopeQuery, searchYearNote, type CycleScope } from '../cycleScope';
import { isSameNumber, numberNotice } from '../searchNumber';
import { errorMessage } from '../util';

export interface PickedQuestion {
  id: number;
  questionNo: string;
}

interface PickItem extends PickedQuestion {
  key: string;
  snippet?: string;
  categoryCode?: string;
  fastpath: boolean;
  /** 뒷번호만 같은 후보 (번호가 정확히 맞지 않음, FIND-02) */
  similar?: boolean;
  year?: number | null;
}

interface Props {
  title: string;
  onPick: (q: PickedQuestion) => void;
  onClose: () => void;
  /** 처음 찾을 연도 (없으면 지금 화면의 연도, 그것도 없으면 현재 주기) */
  scope?: CycleScope;
}

function buildPickItems(result: SearchResponse | null): PickItem[] {
  if (!result) return [];
  const out: PickItem[] = [];
  const seen = new Set<number>();
  if (result.fastpath) {
    seen.add(result.fastpath.questionId);
    out.push({
      key: `fp-${result.fastpath.questionId}`,
      id: result.fastpath.questionId,
      questionNo: result.fastpath.questionNo,
      fastpath: true,
      year: result.fastpath.year ?? result.cycle?.year ?? null,
    });
  }
  for (const [list, similar] of [
    [result.similar ?? [], true],
    [result.questions ?? [], false],
  ] as const) {
    for (const q of list) {
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      out.push({
        key: `${similar ? 's' : 'q'}-${q.id}`,
        id: q.id,
        questionNo: q.questionNo,
        categoryCode: q.categoryCode,
        snippet: q.snippet,
        fastpath: false,
        similar: similar && !isSameNumber(result, q.questionNo),
        year: q.year ?? null,
      });
    }
  }
  return out;
}

/** 번호를 입력했는데 바로 지정할 문항이 없으면 아무것도 미리 고르지 않는다 */
function defaultPickIndex(result: SearchResponse | null): number {
  return result?.number && !result.fastpath ? -1 : 0;
}

export default function QuestionPicker({ title, onPick, onClose, scope }: Props) {
  const location = useLocation();
  const [query, setQuery] = useState('');
  const [lastResult, setLastResult] = useState<SearchResponse | null>(null);
  /** lastResult 를 낸 검색어와 연도 범위 */
  const [resultQuery, setResultQuery] = useState('');
  const [resultScope, setResultScope] = useState('');
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  /** 연도 고르기로 바꾼 주기 (null = 처음 범위) */
  const [chosenCycle, setChosenCycle] = useState<number | null>(null);
  /** 서버가 알려 준, 그 범위(key)에서 문항을 찾는 주기 */
  const [scopeCycle, setScopeCycle] = useState<{ key: string; cycle: SearchResponse['cycle'] } | null>(null);
  const seqRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const pendingEnterRef = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  /** 지금 창에 보이는 주기 id (보이기 전이면 null) */
  const shownRef = useRef<number | null>(null);
  const { cycles, active } = useCycleList();

  const searchScope = useMemo<CycleScope>(
    () =>
      chosenCycle != null
        ? { cycle: chosenCycle }
        : (scope ?? scopeFromLocation(location.pathname, location.search)),
    [chosenCycle, scope, location.pathname, location.search],
  );
  const scopeKey = scopeQuery(searchScope);
  /** 지금 연도 범위의 결과만 보인다: 같은 번호가 두 연도에 있어 앞 연도의 줄을 남기면 엉뚱한 해에 이어진다 */
  const result = resultScope === scopeKey ? lastResult : null;
  /** 문항을 찾는 주기. 서버가 알려 주기 전에는 고른 주기, 고르지 않았으면 비워 둔다: 현재 연도라고 짐작하지 않는다 */
  const shownCycle =
    (scopeCycle?.key === scopeKey ? scopeCycle.cycle : cycles.find((c) => c.id === chosenCycle)) ?? null;
  shownRef.current = shownCycle?.id ?? null;
  const options = withShownCycle<{ id: number; name: string }>(cycles, shownCycle);

  /** 진행 중인 검색과 기다리는 Enter 를 버린다 (닫을 때, 이 창이 사라질 때) */
  const cancelPending = () => {
    seqRef.current += 1;
    pendingEnterRef.current = null;
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  // 부르는 쪽이 창을 없애도(고른 뒤, 화면 이동) 늦게 온 결과가 닫히기 전의 onPick 을 부르지 않게
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => cancelPending, []);
  const close = () => {
    cancelPending();
    onClose();
  };

  // 열 때와 연도를 바꿀 때 검색어 없이 물어 찾을 주기를 먼저 안다. 못 받으면 비워 둔다(검색 응답이 다시 알려 준다).
  // 검색 응답이 먼저 와서 이미 보인 주기는 덮지 않는다
  useEffect(() => {
    let alive = true;
    searchAll('', searchScope)
      .then((r) => {
        if (alive) setScopeCycle((cur) => (cur?.key === scopeKey ? cur : { key: scopeKey, cycle: r.cycle }));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  const runSearch = (q: string) => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setSearching(true);
    const seq = ++seqRef.current;
    const shown = shownRef.current;
    searchAll(q, shown != null ? { cycle: shown } : searchScope)
      .then((r) => {
        if (seqRef.current !== seq) return;
        const next = buildPickItems(r);
        const idx = defaultPickIndex(r);
        setLastResult(r);
        setResultQuery(q);
        setResultScope(scopeKey);
        setScopeCycle({ key: scopeKey, cycle: r.cycle });
        setError(null);
        setActiveIndex(idx);
        if (pendingEnterRef.current === q) {
          pendingEnterRef.current = null;
          // 보이던 연도의 결과일 때만 바로 고른다. 아니면 목록과 연도를 먼저 보인다: 같은 번호가 다른 연도에도 있다
          if (shown != null && r.cycle?.id === shown) pick(next[idx]);
        }
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        pendingEnterRef.current = null;
        setLastResult(null);
        setError(errorMessage(e));
      })
      .finally(() => {
        if (seqRef.current === seq) setSearching(false);
      });
  };

  useEffect(() => {
    const q = query.trim();
    pendingEnterRef.current = null;
    if (!q) {
      seqRef.current += 1;
      setLastResult(null);
      setError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    seqRef.current += 1;
    const timer = window.setTimeout(() => {
      timerRef.current = null;
      runSearch(q);
    }, 250);
    timerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (timerRef.current === timer) timerRef.current = null;
    };
    // runSearch 는 렌더마다 새로 만들어지지만 검색어와 범위가 같으면 다시 검색하지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, scopeKey]);

  const items = useMemo<PickItem[]>(() => buildPickItems(result), [result]);
  /** 보이는 결과가 지금 입력한 검색어와 연도의 것인가 (아니면 고르지 않는다) */
  const fresh = !searching && result != null && resultQuery === query.trim();

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${activeIndex}"]`);
    if (el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  function pick(item: PickItem | undefined) {
    if (!item) return;
    onPick({ id: item.id, questionNo: item.questionNo });
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, Math.max(items.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      // 한글 조합 중의 Enter(조합 확정)는 선택이 아니다
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      const q = query.trim();
      if (!q) return;
      if (fresh) {
        pick(items[activeIndex]);
        return;
      }
      pendingEnterRef.current = q;
      runSearch(q);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  const notice = fresh ? numberNotice(result) : null;

  return (
    <div
      className="qpick-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="qpick-panel">
        {options.length > 1 ? (
          <div className="qpick-head">
            <div className="qpick-title">{title}</div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span className="dim">연도</span>
              <select
                value={shownCycle ? String(shownCycle.id) : ''}
                onChange={(e) => setChosenCycle(Number(e.target.value))}
                aria-label="문항을 찾을 연도"
              >
                {!shownCycle && (
                  <option value="" disabled>
                    확인 중…
                  </option>
                )}
                {options.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {cycleOptionLabel(c, active)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : (
          <div className="qpick-title">{title}</div>
        )}
        <input
          className="omni-input"
          type="text"
          value={query}
          placeholder="문항 번호 또는 검색어(예: 210420, 파기)"
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          aria-label="문항 번호 또는 검색어"
        />
        <div className="omni-body">
          {error && <div className="omni-msg omni-error">{error}</div>}
          {!error && query.trim() === '' && (
            <div className="omni-msg">번호(예: 50.210.420) 또는 검색어를 입력하세요.</div>
          )}
          {!error && query.trim() !== '' && searching && items.length === 0 && (
            <div className="omni-msg">검색 중…</div>
          )}
          {!error && query.trim() !== '' && !searching && items.length === 0 && !notice && (
            <div className="omni-msg">검색 결과가 없습니다.</div>
          )}
          {!error && notice && (
            <div className="omni-msg" role="status">
              {notice}
            </div>
          )}
          {items.length > 0 && (
            <ul className="omni-list" ref={listRef} role="listbox" aria-busy={!fresh}>
              {items.map((item, i) => (
                <li
                  key={item.key}
                  role="option"
                  aria-selected={i === activeIndex}
                  data-idx={i}
                  className={
                    'omni-item' +
                    (i === activeIndex ? ' is-active' : '') +
                    (item.fastpath ? ' is-fastpath' : '')
                  }
                  onMouseMove={() => setActiveIndex(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (fresh) pick(item);
                  }}
                >
                  <span className="omni-no">{item.questionNo}</span>
                  {item.year != null && (
                    <span className="year-chip" title={`${item.year}년 문항`}>
                      {item.year}
                    </span>
                  )}
                  {item.fastpath ? (
                    <span className="omni-fastpath-badge">바로 지정 ⏎</span>
                  ) : (
                    <span className="omni-snippet">
                      {item.similar ? '뒷번호 같음: ' : ''}
                      {item.categoryCode ? `[${item.categoryCode}] ` : ''}
                      {item.snippet ?? ''}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="omni-footer">
          {shownCycle ? `${searchYearNote(searchScope, shownCycle)} ` : ''}↑↓ 이동, Enter 선택, Esc 닫기
        </div>
      </div>
    </div>
  );
}
