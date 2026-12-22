/**
 * 내용주소(content-addressed) 파일 저장소 — API 계약(POST /api/docs)
 * data/files/sha256/<앞2자>/<나머지62자>.<확장자> — 동일 내용은 물리 파일 1개만 존재.
 * 확장자는 판본 형식(document_version.file_kind)에서 온다: pdf 는 .pdf, Office 는 원래 확장자,
 * 텍스트는 .txt, 그림은 추출기 라벨에 적힌 실제 형식(.png, .jpg 등). 기본값이 pdf 라서 형식을 넘기지 않는
 * 기존 호출은 그대로 동작한다.
 * 쓰기는 임시파일 + rename(원자적): 중단돼도 반쪽 파일이 정식 경로에 남지 않는다. 쓰기에 실패하면 임시 파일도 지운다.
 * 같은 이름의 파일이 이미 있어도 내용이 맞을 때만 함께 쓴다(files/stored-file.ts placeBuffer). 확인하지 않으면 새 연도 버전,
 * 다른 자료로 올린 같은 파일까지 손상된 원본을 내려준다(V5-REANCHOR-06). 첨부 저장(files/attachments)도 같은 함수를 쓴다.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { placeBuffer, type Placed } from '../files/stored-file.js';
import { imageExtOfExtractor } from '../office/image.js';

export function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const KIND_EXT: Record<string, string> = {
  pdf: 'pdf',
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
  hwpx: 'hwpx',
  text: 'txt',
};

/**
 * 판본 형식 → 저장 파일 확장자 (모르는 값은 pdf: 008 이전 행과 같은 규칙).
 * 그림은 형식이 여럿이라 추출기 라벨('image-jpeg-v1' → jpg)로 정한다. 라벨을 읽지 못하면 bin.
 */
export function extForKind(fileKind: string | null | undefined, extractor?: string | null): string {
  if (fileKind === 'image') return imageExtOfExtractor(extractor) ?? 'bin';
  return (fileKind && KIND_EXT[fileKind]) || 'pdf';
}

/** filesDir(= data/files) 기준 상대 경로 */
export function contentRelPath(sha256: string, ext = 'pdf'): string {
  return path.join('sha256', sha256.slice(0, 2), sha256.slice(2) + '.' + ext);
}

/** 절대 경로 */
export function contentPath(filesDir: string, sha256: string, ext = 'pdf'): string {
  return path.join(filesDir, contentRelPath(sha256, ext));
}

/**
 * 내용주소 자리에 buf 를 둔다: 멀쩡한 같은 파일이 있으면 무동작(내용주소라 재작성 불필요), 있는데 손상됐으면 옮겨 두고
 * 되살린다(V7-OPS-01). 저장하기 전의 상태를 돌려준다
 */
export function saveContentAddressed(
  filesDir: string,
  sha256: string,
  buf: Uint8Array,
  ext = 'pdf',
): Placed {
  return placeBuffer(contentPath(filesDir, sha256, ext), buf, sha256);
}
