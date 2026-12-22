// 최초 설치의 연습용 예시. seed/seed-demo.ts와 같은 PDF와 인용 위치를 쓰고, 계정이나 주기는 만들지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CreateAnchorInput, RectGroup } from '../anchors/service.js';
import { extractPdfPages } from '../pdf/extract.js';
import { buildPageOffsets } from '../pdf/offsets.js';
import { parseQuestionPdf } from '../pdf/question-parser/index.js';

const prefix = '[연습용 예시] ';
const links = new Map([
  [1, ['50.030.010', '50.030.020']],
  [2, ['50.010.010']],
  [4, ['60.060.010']],
]);

interface Demo {
  docs: { id: number; title: string }[];
  versions: { id: number; document_id: number; file_name: string }[];
  passages: { id: number; label: string; color: string }[];
  anchors: {
    id: number; passage_id: number; document_version_id: number;
    quote_exact: string; quote_prefix: string | null; quote_suffix: string | null;
    start_offset: number; end_offset: number; page_start: number; page_end: number;
    rects_json: string; geometry_primary: number;
  }[];
}

/** PDF 읽기는 데이터베이스 쓰기 잠금을 잡기 전에 마친다. */
export async function loadPracticeMaterials(root = fileURLToPath(new URL('../../../', import.meta.url))) {
  // 배포본에는 필요한 파일만 server/practice 에 모았다. 개발할 때는 저장소의 원본을 읽는다.
  const bundle = path.join(root, 'server', 'practice');
  const dir = fs.existsSync(bundle) ? bundle : path.join(root, 'seed');
  const pdf = dir === bundle ? bundle : path.join(dir, 'demo-pdfs');
  const demo = JSON.parse(fs.readFileSync(path.join(dir, 'demo-anchors.json'), 'utf8')) as Demo;
  const categories = [];
  for (const [code, file] of [
    ['50', '가상문항-50-개인정보보호.pdf'],
    ['60', '가상문항-60-정보보안.pdf'],
  ] as const) {
    const parsed = parseQuestionPdf(await extractPdfPages(path.join(pdf, file)));
    if (!parsed.categoryName || !parsed.questions.length) throw new Error('연습용 예시 문항을 읽을 수 없습니다.');
    categories.push({
      fileName: file,
      code: '연습용 예시 ' + code,
      name: prefix + code + ' ' + parsed.categoryName,
      questions: parsed.questions.map((q) => ({
        ...q,
        body: prefix + q.body,
        topic: q.topic ? prefix + q.topic : null,
      })),
    });
  }

  const documents = [];
  for (const v of demo.versions) {
    const buffer = fs.readFileSync(path.join(pdf, v.file_name));
    const pages = buildPageOffsets(await extractPdfPages(new Uint8Array(buffer)));
    const anchors: (Omit<CreateAnchorInput, 'documentVersionId' | 'questionIds'> & { questionNos: string[] })[] = [];
    for (const a of demo.anchors) {
      const questionNos = links.get(a.id);
      if (a.document_version_id !== v.id || !questionNos) continue;
      const passage = demo.passages.find((p) => p.id === a.passage_id)!;
      anchors.push({
        questionNos,
        quoteExact: a.quote_exact, quotePrefix: a.quote_prefix, quoteSuffix: a.quote_suffix,
        startOffset: a.start_offset, endOffset: a.end_offset,
        pageStart: a.page_start, pageEnd: a.page_end,
        rects: JSON.parse(a.rects_json) as RectGroup[], geometryPrimary: a.geometry_primary,
        label: prefix + passage.label, color: passage.color,
      });
    }
    const title = prefix + demo.docs.find((d) => d.id === v.document_id)!.title;
    documents.push({ title, fileName: prefix + v.file_name, buffer, pages, anchors });
  }
  const scores = [
    { questionNo: '50.030.010', answerChoice: 'yes' as const, score: 2.5 },
    { questionNo: '60.060.010', answerChoice: 'yes' as const, score: 4 },
  ];
  return { categories, documents, scores };
}
