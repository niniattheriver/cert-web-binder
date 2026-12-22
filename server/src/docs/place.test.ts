// 판본 사이에서 같은 자리인가(place.ts): 실제 추출기(docx, xlsx, csv)가 만든 판본끼리 재연결 계획(planOne)을 세워 본다.
// 값이 다른 행, 열, 표로 옮겨 간 개정은 확인 필요, 앞에 행, 열, 표가 끼거나 빠지기만 한 개정은 자동이어야 한다(가드레일 5).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { processDocx } from '../office/docx/index.js';
import { LRPB, makeDocx, p, pt, r, sectPr, tbl, tc, tr } from '../office/docx/testkit.js';
import type { OfficeExtractResult, RenderModel } from '../office/model.js';
import { processText } from '../office/text.js';
import { processXlsx } from '../office/xlsx.js';
import { buildPageOffsets, fullTextOf } from '../pdf/offsets.js';
import { buildCellIndex, lineKey, quoteCells } from './cells.js';
import { isShortQuote } from './place.js';
import { planOne, type VersionText } from './reanchor.js';

function versionOf(res: OfficeExtractResult, sheet: boolean): VersionText {
  const entries = buildPageOffsets(res.pages.map((pg) => ({ pageNo: pg.pageNo, text: pg.text })));
  const full = fullTextOf(entries);
  const start = (n: number): number | undefined => entries.find((e) => e.pageNo === n)?.startOffset;
  return { full, sheet, cells: buildCellIndex(JSON.parse(res.render.toString('utf8')) as RenderModel, full, start), incomplete: false };
}
const docx = (...body: string[]): VersionText => versionOf(processDocx(makeDocx({ body: body.join('') + sectPr() }), 't.docx'), false);
const csv = (...rows: string[]): VersionText => versionOf(processText(Buffer.from(rows.join('\n'), 'utf8'), 'csv', 't.csv'), true);
const pdf = (...lines: string[]): VersionText => ({ full: lines.join('\n'), sheet: false, cells: null, incomplete: false });
const txt = (...lines: string[]): VersionText => versionOf(processText(Buffer.from(lines.join('\n'), 'utf8'), 'txt', 't.txt'), false);
/** 시트들: 이름, 행 목록, 병합 범위('A1:A3') */
async function xlsx(...sheets: Array<{ name: string; rows: (string | null)[][]; merges?: string[] }>): Promise<VersionText> {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name);
    ws.addRows(s.rows);
    for (const m of s.merges ?? []) ws.mergeCells(m);
  }
  return versionOf(await processXlsx(Buffer.from(await wb.xlsx.writeBuffer()), 't.xlsx'), true);
}
/** 칸 글자만 있는 Word 표 */
const table = (...rows: string[][]): string => tbl(rows.map((row) => tr(row.map((c) => tc(c === '' ? '' : pt(c))))), rows[0]!.map(() => 2000));

/** 옛 판본 nth 번째 인용 자리의 근거를 새 판본으로 옮긴 결과: 자동이면 '줄 차례:그 줄'(탭은 |), 아니면 사유 */
function move(o: VersionText, n: VersionText, quote: string, nth = 0): string {
  let s = -1;
  for (let i = 0; i <= nth; i += 1) s = o.full.indexOf(quote, s + 1);
  if (s < 0) throw new Error(`옛 판본에 인용이 없음: ${quote}`);
  const e = s + quote.length;
  const d = planOne(
    {
      anchorId: 1,
      passageId: 1,
      quoteExact: quote,
      geometryPrimary: false,
      cells: o.cells ? quoteCells(o.cells, o.full, s, e) : 'none',
      old: { version: o, start: s, end: e },
    },
    n.full,
    { sheet: n.sheet, cells: n.cells, incomplete: n.incomplete },
  );
  if (d.kind !== 'auto') return d.reason;
  const line = n.full.slice(0, d.startOffset).split('\n').length;
  return `${line}:${n.full.split('\n')[line - 1]!.replace(/\t/g, '|')}`;
}

describe('isShortQuote: 글자만으로는 무엇인지 알 수 없는 짧은 인용', () => {
  it('값, 값과 단위, 판정은 짧은 인용이고 낱말 셋 이상은 문장이다', () => {
    for (const q of ['128450', '123 mg', '2-8 C', '± 2 SD', '5.0 mmol/L', '적합', 'passed', '점검 횟수 1', 'QC\t15', '123mg']) {
      expect(isShortQuote(q), q).toBe(true);
    }
    for (const q of ['일일 점검 횟수 1', '기록은 3년간 보관한다.', 'QC is run daily', '검체는 2시간 안에 옮긴다']) {
      expect(isShortQuote(q), q).toBe(false);
    }
  });
});

describe('lineKey: 줄 앞의 번호', () => {
  it('항목이 늘면 바뀌는 번호만 빼고, 값으로 시작하는 줄은 그대로 둔다', () => {
    expect(lineKey('4.3 보관 온도')).toBe('보관온도');
    expect(lineKey('  1) 점검 항목')).toBe('점검항목');
    expect(lineKey('(2) 점검')).toBe('점검');
    expect(lineKey('가. 목적')).toBe('목적');
    expect(lineKey('표 2. 온도 기준')).toBe('온도기준');
    expect(lineKey('<표 3-1> 온도')).toBe('온도');
    expect(lineKey('제3조(보관) 냉장')).toBe('(보관)냉장');
    expect(lineKey('b) 점검')).toBe('점검');
    expect(lineKey('## 목적')).toBe('목적');
    for (const t of ['2.5 SD 이내', '2.5 mg/dL', '2.5 시간 이내', '2026 계획', '제1항목 온도', '1월 결과', '12 3', '하루 두 번', '표준 온도']) {
      expect(lineKey(t), t).toBe(t.replace(/\s/g, ''));
    }
  });
});

