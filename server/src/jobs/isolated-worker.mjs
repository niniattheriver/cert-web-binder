/**
 * runIsolated(isolated.ts)의 작업 스레드 쪽: 작업({id, 모듈 주소, 함수 이름, 인자})을 하나씩 받아 그 함수를 부르고
 * 결과나 오류({이름, 메시지})를 같은 id 로 돌려준다. 모듈은 한 번 읽으면 스레드가 살아 있는 동안 다시 쓴다.
 * 모듈 주소와 함수 이름은 서버 코드가 정한 값만 온다(사용자 입력이 아니다).
 *
 * 이 입구는 일반 JavaScript 다: 작업 스레드는 주 프로세스의 tsx 로더(--import tsx)를 물려받지 않으므로,
 * 여기서 tsx 를 직접 등록한 뒤 TypeScript 모듈을 읽는다(서버 코드의 './x.js' import 를 x.ts 로 찾는 것도 tsx 몫이다).
 */
import { register } from 'tsx/esm/api';
import { parentPort } from 'node:worker_threads';

register();

/**
 * 버퍼(ArrayBuffer) 상한(V5-REANCHOR-05): V8 힙 상한은 Uint8Array 의 바이트를 세지 않는데, pdf.js 는 압축을 두 배씩 커지는
 * Uint8Array 에 풀어서 1MB PDF 하나가 서버 메모리를 몇 GB 까지 올렸다. pdf.js 에는 이를 막는 설정이 없으므로, 상한을 건 작업
 * 동안만 이 스레드의 Uint8Array 를 바꿔 끼워 큰 배열을 잡기 전에 이미 잡은 양과 합쳐 본다. 넘으면 그 뒤로는 아무것도 잡지
 * 못하게 해서 해석이 곧 끝나고, 해석기가 오류를 삼켰더라도 읽다 만 결과를 돌려주지 않는다.
 */
const NativeUint8Array = Uint8Array;
/** 이보다 작은 배열은 재지 않는다 */
const CHECK_FROM_BYTES = 1024 * 1024;
let bufferLimit = Infinity;
let overLimit = false;
const CappedUint8Array = new Proxy(NativeUint8Array, {
  construct(target, args, newTarget) {
    const [from] = args; // 크기이거나 복사할 배열. ArrayBuffer 면 새로 잡지 않는다
    const size = typeof from === 'number' ? from : ArrayBuffer.isView(from) ? from.length : 0;
    if (size >= CHECK_FROM_BYTES && process.memoryUsage().arrayBuffers + size > bufferLimit) overLimit = true;
    if (overLimit) throw memoryError();
    return Reflect.construct(target, args, newTarget);
  },
});

/** 주 스레드(isolated.ts)가 이 이름을 보고 IsolatedMemoryError 로 끝내며 이 스레드를 버린다 */
function memoryError() {
  return Object.assign(new Error('작업 스레드가 버퍼 상한을 넘었습니다.'), { name: 'IsolatedMemoryError' });
}

async function callCapped(fn, args, maxBufferMb) {
  bufferLimit = process.memoryUsage().arrayBuffers + maxBufferMb * 1024 * 1024;
  globalThis.Uint8Array = CappedUint8Array;
  try {
    const result = await fn(...args);
    if (overLimit) throw memoryError();
    return result;
  } catch (e) {
    throw overLimit ? memoryError() : e;
  } finally {
    globalThis.Uint8Array = NativeUint8Array;
    bufferLimit = Infinity; // 해석기가 바꿔 끼운 것을 잡아 두었더라도 다음 작업에는 상한이 없게
  }
}

parentPort.on('message', async ({ id, moduleUrl, exportName, args, maxBufferMb }) => {
  try {
    const mod = await import(moduleUrl);
    const fn = mod[exportName];
    if (typeof fn !== 'function') throw new Error(`작업 스레드에서 부를 함수가 없습니다: ${exportName}`);
    const result = maxBufferMb ? await callCapped(fn, args, maxBufferMb) : await fn(...args);
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    parentPort.postMessage({ id, ok: false, error: { name: err.name, message: err.message } });
  }
});
