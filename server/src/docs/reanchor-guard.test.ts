// 재앵커링 가드레일 5 회귀 시험 (1.7.2): 글자가 같아도 같은 것이 아니면 resolved_auto 로 옮기지 않는다.
// 실제 업로드 파이프라인(uploadGuideline)과 화면이 만드는 것과 같은 앵커 생성(createAnchorMapping)을 쓴다.
// ANC-01: csv 행이 바뀐 값, 문장 끝 숫자가 길어진 txt. IMPDOC-01: 칸이 공백으로만 나뉜 PDF 표.
// ANC-13: 상한(2만 행)에 걸려 일부만 색인한 csv. 그 밖에 여러 시트, 같은 머리글의 Word 표 둘, 옛 판본의 같은 문장 둘.
// V5-REANCHOR-01, R2-06: 진짜 자리의 값이 바뀐 개정에서, 옛 글자와 우연히 같아진 다른 자리 하나를 골라 확정하지 않는다.
// V5-REANCHOR-02 ~ 04, R2-07: 하나뿐인 일치라도 행, 열, 표, 줄, 낱말이 다르면 확인 필요. 앞에 표가 끼기만 하면 자동.
// R2-10: 저장된 자리의 글자가 인용과 다르면 확인 필요. R2-11: 결과 없는 수식 칸의 표시 글자는 근거가 아니다.
import Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAnchorMapping, relocateAnchor } from '../anchors/service.js';
import { runMigrations } from '../db/migrate.js';
import { closeIdleWorkers } from '../jobs/isolated.js';
import { zipEntries } from '../jobs/zip.js';
import { makeDocx, pt as docxPara, sectPr, tbl, tc, tr } from '../office/docx/testkit.js';
import { buildPageOffsets, fullTextOf } from '../pdf/offsets.js';
import { uploadGuideline } from './service.js';
import { buildTestPdf } from './test-pdf-util.js';

let db: Database.Database;
let filesDir: string;
let questionId: number;

