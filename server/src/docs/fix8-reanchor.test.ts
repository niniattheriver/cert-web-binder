// 개정판으로 근거를 옮길 때 다른 것에 자동으로 붙던 경우(8차 검수)와, 그대로인데 다시 묻던 경우.
// 실제 추출기(docx, xlsx, csv, txt)가 만든 판본끼리 재연결 계획(planOne)을 세워 본다(가드레일 5).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { processDocx } from '../office/docx/index.js';
import { makeDocx, pt, sectPr, tbl, tc, tr } from '../office/docx/testkit.js';
import type { OfficeExtractResult, RenderModel } from '../office/model.js';
import { FORMULA_NO_RESULT } from '../office/no-result.js';
import { processText } from '../office/text.js';
import { processXlsx } from '../office/xlsx.js';
import { buildPageOffsets, fullTextOf } from '../pdf/offsets.js';
import { buildCellIndex, quoteCells } from './cells.js';
import { planOne, type VersionText } from './reanchor.js';

function versionOf(res: OfficeExtractResult, sheet: boolean, named = true): VersionText {
  const entries = buildPageOffsets(res.pages.map((pg) => ({ pageNo: pg.pageNo, text: pg.text })));
  const full = fullTextOf(entries);
  const start = (n: number): number | undefined => entries.find((e) => e.pageNo === n)?.startOffset;
  return { full, sheet, cells: buildCellIndex(JSON.parse(res.render.toString('utf8')) as RenderModel, full, start, named), incomplete: false };
}
const docx = (...body: string[]): VersionText => versionOf(processDocx(makeDocx({ body: body.join('') + sectPr() }), 't.docx'), false);
const csv = (name: string, ...rows: string[]): VersionText => versionOf(processText(Buffer.from(rows.join('\n'), 'utf8'), 'csv', name), true, false);
const txt = (...lines: string[]): VersionText => versionOf(processText(Buffer.from(lines.join('\n'), 'utf8'), 'txt', 't.txt'), false);
/** 쪽마다의 줄들 */
const pdf = (...pages: string[][]): VersionText => {
  const entries = buildPageOffsets(pages.map((lines, i) => ({ pageNo: i + 1, text: lines.join('\n') })));
  return { full: fullTextOf(entries), sheet: false, cells: null, incomplete: false, pages: entries.map((e) => e.startOffset) };
};
async function xlsx(...sheets: Array<[string, ExcelJS.CellValue[][]]>): Promise<VersionText> {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of sheets) wb.addWorksheet(name).addRows(rows);
  return versionOf(await processXlsx(Buffer.from(await wb.xlsx.writeBuffer()), 't.xlsx'), true);
}
const table = (...rows: string[][]): string => tbl(rows.map((row) => tr(row.map((c) => tc(c === '' ? '' : pt(c))))), rows[0]!.map(() => 2000));

/** 자동이면 'auto', 아니면 확인 필요로 보낸 까닭 */
function move(o: VersionText, n: VersionText, quote: string, nth = 0): string {
  let s = -1;
  for (let i = 0; i <= nth; i += 1) s = o.full.indexOf(quote, s + 1);
  if (s < 0) throw new Error(`옛 판본에 인용이 없음: ${quote}`);
  const e = s + quote.length;
  const cells = o.cells ? quoteCells(o.cells, o.full, s, e) : 'none';
  const d = planOne({ anchorId: 1, passageId: 1, quoteExact: quote, geometryPrimary: false, cells, old: { version: o, start: s, end: e } }, n.full, {
    sheet: n.sheet,
    cells: n.cells,
    incomplete: n.incomplete,
    ...(n.pages ? { pages: n.pages } : {}),
  });
  return d.kind === 'auto' ? 'auto' : d.reason;
}
const S = '검체 상자의 온도를 읽고 기록지에 적는다';

