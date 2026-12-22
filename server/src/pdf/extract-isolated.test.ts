// PDF 글자 추출의 작업 스레드 실행 (SR-01, IMPDOC-04): 결과, 오류 종류와 문장이 주 스레드 추출과 같다.
import { afterAll, describe, expect, it } from 'vitest';
import { buildBrokenPageTreePdf, buildInflatedPdf, buildTestPdf } from '../docs/test-pdf-util.js';
import { closeIdleWorkers, IsolatedBusyError, IsolatedMemoryError, IsolatedTimeoutError } from '../jobs/isolated.js';
import {
  EncryptedPdfError,
  extractPdfPages,
  extractPdfPagesIsolated,
  InvalidPdfError,
  PdfLimitError,
  toPdfLimit,
} from './extract.js';

afterAll(() => closeIdleWorkers());

/** 빈 사용자 암호로 열리지 않는 표준 보안 처리기 사전을 단 1쪽 PDF (pdf.js 가 PasswordException 을 낸다) */
function encryptedPdf(): Uint8Array {
  const hex32 = (b: number): string => `<${b.toString(16).padStart(2, '0').repeat(32)}>`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
    `<< /Filter /Standard /V 1 /R 2 /O ${hex32(0x11)} /U ${hex32(0x22)} /P -4 >>`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  const id = '<00112233445566778899aabbccddeeff>';
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [${id} ${id}] >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

async function caught(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('오류가 나야 한다');
}

describe('extractPdfPagesIsolated', () => {
  it('주 스레드 추출과 같은 쪽 글자를 돌려주고 넘긴 배열은 그대로 쓸 수 있다', async () => {
    const pdf = buildTestPdf([['First page line', 'second line'], ['Page two']]);
    const iso = await extractPdfPagesIsolated(pdf);
    expect(iso).toEqual(await extractPdfPages(new Uint8Array(pdf)));
    expect(iso.map((p) => p.pageNo)).toEqual([1, 2]);
    expect(pdf.byteLength).toBeGreaterThan(0); // 작업 스레드로 옮긴 것은 복사본
  }, 60_000);

  it('암호 PDF, 손상 PDF: 같은 오류 종류와 같은 문장(접두어를 두 번 붙이지 않는다)', async () => {
    const enc = encryptedPdf();
    const main = await caught(extractPdfPages(new Uint8Array(enc)));
    expect(main).toBeInstanceOf(EncryptedPdfError);
    const iso = await caught(extractPdfPagesIsolated(enc));
    expect(iso).toBeInstanceOf(EncryptedPdfError);
    expect(iso.message).toBe(main.message);

    const broken = new TextEncoder().encode('%PDF-1.4\n깨진 내용');
    const mainBroken = await caught(extractPdfPages(new Uint8Array(broken)));
    const isoBroken = await caught(extractPdfPagesIsolated(broken));
    expect(mainBroken).toBeInstanceOf(InvalidPdfError);
    expect(isoBroken).toBeInstanceOf(InvalidPdfError);
    expect(isoBroken.message).toBe(mainBroken.message);
    expect(isoBroken.message.match(/PDF를 해석할 수 없습니다/g)).toHaveLength(1);
  }, 60_000);

  it('V5-REANCHOR-07: 문서는 열리지만 쪽을 읽을 수 없는 PDF (깨진 쪽 트리)도 손상 PDF 다', async () => {
    const main = await caught(extractPdfPages(buildBrokenPageTreePdf()));
    expect(main).toBeInstanceOf(InvalidPdfError);
    expect(main).not.toBeInstanceOf(PdfLimitError);
    expect(main.message).toContain('PDF를 해석할 수 없습니다(손상 가능성)');
    const iso = await caught(extractPdfPagesIsolated(buildBrokenPageTreePdf()));
    expect(iso).toBeInstanceOf(InvalidPdfError);
    expect(iso).not.toBeInstanceOf(PdfLimitError);
    expect(iso.message).toBe(main.message);
  }, 60_000);

  it('V5-REANCHOR-05: 작은 파일이 크게 풀리는 PDF 는 메모리를 다 쓰기 전에 메모리 상한 안내로 끝난다', async () => {
    const bomb = buildInflatedPdf('Synthetic bomb page', 300);
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);
    const e = await caught(extractPdfPagesIsolated(bomb));
    expect(e).toBeInstanceOf(PdfLimitError);
    expect((e as PdfLimitError).limit).toBe('memory');
    expect(e.message).toContain('PDF가 너무 커서 읽지 못했습니다');
    // 다음 PDF 는 그대로 읽고, 한 쪽의 내용이 100MB 인 PDF (도면 등)는 받는다
    const big = await extractPdfPagesIsolated(buildInflatedPdf('Large drawing page', 100));
    expect(big.map((p) => p.text.trim())).toEqual(['Large drawing page']);
  }, 60_000);

  it('시간, 메모리, 대기 줄 상한은 안내 문장이 있는 PdfLimitError(InvalidPdfError 의 하위)', () => {
    const t = toPdfLimit(new IsolatedTimeoutError(120_000));
    expect(t).toBeInstanceOf(PdfLimitError);
    expect(t).toBeInstanceOf(InvalidPdfError);
    expect(t!.limit).toBe('timeout');
    expect(t!.message).toContain('2분이 넘게 걸려 멈췄습니다');
    expect(t!.message).not.toContain('손상 가능성');
    expect(toPdfLimit(new IsolatedMemoryError())!.limit).toBe('memory');
    expect(toPdfLimit(new IsolatedBusyError())!.message).toContain('잠시 뒤 다시 올려 주세요');
    expect(toPdfLimit(new Error('다른 오류'))).toBeNull();
  });
});