describe('R2-07: 표 밖의 짧은 인용은 같은 줄의 나머지까지 같아야 한다', () => {
  it('PDF 줄: 값과 단위, 판정이 다른 항목의 줄로 옮겨 가면 확인 필요', () => {
    expect(move(pdf('A 123 mg', 'B 456 mg'), pdf('A 456 mg', 'B 123 mg'), '123 mg')).toBe('not_same');
    expect(move(pdf('Reagent X 2-8 C', 'Reagent Y 15-25 C'), pdf('Reagent X 15-25 C', 'Reagent Y 2-8 C'), '2-8 C')).toBe('not_same');
    expect(move(pdf('Centrifuge passed', 'Fridge failed'), pdf('Centrifuge failed', 'Fridge passed'), 'passed')).toBe('not_same');
    // 대조군: 앞에 줄이 늘거나 항목 번호가 밀리거나 다른 줄이 바뀐 개정은 자동
    expect(move(pdf('A 123 mg', 'B 456 mg'), pdf('머리', 'A 123 mg', 'B 789 mg'), '123 mg')).toBe('2:A 123 mg');
    expect(move(pdf('4.3 보관 온도 2-8 C', '끝'), pdf('4.3 새 항목', '4.4 보관 온도 2-8 C', '끝'), '2-8 C')).toBe('2:4.4 보관 온도 2-8 C');
  });

  it('줄의 나머지까지 같아도, 두 판본에 다 있는 줄의 위에서 아래로(다른 절로) 넘어갔으면 확인 필요', () => {
    const v1 = pdf('1월 점검', '청결 passed', '전원 failed', '2월 점검', '교정 결과를 두 사람이 확인한다');
    const v2 = pdf('2월 점검', '교정 결과를 두 사람이 확인한다', '3월 점검', '청결 passed', '전원 failed');
    expect(move(v1, v2, 'passed')).toBe('not_same');
    // 앞에 줄이 늘거나 빠지기만 한 것은 자동
    expect(move(v2, pdf('2월 점검', '3월 점검', '새 항목을 더했다', '청결 passed', '전원 ok'), 'passed')).toBe('4:청결 passed');
    const list = (...m: string[]): VersionText => pdf(...m.flatMap((t) => t.split('|')));
    expect(move(list('1월|청결|passed', '2월|교정|failed'), list('2월|교정|failed', '3월|청결|passed'), 'passed')).toBe('not_same');
  });

  it('문장은 줄이 바뀌어도 자동이다', () => {
    const s = 'QC is run every single day';
    expect(move(pdf(`Lab policy: ${s}.`, 'End'), pdf('Intro', `Lab policy: ${s}.`, 'End'), s)).toBe(`2:Lab policy: ${s}.`);
    // 이름표가 바뀌었으면 고쳐 쓴 것인지 다른 것이 된 것인지 사람이 본다
    expect(move(pdf(`Lab policy: ${s}.`, 'End'), pdf('Intro', `Daily work: ${s}.`, 'End'), s)).toBe('not_same');
  });

  it('줄의 나머지가 같은 줄이 여럿이면 앞줄까지 본다', () => {
    const qc = (g: string, b: string): VersionText => pdf('Glucose', `Level 1 ${g}`, 'BUN', `Level 1 ${b}`);
    expect(move(qc('2.1', '1.0'), qc('2.3', '2.1'), '2.1')).toBe('not_same');
    expect(move(qc('2.1', '1.0'), qc('2.1', '1.4'), '2.1')).toBe('2:Level 1 2.1');
    // 칸마다 한 줄씩 나오는 PDF 표
    const cells = (a: string, b: string): VersionText => pdf('냉장고1', a, '냉장고2', b);
    expect(move(cells('4.1', '3.9'), cells('4.0', '4.1'), '4.1')).toBe('not_same');
    expect(move(cells('4.1', '3.9'), cells('4.1', '3.8'), '4.1')).toBe('2:4.1');
  });

  it('낱말 일부만 고른 인용: 그 낱말의 나머지 글자는 어느 줄인지 말해 주지 않는다', () => {
    const v1 = pdf('냉장고1', '이상 없음', '냉장고2', '점검 중');
    expect(move(v1, pdf('냉장고1', '점검 중', '냉장고2', '이상 없음'), '상 없')).toBe('not_same');
    expect(move(v1, pdf('냉장고1', '이상 없음', '냉장고2', '교체함'), '상 없')).toBe('2:이상 없음');
  });

  it('번호가 붙은 줄 전체(항목 제목)와 슬라이드 제목은 바로 앞에 새 항목이 끼어도 자동, 번호 없는 짧은 줄은 앞줄까지 본다', () => {
    const v1 = pdf('4.2 채취', '채혈 뒤 바로 옮긴다.', '4.3 보관 온도', '검체는 냉장 보관한다.');
    const v2 = pdf('4.2 채취', '채혈 뒤 바로 옮긴다.', '4.3 운반', '운반 상자를 쓴다.', '4.4 보관 온도', '검체는 냉장 보관한다.');
    expect(move(v1, v2, '보관 온도')).toBe('5:4.4 보관 온도');
    // 번호가 없으면 제목인지 값인지 글자로 알 수 없다
    expect(move(pdf('냉장고1', 'passed', '냉장고2', 'failed'), pdf('냉장고1', 'failed', '냉장고2', 'passed'), 'passed')).toBe('not_same');
  });

  it('이름과 값을 함께 고른 한 줄(보관 온도 2-8 C)은 바로 위에 새 줄이 끼어도 자동, 다른 묶음의 줄이면 확인 필요', () => {
    const v1 = pdf('시약 X', '사용 기한 2027', '보관 온도 2-8 C', '시약 Y', '보관 온도 15-25 C');
    expect(move(v1, pdf('시약 X', '사용 기한 2027', '보관 습도 40-60 %', '보관 온도 2-8 C', '시약 Y', '보관 온도 20 C'), '보관 온도 2-8 C')).toBe('4:보관 온도 2-8 C');
    expect(move(v1, pdf('시약 X', '사용 기한 2027', '보관 온도 15-25 C', '시약 Y', '보관 온도 2-8 C'), '보관 온도 2-8 C')).toBe('not_same');
    // 이름이 없는 값 한 줄은 앞줄이 그대로여야 한다
    expect(move(pdf('온도 점검', '월 1회', '끝'), pdf('온도 점검', '매일', '습도 점검', '월 1회', '끝'), '월 1회')).toBe('not_same');
  });

  it('이름표가 붙은 문장이 다른 항목의 줄로 옮겨 가거나 같은 줄의 다른 글자가 바뀌면 확인 필요', () => {
    const s = '검체는 냉장고에 두고 매일 기록한다';
    const v1 = pdf(`보관 ${s}`, '검사 하루 두 번 하고 결과를 적는다', '끝');
    expect(move(v1, pdf('보관 냉동고에 두고 매주 한 번 적는다', `검사 ${s}`, '끝'), s)).toBe('not_same');
    expect(move(v1, pdf('보관 냉동고에 두고 매주 한 번 적는다', `운반 ${s}`, '끝'), s)).toBe('not_same');
    expect(move(v1, pdf(`보관 방법 ${s}`, '검사 하루 두 번 하고 결과를 적는다', '끝'), s)).toBe('not_same'); // PDF 의 줄에는 칸이 없어 이름만 고친 것인지 알 수 없다
    expect(move(docx(pt(`보관: ${s}`)), docx(pt(`보관 방법: ${s}`)), s)).toBe('not_same');
    expect(move(v1, pdf('보관 규정은 아래와 같다.', `${s}.`, '끝'), s)).toBe('not_same'); // '보관' 줄이 다른 글자로 남았다
    expect(move(docx(pt(`보관: ${s}`), pt('검사: 하루 두 번 한다')), docx(pt('보관: 하루 두 번 한다'), pt(`검사: ${s}`)), s)).toBe('not_same');
    // 낱말 가운데부터 고른 인용도 같다
    expect(move(v1, pdf('보관 냉동고에 두고 매주 한 번 적는다', `검사 ${s}`, '끝'), s.slice(1))).toBe('not_same');
  });

  it('이름표가 윗줄에 있는 문장(칸마다 한 줄씩 나오는 PDF 표, 짧은 제목 아래 문단)', () => {
    const s = '검체는 냉장고에 두고 매일 기록한다';
    const v1 = pdf('보관', s, '검사', '하루 두 번 하고 결과를 적는다');
    expect(move(v1, pdf('보관', '냉동고에 두고 매주 적는다', '검사', s), s)).toBe('not_same');
    // 앞에 문장이 끼기만 한 것은 자동. 새 소제목이 끼면 다른 묶음이 됐을 수 있다('금지하는 경우')
    expect(move(v1, pdf('보관', '보관 책임자를 정하고 기록을 남긴다', s, '검사', '하루 두 번 한다'), s)).toBe(`3:${s}`);
    expect(move(v1, pdf('보관', '일반 원칙', s, '검사', '하루 두 번 한다'), s)).toBe('not_same');
  });

  it('같은 이름표가 묶음마다 되풀이되면, 다른 묶음의 줄로 옮겨 간 문장은 확인 필요', () => {
    const [twice, once] = ['매일 2회 측정하고 기록한다', '매일 1회 측정하고 기록한다'];
    const v = (a: string, b: string): VersionText => pdf('장비 A', `온도 ${a}`, '장비 B', `온도 ${b}`);
    expect(move(v(twice, once), v(once, twice), twice)).toBe('not_same');
    const up = (a: string, b: string): VersionText => pdf('장비 A', '온도', a, '장비 B', '온도', b); // 이름표가 윗줄에 있는 문서
    expect(move(up(twice, once), up(once, twice), twice)).toBe('not_same');
    // 대조군: 다른 묶음만 바뀌었거나 묶음째 자리를 옮긴 것은 자동
    expect(move(v(twice, once), v(twice, '매주 한 번 측정한다'), twice)).toBe(`2:온도 ${twice}`);
    expect(move(v(twice, once), pdf('장비 B', `온도 ${once}`, '장비 A', `온도 ${twice}`), twice)).toBe(`4:온도 ${twice}`);
  });

  it('txt, docx 문단과 칸 일부를 고른 짧은 인용도 같다', () => {
    expect(move(txt('냉장고1: 적합', '냉장고2: 보류'), txt('냉장고1: 보류', '냉장고2: 적합'), '적합')).toBe('not_same');
    expect(move(docx(pt('1차 결과 적합'), pt('2차 결과 보류')), docx(pt('1차 결과 보류'), pt('2차 결과 적합')), '적합')).toBe('not_same');
    const cell = (a: string, b: string): VersionText => docx(table(['항목', '기준'], ['온도', `냉장 ${a}, 냉동 ${b}`]));
    expect(move(cell('2-8 C', '-20 C'), cell('1-9 C', '2-8 C'), '2-8 C')).toBe('not_same');
    // 문단의 짧은 글자가 표 칸으로 옮겨 갔다: 같은 것인지 확인할 수 없다
    expect(move(docx(pt('기준 온도는 2-8 C')), docx(table(['항목', '기준'], ['시약', '2-8 C'])), '2-8 C')).toBe('not_same');
  });
});

