// 서버측 PDF 텍스트 추출 — 설계서 §3.1-2
// pdfjs-dist **legacy Node 빌드** 사용(클라이언트 뷰어와 동일 엔진·동일 버전 4.10.38).
// cMaps/standard_fonts는 node_modules 내 pdfjs-dist 동봉 자산을 로컬 경로로 지정(런타임 인터넷 0).
// 줄 구성: item.hasEOL + transform Y 변화로만 줄바꿈 판단(간격 기반 공백 추정은 과설계 — 하지 않음).

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem, TextMarkedContent } from 'pdfjs-dist/types/src/display/api.js';
import { IsolatedBusyError, IsolatedMemoryError, IsolatedTimeoutError, runIsolated } from '../jobs/isolated.js';
import { OFFICE_PARSE_MAX_HEAP_MB, OFFICE_PARSE_TIMEOUT_MS } from '../office/index.js';
import { normalizeText } from './normalize.js';

const require = createRequire(import.meta.url);
const PDFJS_ROOT = path.dirname(require.resolve('pdfjs-dist/package.json'));
const CMAP_URL = path.join(PDFJS_ROOT, 'cmaps') + path.sep;
const STANDARD_FONT_DATA_URL = path.join(PDFJS_ROOT, 'standard_fonts') + path.sep;

export interface PageText {
  pageNo: number; // 1-기준
  text: string; // 정규화(NFC·제로폭 제거·\n 통일)된 페이지 전체 텍스트
  charCount: number; // 공백 제외 문자수 — §3.1-5 텍스트 밀도(스캔 혼입) 위생 점검용
}

/** 암호화/열람제한 PDF — 즉시 거부용 명확한 에러 (§3.1-1) */
export class EncryptedPdfError extends Error {
  constructor() {
    super('암호(열람 제한)가 걸린 PDF입니다. 암호를 푼 PDF로 다시 올려 주세요.');
    this.name = 'EncryptedPdfError';
  }
}

/** 파싱 불가(손상 등) PDF — 거부 + 원인 표시용 */
export class InvalidPdfError extends Error {
  constructor(cause: string) {
    super(`PDF를 해석할 수 없습니다(손상 가능성): ${cause}`);
    this.name = 'InvalidPdfError';
  }
}

/**
 * 작업 스레드 해석 상한(시간, 메모리, 대기 줄)에 걸렸다. InvalidPdfError 의 하위라 기존 400 경로를 그대로 타고,
 * 문장은 손상 안내가 아니라 상한 안내다. limit: 어느 상한인가
 */
export class PdfLimitError extends InvalidPdfError {
  constructor(
    message: string,
    readonly limit: 'timeout' | 'memory' | 'busy',
  ) {
    super('');
    this.message = message;
    this.name = 'PdfLimitError';
  }
}

function isTextItem(it: TextItem | TextMarkedContent): it is TextItem {
  return typeof (it as TextItem).str === 'string';
}

/**
 * PDF 해석 하나가 잡을 수 있는 버퍼 상한, MB: Office 의 압축 해제 상한(office/detect.ts)과 같은 몫이다. 한 쪽의 내용이나 글꼴
 * 하나가 256MB 까지 풀리는 PDF 는 읽고(pdf.js 가 두 배씩 늘리므로 많아야 512MB 를 잡는다), 그보다 크면 멈춘다
 */
export const PDF_MAX_BUFFER_MB = 640;

/** 같은 줄로 간주할 Y 좌표 허용 오차(pt) */
const SAME_LINE_Y_TOLERANCE = 2;

/** pdf.js 가 낸 오류를 거부 사유로 바꾼다: 암호면 EncryptedPdfError, 나머지는 손상(InvalidPdfError) */
async function readPdf<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    const e = err as { name?: string; message?: string };
    if (e?.name === 'PasswordException') throw new EncryptedPdfError();
    throw new InvalidPdfError(e?.message ?? String(err));
  }
}

/**
 * PDF 파일(경로 또는 버퍼) → 페이지별 정규화 텍스트.
 * 암호화 PDF는 EncryptedPdfError, 손상 PDF는 InvalidPdfError로 거부. 문서는 열리지만 쪽을 읽을 수 없는 PDF (깨진 쪽
 * 트리)도 손상이다(V5-REANCHOR-07).
 */
