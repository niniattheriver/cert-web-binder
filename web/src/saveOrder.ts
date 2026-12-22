/**
 * 저장을 보낸 차례(v1.7.2). 탭을 닫거나 새로 고칠 때는 답을 기다리던 저장과 마지막 저장이 함께 나가 서버에 뒤바뀌어 닿을 수 있다.
 * 저장마다 이 화면의 이름과 순번을 실어, 서버가 늦게 닿은 앞 저장을 가려내게 한다(server/src/domain/save-order.ts).
 */
interface SentOrder {
  flow: string;
  seq: number;
}

/** 같은 탭에서 이미 사라진 앞 화면들과 그 마지막 순번(최근 것부터) */
const KEY = 'cwb-save-order';
const KEEP = 3;

/** 이 화면의 이름: 열 때마다 새로 짓는다(http 로 연 화면에는 crypto.randomUUID 가 없다) */
const flow = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
let seq = 0;

function gonePages(): SentOrder[] {
  try {
    const v: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? (v as SentOrder[]).filter((o) => o.flow !== flow) : [];
  } catch {
    return [];
  }
}

/** 지금 보내는 저장의 차례. after 의 화면들이 보낸 저장은 모두 이 저장보다 앞선 것이다 */
export function nextSaveOrder(): SentOrder & { after: SentOrder[] } {
  seq += 1;
  return { flow, seq, after: gonePages() };
}

/** 화면이 사라진다: 이 탭에 다음에 열리는 화면의 저장이 더 나중임을 알 수 있게 적어 둔다 */
export function leaveSaveOrder(): void {
  if (seq === 0) return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify([{ flow, seq }, ...gonePages()].slice(0, KEEP)));
  } catch {
    // 저장 공간을 쓸 수 없으면 앞 화면의 저장을 가려내지 못할 뿐이다
  }
}