describe('표, 시트의 이름', () => {
  it('G1-1: 열 제목이 하나뿐이어도 표 바로 위 제목이 다르면 확인 필요', () => {
    const v1 = csv('t.csv', '적합 건수', '기간,2025,2026', 'A,123,456');
    expect(move(v1, csv('t.csv', '부적합 건수', '기간,2026,2025', 'A,789,123'), '123')).toBe('not_same');
    // 대조군: 제목이 그대로면 열이 옮겨져도 그 열이다
    expect(move(v1, csv('t.csv', '적합 건수', '기간,2026,2025', 'A,789,123'), '123')).toBe('auto');
  });

  it('G1-4: 시트와 표 제목에 말이 덧붙으면 확인 필요, 연도만 바뀐 제목의 문장과 (개정) 표기는 자동', async () => {
    const book = (sheet: string): Promise<VersionText> => xlsx([sheet, [['항목', '방법'], ['보관', S]]], ['끝', [['가', '나'], ['다', '라']]]);
    expect(move(await book('채혈'), await book('채혈(2차 채혈 제외)'), S)).toBe('not_same');
    expect(move(await book('채혈'), await book('채혈(개정)'), S)).toBe('auto');
    const doc = (title: string): VersionText => docx(pt(title), table(['항목', '방법'], ['보관', S]));
    expect(move(doc('채혈 지침'), doc('채혈 지침 (2차 채혈 제외)'), S)).toBe('not_same');
    expect(move(doc('2026년 채혈 지침'), doc('2027년 채혈 지침'), S)).toBe('auto');
    expect(move(doc('1차 채혈 지침'), doc('2차 채혈 지침'), S)).toBe('not_same');
  });

  it('G4-8, R3-23: 시트가 하나뿐이어도 이름이 바뀌면 확인 필요, csv 의 파일 이름은 보지 않는다', async () => {
    const book = (sheet: string, x: string): Promise<VersionText> => xlsx([sheet, [['항목', '건수'], ['A', '123'], ['B', x]]]);
    expect(move(await book('혈액검사', '4'), await book('소변검사', '4'), '123')).toBe('not_same');
    expect(move(await book('Y2025', '4'), await book('Y2026', '4'), '123')).toBe('not_same');
    expect(move(await book('혈액검사', '4'), await book('혈액검사', '5'), '123')).toBe('auto');
    expect(move(csv('2025.csv', '항목,건수', 'A,123'), csv('2026.csv', '항목,건수', 'A,123'), '123')).toBe('auto');
  });
});

