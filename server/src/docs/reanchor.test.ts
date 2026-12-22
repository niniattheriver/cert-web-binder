// 재앵커링 v1 분류(순수 로직) — 가드레일 5: 정확 1건만 auto, 나머지 전부 needs_review
import { describe, expect, it } from 'vitest';
import type { RenderModel, SheetModel } from '../office/model.js';
import { buildSheetText } from '../office/sheet-text.js';
import { processText } from '../office/text.js';
import { buildPageOffsets, fullTextOf } from '../pdf/offsets.js';
import { buildCellIndex, quoteCells, type CellIndex } from './cells.js';
import {
  findAllOccurrences,
  planOne,
  planReanchor,
  type OldAnchorInput,
  type ReanchorDecision,
  type VersionText,
} from './reanchor.js';

function anchor(overrides: Partial<OldAnchorInput> = {}): OldAnchorInput {
  return {
    anchorId: 1,
    passageId: 10,
    quoteExact: '개인정보를 파기할 때에는 파기 대장을 작성한다',
    geometryPrimary: false,
    ...overrides,
  };
}

describe('findAllOccurrences', () => {
  it('전건 탐색 — 겹침 포함', () => {
    expect(findAllOccurrences('aaaa', 'aa')).toEqual([0, 1, 2]);
    expect(findAllOccurrences('파기 후 파기 대장', '파기')).toEqual([0, 5]);
    expect(findAllOccurrences('없음', '파기')).toEqual([]);
    expect(findAllOccurrences('abc', '')).toEqual([]);
  });
});

describe('planOne — 4분류', () => {
  const quote = '파기 대장을 작성하고 관리책임자의 확인을 받는다';

  it('케이스 1: 신판에 정확히 1건 → auto (오프셋 재계산)', () => {
    const newText = `제11조 보관\n제12조 파기\n${quote}\n제13조 위탁`;
    const d = planOne(anchor({ quoteExact: quote }), newText);
    expect(d.kind).toBe('auto');
    if (d.kind === 'auto') {
      expect(newText.slice(d.startOffset, d.endOffset)).toBe(quote);
    }
  });

  it('케이스 2: 문구가 바뀌어 0건 → needs_review(not_found)', () => {
    const newText = '제12조 파기\n파기 대장을 작성하고 부서장의 확인을 받는다';
    expect(planOne(anchor({ quoteExact: quote }), newText)).toEqual({
      kind: 'needs_review',
      reason: 'not_found',
      occurrences: 0,
    });
  });

  it('케이스 3: 중복 상용구 2건 → needs_review(ambiguous) — 조용한 오앵커 금지', () => {
    const newText = `${quote}\n…\n${quote}`;
    expect(planOne(anchor({ quoteExact: quote }), newText)).toEqual({
      kind: 'needs_review',
      reason: 'ambiguous',
      occurrences: 2,
    });
  });

  it('케이스 4: 박스 앵커(geometry_primary)는 1건이어도 무조건 needs_review', () => {
    const newText = `앞문장 ${quote} 뒷문장`;
    expect(planOne(anchor({ quoteExact: quote, geometryPrimary: true }), newText)).toEqual({
      kind: 'needs_review',
      reason: 'geometry_primary',
      occurrences: 0,
    });
  });

  it('케이스 5: 빈 인용문 → needs_review(not_found) (방어)', () => {
    expect(planOne(anchor({ quoteExact: '' }), '아무 텍스트').kind).toBe('needs_review');
  });
});

describe('planReanchor — 일괄 계획', () => {
  it('앵커별 독립 분류 + 입력 순서 유지', () => {
    const newText = '유일한 문장이다\n중복 중복';
    const plan = planReanchor(
      [
        anchor({ anchorId: 1, quoteExact: '유일한 문장이다' }),
        anchor({ anchorId: 2, quoteExact: '중복' }),
        anchor({ anchorId: 3, quoteExact: '삭제된 조항' }),
      ],
      newText,
    );
    expect(plan.map((p) => [p.anchor.anchorId, p.decision.kind])).toEqual([
      [1, 'auto'],
      [2, 'needs_review'],
      [3, 'needs_review'],
    ]);
  });
});