beforeAll(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','가상 분야',1)`).run();
  questionId = Number(
    db
      .prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (1,'50.010.010',1,'본문',?)`)
      .run(now).lastInsertRowid,
  );
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-guard-'));
});

afterAll(() => {
  closeIdleWorkers();
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

function fullOf(versionId: number): string {
  const rows = db
    .prepare('SELECT page_no AS pageNo, text FROM page_text WHERE document_version_id = ? ORDER BY page_no')
    .all(versionId) as { pageNo: number; text: string }[];
  return fullTextOf(buildPageOffsets(rows));
}

/** 판본 전문에서 nth 번째 quote 자리에 근거를 만든다(화면이 보내는 것과 같은 오프셋). passageId 를 돌려준다 */
function anchorOn(versionId: number, quote: string, nth = 0, pdf = false): number {
  const rows = db
    .prepare('SELECT page_no AS pageNo, start_offset AS s, text FROM page_text WHERE document_version_id = ? ORDER BY page_no')
    .all(versionId) as { pageNo: number; s: number; text: string }[];
  const full = fullOf(versionId);
  let at = -1;
  for (let i = 0; i <= nth; i += 1) at = full.indexOf(quote, at + 1);
  expect(at, `인용이 판본에 있어야 한다: ${quote}`).toBeGreaterThanOrEqual(0);
  const page = rows.filter((r) => r.s <= at).pop()!;
  const res = createAnchorMapping(
    db,
    {
      documentVersionId: versionId,
      questionIds: [questionId],
      quoteExact: quote,
      startOffset: at,
      endOffset: at + quote.length,
      pageStart: page.pageNo,
      pageEnd: page.pageNo,
      force: true,
      ...(pdf ? { rects: [{ page: page.pageNo, rects: [[0.1, 0.1, 0.5, 0.12] as [number, number, number, number]] }] } : {}),
    },
    1,
  );
  if (res.kind !== 'created') throw new Error(`근거를 만들지 못함: ${JSON.stringify(res)}`);
  return res.passageId;
}

function carried(versionId: number, passageId: number): { status: string; text: string | null } {
  const a = db
    .prepare('SELECT status, start_offset AS s, end_offset AS e FROM passage_anchor WHERE document_version_id = ? AND passage_id = ?')
    .get(versionId, passageId) as { status: string; s: number | null; e: number | null };
  return { status: a.status, text: a.s == null ? null : fullOf(versionId).slice(a.s, a.e!) };
}

async function upload(fileName: string, buffer: Uint8Array, documentId?: number, title?: string): Promise<{ documentId: number; versionId: number; reanchor: unknown }> {
  const label = `v${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const r = await uploadGuideline(db, {
    buffer,
    fileName,
    title: documentId == null ? (title ?? fileName) : null,
    versionLabel: label,
    documentId: documentId ?? null,
    userId: 1,
    filesDir,
  });
  if (r.duplicate) throw new Error('중복일 수 없음');
  return { documentId: r.documentId, versionId: r.versionId, reanchor: r.reanchor };
}

const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'));

/** 칸 글자만 있는 Word 표 */
const docxTable = (rows: string[][]): string => tbl(rows.map((r) => tr(r.map((c) => tc(docxPara(c))))), rows[0]!.map(() => 3000));
const docx = (...body: string[]): Uint8Array => new Uint8Array(makeDocx({ body: body.join('') + sectPr() }));

/** 슬라이드마다 글상자들(첫 것이 제목)과 표 하나씩 있는 최소 pptx */
function pptx(slides: Array<{ texts: string[]; rows: string[][] }>): Uint8Array {
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006';
  const NS =
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + REL + '" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const rels = (list: Array<[string, string, string]>): string =>
    `<Relationships xmlns="${PKG}/relationships">${list
      .map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`)
      .join('')}</Relationships>`;
  const body = (t: string): string => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`;
  const files: Array<[string, string]> = [
    ['[Content_Types].xml', `<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`],
    ['_rels/.rels', rels([['rId1', 'officeDocument', 'ppt/presentation.xml']])],
    ['ppt/presentation.xml', `<p:presentation ${NS}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`],
    ['ppt/_rels/presentation.xml.rels', rels(slides.map((_, i) => [`rId${i + 1}`, 'slide', `slides/slide${i + 1}.xml`]))],
  ];
  slides.forEach((sl, i) => {
    let id = 2;
    const boxes = sl.texts
      .map((t) => `<p:sp><p:nvSpPr><p:cNvPr id="${id++}" name="t"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9000" cy="9000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/>${body(t)}</p:txBody></p:sp>`)
      .join('');
    const grid = sl.rows[0]!.map(() => '<a:gridCol w="1000"/>').join('');
    const rows = sl.rows
      .map((r) => `<a:tr h="100">${r.map((c) => `<a:tc><a:txBody><a:bodyPr/>${body(c)}</a:txBody><a:tcPr/></a:tc>`).join('')}</a:tr>`)
      .join('');
    const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="g"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="9000"/><a:ext cx="9000" cy="9000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid>${grid}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    files.push([
      `ppt/slides/slide${i + 1}.xml`,
      `<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${boxes}${table}</p:spTree></p:cSld></p:sld>`,
    ]);
  });
  const date = new Date(1980, 0, 1);
  return new Uint8Array(zipEntries(files.map(([name, xml]) => ({ name, data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${xml}`, 'utf8'), date }))));
}

/** v1 의 nth 번째 quote 에 근거를 달고 v2 로 개정한 결과: 상태, 글자, 기록된 사유, 새 자리 바로 앞 글자 */
async function revise(
  name: string,
  v1: Uint8Array,
  quote: string,
  v2: Uint8Array,
  opts: { nth?: number; pdf?: boolean } = {},
): Promise<{ status: string; reason: string; before: string }> {
  const a = await upload(name, v1);
  const pid = anchorOn(a.versionId, quote, opts.nth ?? 0, opts.pdf ?? false);
  const b = await upload(name, v2, a.documentId);
  const row = db
    .prepare('SELECT id, status, start_offset AS s FROM passage_anchor WHERE document_version_id = ? AND passage_id = ?')
    .get(b.versionId, pid) as { id: number; status: string; s: number | null };
  const log = db
    .prepare("SELECT after_json AS j FROM change_log WHERE entity = 'passage_anchor' AND entity_id = ? AND action = 'reanchor'")
    .get(row.id) as { j: string };
  return {
    status: row.status,
    reason: (JSON.parse(log.j) as { reason: string }).reason,
    before: row.s == null ? '' : fullOf(b.versionId).slice(0, row.s),
  };
}

describe('ANC-01: 행이나 숫자가 바뀐 근거를 다른 행, 더 긴 숫자에 자동 확정하지 않는다', () => {
  it('csv: A 행의 값이 바뀌고 B 행에 같은 값이 있으면 B 행으로 옮기지 않는다', async () => {
    const v1 = await upload('QC.csv', utf8('A,128450\nB,128450'));
    const pid = anchorOn(v1.versionId, '128450');
    const v2 = await upload('QC.csv', utf8('A,1284500\nB,128450'), v1.documentId);
    expect(v2.reanchor).toEqual({ auto: 0, needsReview: 1 });
    expect(carried(v2.versionId, pid)).toEqual({ status: 'needs_review', text: null });
  }, 30_000);

  it('csv: 옛 판본에 하나뿐이던 값이 다른 행으로 옮겨 가도 따라가지 않는다, 행이 끼기만 하면 그 행에 자동', async () => {
    const v1 = await upload('건수.csv', utf8('장비,건수\nA,128450\nB,999'));
    const pid = anchorOn(v1.versionId, '128450');
    const v2 = await upload('건수.csv', utf8('장비,건수\nA,1284500\nB,128450'), v1.documentId);
    expect(carried(v2.versionId, pid)).toEqual({ status: 'needs_review', text: null });
    const w1 = await upload('건수2.csv', utf8('장비,건수\nA,128450\nB,999'));
    const pid2 = anchorOn(w1.versionId, '128450');
    const w2 = await upload('건수2.csv', utf8('장비,건수\nC,5\nA,128450\nB,999'), w1.documentId);
    const got = carried(w2.versionId, pid2);
    expect(got).toEqual({ status: 'resolved_auto', text: '128450' });
    const a = db.prepare('SELECT start_offset AS s FROM passage_anchor WHERE document_version_id = ? AND passage_id = ?').get(w2.versionId, pid2) as { s: number };
    expect(fullOf(w2.versionId).slice(a.s - 2, a.s)).toBe('A\t');
  }, 30_000);

  it('txt: 문장 끝 숫자가 길어진 개정(일일 점검 횟수 1 → 10)은 확인 필요', async () => {
    const v1 = await upload('daily.txt', utf8('일일 점검 횟수 1'));
    const pid = anchorOn(v1.versionId, '일일 점검 횟수 1');
    const v2 = await upload('daily.txt', utf8('일일 점검 횟수 10'), v1.documentId);
    expect(v2.reanchor).toEqual({ auto: 0, needsReview: 1 });
    expect(carried(v2.versionId, pid).status).toBe('needs_review');
  }, 30_000);

  it('txt: 옛 판본에 같은 문장이 둘이었으면 새 판본에 하나만 남아도 확인 필요', async () => {
    const v1 = await upload('보관.txt', utf8('제1조 기록은 3년간 보관한다.\n제2조 위탁\n제3조 기록은 3년간 보관한다.'));
    const pid = anchorOn(v1.versionId, '기록은 3년간 보관한다.', 0);
    const v2 = await upload('보관.txt', utf8('제1조 기록은 5년간 보관한다.\n제2조 위탁\n제3조 기록은 3년간 보관한다.'), v1.documentId);
    expect(carried(v2.versionId, pid).status).toBe('needs_review');
  }, 30_000);
});

describe('IMPDOC-01: 칸이 공백으로만 나뉜 PDF 표', () => {
  it('숫자 칸 경계가 바뀐 줄(2026 1 15 → 2026 11 5)에 붙지 않는다, 표가 그대로면 자동', async () => {
    const quote = 'Regular check 2026 1 15';
    const v1 = await upload('schedule.pdf', buildTestPdf([['Schedule year month day', quote, 'Special check 2026 7 20']]));
    const pid = anchorOn(v1.versionId, quote, 0, true);
    const v2 = await upload(
      'schedule.pdf',
      buildTestPdf([['Schedule year month day', 'Regular check 2026 11 5', 'Special check 2026 7 20']]),
      v1.documentId,
    );
    expect(v2.reanchor).toEqual({ auto: 0, needsReview: 1 });
    expect(carried(v2.versionId, pid)).toEqual({ status: 'needs_review', text: null });

    const w1 = await upload('schedule2.pdf', buildTestPdf([['Schedule year month day', quote, 'Special check 2026 7 20']]));
    const pid2 = anchorOn(w1.versionId, quote, 0, true);
    const w2 = await upload(
      'schedule2.pdf',
      buildTestPdf([['A new header line', 'Schedule year month day', quote, 'Special check 2026 7 20']]),
      w1.documentId,
    );
    expect(carried(w2.versionId, pid2)).toEqual({ status: 'resolved_auto', text: quote });
  }, 60_000);

  it('PDF 표의 숫자만 고른 인용: 줄의 행 이름이 다른 줄로 옮기지 않는다', async () => {
    const v1 = await upload('counts.pdf', buildTestPdf([['Device count', 'A 128450', 'B 999']]));
    const pid = anchorOn(v1.versionId, '128450', 0, true);
    const v2 = await upload('counts.pdf', buildTestPdf([['Device count', 'A 1284500', 'B 128450']]), v1.documentId);
    expect(carried(v2.versionId, pid).status).toBe('needs_review');
  }, 60_000);
});

describe('V5-REANCHOR-01, R2-06: 맞는 자리가 여럿이면 특징으로 하나를 고르지 않는다', () => {
  const REVIEW = { status: 'needs_review', reason: 'ambiguous', before: '' };

  it('csv: 첫 열이 되풀이되는 표에서 값이 바뀌고 같은 값이 두 행에 생기면 확인 필요, 표가 그대로면 자동', async () => {
    const v1 = utf8('X,Y,Z\nA,mon,123\nA,tue,678\nB,mon,550');
    expect(await revise('요일.csv', v1, '123', utf8('X,Y,Z\nA,mon,456\nA,tue,123\nB,mon,123'))).toEqual(REVIEW);
    const same = await revise('요일 2.csv', v1, '123', utf8('X,Y,Z\nA,mon,123\nA,tue,678\nB,mon,551'));
    expect(same.status).toBe('resolved_auto');
    expect(same.before.endsWith('A\tmon\t')).toBe(true);
  }, 30_000);

  it('txt, PDF: 진짜 줄의 숫자가 바뀌고 다른 줄이 옛 글자와 같아진 개정', async () => {
    expect(
      await revise('횟수.txt', utf8('일일 점검 횟수 1\n주간 점검 횟수 2'), '점검 횟수 1', utf8('일일 점검 횟수 10\n주간 점검 횟수 1')),
    ).toEqual(REVIEW);
    expect(
      await revise(
        'plan.pdf',
        buildTestPdf([['Schedule year month day', 'Regular check 2026 1 15', 'Special check 2026 7 20']]),
        'check 2026 1 15',
        buildTestPdf([['Schedule year month day', 'Regular check 2026 11 5', 'Special check 2026 1 15']]),
        { pdf: true },
      ),
    ).toEqual(REVIEW);
  }, 60_000);

  const verdict = [['항목', '판정'], ['내부정도관리', '적합'], ['외부정도관리', '적합']];

  it('docx: 월마다 같은 꼴의 표에서 앞 달 표가 빠지거나 끼어도 다른 달의 표로 옮기지 않는다', async () => {
    const months = (...m: string[]): Uint8Array => docx(...m.flatMap((x) => [docxPara(x), docxTable(verdict)]));
    expect(await revise('월별 판정.docx', months('1월', '2월', '3월'), '적합', months('2월', '3월', '4월'), { nth: 2 })).toEqual(REVIEW);
    expect(await revise('월별 판정 2.docx', months('2월', '3월'), '적합', months('1월', '2월', '3월'))).toEqual(REVIEW);
  }, 60_000);

  it('pptx: 앞 슬라이드가 빠지면 같은 꼴의 다른 슬라이드 표로 옮기지 않는다', async () => {
    const months = (...m: string[]): Uint8Array => pptx(m.map((x) => ({ texts: [x], rows: verdict })));
    expect(await revise('월별 판정.pptx', months('1월', '2월', '3월'), '적합', months('2월', '3월', '4월'), { nth: 2 })).toEqual(REVIEW);
  }, 60_000);
});

describe('하나뿐인 일치도 같은 것일 때만 자동(V5-REANCHOR-02, 03, 04, R2-07)', () => {
  const REVIEW = { status: 'needs_review', reason: 'not_same', before: '' };

  it('V5-REANCHOR-03: 첫 열이 되풀이되는 표에서 값이 옆 행으로 옮겨 간 개정(csv, docx, pptx)', async () => {
    const rows = (a: string, b: string): string[][] => [['장비', '수준', 'SD'], ['화학분석기', 'L1', a], ['화학분석기', 'L2', b]];
    const csv = (a: string, b: string): Uint8Array => utf8(rows(a, b).map((r) => r.join(',')).join('\n'));
    const word = (a: string, b: string): Uint8Array => docx(docxPara('정도관리'), docxTable(rows(a, b)));
    const slides = (a: string, b: string): Uint8Array => pptx([{ texts: ['정도관리'], rows: rows(a, b) }]);
    for (const [name, make] of [['sd.csv', csv], ['sd.docx', word], ['sd.pptx', slides]] as const) {
      expect(await revise(name, make('2.4', '3.1'), '2.4', make('2.6', '2.4')), name).toEqual(REVIEW);
      const same = await revise(`같음 ${name}`, make('2.4', '3.1'), '2.4', make('2.4', '3.3'));
      expect(same.status, name).toBe('resolved_auto');
      expect(same.before.endsWith('화학분석기\tL1\t'), name).toBe(true);
    }
  }, 60_000);

  it('V5-REANCHOR-02: 앞에 다른 표, 다른 슬라이드가 끼어도 그 표의 근거는 자동', async () => {
    const evidence = [['점검 항목', '결과'], ['온도', '적합']];
    const history = [['개정', '일자'], ['2', '2026-05-01']];
    const word = await revise(
      '점검표.docx',
      docx(docxPara('목적'), docxTable(evidence)),
      '적합',
      docx(docxPara('개정 이력'), docxTable(history), docxPara('목적'), docxTable(evidence)),
    );
    expect([word.status, word.reason]).toEqual(['resolved_auto', 'exact_unique']);
    const slide = await revise(
      '점검표.pptx',
      pptx([{ texts: ['점검'], rows: evidence }]),
      '적합',
      pptx([{ texts: ['개정 이력'], rows: history }, { texts: ['점검'], rows: evidence }]),
    );
    expect([slide.status, slide.reason]).toEqual(['resolved_auto', 'exact_unique']);
    // 같은 꼴의 표가 다른 슬라이드에도 있으면 슬라이드 제목으로 가린다
    const months = (jan: string, feb: string): Uint8Array =>
      pptx([{ texts: ['1월', '담당: 검사실'], rows: [['항목', '건수'], ['QC', jan]] }, { texts: ['2월', '담당: 검사실'], rows: [['항목', '건수'], ['QC', feb]] }]);
    expect(await revise('건수.pptx', months('12', '11'), '12', months('13', '12'))).toEqual(REVIEW);
    expect((await revise('건수 2.pptx', months('12', '11'), '12', months('12', '10'))).status).toBe('resolved_auto');
  }, 60_000);

  it('V5-REANCHOR-04: 부정 접두어가 붙어 뜻이 뒤집힌 개정(txt, docx, PDF)', async () => {
    const ko = (w: string): Uint8Array => utf8(`허용범위 안이면 ${w}으로 판정하고 보고한다.`);
    expect(await revise('판정.txt', ko('적합'), '적합으로 판정하고 보고한다.', ko('부적합'))).toEqual(REVIEW);
    const en = (w: string): string => `Results are ${w} when within 2 SD.`;
    expect(
      await revise('판정.docx', docx(docxPara(en('acceptable'))), 'acceptable when within 2 SD.', docx(docxPara(en('unacceptable')))),
    ).toEqual(REVIEW);
    expect(
      await revise('accept.pdf', buildTestPdf([[en('acceptable')]]), 'acceptable when within 2 SD.', buildTestPdf([[en('unacceptable')]]), { pdf: true }),
    ).toEqual(REVIEW);
  }, 60_000);

  it('R2-07: PDF 에서 단위까지 고른 값이 다른 항목의 줄로 옮겨 간 개정', async () => {
    const doses = (a: string, b: string, ...head: string[]): Uint8Array => buildTestPdf([[...head, `Drug A ${a} mg`, `Drug B ${b} mg`]]);
    expect(await revise('dose.pdf', doses('123', '456'), '123 mg', doses('456', '123'), { pdf: true })).toEqual(REVIEW);
    const same = await revise('dose2.pdf', doses('123', '456'), '123 mg', doses('123', '456', 'Revised table'), { pdf: true });
    expect(same.status).toBe('resolved_auto');
    expect(same.before.endsWith('Drug A ')).toBe(true);
  }, 60_000);
});

describe('R2-10: 저장된 자리의 글자가 인용과 다른 옛 근거', () => {
  it('인용이 새 판본에 하나 있어도 자동으로 정하지 않는다, 자리가 맞는 근거는 자동', async () => {
    const quote = 'QC is run on every working day';
    const v1 = await upload('stale.pdf', buildTestPdf([['Intro', quote, 'End of the page']]));
    const good = anchorOn(v1.versionId, quote, 0, true);
    const stale = anchorOn(v1.versionId, quote, 0, true);
    // 지금은 등록할 때 막는다(ANC-06). 그 전에 저장된 어긋난 자리를 흉내 낸다
    const at = fullOf(v1.versionId).indexOf('End of the page');
    db.prepare('UPDATE passage_anchor SET start_offset = ?, end_offset = ? WHERE document_version_id = ? AND passage_id = ?').run(at, at + 15, v1.versionId, stale);
    const v2 = await upload('stale.pdf', buildTestPdf([['Intro', quote, 'End of the page', 'Revised']]), v1.documentId);
    expect(v2.reanchor).toEqual({ auto: 1, needsReview: 1 });
    expect(carried(v2.versionId, good)).toEqual({ status: 'resolved_auto', text: quote });
    expect(carried(v2.versionId, stale)).toEqual({ status: 'needs_review', text: null });
    const log = db
      .prepare(
        `SELECT cl.after_json AS j FROM change_log cl JOIN passage_anchor pa ON pa.id = cl.entity_id
          WHERE cl.entity = 'passage_anchor' AND cl.action = 'reanchor' AND pa.document_version_id = ? AND pa.passage_id = ?`,
      )
      .get(v2.versionId, stale) as { j: string };
    expect((JSON.parse(log.j) as { reason: string }).reason).toBe('old_unverified');
  }, 60_000);
});

describe('ANC-13: 상한에 걸려 일부만 색인한 판본', () => {
  it('2만 행을 넘는 csv 개정: 잘린 뒤쪽을 알 수 없어 자동으로 정하지 않는다', async () => {
    const v1 = await upload('long.csv', utf8('장비A,검증완료'));
    const pid = anchorOn(v1.versionId, '검증완료');
    // 리뷰 재현: 첫 행에 다른 장비, 원래 행은 2만 행 뒤
    const v2 = await upload('long.csv', utf8(`장비B,검증완료${'\n'.repeat(20_000)}장비A,검증완료`), v1.documentId);
    expect(v2.reanchor).toEqual({ auto: 0, needsReview: 1 });
    expect(carried(v2.versionId, pid).status).toBe('needs_review');

    // 행, 열 머리가 같은 행이 앞쪽에 있어도 잘린 뒤쪽에 같은 행이 또 있을 수 있다
    const w1 = await upload('long2.csv', utf8('장비,결과\n장비A,검증완료'));
    const pid2 = anchorOn(w1.versionId, '검증완료');
    const w2 = await upload('long2.csv', utf8(`장비,결과\n장비A,검증완료${'\n기타,-'.repeat(20_000)}\n장비A,검증완료`), w1.documentId);
    expect(carried(w2.versionId, pid2).status).toBe('needs_review');
    const warn = db.prepare('SELECT text_warning FROM document_version WHERE id = ?').get(w2.versionId) as { text_warning: string };
    expect(warn.text_warning).toContain('행만 색인');
  }, 60_000);
});

describe('표 칸 머리글: 시트, 표가 여럿일 때', () => {
  async function monthlyXlsx(jan: string, feb: string): Promise<Uint8Array> {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('1월').addRows([['항목', '결과'], ['QC', jan]]);
    wb.addWorksheet('2월').addRows([['항목', '결과'], ['QC', feb]]);
    return new Uint8Array(await wb.xlsx.writeBuffer());
  }

  it('xlsx: 같은 머리글의 다른 시트로 옮기지 않는다', async () => {
    const v1 = await upload('월별 정도관리.xlsx', await monthlyXlsx('12', '11'));
    const pid = anchorOn(v1.versionId, '12');
    const v2 = await upload('월별 정도관리.xlsx', await monthlyXlsx('13', '12'), v1.documentId);
    expect(carried(v2.versionId, pid).status).toBe('needs_review');
    const v3 = await upload('월별 정도관리.xlsx', await monthlyXlsx('12', '14'), v1.documentId);
    // v2 에서 확인 필요였던 근거도 마지막 위치(v1)의 시트, 행, 열로 다시 찾는다: 1월 시트의 같은 칸에 자동
    expect(carried(v3.versionId, pid)).toEqual({ status: 'resolved_auto', text: '12' });
  }, 60_000);

  it('docx: 머리글이 같은 다른 표의 같은 칸으로 옮기지 않는다', async () => {
    const table = (v: string): string =>
      tbl([tr([tc(docxPara('항목')), tc(docxPara('결과'))]), tr([tc(docxPara('QC')), tc(docxPara(v))])], [3000, 3000]);
    const doc = (a: string, b: string): Uint8Array =>
      new Uint8Array(makeDocx({ body: docxPara('1월 결과') + table(a) + docxPara('2월 결과') + table(b) + sectPr() }));
    const v1 = await upload('월별 결과.docx', doc('12', '11'));
    const pid = anchorOn(v1.versionId, '12');
    const v2 = await upload('월별 결과.docx', doc('13', '12'), v1.documentId);
    expect(carried(v2.versionId, pid).status).toBe('needs_review');
    // 대조군: 표 앞 문단만 바뀐 개정은 자동
    const w1 = await upload('월별 결과 2.docx', doc('12', '11'));
    const pid2 = anchorOn(w1.versionId, '12');
    const w2 = await upload(
      '월별 결과 2.docx',
      new Uint8Array(makeDocx({ body: docxPara('1월 결과(수정)') + table('12') + docxPara('2월 결과') + table('11') + sectPr() })),
      w1.documentId,
    );
    expect(carried(w2.versionId, pid2)).toEqual({ status: 'resolved_auto', text: '12' });
  }, 60_000);
});

describe('ANC-15: 계산 결과가 저장되지 않은 수식이 있는 xlsx 판본', () => {
  it('칸에 표시 글자가 남고 판본 안내(text_warning)에 위치와 함께 알린다, 잘림이 아니라 근거 이관은 그대로', async () => {
    async function sheet(withResult: boolean, extra: string): Promise<Uint8Array> {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('계산');
      ws.addRows([['항목', '값'], ['산출값', null], ['비고', extra]]);
      ws.getCell('B2').value = (withResult ? { formula: '1+2', result: 3 } : { formula: '1+2' }) as ExcelJS.CellFormulaValue;
      return new Uint8Array(await wb.xlsx.writeBuffer());
    }
    const v1 = await upload('산출.xlsx', await sheet(true, '없음'));
    const pid = anchorOn(v1.versionId, '없음');
    const v2 = await upload('산출.xlsx', await sheet(false, '없음'), v1.documentId);
    const row = db.prepare('SELECT text_warning FROM document_version WHERE id = ?').get(v2.versionId) as { text_warning: string | null };
    expect(row.text_warning).toContain('수식 1개에 저장된 계산 결과가 없어');
    expect(row.text_warning).toContain('계산 B2');
    expect(fullOf(v2.versionId)).toContain('산출값\t[계산 결과 없음]');
    expect(carried(v2.versionId, pid)).toEqual({ status: 'resolved_auto', text: '없음' });
  }, 30_000);
});

describe("R2-11: 계산 결과가 없는 수식 칸의 표시 글자 '[계산 결과 없음]'은 근거가 아니다", () => {
  const MARK = '[계산 결과 없음]';
  /** 항목, 값 두 열. 값이 '=' 로 시작하면 결과를 저장하지 않은 수식 */
  async function sheet(...rows: [string, string][]): Promise<Uint8Array> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('계산');
    ws.addRow(['항목', '값']);
    for (const [name, v] of rows) {
      const row = ws.addRow([name, v]);
      if (v.startsWith('=')) row.getCell(2).value = { formula: v.slice(1) } as ExcelJS.CellFormulaValue;
    }
    return new Uint8Array(await wb.xlsx.writeBuffer());
  }
  const place = (versionId: number, quote: string): { quoteExact: string; startOffset: number; endOffset: number; pageStart: number; pageEnd: number } => {
    const at = fullOf(versionId).indexOf(quote);
    expect(at, quote).toBeGreaterThanOrEqual(0);
    return { quoteExact: quote, startOffset: at, endOffset: at + quote.length, pageStart: 1, pageEnd: 1 };
  };

  it('그 칸이나 그 칸이 든 줄은 새 근거로도, 새 위치로도 고를 수 없다, 옆 칸은 고를 수 있다', async () => {
    const v1 = await upload('표시.xlsx', await sheet(['산출값', '=1+2'], ['비고', '검사 결과 없음'], ['기준', '3']));
    const n = (): number => (db.prepare('SELECT COUNT(*) AS n FROM passage').get() as { n: number }).n;
    const before = n();
    for (const quote of [MARK, `산출값\t${MARK}`, '결과 없음]', `${MARK}\n비고`]) {
      const r = createAnchorMapping(db, { documentVersionId: v1.versionId, questionIds: [questionId], ...place(v1.versionId, quote), force: true }, 1);
      expect(r, quote).toEqual({ kind: 'invalid', message: expect.stringContaining('계산 결과') });
    }
    expect(n()).toBe(before);
    for (const quote of ['산출값', '검사 결과 없음', '비고\t검사 결과 없음']) anchorOn(v1.versionId, quote);

    const pid = anchorOn(v1.versionId, '3');
    const v2 = await upload('표시.xlsx', await sheet(['산출값', '=1+2'], ['비고', '검사 결과 없음'], ['기준', '=3']), v1.documentId);
    const pa = db.prepare('SELECT id, status FROM passage_anchor WHERE document_version_id = ? AND passage_id = ?').get(v2.versionId, pid) as {
      id: number;
      status: string;
    };
    expect(pa.status).toBe('needs_review');
    expect(relocateAnchor(db, pa.id, { documentVersionId: v2.versionId, ...place(v2.versionId, `기준\t${MARK}`) }, 1)).toEqual({ kind: 'invalid', message: expect.stringContaining('계산 결과') });
    expect(relocateAnchor(db, pa.id, { documentVersionId: v2.versionId, ...place(v2.versionId, '기준') }, 1).kind).toBe('relocated');
  }, 30_000);

  it('이미 그 글자에 이어진 근거는 표시가 그대로여도 자동으로 옮기지 않는다', async () => {
    const v1 = await upload('표시 2.xlsx', await sheet(['산출값', '=1+1'], ['비고', '확인']));
    const pid = anchorOn(v1.versionId, '확인');
    const at = place(v1.versionId, MARK);
    db.prepare('UPDATE passage_anchor SET quote_exact = ?, start_offset = ?, end_offset = ? WHERE document_version_id = ? AND passage_id = ?').run(
      MARK, at.startOffset, at.endOffset, v1.versionId, pid,
    );
    const v2 = await upload('표시 2.xlsx', await sheet(['산출값', '=10+10'], ['비고', '확인']), v1.documentId);
    expect(v2.reanchor).toEqual({ auto: 0, needsReview: 1 });
    expect(carried(v2.versionId, pid)).toEqual({ status: 'needs_review', text: null });
  }, 30_000);

  it('칸 글자의 일부를 고른 근거가 그 칸의 표시 글자에 걸리지 않는다', async () => {
    const v1 = await sheet(['산출값', '이번 달 계산 결과 없음(보류)'], ['비고', '확인']);
    expect(await revise('표시 3.xlsx', v1, '계산 결과 없음', await sheet(['산출값', '=1+1'], ['비고', '확인']))).toEqual({
      status: 'needs_review',
      reason: 'no_result',
      before: '',
    });
    expect((await revise('표시 4.xlsx', v1, '계산 결과 없음', await sheet(['산출값', '이번 달 계산 결과 없음(보류)'], ['비고', '재확인']))).status).toBe('resolved_auto');
  }, 30_000);
});
