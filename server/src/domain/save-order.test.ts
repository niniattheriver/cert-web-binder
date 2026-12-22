// 늦게 닿은 앞 저장 가려내기(v1.7.2). 칸(key)과 화면(flow)마다 처리한 가장 큰 순번만 잠시 기억한다.
import { describe, expect, it } from 'vitest';
import { createSaveOrder } from './save-order.js';

const MIN = 60_000;
const at = (seq: number, flow = 'f') => ({ flow, seq });

describe('createSaveOrder', () => {
  it('더 나중 저장을 처리한 칸의 앞 저장만 늦은 것이다', () => {
    const order = createSaveOrder();
    expect(order.isLate('1:7:score', at(1))).toBe(false);
    order.record('1:7:score', at(2));
    expect(order.isLate('1:7:score', at(1))).toBe(true);
    expect(order.isLate('1:7:score', at(2))).toBe(false);
    expect(order.isLate('1:7:score', at(3))).toBe(false);
    // 다른 칸, 문항, 사용자, 화면은 따로 센다
    for (const key of ['1:7:reviewed', '1:8:score', '2:7:score']) expect(order.isLate(key, at(1)), key).toBe(false);
    expect(order.isLate('1:7:score', at(1, 'g'))).toBe(false);
  });

  it('앞 순번을 나중에 적어도 기억한 순번은 내려가지 않는다', () => {
    const order = createSaveOrder();
    order.record('k', at(5));
    order.record('k', at(3));
    expect(order.isLate('k', at(4))).toBe(true);
  });

  it('차례를 싣지 않은 저장은 늦은 것으로 보지도, 기억하지도 않는다', () => {
    const order = createSaveOrder();
    order.record('k', {}, 7);
    order.record('k', { seq: 9 }, 7);
    expect(order.isLate('k', {})).toBe(false);
    expect(order.isLate('k', { seq: 1 })).toBe(false);
    expect(order.versionLeft('k', {})).toBe(0);
  });

  it('after 에 적은 앞 화면이 보낸 저장은 마지막 것까지 모두 늦은 것이 된다. 그 뒤 순번은 아니다(되살아난 화면)', () => {
    const order = createSaveOrder();
    order.record('k', { ...at(1, 'new'), after: [at(4, 'old'), at(2, 'older')] });
    expect(order.isLate('k', at(4, 'old'))).toBe(true);
    expect(order.isLate('k', at(2, 'older'))).toBe(true);
    expect(order.isLate('k', at(5, 'old'))).toBe(false);
    expect(order.isLate('other', at(1, 'old'))).toBe(false);
  });

  it('같은 화면이 남긴 마지막 판을 돌려준다. 앞 화면을 비롯한 다른 화면이 남긴 판은 제 것으로 치지 않는다', () => {
    const order = createSaveOrder();
    order.record('k', at(1, 'old'), 4);
    expect(order.versionLeft('k', at(2, 'old'))).toBe(4);
    expect(order.versionLeft('k', { ...at(1, 'new'), after: [at(2, 'old')] })).toBe(0);
    order.record('k', { ...at(1, 'new'), after: [at(2, 'old')] }, 6);
    expect(order.versionLeft('k', at(2, 'new'))).toBe(6);
    expect(order.versionLeft('k', at(3, 'old'))).toBe(4);
  });

  it('10분이 지나면 잊는다', () => {
    let t = 100 * MIN;
    const order = createSaveOrder({ now: () => t });
    order.record('k', at(5), 3);
    t += 9 * MIN;
    expect(order.isLate('k', at(1))).toBe(true);
    t += 1 * MIN;
    expect(order.isLate('k', at(1))).toBe(false);
    expect(order.versionLeft('k', at(6))).toBe(0);
  });

  it('기억하는 칸 수를 넘으면 가장 오래전에 적은 것부터 버린다', () => {
    const order = createSaveOrder({ maxKeys: 3 });
    for (const k of ['a', 'b', 'c']) order.record(k, at(2));
    order.record('a', at(3)); // 다시 적은 것은 새것이다
    order.record('d', at(2));
    expect(order.isLate('b', at(1))).toBe(false);
    for (const k of ['a', 'c', 'd']) expect(order.isLate(k, at(1)), k).toBe(true);
  });
});