describe('표 칸 경계: 탭은 지우지 않고, 칸 조건은 렌더 모델의 칸 위치로 본다', () => {
  /** 칸 글자들을 앞에서부터 차례로 찾아 칸 색인을 만든다(시험용: 렌더 모델 대신) */
  function idx(text: string, cellTexts: string[]): CellIndex {
    const starts = new Set<number>();
    const ends = new Set<number>();
    const ranges: Array<[number, number]> = [];
    let from = 0;
    for (const c of cellTexts) {
      const s = text.indexOf(c, from);
      if (s < 0) throw new Error(`칸 글자를 찾지 못함: ${c}`);
      starts.add(s);
      ends.add(s + c.length);
      ranges.push([s, s + c.length]);
      from = s + c.length;
    }
    const bounds = [...new Set([...starts, ...ends])].sort((a, b) => a - b);
    return { starts, ends, ranges, bounds };
  }
  /** 시트처럼 탭, 줄바꿈 사이가 모두 칸인 글자 */
  const sheetIdx = (text: string): CellIndex => idx(text, text.split(/[\t\n]/).filter((x) => x.length > 0));
  const wholeCell = { start: true, end: true, single: true, inner: [] };

  it('셀 값이 바뀐 행(QC\\t1\\t23 → QC\\t12\\t3)은 자동 확정하지 않는다: 칸 색인이 없어도 탭이 남아 맞지 않는다', () => {
    const v2 = '항목\t1회\t2회\nQC\t12\t3';
    expect(planOne(anchor({ quoteExact: 'QC\t1\t23' }), v2, { sheet: true, cells: sheetIdx(v2) }).kind).toBe('needs_review');
    expect(planOne(anchor({ quoteExact: 'QC\t1\t23' }), v2).kind).toBe('needs_review');
  });

  it('칸이 그대로인 행은 자동이고 위치는 원문 그대로다', () => {
    const text = '항목\t1회\t2회\nQC\t1\t23';
    // QC 끝(2), 1 시작(2), 1 끝(3), 23 시작(3): 인용 앞에서부터 센 내용 글자 수
    const old = { start: true, end: true, single: false, inner: [2, 3] };
    expect(planOne(anchor({ quoteExact: 'QC\t1\t23', cells: old }), text, { sheet: true, cells: sheetIdx(text) })).toEqual({
      kind: 'auto',
      startOffset: text.indexOf('QC'),
      endOffset: text.length,
    });
  });

  it('시트: 행 경계를 걸쳐 이어 붙은 값(…\\t1 / 23\\t…)에 맞추지 않는다', () => {
    const text = 'A\t1\n23\tB';
    expect(planOne(anchor({ quoteExact: '123', cells: wholeCell }), text, { sheet: true, cells: sheetIdx(text) }).kind).toBe(
      'needs_review',
    );
  });

  it('칸 하나였던 값이 다른 값의 일부가 되면(128450 → 1284500) 자동 확정하지 않는다: 시트, 문서 표의 행 끝 칸 모두', () => {
    const sheet = '건수\t1284500';
    expect(planOne(anchor({ quoteExact: '128450', cells: wholeCell }), sheet, { sheet: true, cells: sheetIdx(sheet) })).toMatchObject(
      { kind: 'needs_review', reason: 'not_found' },
    );
    // Word 표: 행 사이 줄바꿈은 그림자에서 지워지지만 칸 끝은 렌더 모델이 안다
    const docx = '건수\t1284500\n비고\t정상';
    expect(
      planOne(anchor({ quoteExact: '128450', cells: wholeCell }), docx, { cells: idx(docx, ['건수', '1284500', '비고', '정상']) }),
    ).toMatchObject({ kind: 'needs_review', reason: 'not_found' });
  });

  it('칸 하나인 같은 값과 다른 값 안의 같은 글자가 함께 있으면 칸 쪽으로 자동', () => {
    const text = '건수\t1284500\n건수\t128450';
    expect(planOne(anchor({ quoteExact: '128450', cells: wholeCell }), text, { sheet: true, cells: sheetIdx(text) })).toEqual({
      kind: 'auto',
      startOffset: text.lastIndexOf('128450'),
      endOffset: text.length,
    });
  });

  it('칸 일부만 고른 인용(칸 끝에 닿지 않음)은 칸 하나 안에서만 찾는다', () => {
    const text = '비고\tSOP-12 개정판 적용\n다음\tSOP-12';
    const cells = idx(text, ['비고', 'SOP-12 개정판 적용', '다음', 'SOP-12']);
    const partial = { start: true, end: false, single: true, inner: [] };
    // 'SOP-12' 는 두 곳: 칸 일부(앞 끝만 칸 시작)인 쪽과 칸 전체인 쪽 둘 다 조건(앞 끝이 칸 시작, 칸 하나 안)을 만족한다
    expect(planOne(anchor({ quoteExact: 'SOP-12', cells: partial }), text, { sheet: true, cells })).toMatchObject({
      kind: 'needs_review',
      reason: 'ambiguous',
    });
    const only = '비고\tSOP-12 개정판 적용';
    expect(
      planOne(anchor({ quoteExact: 'SOP-12', cells: partial }), only, { sheet: true, cells: idx(only, ['비고', 'SOP-12 개정판 적용']) }),
    ).toEqual({ kind: 'auto', startOffset: only.indexOf('SOP-12'), endOffset: only.indexOf('SOP-12') + 6 });
  });

  it('표 밖 문장이던 인용은 예전처럼 글자로 찾는다', () => {
    const text = '제1조 목적\n검체는 2시간 안에 옮긴다.\n표\t값';
    const prose = { start: false, end: false, single: false, inner: [] };
    expect(planOne(anchor({ quoteExact: '검체는 2시간 안에', cells: prose }), text, { cells: idx(text, ['표', '값']) }).kind).toBe('auto');
  });

  it("칸 구조가 없던 판본(PDF)의 인용은 새 자리가 칸에 걸치면 자동으로 정하지 않는다", () => {
    const docx = '기준\t15%\n이하로 관리한다';
    const cells = idx(docx, ['기준', '15%']);
    expect(planOne(anchor({ quoteExact: '5%', cells: 'none' }), docx, { cells }).kind).toBe('needs_review');
    // 1.7.2: 칸 전체여도 확인 필요. PDF 인용은 행, 열 머리글을 알 수 없어 같은 칸인지 확인할 수 없다(가드레일 5, ANC-01)
    expect(planOne(anchor({ quoteExact: '15%', cells: 'none' }), docx, { cells }).kind).toBe('needs_review');
    expect(planOne(anchor({ quoteExact: '이하로 관리', cells: 'none' }), docx, { cells }).kind).toBe('auto');
  });

  it('PDF 인용이 새 판본의 표 칸과 문단에 함께 있으면 표 밖 자리 하나를 고르지 않는다(V5-REANCHOR-01)', () => {
    const quote = '검체는 냉장 보관한다';
    const docx = `구분\t${quote}\n요약: ${quote}`;
    expect(planOne(anchor({ quoteExact: quote, cells: 'none' }), docx, { cells: idx(docx, ['구분', quote]) })).toEqual({
      kind: 'needs_review',
      reason: 'ambiguous',
      occurrences: 2,
    });
  });

  it('여러 칸 인용: 안쪽 칸 경계의 수와 자리가 같아야 자동이다(행이 갈라진 128450 → 128 / 450 은 확인 필요)', () => {
    // Word 표 행 [건수 | 128450] 전체를 고른 인용. 행 사이 줄바꿈은 그림자에서 지워진다
    const v1 = '건수\t128450\n비고\t정상';
    const v1Cells = idx(v1, ['건수', '128450', '비고', '정상']);
    const old = quoteCells(v1Cells, v1, 0, '건수\t128450'.length);
    expect(old).toEqual({ start: true, end: true, single: false, inner: [2] });
    // 행이 [건수 | 128] [450 | OK] 로 갈라진 개정: 글자는 이어 붙지만 칸 경계가 하나 더 생겼다
    const split = '건수\t128\n450\tOK';
    expect(planOne(anchor({ quoteExact: '건수\t128450', cells: old }), split, { cells: idx(split, ['건수', '128', '450', 'OK']) })).toMatchObject({
      kind: 'needs_review',
      reason: 'not_found',
    });
    // 칸이 그대로인 개정(다른 행만 바뀜)은 자동
    const same = '건수\t128450\n비고\t재검';
    expect(planOne(anchor({ quoteExact: '건수\t128450', cells: old }), same, { cells: idx(same, ['건수', '128450', '비고', '재검']) })).toEqual({
      kind: 'auto',
      startOffset: 0,
      endOffset: '건수\t128450'.length,
    });
    // 두 칸이 한 칸으로 합쳐진 개정(탭은 칸 안 글자로 남음)도 확인 필요
    const merged = '건수\t128450\n비고\t정상';
    const mergedCells = idx(merged, ['건수\t128450', '비고', '정상']);
    expect(planOne(anchor({ quoteExact: '건수\t128450', cells: old }), merged, { cells: mergedCells }).kind).toBe('needs_review');
  });

  it('표 밖 문장이던 인용이 새 판본에서 여러 칸에 걸치면 자동으로 정하지 않는다', () => {
    const prose = { start: false, end: false, single: false, inner: [] };
    const text = '항목\t기준\n보관\t2시간';
    const cells = idx(text, ['항목', '기준', '보관', '2시간']);
    expect(planOne(anchor({ quoteExact: '보관\t2시간', cells: prose }), text, { cells }).kind).toBe('needs_review');
    // 칸 하나 안으로 옮겨진 문장은 그대로 찾는다
    expect(planOne(anchor({ quoteExact: '2시간', cells: prose }), text, { cells }).kind).toBe('auto');
  });

  it('칸 관계를 알 수 없는 인용은 자동으로 정하지 않는다', () => {
    const text = '건수\t128450';
    expect(planOne(anchor({ quoteExact: '128450', cells: 'unknown' }), text, { sheet: true, cells: sheetIdx(text) }).kind).toBe(
      'needs_review',
    );
  });

  it('칸 조건이 있는 인용인데 새 판본에 칸 색인이 없으면(PDF, 텍스트로 형식 변경) 자동으로 정하지 않는다', () => {
    expect(planOne(anchor({ quoteExact: '128450', cells: wholeCell }), '건수 128450').kind).toBe('needs_review');
  });

  it('칸 조건으로 거를 때 찾은 자리가 상한(50건)에 닿으면 자동으로 정하지 않는다', () => {
    const text = `${'x1\t'.repeat(60)}1`;
    expect(planOne(anchor({ quoteExact: '1', cells: wholeCell }), text, { sheet: true, cells: sheetIdx(text) })).toMatchObject({
      kind: 'needs_review',
      reason: 'ambiguous',
    });
  });
});