describe('열과 행', () => {
  const two = (a: string[], b: string[], row: string[]): VersionText => csv('t.csv', a.join(','), b.join(','), row.join(','));

  it('G1-6, G4-1: 머리글이 두 줄이면 아랫단까지 같아야 그 열이다', () => {
    const v1 = two(['기간', '2025', '2026'], ['판정', '적합', '부적합'], ['A', '123', '456']);
    expect(move(v1, two(['기간', '2024', '2025'], ['판정', '적합', '부적합'], ['A', '456', '123']), '123')).toBe('not_same');
    expect(move(v1, two(['기간', '2025', '2026'], ['판정', '부적합', '적합'], ['A', '123', '456']), '123')).toBe('not_same');
    expect(move(v1, two(['기간', '2025', '2026'], ['판정', '적합', '부적합'], ['A', '123', '9']), '123')).toBe('auto');
    // 머리 행 아래로 옮겨 온 행은 아랫단이 아니다
    const rows = (...r: string[]): VersionText => csv('t.csv', '부서,장비,확인 방법', ...r);
    expect(move(rows('검사실,냉장고,123', '채혈실,냉동고,별도 기록'), rows('채혈실,냉동고,별도 기록', '검사실,냉장고,123'), '123')).toBe('auto');
  });

  it('G1-3: 하나뿐인 날짜 열의 날짜가 바뀌면 확인 필요', () => {
    const day = (d: string): VersionText => docx(table(['검사일', d], ['냉장고', '4.1']));
    expect(move(day('1/5'), day('1/6'), '4.1')).toBe('not_same');
    expect(move(day('1/5'), day('1/5'), '4.1')).toBe('auto');
  });

  it('G1-2: 양식번호 옆의 숫자는 열 제목이 아니다', () => {
    const form = (no: string): VersionText => docx(table(['양식번호', no], ['보관 온도', '2-8 C'], ['점검', '매일']));
    expect(move(form('2025'), form('2026'), '2-8 C')).toBe('auto');
  });

  it('G4-7: 머리글에 붙은 괄호는 이름의 일부다', () => {
    const head = (h: string): VersionText => csv('t.csv', `항목,${h}`, 'A,123');
    expect(move(head('사용'), head('사용(금지)'), '123')).toBe('not_same');
    expect(move(head('사용'), head('사용(개정)'), '123')).toBe('auto');
  });

  it('G1-9: 열의 차례만 바뀐 표에서 나머지가 그대로인 행의 문장은 자동, 이름이 바뀌었으면 확인 필요', () => {
    const v1 = csv('t.csv', '부서,장비,방법', `검사실,냉장고,${S}`, '채혈실,냉동고,따로 적는다');
    expect(move(v1, csv('t.csv', '장비,부서,방법', `냉장고,검사실,${S}`, '냉동고,채혈실,따로 적는다'), S)).toBe('auto');
    expect(move(v1, csv('t.csv', '장비,부서,방법', `냉동고,검사실,${S}`, '냉장고,채혈실,따로 적는다'), S)).toBe('not_same');
  });

  it('G1-10: 부서가 한 번만 나와도 옆의 장비 이름이 바뀌면 문장도 확인 필요', () => {
    const v = (dev: string): VersionText => csv('t.csv', '부서,장비,방법', `검사실,${dev},${S}`, '채혈실,저울,따로 적는다');
    expect(move(v('냉장고'), v('냉동고'), S)).toBe('not_same');
    // 시점과 기간도 무엇에 관한 행인지를 말한다. 숫자와 단위뿐인 값은 아니다
    expect(move(v('24시간'), v('48시간'), S)).toBe('not_same');
    expect(move(v('4 mL'), v('5 mL'), S)).toBe('auto');
  });

  it('G4-9: 첫 열의 판정을 고른 근거는 같은 행의 이름까지 같아야 한다', () => {
    const v = (name: string): VersionText => csv('t.csv', '판정,검체,담당', `적합,${name},박시험`, '보류,소변,최견본');
    expect(move(v('혈액'), v('뇌척수액'), '적합')).toBe('not_same');
    expect(move(v('혈액'), csv('t.csv', '판정,검체,담당', '보류,소변,최견본', '적합,혈액,박시험'), '적합')).toBe('auto');
  });

  it('G1-12: 여러 칸에 걸친 근거는 가운데 칸의 열까지 견준다', () => {
    const v = (h: string): VersionText => csv('t.csv', `항목,${h},비고`, 'A,123,기록지에 적는다', 'B,4,없음');
    const q = 'A\t123\t기록지에 적는다';
    expect(move(v('적합'), v('부적합'), q)).toBe('not_same');
    expect(move(v('적합'), csv('t.csv', '항목,적합,비고', 'C,7,없음', 'A,123,기록지에 적는다', 'B,5,없음'), q)).toBe('auto');
  });

  it('G1-8: 계산 결과가 없는 수식 머리글은 같다고 보지 않는다', async () => {
    const book = (f: string): Promise<VersionText> => xlsx(['표', [['항목', { formula: f } as ExcelJS.CellFormulaValue], ['A', '123']]]);
    const v1 = await book('"적합"');
    expect(v1.full).toContain(FORMULA_NO_RESULT);
    expect(move(v1, await book('"부적합"'), '123')).toBe('not_same');
  });
});

