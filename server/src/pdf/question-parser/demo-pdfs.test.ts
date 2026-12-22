// 저장소에 든 데모 문항 PDF(seed/demo-pdfs, 2026 과 2027 가상 개정판)를 가져오기와 같은 경로
// (extractPdfPages → parseQuestionPdf)로 읽어, 생성기 원본(seed/pdf-gen/content*.mjs)과 맞는지 본다.
// 데모 생성기는 쪽 머리글을 "쪽번호 + 분야명" 한 줄로 그린다. 이 줄이 문항 본문이나 배점 창에
// 섞이면 본문이 달라지고(이월 때 거짓 '내용 변경') 쪽번호를 배점으로 읽는다.
// 목차는 절마다 "N 절 제목 시작쪽"을 싣고 본문 절 제목도 "N 절 제목"이라, 문항마다 장(대분류)이 정해진다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractPdfPages } from '../extract.js';
import { parseQuestionPdf } from './index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');
const demoDir = path.join(repoRoot, 'seed', 'demo-pdfs');

interface DemoItem {
  num: string;
  score: string;
  na: boolean;
}
interface DemoQuestions {
  fileBase: string;
  fieldName: string;
  sections: { group: string; title: string }[];
  items: DemoItem[];
}

/** 생성기와 같은 규칙: 문항번호 가운데 묶음이 바뀔 때마다 절 번호가 1씩 늘고, 장 이름은 "N 절 제목" */
function expectedChapters(q: DemoQuestions): string[] {
  let index = 0;
  let current: string | null = null;
  return q.items.map((it) => {
    const group = it.num.split('.')[1]!;
    if (group !== current) {
      current = group;
      index += 1;
    }
    return `${index} ${q.sections.find((s) => s.group === group)?.title ?? group}`;
  });
}

async function loadContent(year: '2026' | '2027'): Promise<DemoQuestions[]> {
  const file = path.join(repoRoot, 'seed', 'pdf-gen', year === '2026' ? 'content.mjs' : 'content-2027.mjs');
  const mod = (await import(pathToFileURL(file).href)) as { questions50: DemoQuestions; questions60: DemoQuestions };
  return [mod.questions50, mod.questions60];
}

describe('데모 문항 PDF 를 읽은 결과가 생성기 원본과 같다', () => {
  for (const year of ['2026', '2027'] as const) {
    it(`${year}: 문항 수, 배점, 해당없음, 장이 원본과 같고 쪽 머리글 줄이 본문에 없다`, async () => {
      for (const q of await loadContent(year)) {
        const file = path.join(demoDir, year === '2026' ? '' : '2027', `${q.fileBase}.pdf`);
        const pages = await extractPdfPages(new Uint8Array(fs.readFileSync(file)));
        const r = parseQuestionPdf(pages.map((p) => ({ pageNo: p.pageNo, text: p.text })));
        expect(r.categoryName).toBe(q.fieldName);
        expect(r.editionYear).toBe(Number(year));
        expect(r.questions.map((x) => x.questionNo)).toEqual(q.items.map((it) => it.num));
        const scoreDiff = r.questions
          .map((x, i) => ({ no: x.questionNo, got: x.maxScore, want: Number(q.items[i]!.score) }))
          .filter((d) => d.got !== d.want);
        expect(scoreDiff, `${q.fileBase} 배점`).toEqual([]);
        expect(r.questions.map((x) => x.allowNa)).toEqual(q.items.map((it) => it.na));
        const header = new RegExp(`(^|\\n)\\d{1,3}\\s+${q.fieldName}(\\n|$)`);
        const leaked = r.questions.filter((x) => header.test(x.body)).map((x) => x.questionNo);
        expect(leaked, `${q.fileBase} 쪽 머리글이 섞인 문항`).toEqual([]);
        expect(r.questions.map((x) => x.chapterMajor), `${q.fileBase} 장`).toEqual(expectedChapters(q));
        expect(r.warnings, `${q.fileBase} 경고`).toEqual([]);
      }
    });
  }
});