// ─────────────── 가드레일 5: 같은 글자라도 같은 것일 때만 자동 (1.7.2, ANC-01, IMPDOC-01, ANC-13) ───────────────

describe('같은 글자라도 같은 것일 때만 자동으로 옮긴다', () => {
  /** PDF 판본처럼 칸 구조가 없는 판본 */
  const pdfVersion = (full: string): VersionText => ({ full, sheet: false, cells: null, incomplete: false });
  /** csv 판본: 실제 추출기(text.ts)로 글자와 렌더 모델을 만든다 */
  function csvVersion(csv: string): VersionText {
    const r = processText(Buffer.from(csv, 'utf8'), 'csv', '시험.csv');
    const entries = buildPageOffsets(r.pages.map((p) => ({ pageNo: p.pageNo, text: p.text })));
    const full = fullTextOf(entries);
    const model = JSON.parse(r.render.toString('utf8')) as RenderModel;
    const start = (n: number): number | undefined => entries.find((e) => e.pageNo === n)?.startOffset;
    return { full, sheet: true, cells: buildCellIndex(model, full, start), incomplete: r.truncated != null };
  }
  /** 시트 여러 장(이름, 행 목록)으로 만든 xlsx 같은 판본 */
  function sheetsVersion(sheets: Array<[string, string[][]]>): VersionText {
    const built = sheets.map(([name, rows]) => {
      const { text, rows: modelRows } = buildSheetText(
        rows.map((cells, ri) => ({ r: ri + 1, cells: cells.map((t, ci) => ({ c: ci + 1, text: t })) })),
      );
      return { name, text, modelRows };
    });
    const entries = buildPageOffsets(built.map((b, i) => ({ pageNo: i + 1, text: b.text })));
    const full = fullTextOf(entries);
    const model: SheetModel = {
      v: 1,
      kind: 'sheet',
      media: [],
      truncated: null,
      styles: [],
      pages: built.map((b, i) => ({
        pageNo: i + 1,
        name: b.name,
        colWidths: [],
        defaultRowHeight: 20,
        rows: b.modelRows,
        merges: [],
        maxRow: 0,
        maxCol: 0,
      })),
    };
    const start = (n: number): number | undefined => entries.find((e) => e.pageNo === n)?.startOffset;
    return { full, sheet: true, cells: buildCellIndex(model, full, start), incomplete: false };
  }
  /** 옛 판본 nth 번째 quote 자리에 있던 앵커를 새 판본으로 옮기는 계획 (서비스가 넘기는 것과 같은 입력) */
  function carry(oldV: VersionText, newV: VersionText, quote: string, nth = 0): ReanchorDecision {
    let s = -1;
    for (let i = 0; i <= nth; i += 1) s = oldV.full.indexOf(quote, s + 1);
    if (s < 0) throw new Error(`옛 판본에 인용이 없음: ${quote}`);
    const e = s + quote.length;
    const cells = oldV.cells ? quoteCells(oldV.cells, oldV.full, s, e) : 'none';
    return planOne(anchor({ quoteExact: quote, cells, old: { version: oldV, start: s, end: e } }), newV.full, {
      sheet: newV.sheet,
      cells: newV.cells,
      incomplete: newV.incomplete,
    });
  }

  it('ANC-01: 문장 끝 숫자가 길어진 개정(일일 점검 횟수 1 → 10)은 자동 확정하지 않는다', () => {
    expect(carry(pdfVersion('일일 점검 횟수 1'), pdfVersion('일일 점검 횟수 10'), '일일 점검 횟수 1')).toMatchObject({
      kind: 'needs_review',
    });
    // 옛 자리 정보 없이(planOne 만) 불러도 같다
    expect(planOne(anchor({ quoteExact: '일일 점검 횟수 1' }), '일일 점검 횟수 10').kind).toBe('needs_review');
    // 숫자 뒤에 붙은 글자는 숫자의 일부다('5만', '5이상'). 대조군: 그대로면 자동
    expect(carry(pdfVersion('일일 점검 횟수 1'), pdfVersion('일일 점검 횟수 1회'), '일일 점검 횟수 1').kind).toBe('needs_review');
    expect(carry(pdfVersion('끝\n일일 점검 횟수 1회'), pdfVersion('끝\n일일 점검 횟수 1회\n머리말'), '일일 점검 횟수 1').kind).toBe('auto');
  });

  it('숫자 경계: 소수점, 자릿수 쉼표로 이어진 숫자의 일부에도 붙지 않는다', () => {
    expect(carry(pdfVersion('횟수는 1. 다음'), pdfVersion('횟수는 1.5회'), '횟수는 1.').kind).toBe('needs_review');
    expect(carry(pdfVersion('정원 1 명'), pdfVersion('정원 1.5 명'), '정원 1').kind).toBe('needs_review');
    expect(carry(pdfVersion('금액 1,000원'), pdfVersion('금액 11,000원'), '1,000원').kind).toBe('needs_review');
    expect(carry(pdfVersion('금액 1,000원'), pdfVersion('금액 1,000,000원'), '금액 1,000').kind).toBe('needs_review');
    // 대조군: 옛 판본에서도 숫자 가운데를 고른 인용은 이어지는 숫자까지 같을 때만 자동
    expect(carry(pdfVersion('건수 128450건'), pdfVersion('머리\n건수 128450건'), '28450건').kind).toBe('auto');
    expect(carry(pdfVersion('건수 128450건'), pdfVersion('건수 228450건'), '28450건').kind).toBe('needs_review');
  });

  it('IMPDOC-01: 칸이 공백으로만 나뉜 PDF 표에서 숫자 칸 경계가 바뀐 줄(2026 1 15 → 2026 11 5)에 붙지 않는다', () => {
    const v1 = pdfVersion('구분 연 월 일\n정기점검 2026 1 15\n특별점검 2026 7 20');
    const v2 = pdfVersion('구분 연 월 일\n정기점검 2026 11 5\n특별점검 2026 7 20');
    expect(carry(v1, v2, '정기점검 2026 1 15').kind).toBe('needs_review');
    // 인용 끝, 시작이 새 판본의 더 긴 숫자 한가운데에 걸리는 경우도
    expect(carry(v1, v2, '정기점검 2026 1').kind).toBe('needs_review');
    expect(carry(pdfVersion('번호 1 15 정기점검'), pdfVersion('번호 11 15 정기점검'), '1 15 정기점검').kind).toBe('needs_review');
    // 대조군: 표가 그대로면(머리말 한 줄만 늘어남) 자동
    const same = pdfVersion('머리말이 한 줄 늘었다\n구분 연 월 일\n정기점검 2026 1 15\n특별점검 2026 7 20');
    const d = carry(v1, same, '정기점검 2026 1 15');
    expect(d.kind).toBe('auto');
    if (d.kind === 'auto') expect(same.full.slice(d.startOffset, d.endOffset)).toBe('정기점검 2026 1 15');
  });

  it('ANC-01: csv 에서 옛 행의 값이 바뀌고 같은 값이 다른 행에 있으면 그 행으로 옮기지 않는다', () => {
    // 두 행에 같은 값이 있던 판본에서 첫 행의 값만 바뀐 개정
    expect(carry(csvVersion('A,128450\nB,128450'), csvVersion('A,1284500\nB,128450'), '128450')).toMatchObject({
      kind: 'needs_review',
    });
    // 옛 판본에서는 하나뿐이던 값이 다른 행으로 옮겨 간 개정(행 머리 A → B)
    expect(carry(csvVersion('A,128450\nB,999'), csvVersion('A,1284500\nB,128450'), '128450').kind).toBe('needs_review');
    // 열이 바뀐 개정(열 머리 1월 → 2월)
    expect(carry(csvVersion('항목,1월,2월\nQC,15,11'), csvVersion('항목,1월,2월\nQC,14,15'), '15').kind).toBe('needs_review');
    // 대조군: 행이 하나 끼어도 행, 열 머리가 같으면 자동이고 위치는 그 행이다
    const moved = csvVersion('장비,건수\nC,5\nA,128450\nB,999');
    const d = carry(csvVersion('장비,건수\nA,128450\nB,999'), moved, '128450');
    expect(d.kind).toBe('auto');
    if (d.kind === 'auto') expect(moved.full.slice(d.startOffset - 2, d.endOffset)).toBe('A\t128450');
    // 머리 행이 없는 표의 맨 위에 행이 끼면 열 머리(그 열 맨 위 칸)가 바뀌어 확인 필요로 간다(안전한 쪽)
    expect(carry(csvVersion('A,128450\nB,999'), csvVersion('C,5\nA,128450\nB,999'), '128450').kind).toBe('needs_review');
    const d2 = carry(csvVersion('항목,1월,2월\nQC,15,11'), csvVersion('항목,1월,2월,3월\n추가,1,2,3\nQC,15,12,13'), '15');
    expect(d2.kind).toBe('auto');
  });

  it('여러 시트: 머리글이 같은 다른 시트의 같은 자리로 옮기지 않는다', () => {
    const v1 = sheetsVersion([
      ['1월', [['항목', '결과'], ['QC', '12']]],
      ['2월', [['항목', '결과'], ['QC', '11']]],
    ]);
    const v2 = sheetsVersion([
      ['1월', [['항목', '결과'], ['QC', '13']]],
      ['2월', [['항목', '결과'], ['QC', '12']]],
    ]);
    expect(carry(v1, v2, '12').kind).toBe('needs_review');
    // 대조군: 그 시트의 값이 그대로면 자동
    const v3 = sheetsVersion([
      ['1월', [['항목', '결과'], ['QC', '12'], ['비고', '없음']]],
      ['2월', [['항목', '결과'], ['QC', '10']]],
    ]);
    expect(carry(v1, v3, '12').kind).toBe('auto');
  });

  it('옛 판본에서 같은 인용이 여러 곳이면(같은 문장 두 번) 새 판본에 하나만 남아도 자동으로 정하지 않는다', () => {
    const v1 = pdfVersion('제1조 기록은 3년간 보관한다.\n제2조 위탁\n제3조 기록은 3년간 보관한다.');
    const v2 = pdfVersion('제1조 기록은 5년간 보관한다.\n제2조 위탁\n제3조 기록은 3년간 보관한다.');
    expect(carry(v1, v2, '기록은 3년간 보관한다.', 0).kind).toBe('needs_review');
    // 대조군: 옛 판본에서 하나뿐이면 자동
    const u1 = pdfVersion('제1조 기록은 3년간 보관한다.\n제2조 위탁');
    expect(carry(u1, pdfVersion('제1조 목적을 정한다.\n제2조 기록은 3년간 보관한다.\n제3조 위탁'), '기록은 3년간 보관한다.').kind).toBe('auto');
    // 제1조가 5년으로 바뀌고 같은 문장이 위탁 뒤에 새로 생겼다
    expect(carry(u1, v2, '기록은 3년간 보관한다.').kind).toBe('needs_review');
  });

  it('PDF 표의 숫자만 고른 인용: 같은 줄의 다른 칸(행 이름)이 바뀐 줄로 옮기지 않는다', () => {
    const v1 = pdfVersion('장비 건수\nA 128450\nB 999');
    expect(carry(v1, pdfVersion('장비 건수\nA 1284500\nB 128450'), '128450').kind).toBe('needs_review');
    // 대조군: 줄이 그대로면 자동
    const v2 = pdfVersion('머리\n장비 건수\nA 128450\nB 999');
    expect(carry(v1, v2, '128450').kind).toBe('auto');
  });

  it('V5-REANCHOR-01, R2-06: 새 판본에 맞는 자리가 여럿이면 특징(머리글, 숫자 경계, 숫자 사이 공백)으로 하나를 고르지 않는다', () => {
    // 두 행에 같은 값: 첫 칸(A)과 열 머리(Z)가 같은 행이 하나뿐이라고 그 행으로 옮기지 않는다
    const v1 = csvVersion('X,Y,Z\nA,mon,123\nA,tue,678\nB,mon,550');
    expect(carry(v1, csvVersion('X,Y,Z\nA,mon,456\nA,tue,123\nB,mon,123'), '123')).toEqual({
      kind: 'needs_review',
      reason: 'ambiguous',
      occurrences: 2,
    });
    // 진짜 줄의 숫자가 길어지고(1 → 10) 다른 줄이 옛 글자와 같아졌다
    expect(
      carry(pdfVersion('일일 점검 횟수 1\n주간 점검 횟수 2'), pdfVersion('일일 점검 횟수 10\n주간 점검 횟수 1'), '점검 횟수 1'),
    ).toEqual({ kind: 'needs_review', reason: 'ambiguous', occurrences: 2 });
    // 진짜 줄의 숫자 칸 경계가 바뀌고(1 15 → 11 5) 다른 줄이 옛 글자와 같아졌다
    expect(
      carry(
        pdfVersion('정기 점검 2026 1 15\n특별 점검 2026 7 20'),
        pdfVersion('정기 점검 2026 11 5\n특별 점검 2026 1 15'),
        '점검 2026 1 15',
      ),
    ).toEqual({ kind: 'needs_review', reason: 'ambiguous', occurrences: 2 });
    // 여러 시트: 이름이 같은 시트가 하나뿐이어도 맞는 자리가 둘이면 사람이 고른다
    const month = (jan: string, feb: string): VersionText =>
      sheetsVersion([
        ['1월', [['항목', '결과'], ['QC', jan]]],
        ['2월', [['항목', '결과'], ['QC', feb]]],
      ]);
    expect(carry(month('12', '11'), month('12', '12'), '12')).toMatchObject({ kind: 'needs_review', reason: 'ambiguous' });
    // 대조군: 표가 그대로이고 다른 행의 값만 바뀌면 자동
    const same = csvVersion('X,Y,Z\nA,mon,123\nA,tue,678\nB,mon,551');
    const d = carry(v1, same, '123');
    expect(d.kind).toBe('auto');
    if (d.kind === 'auto') expect(same.full.slice(d.startOffset - 6, d.endOffset)).toBe('A\tmon\t123');
  });

  it('하나뿐인 자리도 옛 자리와 다른 것이면 거부하고 사유를 따로 남긴다(not_same)', () => {
    expect(carry(csvVersion('장비,건수\nA,128450\nB,999'), csvVersion('장비,건수\nA,77\nB,128450'), '128450')).toEqual({
      kind: 'needs_review',
      reason: 'not_same',
      occurrences: 1,
    });
    expect(carry(pdfVersion('일일 점검 횟수 1'), pdfVersion('일일 점검 횟수 10'), '일일 점검 횟수 1')).toEqual({
      kind: 'needs_review',
      reason: 'not_same',
      occurrences: 1,
    });
  });

  it('V5-REANCHOR-04: 인용이 더 긴 낱말의 일부가 되면(적합 → 부적합, acceptable → unacceptable) 자동 확정하지 않는다', () => {
    const REVIEW = { kind: 'needs_review', reason: 'not_same', occurrences: 1 };
    const cases: Array<[string, string, string]> = [
      ['허용범위 안이면 적합으로 판정하고 보고한다.', '허용범위 안이면 부적합으로 판정하고 보고한다.', '적합으로 판정하고 보고한다.'],
      ['일주일 뒤의 재검은 가능하며 결과를 적는다', '일주일 뒤의 재검은 불가능하며 결과를 적는다', '가능하며 결과를 적는다'],
      ['저온 보관은 적절하고 추가 조치는 없다', '저온 보관은 부적절하고 추가 조치는 없다', '적절하고 추가 조치는 없다'],
      ['Results are acceptable when within 2 SD.', 'Results are unacceptable when within 2 SD.', 'acceptable when within 2 SD.'],
      ['It is compliant with the manual text.', 'It is noncompliant with the manual text.', 'compliant with the manual text.'],
      ['It is compliant with the manual text.', 'It is non-compliant with the manual text.', 'compliant with the manual text.'],
      // 뒤에 붙어 다른 낱말이 되는 경우
      ['시약의 재고 확인은 검사 책임', '시약의 재고 확인은 검사 책임자', '시약의 재고 확인은 검사 책임'],
      // 숫자 앞의 부호와 범위
      ['평균에서 ±2 SD 이내면 결과를 보고한다', '평균에서 3±2 SD 이내면 결과를 보고한다', '2 SD 이내면 결과를 보고한다'],
    ];
    for (const [v1, v2, quote] of cases) expect(carry(pdfVersion(v1), pdfVersion(v2), quote), v2).toEqual(REVIEW);
    // PDF 줄 끝에서 갈라진 낱말
    const s = '적합으로 판정하고 보고한다.';
    expect(carry(pdfVersion(`범위 안이면 ${s}`), pdfVersion(`범위 안이면 부\n${s}`), s)).toEqual(REVIEW);
    expect(
      carry(pdfVersion('It is compliant with the manual text.'), pdfVersion('It is non-\ncompliant with the manual text.'), 'compliant with the manual text.'),
    ).toEqual(REVIEW);
  });

  it('V5-REANCHOR-04 대조군: 낱말 경계가 그대로거나 조사만 바뀌면 자동', () => {
    const cases: Array<[string, string, string]> = [
      ['냉장 보관한 혈청 검체는 버린다', '냉장 보관한 혈청 검체를 버린다', '냉장 보관한 혈청 검체'],
      ['(검체는 2시간 안에 옮긴다)', '주의한다. 검체는 2시간 안에 옮긴다', '검체는 2시간 안에 옮긴다'],
      // 낱말 가운데부터 고른 인용은 이어지는 글자까지 같을 때만
      ['부적합 검체의 처리 절차를 따른다', '새 줄\n부적합 검체의 처리 절차를 따른다', '적합 검체의 처리 절차를 따른다'],
    ];
    for (const [v1, v2, quote] of cases) expect(carry(pdfVersion(v1), pdfVersion(v2), quote).kind, v2).toBe('auto');
  });

  it('R2-10: 저장된 자리의 글자가 인용과 다른 근거는 인용이 새 판본에 하나 있어도 자동으로 정하지 않는다', () => {
    const v1 = pdfVersion('Intro\nQC is run daily\nEnd of page');
    const next = 'Cover\nIntro\nQC is run daily\nEnd of page';
    const at = (q: string): OldAnchorInput =>
      anchor({ quoteExact: 'QC is run daily', cells: 'none', old: { version: v1, start: v1.full.indexOf(q), end: v1.full.indexOf(q) + q.length } });
    expect(planOne(at('End of page'), next)).toEqual({ kind: 'needs_review', reason: 'old_unverified', occurrences: 0 });
    // 대조군: 자리가 맞으면 자동(쪽 경계의 줄바꿈처럼 공백만 다른 것은 같은 글자다)
    expect(planOne(at('QC is run daily'), next).kind).toBe('auto');
    const wrapped = pdfVersion('Intro\nQC is\nrun daily\nEnd of page');
    expect(planOne(anchor({ quoteExact: 'QC is run daily', cells: 'none', old: { version: wrapped, start: 6, end: 21 } }), next).kind).toBe('auto');
  });

  it('ANC-13: 새 판본이나 옛 판본 글자가 상한에 걸려 잘렸으면 자동으로 정하지 않는다', () => {
    const full = csvVersion('장비,결과\n장비A,검증완료');
    const cut: VersionText = { ...full, incomplete: true };
    expect(carry(full, cut, '검증완료')).toEqual({ kind: 'needs_review', reason: 'incomplete', occurrences: 0 });
    expect(carry(cut, full, '검증완료')).toEqual({ kind: 'needs_review', reason: 'incomplete', occurrences: 0 });
    // 실제 추출기: 2만 행을 넘는 csv 는 잘리고(incomplete) 그 뒤에 같은 행이 또 있어도 알 수 없다
    const big = csvVersion(`장비,결과\n장비A,검증완료${'\n기타,-'.repeat(20_000)}\n장비A,검증완료`);
    expect(big.incomplete).toBe(true);
    expect(carry(full, big, '검증완료').kind).toBe('needs_review');
    // 대조군: 잘리지 않은 판본끼리는 자동
    expect(carry(full, csvVersion('장비,결과\n장비C,점검중\n장비A,검증완료'), '검증완료').kind).toBe('auto');
  });
});
