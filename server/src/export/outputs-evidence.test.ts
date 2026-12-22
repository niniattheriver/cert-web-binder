// 엑셀 내보내기가 앱이 아는 근거를 그대로 말하는지(OB-1, PRE-15, OB-2, OB-8, UI-05)
//  ① 첨부만, 링크만 있는 문항도 상태가 '완료'이므로 근거요약에 그 첨부, 링크가 보여야 한다(지운 것은 빼고).
//  ② 새 버전에서 위치를 확정하지 못한 이전 버전 인용(needs_review)은 '확인 필요'로 표시하고, 현재 근거처럼 적지 않는다.
//  ③ 최종수정일시는 화면(fmtDate)과 같은 서버 현지 시각 'YYYY-MM-DD HH:mm' 으로 적는다(UTC ISO 문자열 아님).
//  ④ 답변 입력칸이 없어 늘 빈 '답변(평문)' 열은 답변이 하나도 없으면 숨긴다(열 위치는 그대로).
import Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAnchorMapping } from '../anchors/service.js';
import { runMigrations } from '../db/migrate.js';
import { uploadGuideline } from '../docs/service.js';
import { collectExportCategories, withParen } from './data.js';
import { buildExportWorkbook, statusText } from './workbook.js';

let db: Database.Database;
let filesDir: string;
// 한국 시각이면 2026-03-02 08:30 (UTC 로는 전날)
const EDITED_AT = '2026-03-01T23:30:00.000Z';

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(EDITED_AT);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'60','정보보안',1)`).run();
  const insQ = db.prepare(
    `INSERT INTO question (category_id, question_no, sort_key, body, max_score, answer_choice, score, updated_at)
     VALUES (1, ?, ?, '문항 본문', 3, 'yes', 3, ?)`,
  );
  insQ.run('60.010.010', 1, EDITED_AT); // id 1: 링크만(지운 링크 하나 더)
  insQ.run('60.010.020', 2, EDITED_AT); // id 2: 첨부만(지운 첨부 하나 더)
  insQ.run('60.010.030', 3, EDITED_AT); // id 3: 이전 버전 인용(needs_review)
  insQ.run('60.010.040', 4, EDITED_AT); // id 4: 확정된 인용 + 첨부 + 링크
  const insLink = db.prepare(
    `INSERT INTO question_link (question_id, url, label, sort, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insLink.run(1, 'https://intranet.example/qc', '정도관리 회의록', 0, EDITED_AT, null);
  insLink.run(1, 'https://intranet.example/old', '지운 링크', 1, EDITED_AT, EDITED_AT);
  insLink.run(4, 'https://intranet.example/plain', null, 2, EDITED_AT, null);
  const insAtt = db.prepare(
    `INSERT INTO question_attachment (question_id, sha256, orig_name, mime, size, sort, uploaded_at, deleted_at)
     VALUES (?, ?, ?, 'application/pdf', 10, ?, ?, ?)`,
  );
  insAtt.run(2, 'a'.repeat(64), '정도관리기록.pdf', 0, EDITED_AT, null);
  insAtt.run(2, 'b'.repeat(64), '지운 첨부.pdf', 1, EDITED_AT, EDITED_AT);
  insAtt.run(4, 'c'.repeat(64), '교육일지.pdf', 0, EDITED_AT, null);

  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-outputs-evidence-'));
  const v1 = await uploadGuideline(db, {
    buffer: Buffer.from('검토일,조치\n2026-01-15,퇴직자 계정 2건 잠금\n2026-04-15,권한 1건 변경\n', 'utf8'),
    fileName: '접근권한 검토 기록.csv',
    title: '접근권한 검토 기록',
    versionLabel: '2026-1',
    userId: 1,
    filesDir,
  });
  if (v1.duplicate) throw new Error('중복');
  const text = (db.prepare('SELECT text FROM page_text WHERE document_version_id = ?').get(v1.versionId) as { text: string }).text;
  const link = (questionId: number, quote: string) => {
    const start = text.indexOf(quote);
    const made = createAnchorMapping(
      db,
      { documentVersionId: v1.versionId, questionIds: [questionId], quoteExact: quote, startOffset: start, endOffset: start + quote.length, pageStart: 1, pageEnd: 1 },
      1,
    );
    expect(made.kind).toBe('created');
  };
  link(3, '퇴직자 계정 2건 잠금');
  link(4, '권한 1건 변경');
  // 새 버전: '2건' 이 '3건' 으로 바뀌어 id 3 의 인용은 확인 필요, id 4 의 인용은 그대로 찾아진다
  const v2 = await uploadGuideline(db, {
    buffer: Buffer.from('검토일,조치\n2026-01-15,퇴직자 계정 3건 잠금\n2026-04-15,권한 1건 변경\n', 'utf8'),
    fileName: '접근권한 검토 기록.csv',
    documentId: v1.documentId,
    versionLabel: '2026-2',
    userId: 1,
    filesDir,
  });
  if (v2.duplicate) throw new Error('중복');
  expect(v2.reanchor).toEqual({ auto: 1, needsReview: 1 });
});

