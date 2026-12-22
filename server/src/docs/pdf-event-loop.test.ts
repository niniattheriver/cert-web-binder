// PDF 업로드 중 서버의 다른 요청 (SR-01, IMPDOC-04 회귀 시험).
// pdf.js(legacy 빌드)는 Node 에서 부른 스레드에서 해석한다. 업로드의 글자 추출과 재연결 좌표 계산을 주 스레드에서
// 하면 쪽이 많거나 꾸민 PDF 하나가 그동안 모든 요청을 멈춘다. 작업 스레드에서 하면 주 스레드는 1초 넘게 멈추지 않는다.
// 리뷰 재현 시험(findings/server-robustness/tests/pdf-event-loop.test.ts)의 PDF 와 기준을 그대로 쓴다.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAnchorMapping } from '../anchors/service.js';
import { runMigrations } from '../db/migrate.js';
import { closeIdleWorkers, LIMITS } from '../jobs/isolated.js';
import { OfficeLimitError } from '../office/errors.js';
import { buildPageOffsets, fullTextOf } from '../pdf/offsets.js';
import { uploadGuideline } from './service.js';
import { buildTestPdf } from './test-pdf-util.js';

/** 모든 쪽이 같은 내용 스트림 하나(선 그리기 연산 ops 개)를 가리키는 PDF. 파일은 작아도 해석할 연산은 쪽수 x ops */
function buildSharedContentPdf(pages: number, ops: number): Uint8Array {
  const chunks: Buffer[] = [];
  let len = 0;
  const offsets: number[] = [];
  const push = (b: Buffer | string): void => {
    const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : b;
    chunks.push(buf);
    len += buf.length;
  };
  const obj = (num: number, body: string): void => {
    offsets[num] = len;
    push(`${num} 0 obj\n${body}\nendobj\n`);
  };
  push('%PDF-1.4\n');
  const objCount = 5 + pages;
  const kids = Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(' ');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const content = zlib.deflateSync(
    Buffer.from('BT /F1 12 Tf 72 720 Td (shared drawing) Tj ET\n' + '1 1 m 2 2 l S\n'.repeat(ops), 'latin1'),
    { level: 9 },
  );
  offsets[4] = len;
  push(`4 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`);
  push(content);
  push('\nendstream\nendobj\n');
  for (let i = 0; i < pages; i++) {
    obj(5 + i, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>');
  }
  const xref = len;
  let x = `xref\n0 ${objCount}\n0000000000 65535 f \n`;
  for (let n = 1; n < objCount; n++) x += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
  push(x + `trailer\n<< /Size ${objCount} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(chunks));
}

/** 쪽마다 글자 줄(lines[i])과, 모든 쪽이 함께 가리키는 그림 연산 ops 개짜리 내용 스트림을 둔 PDF */
function buildHeavyTextPdf(lines: string[][], ops: number): Uint8Array {
  const chunks: Buffer[] = [];
  let len = 0;
  const offsets: number[] = [];
  const push = (b: Buffer | string): void => {
    const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : b;
    chunks.push(buf);
    len += buf.length;
  };
  const stream = (num: number, data: Buffer, filter: boolean): void => {
    offsets[num] = len;
    push(`${num} 0 obj\n<< /Length ${data.length}${filter ? ' /Filter /FlateDecode' : ''} >>\nstream\n`);
    push(data);
    push('\nendstream\nendobj\n');
  };
  const obj = (num: number, body: string): void => {
    offsets[num] = len;
    push(`${num} 0 obj\n${body}\nendobj\n`);
  };
  const pages = lines.length;
  // 1 카탈로그, 2 쪽 목록, 3 글꼴, 4 그림 연산, 5.. 쪽마다 [쪽, 글자 스트림]
  const objCount = 5 + pages * 2;
  push('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${5 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`);
  obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  stream(4, zlib.deflateSync(Buffer.from('1 1 m 2 2 l S\n'.repeat(ops), 'latin1'), { level: 9 }), true);
  lines.forEach((ls, i) => {
    obj(5 + i * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents [${6 + i * 2} 0 R 4 0 R] >>`);
    let t = 'BT /F1 12 Tf 72 720 Td';
    ls.forEach((l, li) => {
      if (li > 0) t += ' 0 -20 Td';
      t += ` (${l}) Tj`;
    });
    stream(6 + i * 2, Buffer.from(`${t} ET`, 'latin1'), false);
  });
  const xref = len;
  let x = `xref\n0 ${objCount}\n0000000000 65535 f \n`;
  for (let n = 1; n < objCount; n++) x += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
  push(x + `trailer\n<< /Size ${objCount} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(chunks));
}

let db: Database.Database;
let filesDir: string;

beforeAll(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('e','x','편집자','editor',1)`).run();
  db.prepare(`INSERT INTO cycle (name, status, created_at) VALUES ('2026년 심사','active',?)`).run(now);
  db.prepare(`INSERT INTO category (cycle_id, code, name, sort) VALUES (1,'50','가상 분야',1)`).run();
  db.prepare(`INSERT INTO question (category_id, question_no, sort_key, body, updated_at) VALUES (1,'50.010.010',1,'본문',?)`).run(now);
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-evloop-'));
});

afterAll(() => {
  closeIdleWorkers();
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

/** fn 을 하는 동안 10ms 타이머의 가장 긴 간격(ms) */
async function maxStall(fn: () => Promise<void>): Promise<number> {
  let maxGap = 0;
  let last = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 10);
  try {
    await fn();
  } finally {
    clearInterval(ticker);
    maxGap = Math.max(maxGap, performance.now() - last);
  }
  return maxGap;
}

describe('PDF 업로드 중 서버의 다른 요청', () => {
  it('글자 추출이 이벤트 루프를 1초 넘게 막지 않는다', async () => {
    const pdf = buildSharedContentPdf(80, 100_000); // 약 15KB
    let docId = 0;
    const gap = await maxStall(async () => {
      const res = await uploadGuideline(db, { buffer: pdf, fileName: 'drawing.pdf', title: '도면이 많은 PDF', versionLabel: 'v1', userId: 1, filesDir });
      expect(res.duplicate).toBe(false);
      docId = res.documentId;
    });
    expect(gap).toBeLessThan(1000);
    expect(docId).toBeGreaterThan(0);
  }, 120_000);

  it('재연결 좌표 계산도 막지 않는다(새 버전에 자동으로 옮긴 근거들의 쪽 좌표)', async () => {
    // 쪽마다 근거 문장 하나와 같은 그림 연산 많이: 좌표 계산은 근거가 옮겨 간 쪽마다 내용 전체를 다시 읽는다
    const PAGES = 40;
    const sentence = (i: number): string => `Evidence sentence number ${i} for the check.`;
    const v1 = await uploadGuideline(db, {
      buffer: buildHeavyTextPdf(Array.from({ length: PAGES }, (_, i) => [sentence(i + 1)]), 100_000),
      fileName: 'geo.pdf',
      title: '좌표 시험',
      versionLabel: 'v1',
      userId: 1,
      filesDir,
    });
    if (v1.duplicate) throw new Error('중복일 수 없음');
    const rows = db
      .prepare('SELECT page_no AS pageNo, text FROM page_text WHERE document_version_id = ? ORDER BY page_no')
      .all(v1.versionId) as { pageNo: number; text: string }[];
    const full = fullTextOf(buildPageOffsets(rows));
    for (let i = 1; i <= PAGES; i += 1) {
      const at = full.indexOf(sentence(i));
      const res = createAnchorMapping(
        db,
        {
          documentVersionId: v1.versionId,
          questionIds: [1],
          quoteExact: sentence(i),
          startOffset: at,
          endOffset: at + sentence(i).length,
          pageStart: i,
          pageEnd: i,
          rects: [{ page: i, rects: [[0.1, 0.1, 0.5, 0.12]] }],
          force: true,
        },
        1,
      );
      expect(res.kind).toBe('created');
    }
    let reanchor: unknown = null;
    const gap = await maxStall(async () => {
      const v2 = await uploadGuideline(db, {
        buffer: buildHeavyTextPdf(Array.from({ length: PAGES }, (_, i) => [sentence(i + 1), i === 0 ? 'Revised.' : '']), 100_000),
        fileName: 'geo.pdf',
        versionLabel: 'v2',
        documentId: v1.documentId,
        userId: 1,
        filesDir,
      });
      if (v2.duplicate) throw new Error('중복일 수 없음');
      reanchor = v2.reanchor;
    });
    expect(reanchor).toEqual({ auto: PAGES, needsReview: 0 });
    const withRects = db
      .prepare("SELECT COUNT(*) AS n FROM passage_anchor WHERE status = 'resolved_auto' AND rects_json IS NOT NULL")
      .get() as { n: number };
    expect(withRects.n).toBe(PAGES);
    expect(gap).toBeLessThan(1000);
  }, 180_000);

  it('작업 스레드 상한에 걸리면 안내 문장이 있는 400 오류(OfficeLimitError)로 끝난다', async () => {
    const saved = { ...LIMITS };
    closeIdleWorkers();
    LIMITS.maxWorkers = 0;
    LIMITS.maxWaiting = 0;
    try {
      const err = await uploadGuideline(db, {
        buffer: buildTestPdf([['Busy server.']]),
        fileName: 'busy.pdf',
        title: '대기 줄 시험',
        versionLabel: 'v1',
        userId: 1,
        filesDir,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OfficeLimitError);
      expect((err as Error).message).toContain('잠시 뒤 다시 올려 주세요');
    } finally {
      Object.assign(LIMITS, saved);
    }
  }, 60_000);
});