describe('옛 판본에 같은 글자가 또 있었을 때', () => {
  it('PDF: 고른 문장이 빠지고 다른 줄의 같은 문장만 남으면 확인 필요', () => {
    const s = '매일 아침에 점검하고 서명한다';
    const v1 = pdf('1월', `A동 기록 부적합 ${s}`, '2월', `A동 온도 13 ${s}`);
    expect(move(v1, pdf('1월', 'A동 기록 부적합 12', '2월', `A동 온도 11 ${s}`), s)).toBe('not_same');
    expect(move(v1, pdf('1월', 'A동 기록 부적합 12', '2월', `A동 온도 13 ${s}`), s)).toBe('not_same');
  });

  it('표: 묶음 이름이 두 행에 있다가 한 행이 빠지면, 남은 것이 고른 행의 것인지 모르므로 확인 필요', () => {
    const o = csv('동,항목,결과', 'A동,교정,적합', 'B동,보고,적합', 'B동,교정,적합');
    expect(move(o, csv('동,항목,결과', 'A동,교정,적합', 'B동,교정,적합'), 'B동')).toBe('not_same');
  });

  it('남은 하나가 제 행, 제 줄이면 자동', () => {
    const o = csv('항목,결과', '온도,적합', '습도,적합');
    expect(move(o, csv('항목,결과', '온도,적합', '습도,보류'), '적합')).toBe('2:온도|적합');
    expect(move(o, csv('항목,결과', '온도,적합', '습도,보류'), '적합', 1)).toBe('not_same');
    expect(move(pdf('온도 적합', '습도 적합'), pdf('온도 적합', '습도 보류'), '적합')).toBe('1:온도 적합');
    const s = '매일 아침에 점검하고 서명한다';
    expect(move(pdf(`온도 ${s}`, `습도 ${s}`), pdf(`온도 ${s}`, '습도 매주 한 번 점검한다'), s)).toBe(`1:온도 ${s}`);
  });
});

