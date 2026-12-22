/**
 * 되풀이되는 서버 창 로그의 간격 (V7-OPS-05, V8-AUTH-01): 같은 일이 요청마다 일어나도 로그가 그 글로 차지 않게 한다.
 * 같은 key 는 intervalMs 에 한 번만 남긴다. key 를 요청이 고를 수 있어도(Origin 등) 간격마다 maxKeys 줄을 넘지 않는다.
 */
export function createLogThrottle(
  intervalMs: number,
  maxKeys = 50,
  now: () => number = Date.now,
): (key: string) => number | null {
  const seen = new Map<string, { at: number; skipped: number }>();
  const fresh = (at: number, t: number): boolean => t >= at && t - at < intervalMs; // 시계가 뒤로 가면 다시 남긴다
  /** 남겨도 되면 지난번 뒤로 건너뛴 횟수, 남기지 않으면 null */
  return (key) => {
    const t = now();
    const last = seen.get(key);
    if (last && fresh(last.at, t)) {
      last.skipped += 1;
      return null;
    }
    if (!last && seen.size >= maxKeys) {
      for (const [k, v] of seen) if (!fresh(v.at, t)) seen.delete(k);
      if (seen.size >= maxKeys) return null;
    }
    seen.set(key, { at: t, skipped: 0 });
    return last?.skipped ?? 0;
  };
}
