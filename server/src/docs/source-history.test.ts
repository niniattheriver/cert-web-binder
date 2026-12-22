// R2-04: 1.7.2 전에 [원본 교체]로 바꾼 이전 편집용 원본은 변경 이력에만 남고 파일 목록(attachment)에는 없어서, 파일이 디스크에
// 있는데도 전체 백업에 담기지 않고 사라져도 자료 점검이 몰랐다. 기동할 때 변경 이력에서 찾아 목록에 넣는다.
import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { buildFileManifest } from '../jobs/backup.js';
import { runIntegrityCheck } from '../jobs/integrity.js';
import { attachmentPath } from '../richdocs/service.js';
import { backfillReplacedSources } from './source-history.js';

const NOW = '2026-11-01T00:00:00.000Z';
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

let db: Database.Database;
let filesDir: string;
beforeEach(() => {
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-source-history-'));
  db = openDatabase(':memory:');
  db.prepare(`INSERT INTO document (code, title) VALUES ('D1','가상 지침')`).run();
});
afterEach(() => {
  db.close();
  fs.rmSync(filesDir, { recursive: true, force: true });
});

function store(content: string): string {
  const p = attachmentPath(filesDir, sha(content));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

/** 1.7.1 이 남긴 상태: 원본을 붙였다가(attach) 바꿨고(replace), 바꾼 기록의 이전 값에는 해시와 이름만 있다 */
function version(id: number, sources: string[]): void {
  const current = sources[sources.length - 1]!;
  db.prepare(
    `INSERT INTO document_version (id, document_id, version_label, file_sha256, file_name, file_size, status, is_current, uploaded_at,
       source_sha256, source_name, source_mime, source_size)
     VALUES (?,1,?,?,?,1,'active',?,?,?,?,?,?)`,
  ).run(id, `v${id}`, sha(`pdf${id}`), `v${id}.pdf`, id === 1 ? 1 : 0, NOW, sha(current), `${current}.hwp`, 'application/x-hwp', Buffer.byteLength(current));
  const log = db.prepare(
    `INSERT INTO change_log (ts, actor_kind, entity, entity_id, action, before_json, after_json) VALUES (?, 'user', 'document_version', ?, ?, ?, ?)`,
  );
  sources.forEach((s, i) => {
    const after = JSON.stringify({ sourceSha256: sha(s), sourceName: `${s}.hwp`, sourceMime: 'application/x-hwp', sourceSize: Buffer.byteLength(s) });
    if (i === 0) log.run(NOW, id, 'source_attach', null, after);
    else log.run(NOW, id, 'source_replace', JSON.stringify({ sourceSha256: sha(sources[i - 1]!), sourceName: `${sources[i - 1]}.hwp` }), after);
  });
}

const listed = (): string[] => (db.prepare('SELECT sha256 FROM attachment ORDER BY id').all() as { sha256: string }[]).map((r) => r.sha256);
const attachmentsCheck = () => runIntegrityCheck(db, filesDir).checks.find((c) => c.name.startsWith('첨부, 원본'))!;

describe('1.7.2 전에 바꾼 편집용 원본을 파일 목록에 넣기', () => {
  it('디스크에 있는 이전 원본은 전체 백업 목록에 들어가고, 사라지면 자료 점검이 어느 자료의 것인지 알린다', () => {
    version(1, ['첫 원본', '둘째 원본', '지금 원본']);
    for (const s of ['첫 원본', '둘째 원본', '지금 원본']) store(s);
    expect(buildFileManifest(db, filesDir).files.map((f) => f.sha256)).not.toContain(sha('첫 원본'));

    expect(backfillReplacedSources(db, filesDir)).toEqual({ added: 2, missing: [] });
    const rows = db.prepare('SELECT sha256, mime, orig_name AS name, size FROM attachment ORDER BY id').all();
    expect(rows).toEqual([
      { sha256: sha('첫 원본'), mime: 'application/x-hwp', name: '첫 원본.hwp', size: Buffer.byteLength('첫 원본') },
      { sha256: sha('둘째 원본'), mime: 'application/x-hwp', name: '둘째 원본.hwp', size: Buffer.byteLength('둘째 원본') },
    ]);
    const old = buildFileManifest(db, filesDir).files.find((f) => f.sha256 === sha('첫 원본'));
    expect(old).toMatchObject({ sizeBytes: Buffer.byteLength('첫 원본') });
    expect(attachmentsCheck().ok).toBe(true);

    fs.rmSync(attachmentPath(filesDir, sha('첫 원본')));
    const check = attachmentsCheck();
    expect(check.ok).toBe(false);
    expect(check.offenders).toMatchObject([
      { fileName: '첫 원본.hwp', usedIn: [{ label: expect.stringContaining("'v1'의 바꾸기 전 원본"), versionId: 1 }] },
    ]);
  });

  it('두 번 돌려도 그대로다. 지금 쓰는 원본, 문항 첨부로도 쓰는 파일, 이미 목록에 있는 파일은 넣지 않는다', () => {
    version(1, ['가', '나', '다', '가']); // '가'는 바꿨다가 다시 붙인 지금 원본
    for (const s of ['가', '나', '다']) store(s);
    db.prepare(`INSERT INTO cycle (name, status, year, created_at) VALUES ('2026년 심사','active',2026,?)`).run(NOW);
    db.prepare(`INSERT INTO category (cycle_id, code, name) VALUES (1,'50','개인정보')`).run();
    db.prepare(`INSERT INTO question (category_id, question_no, body, allow_na, updated_at) VALUES (1,'50.010.010','본문',0,?)`).run(NOW);
    db.prepare(
      `INSERT INTO question_attachment (question_id, sha256, orig_name, mime, size, uploaded_at) VALUES (1,?,'나.hwp','application/x-hwp',3,?)`,
    ).run(sha('나'), NOW);
    expect(backfillReplacedSources(db, filesDir)).toEqual({ added: 1, missing: [] });
    expect(listed()).toEqual([sha('다')]);
    expect(backfillReplacedSources(db, filesDir)).toEqual({ added: 0, missing: [] });
    expect(listed()).toEqual([sha('다')]);
  });

  it('파일이 이미 없는 이전 원본은 이름만 알리고 넣지 않는다: 되살릴 수 없는 이상이 점검과 백업에 계속 남지 않게', () => {
    version(1, ['잃어버린 원본', '지금 원본']);
    store('지금 원본');
    expect(backfillReplacedSources(db, filesDir)).toEqual({ added: 0, missing: ['잃어버린 원본.hwp'] });
    expect(listed()).toEqual([]);
    expect(attachmentsCheck().ok).toBe(true);
  });

  it('크기나 형식이 기록에 없으면 파일에서 채우고, 읽을 수 없는 기록은 건너뛴다', () => {
    version(1, ['지금 원본']);
    store('지금 원본');
    store('이름만 남은 원본');
    const log = db.prepare(
      `INSERT INTO change_log (ts, actor_kind, entity, entity_id, action, before_json, after_json) VALUES (?, 'user', 'document_version', 1, 'source_replace', ?, NULL)`,
    );
    log.run(NOW, JSON.stringify({ sourceSha256: sha('이름만 남은 원본'), sourceName: '옛 원본.hwp' }));
    log.run(NOW, '{"sourceSha256":"../../app.db"}');
    log.run(NOW, '깨진 기록');
    expect(backfillReplacedSources(db, filesDir)).toEqual({ added: 1, missing: [] });
    expect(db.prepare('SELECT mime, orig_name AS name, size FROM attachment').get()).toEqual({
      mime: 'application/octet-stream',
      name: '옛 원본.hwp',
      size: Buffer.byteLength('이름만 남은 원본'),
    });
  });
});
