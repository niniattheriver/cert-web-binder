/**
 * 없어졌거나 손상된 저장 파일을 관리자가 올린 원본으로 되살린다 (V7-OPS-01, 운영 점검의 [원본 다시 올리기]).
 * 올린 파일의 SHA-256 이 저장된 파일의 것과 같을 때만, 그 내용이 있어야 할 자리 모두에 둔다. 새 버전이나 새 첨부는 만들지
 * 않는다. 이전 버전의 편집용 원본, 바꾸기 전 원본, 편집기 그림처럼 다시 올릴 화면이 따로 없는 파일도 이 경로로 되살린다.
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { contentPath, extForKind } from '../docs/store.js';
import { attachmentPath } from '../richdocs/service.js';
import { logFileRestored, placeUploadedFile } from './stored-file.js';

interface StoredPlace {
  target: string;
  /** 변경 이력에 남길 주인(그 내용을 쓰는 첫 행) */
  entity: string;
  entityId: number;
  /** 근거자료 원본의 저장 확장자 */
  ext?: string;
}

/** 이 내용(sha256)이 저장돼 있어야 할 자리. 없으면 웹 바인더에 저장한 적 없는 내용이다 */
function storedPlaces(db: Database.Database, filesDir: string, sha256: string): StoredPlace[] {
  const places = new Map<string, StoredPlace>();
  const versions = db
    .prepare('SELECT id, file_kind AS fileKind, extractor FROM document_version WHERE file_sha256 = ? ORDER BY id')
    .all(sha256) as { id: number; fileKind: string; extractor: string | null }[];
  for (const v of versions) {
    const ext = extForKind(v.fileKind, v.extractor);
    const target = contentPath(filesDir, sha256, ext);
    if (!places.has(target)) places.set(target, { target, entity: 'document_version', entityId: v.id, ext });
  }
  const attached = db
    .prepare(
      `SELECT * FROM (SELECT 'question_attachment' AS entity, id FROM question_attachment WHERE sha256 = @sha256 ORDER BY id LIMIT 1)
       UNION ALL
       SELECT * FROM (SELECT 'document_version' AS entity, id FROM document_version WHERE source_sha256 = @sha256 ORDER BY id LIMIT 1)
       UNION ALL
       SELECT 'attachment' AS entity, id FROM attachment WHERE sha256 = @sha256`,
    )
    .get({ sha256 }) as { entity: string; id: number } | undefined;
  if (attached) {
    const target = attachmentPath(filesDir, sha256);
    places.set(target, { target, entity: attached.entity, entityId: attached.id });
  }
  return [...places.values()];
}

/** 저장한 파일 가운데 가장 큰 것의 크기. 이보다 큰 파일은 같은 내용일 수 없다 */
export function largestStoredFile(db: Database.Database): number {
  const row = db
    .prepare(
      `SELECT MAX(n) AS n FROM (
         SELECT MAX(file_size) AS n FROM document_version
         UNION ALL SELECT MAX(source_size) FROM document_version
         UNION ALL SELECT MAX(size) FROM question_attachment
         UNION ALL SELECT MAX(size) FROM attachment)`,
    )
    .get() as { n: number | null };
  return row.n ?? 0;
}

/**
 * 임시 파일(tmpFile, 내용 해시 sha256)로 저장 파일을 되살린다. 임시 파일은 부른 쪽이 지운다.
 * @returns 되살린 자리 수와 멀쩡해서 손대지 않은 자리 수. 같은 내용을 저장한 적이 없으면 null
 */
export async function restoreStoredFile(
  db: Database.Database,
  opts: { filesDir: string; tmpFile: string; sha256: string; actorId: number | null },
): Promise<{ restored: number; intact: number } | null> {
  const places = storedPlaces(db, opts.filesDir, opts.sha256);
  if (places.length === 0) return null;
  let restored = 0;
  for (const [i, p] of places.entries()) {
    const copy = `${opts.tmpFile}-${i}`;
    try {
      fs.copyFileSync(opts.tmpFile, copy);
      const placed = await placeUploadedFile(copy, p.target, opts.sha256);
      if (placed.state === 'ok') continue;
      restored += 1;
      logFileRestored(db, { actorId: opts.actorId, ...p, filesDir: opts.filesDir, sha256: opts.sha256, placed });
    } finally {
      fs.rmSync(copy, { force: true });
    }
  }
  return { restored, intact: places.length - restored };
}
