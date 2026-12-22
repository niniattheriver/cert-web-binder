/**
 * 문항 화면과 자유형식 문서 편집기의 저장 줄(v1.7.2, V1-EDIT-02, V1-EDIT-06)
 *
 * 저장은 앞 저장의 답을 받은 뒤 하나씩 보낸다: 다음 저장이 앞 저장으로 바뀐 판과 기준값을 달고 나가게 하려는 것이다.
 * 줄은 화면(QuestionDetail, RichEditor) 밖에 둔다: 화면을 떠난 뒤에도 남은 저장이 이어지고, 탭을 닫거나 새로 고칠 때 마저 보낼 수 있다.
 * 그때는 답을 기다릴 시간이 없으므로, 입력이 멈추길 기다리던 저장까지 그 자리에서 모두 보낸다(keepalive 라 탭이 닫혀도 간다).
 * 로그아웃도 세션을 끝내기 전에 남은 저장부터 보낸다(flushSaves).
 */
import { ApiError } from './api';
import { leaveSaveOrder } from './saveOrder';

interface QueuedSave {
  /** 같은 문항의 같은 칸, 같은 문서면 같은 이름 */
  slot: string;
  /** leaving: 화면이 곧 사라져 앞 저장의 답을 기다리지 못하고 보낸다 */
  run: (leaving: boolean) => Promise<void>;
}

/** 차례를 기다리는 저장 */
let waiting: QueuedSave[] = [];
/** 지금까지 줄에 넣은 저장이 모두 끝나는 때 */
let tail: Promise<void> = Promise.resolve();
let leaving = false;
const flushers = new Set<() => void>();

/** 저장 하나가 뜻밖의 오류로 끝나도 줄은 이어진다 */
function start(q: QueuedSave, isLeavingNow: boolean): Promise<void> {
  return q.run(isLeavingNow).catch((e: unknown) => console.error('저장 처리 오류:', e));
}

export function enqueueSave(slot: string, run: QueuedSave['run']): void {
  const q: QueuedSave = { slot, run };
  waiting.push(q);
  tail = tail.then(() => {
    if (!waiting.includes(q)) return; // 화면이 사라지기 전에 이미 보냈거나(sendWaiting) 버렸다(cancelSaves)
    waiting = waiting.filter((x) => x !== q);
    return start(q, false);
  });
}

/** 이 칸의 저장이 줄에서 차례를 기다리는가(이미 보낸 것은 세지 않는다) */
export function isSaveWaiting(slot: string): boolean {
  return waiting.some((q) => q.slot === slot);
}

/** 이 칸에서 차례를 기다리던 저장을 버린다 */
export function cancelSaves(slot: string): void {
  waiting = waiting.filter((q) => q.slot !== slot);
}

/** 입력이 멈추길 기다리던 저장(debounce)을 줄에 넣는 함수를 등록한다. 돌려준 함수로 뺀다 */
export function onFlushSaves(flush: () => void): () => void {
  flushers.add(flush);
  return () => {
    flushers.delete(flush);
  };
}

/** 차례를 기다리던 저장을 그 자리에서 모두 보낸다 */
function sendWaiting(): void {
  // 같은 칸이면 마지막 것만 보낸다: 앞 것의 글은 뒤 것에 들어 있고, 브라우저가 keepalive 로 보내 주는 양(합계 64KB)도 아낀다
  const last = new Map(waiting.map((q) => [q.slot, q]));
  waiting = [];
  tail = Promise.all([tail, ...[...last.values()].map((q) => start(q, true))]).then(() => {});
}

/** 보내는 중이거나 기다리는 저장이 끝나거나 timeoutMs 가 지나면 돌아온다: 방금 고친 내용을 옛 내용으로 읽어 오지 않게 한다 */
export function savesSettled(timeoutMs: number): Promise<void> {
  return Promise.race([tail, new Promise<void>((resolve) => window.setTimeout(resolve, timeoutMs))]);
}

/**
 * 세션을 끝내기 전에(로그아웃) 남은 저장을 보내고 답을 기다린다. timeoutMs 안에 끝나지 않으면 더 기다리지 않고 마저 보낸 뒤
 * 돌아온다: 서버가 느려도 공용 PC 의 로그아웃은 막지 않는다(저장되지 않은 글은 보관돼 다시 로그인하면 이어서 보낸다)
 */
export async function flushSaves(timeoutMs: number): Promise<void> {
  for (const flush of flushers) flush();
  await Promise.race([tail, new Promise((resolve) => window.setTimeout(resolve, timeoutMs))]);
  sendWaiting();
}

/** 탭을 떠나느라 답을 듣지 못한 저장인가. 서버에는 들어갔을 수 있으므로 실패로 치지 않는다 */
export function cutOffByLeaving(e: unknown): boolean {
  return leaving && e instanceof ApiError && e.status === 0;
}

window.addEventListener('pagehide', () => {
  leaving = true;
  for (const flush of flushers) flush();
  sendWaiting();
  leaveSaveOrder();
});
window.addEventListener('pageshow', () => {
  leaving = false;
});