describe('인용에 이어진 글자', () => {
  it('G1-5: 다음 줄로 이어진 부정어와 앞줄 끝에 붙은 부정어도 같은 문장이다', () => {
    const q = 'be stored at room temperature';
    expect(move(pdf(['Samples must', `${q}.`]), pdf(['Samples must not', `${q}.`]), q)).toBe('not_same');
    const k = '용혈 검체는 결과 보고 필요';
    expect(move(txt(`${k}`, '끝.'), txt(`${k}`, '없음.', '끝.'), k)).toBe('not_same');
  });

  it('G1-11: 숫자 뒤의 %, ‰, 만, 이상은 숫자의 일부다', () => {
    const v = (t: string): VersionText => txt(`허용 오차 기준은 ${t}`, '끝.');
    for (const [a, b] of [['5%', '5‰'], ['5', '5만'], ['5', '5 이상'], ['5', '5%']] as const) {
      expect(move(v(a), v(b), '허용 오차 기준은 5'), `${a} -> ${b}`).not.toBe('auto');
    }
    expect(move(v('5%'), txt('머리말.', '허용 오차 기준은 5%', '끝.'), '허용 오차 기준은 5')).toBe('auto');
  });

  it('G1-13: PDF 본문에서 줄바꿈만 옮긴 짧은 값은 자동, 문장이 바뀌면 확인 필요', () => {
    const v1 = pdf(['Storage', 'Samples are kept cold for 12 hours', 'before the test is run by the lab.', 'End.']);
    expect(move(v1, pdf(['Storage', 'Samples are kept cold for 12', 'hours before the test is run by the lab.', 'End.']), '12 hours')).toBe('auto');
    expect(move(v1, pdf(['Storage', 'Samples are kept warm for 12', 'hours before the test is run by the lab.', 'End.']), '12 hours')).toBe('not_same');
  });

  it('G4-2, R3-22: 윗줄이나 콜론 앞의 이름표는 길이와 상관없이 같아야 한다', () => {
    const q = '매주 한 번 측정하고 기록한다';
    const above = (a: string, b: string): VersionText => txt('기계 운영 시간', a, '기계 정지 시간', b);
    expect(move(above(`${q}.`, '따로 적는다.'), above('따로 적는다.', `${q}.`), q)).toBe('not_same');
    const colon = (a: string, b: string): VersionText => txt(`기계 운영 시간: ${a}`, `기계 정지 시간: ${b}`);
    expect(move(colon(`${q}.`, '따로 적는다.'), colon('따로 적는다.', `${q}.`), q)).toBe('not_same');
    expect(move(colon(`${q}.`, '따로 적는다.'), colon(`${q}.`, '적지 않는다.'), q)).toBe('auto');
  });

  it('G4-6: 옛 판본에 같은 문장이 둘이었으면 남은 하나가 고른 것이라는 근거가 있어야 한다', () => {
    const line = (when: string, tail: string): string => `${when} 검사 결과: ${S} ${tail}`;
    expect(move(txt(line('주간', '권장'), line('야간', '의무')), txt(line('야간', '권장')), S)).not.toBe('auto');
    const v1 = txt('주간', `${S}.`, '야간', `${S}.`);
    expect(move(v1, txt('야간', `${S}.`), S)).not.toBe('auto');
    expect(move(v1, txt('야간', `${S}.`), S, 1)).toBe('auto');
  });

  it("G4-13: 콜론 앞의 '필수' 가 '금지' 로 바뀌면 확인 필요", () => {
    expect(move(txt(`필수: ${S}.`), txt(`금지: ${S}.`), S)).toBe('not_same');
    expect(move(docx(pt('필수'), pt(`${S}.`)), docx(pt('금지'), pt(`${S}.`)), S)).toBe('not_same');
    expect(move(txt(`필수: ${S}.`), txt('머리말.', `필수: ${S}.`), S)).toBe('auto');
    // 없던 이름표가 윗줄에 생긴 것도 본다. 번호뿐인 제목은 이름표가 아니다
    expect(move(txt('머리말.', `${S}.`), txt('머리말.', '금지 사항', `${S}.`), S)).toBe('not_same');
    expect(move(txt('머리말.', `${S}.`), txt('머리말.', '제2장', `${S}.`), S)).toBe('auto');
  });

  it('쪽이 밀려 쪽 머리글과 쪽 번호가 문장 사이에 끼어도 자동', () => {
    const page = (n: number, ...body: string[]): string[] => ['검사 지침서 개정 3판', ...body, `- ${n} -`];
    const [a, b] = ['검체 상자의 온도를 매일 아침에 읽고 기록지에 적은 뒤', '파트장에게 알린다.'];
    const v1 = pdf(page(1, '1. 보관', a, b), page(2, '2. 운반', '상자를 쓴다.'));
    expect(move(v1, pdf(page(1, '새 항목을 더했다.', '1. 보관', a), page(2, b, '2. 운반', '상자를 쓴다.')), '매일 아침에 읽고 기록지에 적은 뒤')).toBe('auto');
  });
});

