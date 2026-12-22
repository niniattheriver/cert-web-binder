// V7-OPS-02: 자료 점검이 찾은 없는 파일, 손상된 파일은 어느 파일이고 어디에 쓰이는지(근거자료 제목과 버전, 문항 번호와 연도,
// 자유형식 문서 제목)까지 싣는다. 예전에는 화면이 '이상 N건'뿐이라 '어느 파일인지 확인하고 다시 올리라'는 안내를 따를 수 없었다.
import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { contentPath } from '../docs/store.js';
import { attachmentPath } from '../richdocs/service.js';
import { runIntegrityCheckFull, type IntegrityCheck } from './integrity.js';

const NOW = new Date().toISOString();
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

let db: Database.Database;
let filesDir: string;

beforeEach(() => {
  db = openDatabase(':memory:');
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-integrity-files-'));
  db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(NOW);
  db.prepare(`INSERT INTO category (cycle_id, code, name) VALUES (1,'50','개인정보')`).run();
  for (const [id, no, del] of [
    [1, '50.010.010', null],
    [2, '50.010.020', NOW],
  ] as const) {
    db.prepare(
      `INSERT INTO question (id, category_id, question_no, body, allow_na, deleted_at, updated_at) VALUES (?,1,?,'본문',0,?,?)`,
    ).run(id, no, del, NOW);
  }
  db.prepare(`INSERT INTO document (id, code, title) VALUES (7,'D7','가상 채혈 지침')`).run();
});
afterEach(() => {
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

/** 저장 폴더에 파일을 둔다. bad 면 내용이 이름(해시)과 다르게 */
function put(target: string, text: string, bad = false): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bad ? `x${text.slice(1)}` : text);
}

function version(id: number, label: string, year: number, text: string, current: number): void {
  db.prepare(
    `INSERT INTO document_version (id, document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at, year)
     VALUES (?,7,?,?,?,?,?,?,?,?)`,
  ).run(id, label, sha(text), `${label}.pdf`, text.length, current ? 'active' : 'superseded', current, NOW, year);
}

function questionAttachment(questionId: number, text: string, name: string, deletedAt: string | null = null): void {
  db.prepare(
    `INSERT INTO question_attachment (question_id, sha256, orig_name, mime, size, uploaded_at, deleted_at) VALUES (?,?,?,?,?,?,?)`,
  ).run(questionId, sha(text), name, 'text/plain', text.length, NOW, deletedAt);
}

async function failed(): Promise<Record<'versions' | 'attachments' | 'hashes', IntegrityCheck>> {
  const r = await runIntegrityCheckFull(db, filesDir);
  const get = (part: string): IntegrityCheck => r.checks.find((c) => c.name.includes(part))!;
  return { versions: get('버전의 원본 파일'), attachments: get('첨부, 원본'), hashes: get('SHA-256') };
}

describe('V7-OPS-02: 자료 점검의 파일 목록', () => {
  it('없어진 버전 원본: 근거자료 제목, 버전, 연도와 저장 위치', async () => {
    version(11, 'v1', 2025, '첫 버전', 0);
    version(12, 'v2', 2026, '둘째 버전', 1);
    put(contentPath(filesDir, sha('둘째 버전')), '둘째 버전');
    const { versions } = await failed();
    expect(versions.offenderCount).toBe(1);
    expect(versions.offenders[0]).toMatchObject({
      fileName: 'v1.pdf',
      reason: '파일이 없음',
      relPath: path.relative(filesDir, contentPath(filesDir, sha('첫 버전'))),
      usedIn: [{ label: "근거자료 '가상 채혈 지침' 2025년 버전 'v1'", documentId: 7, versionId: 11 }],
    });
  });

  it('없어진 첨부 저장소 파일: 문항 첨부(지운 첨부, 지운 문항 표시), 편집용 원본, 자유형식 문서 그림, 쓰는 곳 없는 그림', async () => {
    version(12, 'v2', 2026, '둘째 버전', 1);
    put(contentPath(filesDir, sha('둘째 버전')), '둘째 버전');
    db.prepare(`UPDATE document_version SET source_sha256 = ?, source_name = '지침.hwp', source_size = 3 WHERE id = 12`).run(sha('원본'));
    questionAttachment(1, '기록', 'qc-record.txt');
    questionAttachment(1, '지운 기록', 'old.txt', NOW);
    questionAttachment(2, '지운 문항 기록', 'gone.txt');
    for (const [text, name] of [['그림', '구성도.png'], ['안 쓰는 그림', 'unused.png']] as const) {
      db.prepare(`INSERT INTO attachment (sha256, mime, orig_name, size) VALUES (?, 'image/png', ?, 3)`).run(sha(text), name);
    }
    db.prepare(`INSERT INTO rich_doc (id, title, content_json, updated_at) VALUES (5, '가상 회의록', ?, ?)`).run(
      JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { src: `/api/attachments/${sha('그림')}` } }] }),
      NOW,
    );
    const { attachments } = await failed();
    expect(attachments.offenderCount).toBe(6);
    const by = new Map((attachments.offenders as { fileName: string; usedIn: unknown[]; reason: string }[]).map((o) => [o.fileName, o]));
    expect(by.get('지침.hwp')).toMatchObject({
      reason: '파일이 없음',
      usedIn: [{ label: "근거자료 '가상 채혈 지침' 2026년 버전 'v2'의 편집용 원본", documentId: 7, versionId: 12 }],
    });
    expect(by.get('qc-record.txt')!.usedIn).toEqual([{ label: '2026년 문항 50.010.010 첨부', questionId: 1 }]);
    expect(by.get('old.txt')!.usedIn).toEqual([{ label: '2026년 문항 50.010.010 첨부(지운 첨부)', questionId: 1 }]);
    expect(by.get('gone.txt')!.usedIn).toEqual([{ label: '2026년 문항 50.010.020 첨부(지운 문항)' }]);
    expect(by.get('구성도.png')!.usedIn).toEqual([{ label: "자유형식 문서 '가상 회의록'의 그림", richDocId: 5 }]);
    expect(by.get('unused.png')!.usedIn).toEqual([]);
  });

  it('손상된 파일: 같은 내용을 쓰는 곳을 모두 적는다(근거자료 버전과 문항 첨부는 저장 파일이 따로다)', async () => {
    version(12, 'v2', 2026, '함께 쓰는 내용', 1);
    questionAttachment(1, '함께 쓰는 내용', '첨부 이름.pdf');
    put(contentPath(filesDir, sha('함께 쓰는 내용')), '함께 쓰는 내용', true);
    put(attachmentPath(filesDir, sha('함께 쓰는 내용')), '함께 쓰는 내용', true);
    const { hashes, versions, attachments } = await failed();
    expect(versions.ok).toBe(true);
    expect(attachments.ok).toBe(true);
    expect(hashes.offenderCount).toBe(2);
    const [doc, att] = hashes.offenders as { fileName: string; relPath: string; reason: string; usedIn: unknown[] }[];
    expect(doc).toMatchObject({
      fileName: 'v2.pdf',
      reason: '내용이 올릴 때와 다름',
      usedIn: [{ label: "근거자료 '가상 채혈 지침' 2026년 버전 'v2'", documentId: 7, versionId: 12 }],
    });
    expect(att).toMatchObject({
      fileName: '첨부 이름.pdf',
      usedIn: [{ label: '2026년 문항 50.010.010 첨부', questionId: 1 }],
    });
  });
});
