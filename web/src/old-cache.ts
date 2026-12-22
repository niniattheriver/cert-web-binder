/**
 * 1.7.1 까지의 버전이 이 브라우저에 1년 동안 보관하게 한 근거자료의 본문과 그림을 지운다 (V8-AUTH-03).
 *
 * 옛 주소(/api/docs/versions/<id>/render, /media/<n>)로 남은 것은 서버를 거치지 않아, 로그아웃한 공용 PC 에서도 주소만 넣으면
 * 열린다. 로그아웃 응답의 Clear-Site-Data 는 http://내부망IP 에서 브라우저가 무시하고, 지금 화면은 다른 주소(api.ts 의 c=2)를
 * 쓰므로 저절로 없어지지도 않는다. 그래서 로그인한 뒤 브라우저마다 한 번, 캐시에 있는 옛 주소만 새로 받는다: 새 응답은 보관하지
 * 말라는 것(no-store)이라 옛 것이 없어진다(그 사이 로그아웃해 401 이 와도 없어진다). 캐시에 없는 주소는 서버에 묻지 않는다.
 * 편집기 그림(/api/attachments/<내용 해시>)은 주소를 알 길이 없어 지우지 못한다: 남이 주소를 추측할 수도 없다.
 */
import { fetchDocs } from './api';

const DONE_KEY = 'old-cache-cleared';
/** 첫 화면의 요청이 끝난 뒤에 시작한다 */
const START_DELAY_MS = 3000;
/** 자료실 목록에 없는(지운) 근거자료의 버전 번호까지 훑는 여유 */
const EXTRA_IDS = 50;

/** 이 브라우저의 캐시에 있으면 그 응답, 없으면 null. 서버에는 묻지 않는다 */
async function fromCache(url: string): Promise<Response | null> {
  try {
    const res = await fetch(url, { cache: 'only-if-cached', mode: 'same-origin' });
    return res.ok ? res : null;
  } catch {
    return null;
  }
}

/** 새로 받아 옛 항목을 없앤다. 내용은 쓰지 않으므로 머리글만 받고 그만둔다 */
async function replace(url: string): Promise<void> {
  const res = await fetch(url, { cache: 'reload' });
  await res.body?.cancel();
}

async function clearOldCache(): Promise<void> {
  const { docs } = await fetchDocs();
  const lastId = Math.max(0, ...docs.map((d) => d.currentVersion?.id ?? 0)) + EXTRA_IDS;
  for (let id = 1; id <= lastId; id += 1) {
    const base = `/api/docs/versions/${id}`;
    const render = await fromCache(`${base}/render`);
    const model = render ? ((await render.json().catch(() => null)) as { media?: unknown[] } | null) : null;
    const mediaCount = Math.max(1, model?.media?.length ?? 0);
    for (let i = 0; i < mediaCount; i += 1) {
      const media = await fromCache(`${base}/media/${i}`);
      if (!media) continue;
      await media.body?.cancel();
      await replace(`${base}/media/${i}`);
    }
    // 그림 수를 아는 본문을 마지막에 지운다: 도중에 창을 닫아도 다음에 이어서 한다
    if (render) await replace(`${base}/render`);
  }
}

let started = false;

/** 로그인한 화면이 부른다. 이미 마친 브라우저에서는 아무 일도 하지 않고, 실패하면 다음에 화면을 열 때 다시 한다 */
export function clearOldCacheOnce(): void {
  if (started) return;
  started = true;
  try {
    if (localStorage.getItem(DONE_KEY) === '1') return;
  } catch {
    /* 저장소를 못 쓰는 브라우저: 화면을 열 때마다 훑는다 */
  }
  window.setTimeout(() => {
    clearOldCache()
      .then(() => localStorage.setItem(DONE_KEY, '1'))
      .catch(() => {});
  }, START_DELAY_MS);
}