// 8차 수정을 다시 검사해 나온 것: 고치면서 생긴 잘못된 이동 둘과 남아 있던 것들
describe('행과 열을 말하는 모든 이름', () => {
  /** 같은 표를 csv 와 docx 로 */
  const both = (o: string[][], n: string[][], quote: string): string[] => [
    move(csv('t.csv', ...o.map((r) => r.join(','))), csv('t.csv', ...n.map((r) => r.join(','))), quote),
    move(docx(table(...o)), docx(table(...n)), quote),
  ];
  const ASK = ['not_same', 'not_same'];
  const AUTO = ['auto', 'auto'];

  it("둘째 이름 열의 시점과 기간('1시간', '7일')이 바뀌면 짧은 값도 문장도 확인 필요", () => {
    const t = (when: string, v: string): string[][] => [['검사', '시점', '상한'], ['포도당', when, v], ['젖산', '30분', '2.2'], ['인슐린', '3시간', '25']];
    expect(both(t('1시간', '180'), t('2시간', '180'), '180')).toEqual(ASK);
    expect(both(t('1시간', S), t('2시간', S), S)).toEqual(ASK);
    const keep = (d: string): string[][] => [['검체', '보관 기간', '온도'], ['혈청', d, '2~8 ℃'], ['전혈', '24시간', '실온']];
    expect(both(keep('7일'), keep('1년'), '2~8 ℃')).toEqual(ASK);
    expect(both(t('1시간', '180'), [...t('1시간', '180').slice(0, 2), ['젖산', '60분', '2.4']], '180')).toEqual(AUTO);
  });

  it('검체 열의 값이 다른 행에 되풀이되어도 그 행의 검체가 바뀌면 확인 필요, 다른 행의 것은 자동', () => {
    const t = (a: string, b: string, v = '5.1'): string[][] => [['검사', '검체', '상한'], ['칼륨', a, v], ['나트륨', b, '145'], ['칼슘', '혈청', '10.2'], ['포도당', '혈장', '99']];
    for (const to of ['소변', '혈장']) expect(both(t('혈청', '혈청'), t(to, '혈청'), '5.1')).toEqual(ASK);
    expect(both(t('혈청', '혈청', S), t('소변', '혈청', S), S)).toEqual(ASK);
    expect(both(t('혈청', '혈청'), t('혈청', '전혈'), '5.1')).toEqual(AUTO);
    // 맨 앞 열을 고른 근거
    const r = (a: string): string[][] => [['결과', '검체'], ['적합', a], ['보류', '혈액'], ['제외', '뇌척수액']];
    expect(both(r('혈액'), r('소변'), '적합')).toEqual(ASK);
  });

  it('낱말이 셋 이상인 이름과 머리글 아랫단도 이름이다', () => {
    const dev = (d: string): string[][] => [['부서', '장비', '주기'], ['검사실', d, '7일'], ['채혈실', '저울', '30일']];
    expect(both(dev('혈액 전용 냉장고'), dev('시약 전용 냉장고'), '7일')).toEqual(ASK);
    const tier = (y: string[], v: string[]): string[][] => [['기간', ...y], ['판정', '최종 적합 건수', '최종 부적합 건수'], ['QC', ...v]];
    expect(both(tier(['2025', '2026'], ['123', '456']), tier(['2026', '2025'], ['789', '123']), '123')).toEqual(ASK);
    const doc = (h: string, day = '2026-01-02'): string[][] => [['문서번호', 'LAB-07', '시행일', day], ['장비', h, '주기', '담당'], ['냉장고', S, '날마다', '1조'], ['냉동고', '문이 닫혔는지 살펴본다', '주마다', '2조']];
    expect(both(doc('해야 할 일'), doc('하지 않을 일'), S)).toEqual(ASK);
    expect(both(doc('해야 할 일'), doc('해야 할 일', '2027-01-04'), S)).toEqual(AUTO);
  });

  it('인용 오른쪽의 단위, 검체, 장비가 바뀌면 확인 필요, 비고와 담당은 자동', () => {
    const t = (unit: string, who = '1조', note = '없음'): string[][] => [['검사', '상한', '단위', '담당', '비고'], ['포도당', '450', unit, who, note], ['칼륨', '6.2', 'mmol/L', '2조', '없음']];
    expect(both(t('mg/dL'), t('mmol/L'), '450')).toEqual(ASK);
    expect(both(t('mg/dL'), t('mg/dL', '3조', '바로 알림'), '450')).toEqual(AUTO);
    const dev = (d: string): string[][] => [['구역', '방법', '장비'], ['채혈실', S, d], ['접수대', '번호를 부른다', '프린터']];
    expect(both(dev('냉장고'), dev('항온수조'), S)).toEqual(ASK);
  });

  it('머리글 아랫단이 월 번호이거나, 셋째 단이거나, 아래가 글자여도 바뀌면 확인 필요', () => {
    const month = (a: string, b: string): string[][] => [['연도', '2025', '2025', '2026', '2026'], ['월', a, b, a, b], ['QC', '123', '456', '321', '654']];
    expect(both(month('1', '2'), month('3', '4'), '123')).toEqual(ASK);
    const third = (h: string): string[][] => [['기간', '2025', '2026'], ['근무', '낮', '밤'], ['판정', h, '부적합'], ['QC', '123', '456']];
    expect(both(third('적합'), third('보류'), '123')).toEqual(ASK);
    const word = (h: string): string[][] => [['기간', '상반기', '하반기'], ['구분', h, '재판정'], ['냉장고', '적합', '제외'], ['냉동고', '보류', '보류']];
    expect(both(word('1차 판정'), word('예비 판정'), '적합')).toEqual(ASK);
    // 첫 행이 내용인 표에서 그 행의 글자가 바뀐 것은 다른 행의 일이다
    const plain = (x: string): string[][] => [['장비', '주기', '방법'], ['저울', x, '영점을 맞춘다'], ['냉장고', '매주', S], ['배양기', '매달', '선반을 닦는다']];
    expect(both(plain('매일'), plain('매달'), '매주')).toEqual(AUTO);
  });

  it('한 시트에 빈 행 없이 이어 붙인 둘째 표의 머리글이 바뀌면 확인 필요', () => {
    const t = (h: string, first = '61', cap = '시약 현황'): VersionText => csv('t.csv', '재고', '품목,수량,담당', `장갑,${first},1조`, '가운,20,2조', ...(cap ? [cap] : []), `시약,${h},담당`, '완충액,37,1조', '세척액,12,2조');
    expect(move(t('사용 가능'), t('사용 금지'), '37')).toBe('not_same');
    expect(move(t('사용 가능', '61', ''), t('사용 금지', '61', ''), '37')).toBe('not_same');
    expect(move(t('사용 가능'), t('사용 가능', '58'), '37')).toBe('auto');
  });
});

