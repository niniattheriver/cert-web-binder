// 데모 시드(seed/seed-demo.ts)는 seed/demo-anchors.json 의 PDF 하이라이트 사각형(rects_json)을 그대로 넣는다.
// 그 사각형이 인용문(start_offset~end_offset) 글자 자리를 덮는지, 서버 재앵커와 같은 경로
// (rangeToPageRanges → computePageGeometries → rectsForLocalRange)로 계산한 글자 줄과 세로 구간을 비교한다.
// 데모 지침서 PDF를 다시 만들거나 인용 범위를 바꾸면 이 시험이 사각형도 다시 만들라고 알린다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractPdfPages } from '../pdf/extract.js';
import { buildPageOffsets, rangeToPageRanges } from '../pdf/offsets.js';
import { computePageGeometries, rectsForLocalRange } from '../docs/geometry.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');

type Rect = [number, number, number, number];
interface Dump {
  versions: { id: number; file_name: string }[];
  anchors: {
    id: number;
    document_version_id: number;
    quote_exact: string;
    start_offset: number;
    end_offset: number;
    page_start: number;
    page_end: number;
    rects_json: string;
  }[];
}
const dump = JSON.parse(fs.readFileSync(path.join(repoRoot, 'seed', 'demo-anchors.json'), 'utf8')) as Dump;

/** 세로 구간들의 합집합 길이 */
function unionLen(iv: [number, number][]): number {
  const xs = [...iv].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] | null = null;
  for (const [a, b] of xs) {
    if (!cur || a > cur[1]) {
      if (cur) total += cur[1] - cur[0];
      cur = [a, b];
    } else cur[1] = Math.max(cur[1], b);
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

/**
 * recall: 인용 글자 줄 가운데 시드 사각형 안에 세로 중심이 드는 비율
 * precision: 시드 사각형이 칠하는 세로 길이 가운데 인용 글자 줄이 차지하는 비율
 */
function score(real: Rect[], seeded: Rect[]): { recall: number; precision: number } {
  const inSeed = (y: number) => seeded.some((r) => y >= r[1] && y <= r[3]);
  const recall = real.filter((r) => inSeed((r[1] + r[3]) / 2)).length / Math.max(1, real.length);
  const seedLen = unionLen(seeded.map((r) => [r[1], r[3]] as [number, number]));
  const clipped = real
    .map((r) => {
      const best = seeded.find((s) => !(r[3] < s[1] || r[1] > s[3]));
      return best ? ([Math.max(r[1], best[1]), Math.min(r[3], best[3])] as [number, number]) : null;
    })
    .filter((v): v is [number, number] => v != null && v[1] > v[0]);
  return { recall, precision: unionLen(clipped) / Math.max(1e-9, seedLen) };
}

// 작업 스레드에서 데모 PDF 를 시험마다 두 번 읽는다: 느린 PC 에서는 기본 제한 5초가 빠듯하다
describe('데모 시드의 PDF 하이라이트 사각형이 인용 글자 자리와 맞다', { timeout: 60_000 }, () => {
  for (const a of dump.anchors) {
    it(`앵커 ${a.id}: 인용 글자 줄을 덮고, 칠한 높이 대부분이 인용 글자다`, async () => {
      const ver = dump.versions.find((v) => v.id === a.document_version_id)!;
      const file = path.join(repoRoot, 'seed', 'demo-pdfs', ver.file_name);
      // pdf.js 는 넘긴 버퍼를 작업 스레드로 옮기므로 호출마다 새로 읽는다
      const pages = await extractPdfPages(new Uint8Array(fs.readFileSync(file)));
      const ranges = rangeToPageRanges(
        buildPageOffsets(pages.map((p) => ({ pageNo: p.pageNo, text: p.text }))),
        a.start_offset,
        a.end_offset,
      );
      const geoms = await computePageGeometries(new Uint8Array(fs.readFileSync(file)), ranges.map((r) => r.pageNo));
      const seeded = JSON.parse(a.rects_json) as { page: number; rects: Rect[] }[];
      expect(seeded.map((s) => s.page), '사각형이 있는 쪽').toEqual(ranges.map((r) => r.pageNo));
      expect([a.page_start, a.page_end]).toEqual([ranges[0]!.pageNo, ranges[ranges.length - 1]!.pageNo]);
      for (const r of ranges) {
        const real = rectsForLocalRange(geoms.get(r.pageNo)!, r.start, r.end);
        const { recall, precision } = score(real, seeded.find((s) => s.page === r.pageNo)!.rects);
        const detail = `쪽 ${r.pageNo}: recall=${recall.toFixed(2)}, precision=${precision.toFixed(2)}`;
        expect(recall, detail).toBeGreaterThanOrEqual(0.95);
        // 시드 사각형은 이 계산 경로로 만든 값이다. G5b(IMPDOC-03)가 세로 위치를 글자층에 맞춘 뒤 옛 사각형은
        // precision 0.80 으로 겨우 걸렸다: 계산 경로가 바뀌면 시드도 다시 만들도록 문턱을 올린다
        expect(precision, detail).toBeGreaterThanOrEqual(0.95);
      }
    });
  }
});
