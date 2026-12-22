/**
 * 연도(주기) 범위: 한 연도에 관한 화면과 API(검색, 결과 요약, 확인 필요, 기관 지표)가 "지금 보는 연도"를
 * 쓰게 하는 공용 도우미 (cycle-scope-2, -4, -5, -6, UI-04).
 * 서버 resolveCycleScope 와 같은 키를 쓴다: cycle(주기 id) > year(연도) > question(그 문항의 주기)
 * > category(그 분야의 주기) > 현재 주기.
 */

export interface CycleScope {
  cycle?: number;
  year?: number;
  question?: number;
  category?: number;
}

/** 화면에 연도를 보일 때 쓰는 주기 요약 */
export interface CycleRef {
  id: number;
  name: string;
  year?: number | null;
}

const KEYS = ['cycle', 'year', 'question', 'category'] as const;

function positiveInt(raw: string | null | undefined): number | undefined {
  if (raw == null || !/^\d{1,9}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n > 0 ? n : undefined;
}

/** 범위를 쿼리 문자열로 (앞의 ? 없이). 비어 있으면 '' */
export function scopeQuery(scope?: CycleScope | null): string {
  if (!scope) return '';
  const qs = new URLSearchParams();
  for (const k of KEYS) {
    const v = scope[k];
    if (v != null) qs.set(k, String(v));
  }
  return qs.toString();
}

/** path 뒤에 범위 쿼리를 붙인다 (path 에 이미 ? 가 있으면 & 로) */
export function withScope(path: string, scope?: CycleScope | null): string {
  const q = scopeQuery(scope);
  if (!q) return path;
  return path + (path.includes('?') ? '&' : '?') + q;
}

/**
 * 화면 맥락에서 온 범위(검색 창, 문항 고르기, 상단 배지)의 요청 주소. 그 연도에 주기가 없으면 서버가 막지 않고
 * 현재 주기로 대신한다(fallback=1, V3-CYCLE-04): /y/2028 처럼 아직 문항이 없는 연도의 화면에서도 검색이 된다.
 */
export function withContextScope(path: string, scope?: CycleScope | null): string {
  const url = withScope(path, scope);
  return scope?.cycle != null || scope?.year != null ? `${url}&fallback=1` : url;
}

/** 문항을 어느 연도에서 찾는지 (검색 창과 문항 고르기의 아래 줄). 현재 주기로 대신했으면 그 사실을 알린다 */
export function searchYearNote(scope: CycleScope, cycle: CycleRef): string {
  if (scope.cycle != null && scope.cycle !== cycle.id) return `주소의 주기가 없어 현재 연도인 ${cycle.name}에서 찾습니다.`;
  if (scope.cycle == null && scope.year != null && scope.year !== cycle.year) {
    return `${scope.year}년 문항이 없어 현재 연도인 ${cycle.name}에서 찾습니다.`;
  }
  return `문항은 ${cycle.name}에서 찾습니다.`;
}

/** 주소 쿼리의 ?cycle=, ?year= (결과 요약, 확인 필요, 기관 정보 화면의 연도) */
export function scopeFromSearch(search: string): CycleScope {
  const params = new URLSearchParams(search);
  const cycle = positiveInt(params.get('cycle'));
  if (cycle != null) return { cycle };
  const year = positiveInt(params.get('year'));
  if (year != null) return { year };
  return {};
}

/**
 * 지금 화면이 보는 연도: 주소 쿼리(?cycle=, ?year=) > 연도 화면(/y/:year) > 분야 목록(/c/:id) > 문항(/q/:id).
 * 그 밖의 화면은 {} (= 현재 주기).
 */
export function scopeFromLocation(pathname: string, search: string): CycleScope {
  const fromSearch = scopeFromSearch(search);
  if (fromSearch.cycle != null || fromSearch.year != null) return fromSearch;
  const m = /^\/(y|c|q)\/(\d+)\/?$/.exec(pathname);
  if (!m) return {};
  const n = positiveInt(m[2]);
  if (n == null) return {};
  if (m[1] === 'y') return { year: n };
  if (m[1] === 'c') return { category: n };
  return { question: n };
}

/** 범위가 비어 있는가 (= 현재 주기) */
export function isEmptyScope(scope: CycleScope): boolean {
  return KEYS.every((k) => scope[k] == null);
}

/** 그 연도 화면으로 가는 주소: 연도가 있으면 ?year=, 없으면(이름만 있는 옛 주기) ?cycle= */
export function yearHref(path: string, cycle: CycleRef): string {
  return withScope(path, cycle.year != null ? { year: cycle.year } : { cycle: cycle.id });
}

// ── 현재 주기 연도 기억 (근거자료 화면의 기본 연도, cycle-scope-7) ─────────────
const ACTIVE_YEAR_KEY = 'active-cycle-year';

/** 서버가 알려 준 현재 주기 연도를 기억한다 (연도 없는 주기면 지운다) */
export function rememberActiveCycleYear(year: number | null | undefined): void {
  try {
    if (year != null) localStorage.setItem(ACTIVE_YEAR_KEY, String(year));
    else localStorage.removeItem(ACTIVE_YEAR_KEY);
  } catch {
    // 저장소를 못 쓰는 브라우저: 기본 연도를 '전체'로 둔다
  }
}

/** 기억해 둔 현재 주기 연도 (모르면 null) */
export function activeCycleYearHint(): number | null {
  try {
    const n = positiveInt(localStorage.getItem(ACTIVE_YEAR_KEY));
    return n != null && n >= 2000 && n <= 2100 ? n : null;
  } catch {
    return null;
  }
}
