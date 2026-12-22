/**
 * 한 연도에 관한 화면(결과 요약, 확인 필요, 기관 정보)의 연도 고르기 (cycle-scope-4, -5, -6, UI-04).
 * 주소의 ?year= 를 바꾼다. 현재 연도를 골라도 ?year= 를 적는다: 이 탭을 연 뒤 다른 곳에서 현재 연도가 바뀌었으면
 * 연도 없는 주소는 고른 연도가 아니라 새 현재 연도를 연다 (V3-CYCLE-05).
 * 주기가 하나뿐이면 그리지 않는다(머리의 주기 칩으로 충분).
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { fetchBootstrap, type ActiveCycle, type CycleSummary } from '../api';
import { scopeFromSearch } from '../cycleScope';

interface Props {
  /** 화면이 지금 보여 주는 주기 */
  cycle: { id: number; name: string } | null | undefined;
  /** select 의 접근성 이름 */
  label?: string;
}

/** 주기 목록과 현재 주기 (bootstrap). 화면을 열 때와 창으로 돌아올 때 읽는다: 그사이 관리자가 현재 연도를 바꿀 수 있다 */
export function useCycleList(): { cycles: CycleSummary[]; active: ActiveCycle | null } {
  const [state, setState] = useState<{ cycles: CycleSummary[]; active: ActiveCycle | null }>({
    cycles: [],
    active: null,
  });
  useEffect(() => {
    let asked = 0;
    let shown = 0; // 보이는 목록을 낸 요청의 순번: 늦게 온 앞 응답으로 되돌리지 않는다
    const read = (onFocus: boolean) => {
      const n = ++asked;
      // 창으로 돌아온 것만으로 로그인 화면에 보내지 않는다(세션이 끝났으면 다음 조작이 알린다): 입력하던 글을 지킨다
      fetchBootstrap(undefined, { noAuthRedirect: onFocus })
        .then((b) => {
          if (n < shown) return;
          shown = n;
          setState({ cycles: b.cycles ?? [], active: b.activeCycle });
        })
        .catch(() => {}); // 목록을 못 받으면 고르기를 숨긴다(화면 본문은 그대로)
    };
    const reread = () => read(true);
    read(false);
    window.addEventListener('focus', reread);
    return () => {
      shown = Infinity;
      window.removeEventListener('focus', reread);
    };
  }, []);
  return state;
}

/**
 * 고르기에 보일 목록: 화면이 보여 주는 주기가 목록에 없으면(목록을 읽은 뒤 가져오기가 새 연도를 만듦) 더한다.
 * select 는 값에 맞는 항목이 없으면 첫 항목을 고른 것처럼 보여, 보이는 연도와 실제 연도가 달라진다(G3-4).
 */
export function withShownCycle<T extends { id: number }>(cycles: T[], shown: T | null): T[] {
  return shown && !cycles.some((c) => c.id === shown.id) ? [shown, ...cycles] : cycles;
}

/** 고르기에 보이는 주기 이름: 현재 주기에는 '(현재)'를 붙인다 */
export function cycleOptionLabel(cycle: { id: number; name: string }, active: { id: number } | null): string {
  return active && cycle.id === active.id ? `${cycle.name}(현재)` : cycle.name;
}

/** 주소의 다른 값(?f= 등)은 그대로 두고 연도만 그 주기로 바꾼 쿼리. 같은 연도의 주기가 여럿이면 주기 id 로 적는다 */
function searchForCycle(search: URLSearchParams, cycle: CycleSummary, cycles: CycleSummary[]): string {
  const next = new URLSearchParams(search);
  next.delete('cycle');
  next.delete('year');
  if (cycle.year != null && cycles.filter((c) => c.year === cycle.year).length === 1) next.set('year', String(cycle.year));
  else next.set('cycle', String(cycle.id));
  return next.toString();
}

/**
 * 주소의 ?year=, ?cycle= 에 해당하는 주기가 없어 화면을 열지 못했을 때 있는 연도로 가는 길 (V3-CYCLE-07).
 * 오류 카드 안에 둔다. 주소의 주기가 있으면(연결 끊김 같은 다른 오류) 그리지 않는다.
 */
export function MissingYearLinks() {
  const [searchParams] = useSearchParams();
  const { cycles, active } = useCycleList();
  const { cycle, year } = scopeFromSearch(searchParams.toString());
  const missing =
    cycle != null ? !cycles.some((c) => c.id === cycle) : year != null && !cycles.some((c) => c.year === year);
  if (!missing || cycles.length === 0) return null;
  return (
    <div className="missing-year">
      <span>볼 연도를 고르세요:</span>
      {cycles.map((c) => (
        <Link key={c.id} to={{ search: searchForCycle(searchParams, c, cycles) }} className="btn btn-sm">
          {cycleOptionLabel(c, active)}
        </Link>
      ))}
    </div>
  );
}

export default function CycleSelect({ cycle, label = '연도 고르기' }: Props) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { cycles, active } = useCycleList();
  const options = withShownCycle<{ id: number; name: string }>(cycles, cycle ?? null);
  if (!cycle || options.length < 2) return null;

  const choose = (id: number) => {
    const c = cycles.find((x) => x.id === id);
    if (c) setSearchParams(searchForCycle(searchParams, c, cycles));
  };

  return (
    <label className="cycle-select" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span className="dim">연도</span>
      <select value={String(cycle.id)} onChange={(e) => choose(Number(e.target.value))} aria-label={label}>
        {options.map((c) => (
          <option key={c.id} value={String(c.id)}>
            {cycleOptionLabel(c, active)}
          </option>
        ))}
      </select>
    </label>
  );
}
