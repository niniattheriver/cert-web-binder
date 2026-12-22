/**
 * 요청 본문 JSON 파서와 JSON 오류 응답 (index.ts 전역)
 *
 * - 화면은 압축한 요청 본문을 보내지 않는다. 압축 본문 처리(inflate)를 꺼서, 로그인 전에도 닿는 압축 해제 경로를
 *   닫는다(Content-Encoding 이 붙은 본문은 415).
 * - 본문 파서가 내는 4xx(본문이 너무 큼, 압축 본문, 모르는 문자셋)는 그 상태 그대로 돌려주고 서버 오류 로그를 남기지
 *   않는다. 예전에는 500 과 오류 로그가 되어, 잘못된 요청만으로 로그가 쌓였다.
 * - 저장 공간 부족(ENOSPC, SQLITE_FULL)은 507 과 원인 문장으로 답한다(middleware/storage-error.ts).
 */
import express from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { sendIfStorageFull } from './storage-error.js';

export function jsonBody(): RequestHandler {
  return express.json({ limit: '2mb', inflate: false });
}

/** body-parser 가 붙이는 오류 종류 가운데 요청 쪽 잘못(4xx)인 것 */
function isBodyParserClientError(err: unknown): err is { status: number; type: string } {
  if (typeof err !== 'object' || err === null) return false;
  const { status, type } = err as { status?: unknown; type?: unknown };
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    typeof type === 'string' &&
    (type.startsWith('entity.') || type.startsWith('encoding.') || type.startsWith('charset.') || type === 'request.aborted')
  );
}

/** JSON 에러 핸들러 (라우터에서 next(err)로 넘어온 예외 포함). 맨 마지막에 단다 */
export const jsonErrorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  // body-parser JSON 파싱 실패 → 400
  if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
    res.status(400).json({ error: 'invalid_json' });
    return;
  }
  if (isBodyParserClientError(err)) {
    if (!res.headersSent) res.status(err.status).json({ error: err.type });
    return;
  }
  // 어느 요청에서 났는지 함께 남긴다(경로만: 쿼리, 본문, 쿠키는 싣지 않는다)
  const where = `${req.method} ${req.path} 사용자 ${req.user?.id ?? '-'}`;
  // 디스크가 가득 차 DB 쓰기(문항 저장, 로그인 세션 등)가 실패: '잠시 후 다시 시도'가 아니라 원인을 알린다(507)
  if (sendIfStorageFull(res, err, where)) return;
  console.error(`[에러] ${where}`, err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'internal' });
  }
};