export async function extractPdfPages(input: string | Uint8Array): Promise<PageText[]> {
  const data = typeof input === 'string' ? new Uint8Array(fs.readFileSync(input)) : input;
  const pdf = await readPdf(
    getDocument({
      data,
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONT_DATA_URL,
      useSystemFonts: false,
    }).promise,
  );
  try {
    const pages: PageText[] = [];
    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
      const page = await readPdf(pdf.getPage(pageNo));
      const tc = await readPdf(page.getTextContent());
      const lines: string[] = [];
      let current = '';
      let currentY: number | null = null;
      let pendingEOL = false;
      for (const raw of tc.items) {
        if (!isTextItem(raw)) continue;
        const y = raw.transform[5] as number;
        const newLineByY = currentY !== null && Math.abs(y - currentY) > SAME_LINE_Y_TOLERANCE;
        if ((pendingEOL || newLineByY) && current.length > 0) {
          lines.push(current);
          current = '';
        }
        pendingEOL = false;
        if (raw.str.length > 0) {
          current += raw.str;
          currentY = y;
        }
        if (raw.hasEOL) pendingEOL = true;
      }
      if (current.length > 0) lines.push(current);
      const text = normalizeText(lines.join('\n'));
      pages.push({ pageNo, text, charCount: text.replace(/\s/g, '').length });
    }
    return pages;
  } finally {
    await pdf.destroy();
  }
}

/** 작업 스레드가 돌려준 오류 → 주 스레드에서 낸 것과 같은 종류, 같은 문장의 오류 (InvalidPdfError 는 접두어를 다시 붙이지 않는다) */
function revivePdfError(e: { name: string; message: string }): Error | undefined {
  if (e.name === 'EncryptedPdfError') return new EncryptedPdfError();
  if (e.name === 'InvalidPdfError') {
    const err = new InvalidPdfError('');
    err.message = e.message;
    return err;
  }
  return undefined;
}

/** 작업 스레드의 시간, 메모리, 대기 줄 오류 → 사용자용 PdfLimitError. 다른 오류면 null */
export function toPdfLimit(e: unknown): PdfLimitError | null {
  if (e instanceof PdfLimitError) return e;
  if (e instanceof IsolatedTimeoutError) {
    return new PdfLimitError(
      `PDF를 읽는 데 ${Math.round(OFFICE_PARSE_TIMEOUT_MS / 60_000)}분이 넘게 걸려 멈췄습니다. 파일이 손상되지 않았는지 확인하고, 필요한 쪽만 남겨 다시 올려 주세요.`,
      'timeout',
    );
  }
  if (e instanceof IsolatedMemoryError) {
    return new PdfLimitError('PDF가 너무 커서 읽지 못했습니다. 필요한 쪽만 남기거나 나눠서 다시 올려 주세요.', 'memory');
  }
  if (e instanceof IsolatedBusyError) {
    return new PdfLimitError('지금 다른 파일을 여럿 읽고 있어 이 파일을 받지 못했습니다. 잠시 뒤 다시 올려 주세요.', 'busy');
  }
  return null;
}

/**
 * 요청 처리용 추출: extractPdfPages 를 작업 스레드(jobs/isolated.ts)에서 돌린다. pdf.js legacy 빌드는 Node 에서 따로
 * worker 를 띄우지 않고 부른 스레드에서 해석하므로, 주 스레드에서 부르면 쪽이 많거나 연산이 많은 PDF 하나가 그동안
 * 서버의 다른 요청을 모두 멈춘다. 시간, 힙 상한은 Office 해석과 같고, 압축을 푸는 버퍼에도 상한을 둔다. 암호, 손상은
 * 주 스레드와 같은 오류와 문장, 상한에 걸리면 PdfLimitError. data 는 복사본을 만들어 작업 스레드로 옮긴다(넘긴 배열은 그대로 쓸 수 있다).
 */
export async function extractPdfPagesIsolated(data: Uint8Array): Promise<PageText[]> {
  const own = new Uint8Array(data);
  try {
    return await runIsolated<PageText[]>(
      new URL(import.meta.url),
      'extractPdfPages',
      [own],
      {
        timeoutMs: OFFICE_PARSE_TIMEOUT_MS,
        maxOldGenerationSizeMb: OFFICE_PARSE_MAX_HEAP_MB,
        maxBufferMb: PDF_MAX_BUFFER_MB,
        transfer: [own.buffer],
      },
      revivePdfError,
    );
  } catch (e) {
    throw toPdfLimit(e) ?? e;
  }
}
