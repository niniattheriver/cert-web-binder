/**
 * 저장 공간 부족(서버 PC 디스크가 가득 참)을 알아보고 원인을 알리는 507 로 답한다(g6 SR-05)
 *
 * - 원인별 문장이 백업 라우트(routes/admin.ts backupFailureMessage)에만 있어서, 같은 상황의 근거자료 업로드,
 *   문항 첨부, 문항 저장, 로그인(세션 저장)은 '서버 오류가 발생했습니다. 잠시 후 다시 시도하세요.'로만 보였다.
 *   디스크가 찬 상황에서 다시 시도는 도움이 되지 않는다.
 * - 507(Insufficient Storage)과 details 로 답한다. 화면(web/src/api.ts messageFor)은 500 이상이면 details 를 보인다.
 * - 응답에는 서버 경로나 오류 원문을 싣지 않고, 서버 창에는 원래 오류를 남긴다. 디스크가 차 있는 동안 같은 자리의 실패는
 *   10분에 한 번만 오류 전체(스택)를 남기고 나머지는 한 줄로 줄인다(V7-OPS-05).
 * - 올린 파일을 자료 폴더에 쓸 권한이 없는 것도 원인을 알린다(sendIfCannotStore, 500).
 */
import type { Response } from 'express';
import { isPermissionError } from '../config.js';
import { createLogThrottle } from '../log-throttle.js';

export const STORAGE_FULL_MESSAGE = '서버 PC의 저장 공간이 부족해 저장하지 못했습니다. 관리자에게 알리세요.';
export const STORAGE_DENIED_MESSAGE = '서버 PC의 자료 폴더(data)에 쓸 권한이 없어 저장하지 못했습니다. 관리자에게 알리세요.';

/** 디스크 가득 참(ENOSPC), SQLite 가득 참(SQLITE_FULL), 디스크 할당량 초과(EDQUOT) */
const FULL_CODES = new Set(['ENOSPC', 'SQLITE_FULL', 'EDQUOT']);

/** 저장 공간 부족 오류인가(다른 오류의 cause 로 감싸인 것도 3단계까지 본다) */
export function isStorageFull(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur !== null && typeof cur === 'object'; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && FULL_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

const fullErrorLog = createLogThrottle(10 * 60_000);

/**
 * 저장 공간 부족이면 서버 창에 원래 오류를 남기고 507 과 원인 문장으로 답한 뒤 true.
 * 아니면 아무것도 하지 않고 false (호출한 쪽이 원래 처리를 이어 간다).
 */
export function sendIfStorageFull(res: Response, err: unknown, where: string): boolean {
  if (!isStorageFull(err)) return false;
  // 자리: 번호만 다른 요청(/api/questions/1, /2)은 같은 자리로 본다
  if (fullErrorLog(where.replace(/\d+/g, 'N')) !== null) console.error(`[저장 공간 부족] ${where}:`, err);
  else console.error(`[저장 공간 부족] ${where}: ${err instanceof Error ? err.message : String(err)}`);
  if (!res.headersSent) res.status(507).json({ error: 'storage_full', details: STORAGE_FULL_MESSAGE });
  return true;
}

/**
 * 올린 파일을 자료 폴더에 쓰지 못한 오류에 답하고 true: 저장 공간 부족은 507, 쓰기 권한 없음은 500 과 원인 문장. 그 밖이면 false.
 * 업로드 경로에서만 쓴다: 파일을 쓰던 중이 아니면 권한 오류가 자료 폴더의 권한을 뜻하지 않는다.
 */
export function sendIfCannotStore(res: Response, err: unknown, where: string): boolean {
  if (sendIfStorageFull(res, err, where)) return true;
  if (!isPermissionError(err)) return false;
  console.error(`[저장 권한 없음] ${where}:`, err);
  if (!res.headersSent) res.status(500).json({ error: 'storage_denied', details: STORAGE_DENIED_MESSAGE });
  return true;
}
