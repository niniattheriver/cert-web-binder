/**
 * 버전이 낮은 Chrome, Edge에서도 근거자료 PDF가 열리게 하는 보충 코드(polyfill).
 *
 * pdf.js 4.10은 화면 쪽과 worker 쪽 모두에서 Promise.withResolvers를 확인 없이 부른다. 이 함수는 Chrome,
 * Edge 119부터 들어 있어서, 그보다 낮은 버전에서는 PDF를 여는 순간 앱 전체가 하얀 화면이 됐다(Chromium 100, 109
 * 실측, 설계서 §12 '사내 구형 브라우저'). main.tsx의 첫 import와 pdf/pdf-worker.ts에서 불러온다.
 * 이미 있는 브라우저에서는 아무것도 하지 않는다.
 */
type WithResolvers = <T>() => {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const P = Promise as PromiseConstructor & { withResolvers?: WithResolvers };
if (typeof P.withResolvers !== 'function') {
  Object.defineProperty(P, 'withResolvers', {
    configurable: true,
    writable: true,
    value: function withResolvers<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    },
  });
}

export {};
