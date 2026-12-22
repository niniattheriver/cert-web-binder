/**
 * 파일 업로드 공용 유틸 (v1.5 Phase 2 — 문항 첨부·지침서 원본파일 공용)
 * - MIME은 클라이언트 신고값을 버리고 확장자에서 서버가 재판정한다.
 * - inline 미리보기는 pdf/png/jpg 화이트리스트만 (HTML/SVG 저장형 XSS 차단 — A-7).
 * - sha256은 스트림으로 계산(메모리 버퍼 금지).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 확장자 → MIME 재판정. 미등록 확장자는 octet-stream(항상 attachment 다운로드). */
export const EXT_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  hwp: 'application/x-hwp',
  hwpx: 'application/x-hwpx',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  md: 'text/markdown',
  zip: 'application/zip',
};

/**
 * inline 미리보기 허용 MIME — 기본 화이트리스트(pdf/png/jpg) + 래스터 이미지(gif/webp).
 * 첨부 미리보기 창이 이미지도 그려야 해서 gif/webp 를 더했다. 둘 다 스크립트를
 * 품을 수 없는 래스터 형식이다. **svg·html 은 계속 제외** — 저장형 XSS 경로(A-7)이기 때문.
 */
export const INLINE_MIME = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export function mimeFromName(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

/** multer(busboy)는 파일명을 latin1로 디코드한다 — 한글 파일명 UTF-8 복원 */
export function decodeFileName(raw: string): string {
  try {
    return Buffer.from(raw, 'latin1').toString('utf8');
  } catch {
    return raw;
  }
}

/**
 * multer.diskStorage 의 destination: 업로드 임시 폴더(files/tmp)를 만들고 그 경로를 넘긴다. 본문을 읽는 이벤트 안에서 불려
 * Express 의 오류 처리 밖이므로, 폴더를 만들지 못한 오류(저장 공간 부족, 권한)를 던지면 서버가 통째로 꺼진다. cb 로 넘겨 그
 * 요청만 실패하게 한다. cb(null) 은 try 밖에 둔다: 뒤에서 난 오류로 cb 를 두 번 부르지 않게.
 */
export function uploadTmpDestination(tmpDir: string) {
  return (_req: unknown, _file: unknown, cb: (error: Error | null, destination: string) => void): void => {
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
    } catch (err) {
      cb(err as Error, tmpDir);
      return;
    }
    cb(null, tmpDir);
  };
}

/** 파일을 스트림으로 읽어 sha256 계산 (메모리 버퍼 없음) */
export function sha256OfFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * filename*=UTF-8''<값> 의 값 부분(RFC 8187, 구 RFC 5987 의 attr-char 만 남긴다).
 * encodeURIComponent 는 ' ( ) * 를 그대로 두는데 이 넷은 attr-char 가 아니다. Chrome, Edge 는 이런 filename* 을
 * 통째로 버리고 한글이 _ 로 바뀐 ASCII 폴백 이름으로 저장한다('26 지침(개정).pdf 같은 이름).
 */
export function encodeRfc8187Value(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Content-Disposition 값(RFC 8187: ASCII 폴백 + UTF-8 파일명) */
export function dispositionFor(kind: 'inline' | 'attachment', origName: string): string {
  const asciiName = origName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_') || 'file';
  return `${kind}; filename="${asciiName}"; filename*=UTF-8''${encodeRfc8187Value(origName)}`;
}

/**
 * files/tmp 고아 파일 스윕 — 업로드 도중 프로세스가 죽으면(크래시·강제 종료) multer의
 * 요청 단위 정리가 실행되지 못해 임시 파일이 영구 잔존한다. 기동 시 24시간 지난 것만 삭제
 * (동시 실행 중인 다른 프로세스의 진행 중 업로드와 경합 방지). 임시 파일이므로
 * 하드삭제 금지 가드레일 대상 아님.
 */
export function sweepTmpDir(filesDir: string, maxAgeMs = 24 * 60 * 60 * 1000): number {
  const tmpDir = path.join(filesDir, 'tmp');
  if (!fs.existsSync(tmpDir)) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of fs.readdirSync(tmpDir)) {
    const p = path.join(tmpDir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.rmSync(p, { force: true });
        removed += 1;
      }
    } catch {
      /* 스윕 실패는 치명적이지 않음 — 다음 기동에서 재시도 */
    }
  }
  return removed;
}
