/**
 * 늦게 닿은 앞 저장 가려내기 (v1.7.2)
 *
 * 탭을 닫거나 새로 고칠 때 화면은 답을 기다리던 저장과 마지막 저장을 함께 내보내므로, 서버에는 뒤바뀌어 닿을 수 있다. 마지막 저장이
 * 글을 원래대로 되돌린 것이면 바꿀 것이 없어 판도 오르지 않아, 늦게 닿은 앞 저장이 지운 글을 되살린다. 그래서 화면이 보낸 차례로
 * 칸마다 처리한 가장 큰 순번을 기억하고, 그보다 앞선 저장은 쓰지 않게 한다. 요청이 뒤바뀌는 것은 길어야 몇 초라 메모리에만 잠시 둔다.
 */
import { z } from 'zod';

const flow = z.string().min(1).max(64);
const seq = z.number().int().min(1);

/** 저장 본문에 함께 싣는 차례. 없는 요청(1.7.1 화면, 스크립트)은 차례를 보지 않는다 */
export const sentOrderFields = {
  /** 화면을 열 때마다 새로 짓는 이름 */
  flow: flow.optional(),
  /** 그 화면이 보낸 순번 */
  seq: seq.optional(),
  /** 같은 탭에서 이미 사라진 앞 화면들과 그 마지막 순번: 이 저장은 그 화면들이 보낸 모든 저장보다 나중이다 */
  after: z.array(z.object({ flow, seq })).max(5).optional(),
};

interface SentOrder {
  flow?: string;
  seq?: number;
  after?: { flow: string; seq: number }[];
}

export interface SaveOrder {
  /** 같은 화면이 이 칸(key)에 더 나중에 보낸 저장을 이미 처리했는가 */
  isLate(key: string, sent: SentOrder): boolean;
  /** 이 칸에 이미 처리한 바로 그 저장인가. 답을 받기 전에 연결이 끊기면 브라우저가 같은 요청을 스스로 다시 보낸다 */
  isRepeat(key: string, sent: SentOrder): boolean;
  /** 이 칸의 이 저장까지 처리했다. rowVersion 은 그 저장이 남긴 판 */
  record(key: string, sent: SentOrder, rowVersion?: number): void;
  /** 이 화면이 이 칸에 앞서 넣은 저장이 남긴 판(없으면 0): 화면이 그 답을 아직 듣지 못했을 수 있다 */
  versionLeft(key: string, sent: SentOrder): number;
}

export function createSaveOrder({
  keepMs = 10 * 60_000,
  maxKeys = 5_000,
  now = () => performance.now(), // 벽시계를 고쳐도 흔들리지 않는 시계
}: { keepMs?: number; maxKeys?: number; now?: () => number } = {}): SaveOrder {
  interface Handled {
    /** 이보다 앞선 순번은 늦은 것이다 */
    seq: number;
    /** 이 화면이 보내 마지막으로 처리한 저장의 순번 */
    done?: number;
    rowVersion: number;
    at: number;
  }
  /** 적은 지 오래된 것부터 놓인다 */
  const handled = new Map<string, Handled>();
  const kept = (h: Handled): boolean => now() - h.at < keepMs;
  const find = (key: string, flow?: string): Handled | undefined => {
    const h = handled.get(`${key}:${flow}`);
    return h && kept(h) ? h : undefined;
  };
  const put = (key: string, flow: string, seq: number, rowVersion: number, done?: number): void => {
    const last = find(key, flow);
    handled.delete(`${key}:${flow}`);
    handled.set(`${key}:${flow}`, { seq: Math.max(last?.seq ?? 0, seq), done: done ?? last?.done, rowVersion, at: now() });
  };
  return {
    isLate(key, sent) {
      const h = find(key, sent.flow);
      return h != null && sent.seq != null && sent.seq < h.seq;
    },
    isRepeat(key, sent) {
      return sent.seq != null && find(key, sent.flow)?.done === sent.seq;
    },
    record(key, sent, rowVersion = 0) {
      // 앞 화면이 보낸 것은 마지막 것까지 모두 늦은 것이 된다
      for (const o of sent.after ?? []) put(key, o.flow, o.seq + 1, find(key, o.flow)?.rowVersion ?? 0);
      if (sent.flow != null && sent.seq != null) put(key, sent.flow, sent.seq, rowVersion, sent.seq);
      for (const [k, h] of handled) {
        if (handled.size <= maxKeys && kept(h)) break;
        handled.delete(k);
      }
    },
    versionLeft(key, sent) {
      return find(key, sent.flow)?.rowVersion ?? 0;
    },
  };
}
