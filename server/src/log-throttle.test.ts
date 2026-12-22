// 되풀이되는 서버 창 로그의 간격 (V7-OPS-05, V8-AUTH-01)
import { describe, expect, it } from 'vitest';
import { createLogThrottle } from './log-throttle.js';

describe('createLogThrottle', () => {
  it('같은 key 는 간격 안에 한 번만, 다음에는 그사이 건너뛴 횟수를 돌려준다', () => {
    let t = 1000;
    const throttle = createLogThrottle(60_000, 10, () => t);
    expect(throttle('a')).toBe(0);
    expect(throttle('a')).toBeNull();
    t += 59_999;
    expect(throttle('a')).toBeNull();
    expect(throttle('b')).toBe(0); // 다른 key 는 따로
    t += 1;
    expect(throttle('a')).toBe(2);
    expect(throttle('a')).toBeNull();
  });

  it('시계가 뒤로 가도 막힌 채로 남지 않는다', () => {
    let t = 10_000_000;
    const throttle = createLogThrottle(60_000, 10, () => t);
    expect(throttle('a')).toBe(0);
    t = 0;
    expect(throttle('a')).toBe(0);
  });

  it('key 를 계속 바꿔 보내도 정해진 수까지만 남긴다', () => {
    let t = 0;
    const throttle = createLogThrottle(60_000, 3, () => t);
    const logged = (n: number) => Array.from({ length: n }, (_, i) => throttle(`k${t}-${i}`)).filter((v) => v !== null).length;
    expect(logged(100)).toBe(3);
    t += 60_000;
    expect(logged(100)).toBe(3);
  });
});