describe('위의 제목', () => {
  const Q = '개봉한 시약을 다른 방으로 옮긴다';
  const forms = (o: string[], n: string[], quote: string): string[] => [move(txt(...o), txt(...n), quote), move(docx(...o.map((x) => pt(x))), docx(...n.map((x) => pt(x))), quote), move(pdf(o), pdf(n), quote)];
  const ASK = ['not_same', 'not_same', 'not_same'];
  const AUTO = ['auto', 'auto', 'auto'];

  it('번호나 글머리표가 붙은 문장 바로 위의 제목이 바뀌면 확인 필요', () => {
    for (const mark of ['1) ', '1. ', '가. ', '- ', '○ ', '① ']) {
      const v = (h: string, top = '시약 관리'): string[] => [top, h, mark + Q, '끝'];
      expect(forms(v('금지 사항'), v('허용 사항'), Q), mark).toEqual(ASK);
      expect(forms(v('2. 금지 사항'), v('2. 허용 사항'), Q), mark).toEqual(ASK);
      expect(forms(v('금지 사항'), v('금지 사항', '시약 관리 지침'), Q), mark).toEqual(AUTO);
    }
    expect(forms(['다음은 금지한다.', `1) ${Q}`], ['다음은 허용한다.', `1) ${Q}`], Q)).toEqual(ASK);
    expect(forms(['금지 사항', '1) 재검 실시'], ['허용 사항', '1) 재검 실시'], '재검 실시')).toEqual(ASK);
  });

  it('목록의 둘째 항목부터도 제목을 견주고, 새 제목이 끼면 확인 필요, 항목이 늘거나 빠진 것은 자동', () => {
    const v = (h: string, ...more: string[]): string[] => ['시약 관리', h, '1) 라벨이 떨어진 시약을 다시 쓴다', ...more, '끝'];
    expect(forms(v('금지 사항', `2) ${Q}`), v('허용 사항', `2) ${Q}`), Q)).toEqual(ASK);
    expect(forms(v('금지 사항', `2) ${Q}`), v('금지 사항', '허용 사항', `2) ${Q}`), Q)).toEqual(ASK);
    expect(forms(v('금지 사항', `2) ${Q}`), v('금지 사항', '2) 뚜껑 열어 두기', `3) ${Q}`), Q)).toEqual(AUTO);
    expect(forms(['채혈 전', '손 씻기', Q], ['채혈 전', '손 씻기', '채혈 후', Q], Q)).toEqual(ASK);
    const noun = '의뢰서와 채혈 대상자의 이름을 대조';
    expect(forms(['해야 할 일', '손 씻기', noun], ['하지 말아야 할 일', '손 씻기', noun], noun)).toEqual(ASK);
    const doc = (...x: string[]): string[] => ['1. 목적', '시약을 관리한다.', ...x, `${Q}.`];
    expect(forms(doc('2. 보관'), doc('2. 책임', '파트장이 맡는다.', '3. 보관'), Q)).toEqual(AUTO);
  });

  it('PDF 쪽마다 되풀이되는 머리글이 바뀌면 확인 필요, 숫자만 바뀌거나 쪽이 늘어난 것은 자동', () => {
    const v = (h: string): VersionText => pdf([h, '15분', '전화 보고'], [h, '전산 등록', '서명']);
    expect(move(v('응급 검체'), v('외래 검체'), '15분')).toBe('not_same');
    const s = (h: string): VersionText => pdf([h, `${Q}.`, '뚜껑을 확인한다.'], [h, '라벨을 붙인다.']);
    expect(move(s('해야 할 일'), s('하지 않을 일'), Q)).toBe('not_same');
    expect(move(s('시약 지침 2026년 3판'), s('시약 지침 2027년 4판'), Q)).toBe('auto');
    expect(move(pdf(['시약 지침', `${Q}.`]), pdf(['시약 지침', `${Q}.`], ['시약 지침', '버린다.']), Q)).toBe('auto');
  });
});