describe('V5-REANCHOR-03: 첫 열이 되풀이되는 표', () => {
  it('csv: 값이 옆 행으로 옮겨 가면 확인 필요, 그대로거나 행이 늘면 자동', () => {
    const v1 = csv('날짜,장비,온도', '2026-01-02,냉장고1,4.1', '2026-01-02,냉장고2,3.9');
    expect(move(v1, csv('날짜,장비,온도', '2026-01-02,냉장고1,4.0', '2026-01-02,냉장고2,4.1'), '4.1')).toBe('not_same');
    expect(move(v1, csv('날짜,장비,온도', '2026-01-01,냉장고1,4.4', '2026-01-02,냉장고1,4.1', '2026-01-02,냉장고2,3.8'), '4.1')).toBe(
      '3:2026-01-02|냉장고1|4.1',
    );
    // 둘째 열도 숫자인 표: 왼쪽 칸 전부가 같아야 한다
    const t1 = csv('날짜,시각,온도', '2026-01-02,09:00,4.1', '2026-01-02,15:00,3.9');
    expect(move(t1, csv('날짜,시각,온도', '2026-01-02,09:00,3.7', '2026-01-02,15:00,4.1'), '4.1')).toBe('not_same');
    expect(move(t1, csv('날짜,시각,온도', '2026-01-02,09:00,4.1', '2026-01-02,15:00,3.7'), '4.1')).toBe('2:2026-01-02|09:00|4.1');
  });

  it('이름이 하나뿐인 행은 왼쪽의 다른 값이 바뀌어도 그 행이다', () => {
    const v1 = csv('항목,1월,2월', 'QC,15,11', 'EQA,3,4');
    expect(move(v1, csv('항목,1월,2월', 'QC,16,11', 'EQA,3,4'), '11')).toBe('2:QC|16|11');
  });

  it('이름이 하나뿐인 행도 옆의 글자(판정, 구분)가 바뀌면 확인 필요, 값이 바뀌거나 이름 뒤가 비었다가 채워진 것은 그 행이다', () => {
    const v1 = csv('항목,1차,2차,값', '시약,12,적합,5 mg', '검체,3,적합,7 mg');
    expect(move(v1, csv('항목,1차,2차,값', '시약,보류,적합,5 mg', '검체,3,적합,9 mg'), '5 mg')).toBe('not_same');
    expect(move(v1, csv('항목,1차,2차,값', '시약,14,적합,5 mg', '검체,3,보류,9 mg'), '5 mg')).toBe('2:시약|14|적합|5 mg');
    const verdicts = (a: string, b: string): VersionText => csv('항목,판정,비고', `시약,${a},교체`, `검체,${b},없음`, '장비,적합,청소');
    expect(move(verdicts('적합', '보류'), verdicts('보류', '적합'), '교체')).toBe('not_same');
    expect(move(verdicts('적합', '보류'), verdicts('적합', '적합'), '교체')).toBe('2:시약|적합|교체');
    const temps = (a: string, b: string): VersionText => csv('부서,항목,기준,값', `A동,보관,${a},4.1`, `B동,보관,${b},3.9`);
    expect(move(temps('2-8 C', '15 C'), temps('1-9 C', '20 C'), '4.1')).toBe('2:A동|보관|1-9 C|4.1');
    // 빈 서식: 항목 이름만 있는 행 앞에 항목이 늘거나 값을 채워 넣었다
    const form = docx(table(['항목', '결과', '서명'], ['온도', '', ''], ['습도', '', '']));
    const more = docx(table(['항목', '결과', '서명'], ['온도', '', ''], ['청결', '', ''], ['습도', '45', '']));
    expect(move(form, more, '습도')).toBe('4:습도|45');
  });

  it('첫 칸이 빈 행은 윗 행의 이름이 이어진 것이다: 다른 장비로 옮겨 간 값은 확인 필요', () => {
    const v1 = csv('장비,항목,값', 'A,온도,4.1', ',습도,45', 'B,온도,3.9');
    expect(move(v1, csv('장비,항목,값', 'A,온도,4.1', 'B,온도,3.9', ',습도,45'), '45')).toBe('not_same');
    expect(move(v1, csv('장비,항목,값', 'A,청결,3', ',온도,4.1', ',습도,45', 'B,온도,3.7'), '45')).toBe('4:습도|45');
    const s = '검체는 냉장고에 두고 매일 기록한다';
    const memo = (a: string, b: string): VersionText => csv('장비,항목,비고', `A,온도,${a}`, `,습도,${b}`);
    expect(move(memo(s, '하루 두 번 하고 결과를 적는다'), memo('냉동고에 두고 매주 적는다', s), s)).toBe('not_same');
  });

  it('묶음 이름이 같아도 항목 이름이 바뀐 행은 짧은 값도 문장도 확인 필요', () => {
    const t = (item: string, v: string): VersionText => csv('부서,항목,1차,2차', `A동,${item},보류,${v}`, 'B동,전원,3,적합');
    expect(move(t('검체', '5 mg'), t('장비', '5 mg'), '5 mg')).toBe('not_same');
    const s = '검체는 냉장고에 두고 매일 기록한다';
    expect(move(t('검체', s), t('검체 보관', s), s)).toBe('not_same');
    expect(move(t('검체', s), csv('부서,항목,1차,2차', 'C동,전원,2,적합', `A동,검체,보류,${s}`), s)).toBe(`3:A동|검체|보류|${s}`);
  });

  it('한 칸뿐인 구분 행(1월, 2월)이 표 안에 있으면 같은 구분 안의 행끼리만 같다', () => {
    const v1 = csv('항목,건수', '1월', 'QC,12', 'EQA,3', '2월', 'EQA,4');
    expect(move(v1, csv('항목,건수', '1월', 'EQA,3', '2월', 'QC,12', 'EQA,4'), '12')).toBe('not_same');
    expect(move(v1, csv('항목,건수', '3월', 'QC,12', 'EQA,5'), '12')).toBe('not_same');
    expect(move(v1, csv('항목,건수', '12월', 'EQA,8', '1월', '청결,1', 'QC,12', '2월', 'EQA,9'), '12')).toBe('6:QC|12');
  });

  it('윗 행의 이름이 이어지는 빈칸 표와 세로로 병합된 첫 열(docx, xlsx)', async () => {
    const rows = (a: string, b: string, c: string, d: string): string[] => ['장비,항목,값', `A,온도,${a}`, `,습도,${b}`, `B,온도,${c}`, `,습도,${d}`];
    // 둘째 칸이 행마다 같은 표에서는 앞 행(장비 이름)까지 보아야 어느 장비인지 안다
    expect(move(csv(...rows('4.1', '45', '3.9', '50')), csv(...rows('4.1', '46', '3.9', '45')), '45')).toBe('not_same');
    expect(move(csv(...rows('4.1', '45', '3.9', '50')), csv(...rows('4.4', '45', '3.9', '51')), '45')).toBe('3:습도|45');

    const vm = (kind: 'restart' | 'continue'): string => (kind === 'restart' ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>');
    const merged = (a: string, b: string, c: string, d: string): VersionText =>
      docx(
        tbl(
          [
            tr([tc(pt('장비')), tc(pt('항목')), tc(pt('값'))]),
            tr([tc(pt('A'), vm('restart')), tc(pt('온도')), tc(pt(a))]),
            tr([tc('', vm('continue')), tc(pt('습도')), tc(pt(b))]),
            tr([tc(pt('B'), vm('restart')), tc(pt('온도')), tc(pt(c))]),
            tr([tc('', vm('continue')), tc(pt('습도')), tc(pt(d))]),
          ],
          [2000, 2000, 2000],
        ),
      );
    expect(move(merged('4.1', '45', '3.9', '50'), merged('4.1', '46', '3.9', '45'), '45')).toBe('not_same');
    expect(move(merged('4.1', '45', '3.9', '50'), merged('4.4', '45', '3.8', '51'), '45')).toBe('3:습도|45');

    const book = (b: string, d: string): Promise<VersionText> =>
      xlsx({
        name: '기록',
        rows: [['장비', '항목', '값'], ['A', '온도', '4.1'], [null, '습도', b], ['B', '온도', '3.9'], [null, '습도', d]],
        merges: ['A2:A3', 'A4:A5'],
      });
    expect(move(await book('45', '50'), await book('46', '45'), '45')).toBe('not_same');
    expect(move(await book('45', '50'), await book('45', '52'), '45')).toBe('3:습도|45');
  });

  it('번호만 매기는 첫 열은 행 이름이 아니다: 앞에 행이 끼어 번호가 밀려도 자동, 값이 옮겨 가면 확인 필요', () => {
    const v1 = csv('연번,점검 항목,기준', '1,온도,2-8', '2,습도,40-60');
    expect(move(v1, csv('연번,점검 항목,기준', '1,청결,양호', '2,온도,2-8', '3,습도,40-60'), '2-8')).toBe('3:2|온도|2-8');
    expect(move(v1, csv('연번,점검 항목,기준', '1,온도,1-9', '2,습도,2-8'), '2-8')).toBe('not_same');
  });

  it('판정을 맨 앞에 적는 표에서 판정끼리 자리를 바꾸면 확인 필요, 행 이름 자체는 행이 끼어도 자동', () => {
    const v1 = csv('판정,항목', '적합,내부정도관리', '부적합,외부정도관리');
    expect(move(v1, csv('판정,항목', '부적합,내부정도관리', '적합,외부정도관리'), '적합')).toBe('not_same');
    expect(move(csv('항목,결과', '내부정도관리,12'), csv('항목,결과', '청결,3', '내부정도관리,14'), '내부정도관리')).toBe('3:내부정도관리|14');
  });
});

describe('열이 같은가', () => {
  it('두 단 머리글: 아랫단 이름이 같아도 윗단이 다른 열로 옮기지 않는다', async () => {
    const book = (a: string, b: string): Promise<VersionText> =>
      xlsx({
        name: '실적',
        rows: [['구분', '1월', null, '2월', null], [null, '건수', '비율', '건수', '비율'], ['QC', '10', a, '12', b]],
        merges: ['A1:A2', 'B1:C1', 'D1:E1'],
      });
    expect(move(await book('88', '91'), await book('87', '88'), '88')).toBe('not_same');
    expect(move(await book('88', '91'), await book('88', '95'), '88')).toBe('3:QC|10|88|12|95');
  });

  it('머리글이 없는 열과 같은 머리글의 열이 여럿인 표는 열 차례까지 같아야 한다', () => {
    expect(move(csv('QC,적합,보류'), csv('QC,보류,적합'), '적합')).toBe('not_same');
    const v1 = csv('구분,비율,비율', 'QC,88,91');
    expect(move(v1, csv('구분,비율,비율', 'QC,87,88'), '88')).toBe('not_same');
    expect(move(v1, csv('구분,비율,비율', 'QC,88,87'), '88')).toBe('2:QC|88|87');
  });

  it('편집 표기만 붙은 열(기준 → 기준(개정))은 그 열이고, 다른 괄호가 붙었거나 숫자만 바뀐 머리글(1월 → 2월)은 다른 열일 수 있다', () => {
    const v1 = csv('항목,기준,결과', '온도,2-8,4.1', '습도,40-60,45');
    expect(move(v1, csv('항목,기준(개정),결과', '온도,2-8,4.4', '습도,40-60,47'), '2-8')).toBe('2:온도|2-8|4.4');
    expect(move(v1, csv('항목,기준(℃),결과', '온도,2-8,4.4', '습도,40-60,47'), '2-8')).toBe('not_same');
    expect(move(csv('항목,1월,2월', 'QC,15,11'), csv('항목,2월,3월', 'QC,15,12'), '15')).toBe('not_same');
  });

  it('첫 행이 값인 양식 표(개정번호 | 3): 개정번호가 바뀌어도 다른 행의 짧은 값은 자동', () => {
    const form = (rev: string, temp: string): VersionText => docx(table(['개정번호', rev], ['보관 온도', temp], ['점검', '매일']));
    expect(move(form('3', '2-8 C'), form('4', '2-8 C'), '2-8 C')).toBe('2:보관 온도|2-8 C');
    expect(move(form('3', '2-8 C'), form('4', '1-9 C'), '2-8 C')).toBe('not_found');
  });

  it('첫 행이 값인 양식 표(개정번호 | 3): 개정번호가 바뀌어도 문장 근거는 자동, 다른 행으로 옮겨 간 문장은 확인 필요', () => {
    const form = (rev: string, keep: string, run: string): VersionText => docx(table(['개정번호', rev], ['보관', keep], ['검사', run]));
    const s = '검체는 냉장고에 보관하고 매일 기록한다';
    expect(move(form('3', s, '매일 한다'), form('4', s, '매주 한 번 한다'), s)).toBe(`2:보관|${s}`);
    expect(move(form('3', s, '매일 한다'), form('4', '냉동고에 둔다', s), s)).toBe('not_same');
  });
});

describe('V5-REANCHOR-02: 표가 여럿인 문서', () => {
  const verdict = (v: string): string => table(['항목', '판정'], ['내부정도관리', v]);
  const count = (v: string): string => table(['항목', '건수'], ['QC', v]);

  it('앞에 다른 표가 끼거나 빠져도, 같은 머리글의 표가 하나뿐이면 자동', () => {
    const history = pt('개정 이력') + table(['판', '날짜'], ['2', '2026-03-01']);
    expect(move(docx(pt('2월'), verdict('적합')), docx(history, pt('2월'), verdict('적합')), '적합')).toBe('6:내부정도관리|적합');
    expect(move(docx(history, pt('2월'), verdict('적합')), docx(pt('2월'), verdict('적합')), '적합')).toBe('3:내부정도관리|적합');
    // 제목이 다른 표가 됐으면 머리글이 하나뿐이어도 사람이 본다
    expect(move(docx(pt('2월'), verdict('적합')), docx(pt('판정 결과'), history, verdict('적합')), '적합')).toBe('not_same');
  });

  it('머리글 칸을 고른 근거와 머리글에 괄호만 덧붙인 표의 문장은 앞에 표가 끼어도 자동, 머리글이 달라지면 확인 필요', () => {
    const history = pt('개정 이력') + table(['판', '날짜'], ['2', '2026-03-01']);
    const s = '검체는 냉장고에 두고 매일 기록한다';
    const memo = (h: string, t: string): string => table(['항목', h], ['보관', t], ['검사', '하루 두 번 하고 결과를 적는다']);
    expect(move(docx(memo('점검 주기', s)), docx(history, memo('점검 주기', s)), '점검 주기')).toBe('4:항목|점검 주기');
    expect(move(docx(memo('점검 내용', s)), docx(history, memo('점검 내용(개정)', s)), s)).toBe(`5:보관|${s}`);
    expect(move(docx(memo('점검 내용', s)), docx(history, memo('점검 방법', s)), s)).toBe('not_same');
    // 그 머리글이 옛 판본의 다른 표에 있었으면 다른 표로 옮겨 간 문장이다
    const other = (t: string): string => table(['장비', '조치'], ['보관', t]);
    expect(move(docx(memo('점검 내용', s), other('교체한다')), docx(memo('점검 내용', '냉동고에 두고 매주 적는다'), other(s)), s)).toBe('not_same');
  });

  it('같은 머리글의 표가 여럿이면 표 앞 제목으로 가린다: 다른 달의 표로 옮기지 않는다', () => {
    const months = (...m: Array<[string, string]>): VersionText => docx(...m.flatMap(([t, v]) => [pt(t), count(v)]));
    const v1 = months(['1월', '12'], ['2월', '11']);
    expect(move(v1, months(['1월', '13'], ['2월', '12']), '12')).toBe('not_same');
    expect(move(v1, months(['2월', '11'], ['3월', '12']), '12')).toBe('not_same'); // 1월이 빠지고 3월이 늘었다
    expect(move(v1, months(['2월', '12'], ['1월', '10']), '12')).toBe('not_same');
    expect(move(months(['2월', '11']), months(['1월', '11'], ['2월', '10']), '11')).toBe('not_same');
    // 대조군: 앞에 달이 늘어도 그 달의 표에 그대로 있으면 자동
    expect(move(v1, months(['12월', '9'], ['1월', '12'], ['2월', '14']), '12')).toBe('6:QC|12');
    // 기간만 바뀐 제목: 짧은 값은 다른 기간의 같은 값일 수 있다
    expect(move(months(['1분기', '12'], ['2분기', '11']), months(['3분기', '12'], ['4분기', '10']), '12')).toBe('not_same');
    // 제목을 고쳐 쓴 것(숫자는 그대로)은 같은 표다
    expect(move(v1, months(['1월(수정)', '12'], ['2월', '10']), '12')).toBe('3:QC|12');
  });

  it('표 번호가 밀린 제목은 같은 제목이고, 되풀이되는 소제목은 그 앞 제목까지 본다', () => {
    const v1 = docx(pt('표 1. 온도 기록'), count('12'), pt('표 2. 습도 기록'), count('11'));
    expect(move(v1, docx(pt('표 1. 청소 기록'), count('5'), pt('표 2. 온도 기록'), count('12'), pt('표 3. 습도 기록'), count('10')), '12')).toBe('6:QC|12');
    const sub = (a: string, b: string): VersionText => docx(pt('1월'), pt('결과'), count(a), pt('2월'), pt('결과'), count(b));
    expect(move(sub('12', '11'), sub('13', '12'), '12')).toBe('not_same');
    expect(move(sub('12', '11'), sub('12', '10'), '12')).toBe('4:QC|12');
    // 한 번만 나오는 덧글 '(단위: 건)' 이 다른 달의 표 앞으로 옮겨 갔다
    const unit = docx(pt('1월'), pt('(단위: 건)'), count('12'), pt('2월'), count('11'));
    expect(move(unit, docx(pt('1월'), count('13'), pt('2월'), pt('(단위: 건)'), count('12')), '12')).toBe('not_same');
  });

  it('제목 행이 표 안에 있는 표와 칸 안에 든 표도 가린다', () => {
    const titled = (t: string, v: string): string =>
      tbl([tr([tc(pt(t), '<w:gridSpan w:val="2"/>')]), tr([tc(pt('항목')), tc(pt('건수'))]), tr([tc(pt('QC')), tc(pt(v))])], [2000, 2000]);
    const two = (a: [string, string], b: [string, string]): VersionText => docx(titled(...a), pt(''), titled(...b));
    expect(move(two(['1월', '12'], ['2월', '11']), two(['2월', '12'], ['3월', '10']), '12')).toBe('not_same');
    expect(move(two(['1월', '12'], ['2월', '11']), two(['1월', '12'], ['2월', '10']), '12')).toBe('3:QC|12');

    const nested = (a: string, b: string): VersionText =>
      docx(tbl([tr([tc(pt('냉장고1')), tc(count(a))]), tr([tc(pt('냉장고2')), tc(count(b))])], [2000, 4000]));
    expect(move(nested('12', '11'), nested('13', '12'), '12')).toBe('not_same');
    expect(move(nested('12', '11'), nested('12', '10'), '12')).toBe('2:QC|12');
  });

  it('여러 시트: 이름이 같은 시트끼리만, 머리글이 다른 시트가 늘거나 이름을 고친 것은 자동', async () => {
    const log = (name: string, v: string, title?: string): { name: string; rows: string[][] } => ({
      name,
      rows: [...(title ? [[title]] : []), ['항목', '값'], ['QC', v]],
    });
    const other = { name: '개정 이력', rows: [['판', '날짜'], ['2', '2026-03-01']] };
    expect(move(await xlsx(log('기록', '12')), await xlsx(other, log('기록(수정)', '12')), '12')).toBe('4:QC|12');
    const v1 = await xlsx(log('1월', '12'), log('2월', '11'));
    expect(move(v1, await xlsx(log('2월', '11'), log('3월', '12')), '12')).toBe('not_same');
    expect(move(v1, await xlsx(log('1월(수정)', '12'), log('2월', '10')), '12')).toBe('2:QC|12');
    // 시트 이름이 그대로(Sheet1, Sheet2)이고 제목 행의 달만 밀린 파일
    const plain = (a: [string, string], b: [string, string]): Promise<VersionText> =>
      xlsx(log('Sheet1', a[1], a[0]), log('Sheet2', b[1], b[0]));
    expect(move(await plain(['1월 기록', '12'], ['2월 기록', '11']), await plain(['2월 기록', '12'], ['3월 기록', '10']), '12')).toBe('not_same');
    expect(move(await plain(['1월 기록', '12'], ['2월 기록', '11']), await plain(['1월 기록', '12'], ['2월 기록', '10']), '12')).toBe('3:QC|12');
    expect(move(await plain(['1월 기록', '12'], ['2월 기록', '11']), await plain(['3월 기록', '12'], ['4월 기록', '10']), '12')).toBe('not_same');
    // 시트마다 제 이름이 있으면 제목의 연도가 바뀌어도 문장은 그 시트의 것이다. 짧은 값은 다른 해의 값일 수 있다
    const s = '검체는 냉장고에 두고 매일 기록한다';
    const year = (y: string, a: string, b: string): Promise<VersionText> =>
      xlsx(log('냉장고1', a, `${y}년 점검`), log('냉장고2', b, `${y}년 점검`));
    expect(move(await year('2025', s, '11'), await year('2026', s, '10'), s)).toBe(`3:QC|${s}`);
    expect(move(await year('2025', '12', '11'), await year('2026', '12', '10'), '12')).toBe('not_same');
  });

  it('한 시트에 세로로 쌓은 같은 꼴의 표: 앞 제목까지 같아야 한다', () => {
    const blocks = (...m: Array<[string, string[]]>): VersionText => csv(...m.flatMap(([t, rows]) => [t, '항목,값', ...rows, '']));
    const v1 = blocks(['1월', ['QC,12', 'EQA,3']], ['2월', ['QC,11']]);
    expect(move(v1, blocks(['1월', ['QC,13', 'EQA,3']], ['2월', ['QC,12']]), '12')).toBe('not_same');
    expect(move(v1, blocks(['1월', ['QC,12', 'EQA,4']], ['2월', ['QC,10']]), '12')).toBe('3:QC|12');
    // 1월이 빠지고 3월이 늘었다: 행 이름이 하나뿐이어도 다른 달의 표다. 항목 이름 자체도 같다
    const w1 = blocks(['1월', ['QC,12']], ['2월', ['EQA,3']]);
    const w2 = blocks(['2월', ['EQA,3']], ['3월', ['QC,12']]);
    expect(move(w1, w2, '12')).toBe('not_same');
    expect(move(w1, w2, 'QC')).toBe('not_same');
    expect(move(w1, blocks(['12월', ['청결,1']], ['1월', ['QC,12']], ['2월', ['EQA,4']]), '12')).toBe('6:QC|12');
  });

  it('한 시트에 꼴이 다른 표를 쌓은 파일: 표마다 제 머리글로 열을 가리고, 위에 표가 끼어도 자동', async () => {
    const top = ['판,날짜,작성', '2,2026-03-01,검사실', ''];
    const base = (h: string, row: string): string[] => [`항목,${h}`, row];
    const v1 = csv(...base('1차,2차', '온도,4.1,4.6'));
    expect(move(v1, csv(...top, ...base('1차,2차', '온도,4.1,4.7')), '4.1')).toBe('4:온도|4.1|4.7');
    // 위쪽 표의 머리글은 그대로인데 아래 표의 열이 서로 바뀌었다
    expect(move(csv(...top, ...base('1차,2차', '온도,4.1,4.6')), csv(...top, ...base('2차,1차', '온도,4.1,4.7')), '4.1')).toBe('not_same');
    const book = (...rows: (string | null)[][]): Promise<VersionText> => xlsx({ name: '점검', rows });
    const evidence = [['점검 결과'], ['항목', '판정'], ['내부정도관리', '적합']];
    expect(move(await book(...evidence), await book(['개정 이력'], ['판', '날짜'], ['2', '2026-03-01'], [null], ...evidence), '적합')).toBe('6:내부정도관리|적합');
  });

  it('쪽을 넘는 docx 표: 쪽 나눔이 달라져도 같은 행이면 자동, 다른 행으로 옮겨 간 값은 확인 필요', () => {
    const vm = (first: boolean): string => (first ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>');
    /** 장비마다 두 행(첫 열 병합)인 표. brk 번째 행이 새 쪽 첫 행이고 머리글 행은 쪽마다 되풀이된다 */
    const log = (values: string[], brk: number): VersionText =>
      docx(
        pt('온도 기록'),
        tbl(
          [
            tr([tc(pt('장비')), tc(pt('시각')), tc(pt('온도'))], '<w:tblHeader/>'),
            ...values.map((v, i) =>
              tr([
                tc(i % 2 === 0 ? pt(`냉장고${i / 2 + 1}`) : '', vm(i % 2 === 0)),
                tc(pt(i % 2 === 0 ? '09:00' : '15:00')),
                tc(p((i === brk ? LRPB : '') + r(v))),
              ]),
            ),
          ],
          [2000, 2000, 2000],
        ),
        pt('끝'),
      );
    const v1 = log(['4.1', '4.2', '3.8', '3.9'], 1);
    expect(v1.full.match(/장비\t시각\t온도/g)).toHaveLength(2); // 두 쪽으로 갈라졌고 머리글 행이 되풀이됐다
    // 냉장고1 의 15:00 값: 둘째 쪽 첫 행이라 장비 이름은 앞쪽 병합 칸에서 온다
    expect(move(v1, log(['4.1', '4.2', '3.8', '3.7'], 3), '4.2')).toBe('4:15:00|4.2');
    expect(move(v1, log(['4.1', '4.0', '3.8', '4.2'], 3), '4.2')).toBe('not_same');
    expect(move(v1, log(['4.1', '4.0', '3.8', '4.2'], 1), '4.2')).toBe('not_same');
  });
});

describe('같은 글자가 남아 있어도 무엇에 관한 것인지가 바뀌면 사람이 본다', () => {
  const s = '운반 상자 온도를 읽고 기록지에 적는다';
  const one = (head: string[], ...rows: string[][]): VersionText => docx(pt('점검 결과'), table(head, ...rows), pt('끝'));
  const kept = (r: string): boolean => /^\d+:/.test(r);

  it.each([
    ['달', one(['항목', '1', '2', '3'], ['QC', '3.3', '3.9', '4.4']), one(['항목', '4', '5', '6'], ['QC', '3.3', '4.0', '4.6']), '3.3'],
    ['연도', one(['항목', '2024', '2025'], ['QC', '99.2', '98.7']), one(['항목', '2025', '2026'], ['QC', '99.2', '99.6']), '99.2'],
    ['날짜', one(['항목', '1/5', '1/6'], ['냉장고', '4.1', '3.9']), one(['항목', '2/5', '2/6'], ['냉장고', '4.1', '4.2']), '4.1'],
    ['뜻이 뒤집힌 머리글', one(['구역', '적합'], ['채혈실', '61']), one(['구역', '부적합'], ['채혈실', '61']), '61'],
    ['뜻이 뒤집힌 머리글(문장)', one(['구역', '교육 전'], ['채혈실', s]), one(['구역', '교육 후'], ['채혈실', s]), s],
    ['행 이름에 붙은 괄호', one(['항목', '방법'], ['보관', s]), one(['항목', '방법'], ['보관(냉장)', s]), s],
    ['다른 장비의 행', one(['장비', '방법'], ['냉동고', s]), one(['장비', '방법'], ['항온수조', s]), s],
    ['번호가 다른 장비의 행', one(['장비', '방법'], ['냉장고 1', s]), one(['장비', '방법'], ['냉장고 2', s]), s],
  ])('표: %s', (_name, v1, v2, quote) => {
    expect(move(v1, v2, quote)).toBe('not_same');
  });

  it.each([
    ['한 해가 늘었다', one(['항목', '2024', '2025'], ['QC', '99.2', '98.7']), one(['항목', '2025', '2026'], ['QC', '98.7', '99.6']), '98.7'],
    ['양식의 개정번호만 바뀌었다', one(['개정번호', '3'], ['보관 온도', '2-8 C']), one(['개정번호', '4'], ['보관 온도', '2-8 C']), '2-8 C'],
    ['항목 번호만 밀렸다', one(['항목', '방법'], ['3. 보관', s]), one(['항목', '방법'], ['3. 운반', '옮긴다'], ['4. 보관', s]), s],
    ['행 이름에 편집 표기만 붙었다', one(['항목', '방법'], ['보관', s]), one(['항목', '방법'], ['보관(개정)', s]), s],
    ['두 열의 차례가 바뀌었다', one(['조치', '항목'], [s, '채혈실'], ['표지를 본다', '접수대']), one(['항목', '조치'], ['채혈실', s], ['접수대', '표지를 본다']), s],
  ])('표: 자동으로 옮긴다: %s', (_name, v1, v2, quote) => {
    expect(kept(move(v1, v2, quote))).toBe(true);
  });

  const around: Array<[string, string, string]> = [
    ['야간 응급 검체는 유선 보고 필요', '야간 응급 검체는 유선 보고 필요 없음', '야간 응급 검체는 유선 보고 필요'],
    ['저울은 매주 한 번 점검함을 권장한다', '저울은 매주 한 번 점검함을 금지한다', '저울은 매주 한 번 점검함을'],
    ['용혈 심하면 재채혈 요청 및 기록', '용혈 심하면 재채혈 요청 및 기록 생략', '용혈 심하면 재채혈 요청'],
    ['Clotted tubes are acceptable for serum chemistry only.', 'Clotted tubes are not acceptable for serum chemistry only.', 'acceptable for serum chemistry only'],
    ['채혈실 직원이 검체를 직접 옮긴다', '채혈실 직원이 검체를 직접 옮긴다(응급은 제외)', '채혈실 직원이 검체를 직접 옮긴다'],
  ];
  it.each(around)('문장의 나머지가 바뀌었다: %s → %s', (a, b, quote) => {
    expect(move(docx(pt('머리'), pt(a), pt('꼬리')), docx(pt('머리'), pt(b), pt('꼬리')), quote)).toBe('not_same');
    expect(move(pdf('머리', a, '꼬리'), pdf('머리', b, '꼬리'), quote)).toBe('not_same');
  });

  it('PDF: 줄바꿈 자리만 바뀐 문장과 앞뒤에 문장이 늘어난 것은 자동', () => {
    const v1 = pdf('머리', '검체 운반 상자의 온도를', '읽고 기록지에 적은 다음 담당자가 서명한다.', '꼬리');
    expect(kept(move(v1, pdf('머리', '검체 운반 상자의 온도를 읽고', '기록지에 적은 다음 담당자가', '서명한다.', '꼬리'), '기록지에 적은 다음 담당자가'))).toBe(true);
    const line = '의뢰 검체는 당일 냉장 상태로 보낸다.';
    expect(kept(move(pdf('머리', line, '꼬리'), pdf('머리', `새 규정을 따른다. ${line} 상자에 날짜를 적는다.`, '꼬리'), line))).toBe(true);
  });

  it('PDF 표: 문장이 다른 장비의 행으로 옮겨 가거나 행이 다른 장비로 바뀌었다', () => {
    const rows = (a: string, b: string): VersionText => pdf('장비 점검', a, b, '끝');
    const v1 = rows('냉장고 A 온도 매일 2~8°C 온도계를 눈으로 읽는다', `냉동고 B 온도 매일 -20°C 이하 ${s}`);
    expect(move(v1, rows(`냉장고 A 온도 매일 2~8°C ${s}`, '냉동고 B 온도 매일 -20°C 이하 표시창 값을 옮겨 적는다'), s)).toBe('not_same');
    expect(move(v1, rows('냉장고 A 온도 매일 2~8°C 온도계를 눈으로 읽는다', `항온수조 온도 매일 37°C ${s}`), s)).toBe('not_same');
    expect(kept(move(v1, pdf('장비 점검', '냉장고 A 온도 매일 2~8°C 온도계를 눈으로 읽는다', '냉장고 C 온도 매일 2~8°C 그래프를 붙인다', `냉동고 B 온도 매일 -20°C 이하 ${s}`, '끝'), s))).toBe(true);
  });
});