afterAll(() => {
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

async function exportedSheet(): Promise<ExcelJS.Worksheet> {
  const wb = buildExportWorkbook(collectExportCategories(db, 1));
  const back = new ExcelJS.Workbook();
  await back.xlsx.load((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  return back.getWorksheet('문항')!;
}

function rowByNo(ws: ExcelJS.Worksheet, no: string): ExcelJS.Row {
  let found: ExcelJS.Row | null = null;
  ws.eachRow((row, n) => {
    if (n > 1 && String(row.getCell(2).value) === no) found = row;
  });
  if (!found) throw new Error(`행 없음: ${no}`);
  return found;
}

const evidenceOf = (ws: ExcelJS.Worksheet, no: string) => String(rowByNo(ws, no).getCell(11).value ?? '');

describe('엑셀 근거요약: 상태와 같은 근거를 적는다', () => {
  it('링크만, 첨부만 있는 문항: 근거요약에 그 링크, 첨부가 보이고 지운 것은 없다', async () => {
    const [cat] = collectExportCategories(db, 1);
    const byNo = new Map(cat!.questions.map((q) => [q.questionNo, q]));
    expect(statusText(byNo.get('60.010.010')!)).toBe('완료');
    expect(statusText(byNo.get('60.010.020')!)).toBe('완료');
    const ws = await exportedSheet();
    expect(evidenceOf(ws, '60.010.010')).toBe('[링크] 정도관리 회의록(https://intranet.example/qc)');
    expect(evidenceOf(ws, '60.010.020')).toBe('[첨부] 정도관리기록.pdf');
  });

  it('링크 표시이름 뒤 괄호: 한글 바로 뒤면 붙이고, 영문이나 기호 뒤면 한 칸 띄운다', () => {
    expect(withParen('정도관리 회의록', 'https://x.example')).toBe('정도관리 회의록(https://x.example)');
    expect(withParen('QC log', 'https://x.example')).toBe('QC log (https://x.example)');
    expect(withParen('회의록(전자결재)', 'https://x.example')).toBe('회의록(전자결재) (https://x.example)');
    expect(withParen('2026년 3월', 'https://x.example')).toBe('2026년 3월(https://x.example)');
  });

  it('본문 근거 뒤에 첨부, 링크를 화면 순서(첨부 다음 링크)로 붙인다', async () => {
    const ws = await exportedSheet();
    const lines = evidenceOf(ws, '60.010.040').split('\n');
    expect(lines).toHaveLength(3);
    // 새 버전에서 정확히 다시 찾은 인용(resolved_auto)은 확인 필요 표시 없이 위치와 함께 나온다
    expect(lines[0]).toMatch(/^접근권한 검토 기록 .+ "권한 1건 변경"$/);
    expect(lines[0]).not.toContain('확인 필요');
    expect(lines.slice(1)).toEqual(['[첨부] 교육일지.pdf', '[링크] https://intranet.example/plain']);
  });

  it('새 버전에서 위치를 확정하지 못한 이전 버전 인용은 확인 필요로 표시한다', async () => {
    const ws = await exportedSheet();
    const ev = evidenceOf(ws, '60.010.030');
    expect(ev).toBe('[확인 필요: 이전 버전 인용, 현재 버전 v2026-2에서 위치 확인 전] 접근권한 검토 기록 "퇴직자 계정 2건 잠금"');
  });

  it('현재 버전에 위치 정보가 아예 없는 근거도 확인 필요로 표시한다', async () => {
    db.prepare(`DELETE FROM passage_anchor WHERE status = 'needs_review'`).run();
    try {
      const ws = await exportedSheet();
      expect(evidenceOf(ws, '60.010.030')).toBe('[확인 필요: 현재 버전에 위치 정보 없음] 접근권한 검토 기록');
    } finally {
      // 다른 시험이 같은 DB 를 쓰므로 되돌린다
      const v2 = db.prepare(`SELECT id FROM document_version WHERE version_label = '2026-2'`).get() as { id: number };
      const passageId = (db.prepare('SELECT passage_id FROM question_passage WHERE question_id = 3').get() as { passage_id: number }).passage_id;
      db.prepare(
        `INSERT INTO passage_anchor (passage_id, document_version_id, quote_exact, status) VALUES (?, ?, '퇴직자 계정 2건 잠금', 'needs_review')`,
      ).run(passageId, v2.id);
    }
  });
});

describe('엑셀 최종수정일시와 답변 열', () => {
  it('최종수정일시는 서버 현지 시각 YYYY-MM-DD HH:mm 이다', async () => {
    const ws = await exportedSheet();
    const d = new Date(EDITED_AT);
    const p = (n: number) => String(n).padStart(2, '0');
    const expected = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    expect(rowByNo(ws, '60.010.010').getCell(13).value).toBe(expected);
  });

  it('답변이 하나도 없으면 답변(평문) 열을 숨기고, 답변이 있으면 보인다(열 위치는 그대로)', async () => {
    let ws = await exportedSheet();
    expect(String(ws.getRow(1).getCell(9).value)).toBe('답변(평문)');
    expect(ws.getColumn(9).hidden).toBe(true);
    db.prepare(`UPDATE question SET answer_plain = '이전 연도 답변' WHERE id = 4`).run();
    try {
      ws = await exportedSheet();
      expect(ws.getColumn(9).hidden).toBe(false);
      expect(rowByNo(ws, '60.010.040').getCell(9).value).toBe('이전 연도 답변');
      expect(String(ws.getRow(1).getCell(10).value)).toBe('상태');
    } finally {
      db.prepare(`UPDATE question SET answer_plain = NULL WHERE id = 4`).run();
    }
  });
});
