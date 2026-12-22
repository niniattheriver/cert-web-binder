/** fix6-w4c-import-*.spec.ts 가 쓰는 작은 문항 PDF: 표지(분야명, 개정판 연도)와 한 쪽에 한 문항. 글꼴은 넣지 않고 글자 코드만 적는다 */

interface PdfQuestion {
  no: string;
  body: string;
  max: number;
}

/** pages[i] = i+1 쪽의 줄 목록. 글자마다 유니코드 값을 그대로 CID 로 쓰고 ToUnicode 로 되돌리므로 한글도 뽑힌다 */
function buildPdf(pages: string[][]): Buffer {
  const hex = (s: string) => Buffer.from(s, 'utf16le').swap16().toString('hex');
  const stream = (s: string) => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
  const cmap =
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n' +
    '1 begincodespacerange <0000> <FFFF> endcodespacerange\n' +
    '1 beginbfrange <0000> <FFFF> <0000> endbfrange\nendcmap end end';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${7 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /Demo /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 6 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Demo /DW 1000 /FontDescriptor 5 0 R /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>',
    '<< /Type /FontDescriptor /FontName /Demo /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>',
    stream(cmap),
    ...pages.flatMap((lines, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${8 + i * 2} 0 R >>`,
      stream(`BT /F1 10 Tf 40 760 Td ${lines.map((l) => `<${hex(l)}> Tj`).join(' 0 -16 Td ')} ET`),
    ]),
  ];
  let out = '%PDF-1.4\n';
  const at: number[] = [];
  objects.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export function questionPdf(year: number, cover: string, questions: PdfQuestion[]): Buffer {
  return buildPdf([
    ['신임인증 심사점검표', cover, `${year} 년 개정판`],
    ...questions.map((q) => ['문항', `기본B ${q.no} ${q.body}`, '배점', `(${q.max})`, '아니오', '설명 없음']),
  ]);
}
