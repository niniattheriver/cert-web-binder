/**
 * 1.7.2 전에 [원본 교체]로 바꾼 이전 편집용 원본을 파일 목록(attachment)에 넣는다 (R2-04)
 * 예전 버전은 바꾼 사실을 변경 이력에만 남기고 이전 원본을 어느 표에도 올리지 않아, 파일이 디스크에 있어도 전체 백업과 자료
 * 점검이 지나쳤다(1.7.2 부터는 교체할 때 올린다: routes/docs.ts). 기동할 때마다 불러도 되고, 더 넣을 것이 없으면 아무 일도 하지
 * 않는다. 파일이 이미 없는 것은 넣지 않고 이름만 알린다: 되살릴 수 없는 이상이 점검과 백업에 계속 남기 때문이다.
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { attachmentPath } from '../richdocs/service.js';

interface SourceMeta {
  sourceSha256?: unknown;
  sourceName?: unknown;
  sourceMime?: unknown;
  sourceSize?: unknown;
}

function parseMeta(json: string | null): SourceMeta | null {
  try {
    const v: unknown = json ? JSON.parse(json) : null;
    return v !== null && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

export function backfillReplacedSources(db: Database.Database, filesDir: string): { added: number; missing: string[] } {
  const rows = db
    .prepare(
      `SELECT action, before_json AS beforeJson, after_json AS afterJson FROM change_log
       WHERE entity = 'document_version' AND action IN ('source_attach', 'source_replace') ORDER BY id`,
    )
    .all() as { action: string; beforeJson: string | null; afterJson: string | null }[];
  const known = new Map<string, { name: string | null; mime: string | null; size: number | null }>();
  const replaced = new Set<string>();
  for (const r of rows) {
    const before = parseMeta(r.beforeJson);
    for (const m of [before, parseMeta(r.afterJson)]) {
      if (typeof m?.sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sourceSha256)) continue;
      // 예전 버전의 '바꾸기 전' 기록에는 해시와 이름만 있다: 형식과 크기는 그 원본을 붙일 때의 기록에서 채운다
      const k = known.get(m.sourceSha256) ?? { name: null, mime: null, size: null };
      if (k.name === null && typeof m.sourceName === 'string') k.name = m.sourceName;
      if (k.mime === null && typeof m.sourceMime === 'string') k.mime = m.sourceMime;
      if (k.size === null && typeof m.sourceSize === 'number') k.size = m.sourceSize;
      known.set(m.sourceSha256, k);
      if (m === before && r.action === 'source_replace') replaced.add(m.sourceSha256);
    }
  }
  const listed = db.prepare(
    `SELECT 1 FROM attachment WHERE sha256 = @sha256
     UNION ALL SELECT 1 FROM question_attachment WHERE sha256 = @sha256
     UNION ALL SELECT 1 FROM document_version WHERE source_sha256 = @sha256 LIMIT 1`,
  );
  const add = db.prepare('INSERT INTO attachment (sha256, mime, orig_name, size) VALUES (?, ?, ?, ?)');
  let added = 0;
  const missing: string[] = [];
  for (const sha256 of replaced) {
    if (listed.get({ sha256 })) continue;
    const { name, mime, size } = known.get(sha256)!;
    const stat = fs.statSync(attachmentPath(filesDir, sha256), { throwIfNoEntry: false });
    if (!stat) {
      missing.push(name ?? sha256.slice(0, 12));
      continue;
    }
    add.run(sha256, mime ?? 'application/octet-stream', name, size ?? stat.size);
    added += 1;
  }
  return { added, missing };
}
