// 자동 이관 근거의 형광펜 세로 위치 (IMPDOC-03)
// 화면의 pdf.js 글자층은 글자를 [기준선 - ascent*h, 기준선 + (1-ascent)*h] 에 그린다(ascent 는 글꼴 비율, 모르면 0.8).
// 서버가 새 버전 자동 이관 때 만드는 상자가 [기준선, 기준선 + h] 이면 형광펜이 글자 높이의 약 20~25% 위로 뜬다.
import { describe, expect, it } from 'vitest';
import { computePageGeometries } from './geometry.js';
import { buildTestPdf } from './test-pdf-util.js';

// buildTestPdf: 612x792 쪽, Helvetica 12pt, 첫 줄 기준선 y=720(PDF 좌표, 아래가 원점) → 화면 좌표(위가 원점)로 72pt
const PAGE_H = 792;
const BASELINE_FROM_TOP = 792 - 720;
const FONT = 12;

// 첫 시험은 작업 스레드를 띄우고 pdf.js 를 읽는다: 느린 PC 에서는 기본 제한 5초가 빠듯하다
describe('computePageGeometries: 글자 상자의 세로 위치 (IMPDOC-03)', { timeout: 60_000 }, () => {
  it('상자 아래 끝이 기준선보다 아래(g, y, p 꼬리 포함)에 있다', async () => {
    const g = await computePageGeometries(buildTestPdf([['Typography gypsy quality']]), [1]);
    const s = g.get(1)!.spans[0]!;
    expect(s.y1 * PAGE_H).toBeGreaterThan(BASELINE_FROM_TOP + 0.1 * FONT);
    expect(s.y1 * PAGE_H).toBeLessThan(BASELINE_FROM_TOP + 0.5 * FONT);
  });

  it('상자 위 끝이 기준선에서 글자 높이 전체만큼 올라가지 않는다 (글자층의 ascent 0.5..1)', async () => {
    const g = await computePageGeometries(buildTestPdf([['Typography gypsy quality']]), [1]);
    const s = g.get(1)!.spans[0]!;
    expect(s.y0 * PAGE_H).toBeGreaterThan(BASELINE_FROM_TOP - 0.9 * FONT);
    expect(s.y0 * PAGE_H).toBeLessThan(BASELINE_FROM_TOP - 0.5 * FONT);
    // 높이는 글자 높이 그대로
    expect((s.y1 - s.y0) * PAGE_H).toBeCloseTo(FONT, 1);
  });
});
