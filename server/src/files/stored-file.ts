/**
 * 내용주소 저장소(data/files)의 파일 하나를 제자리에 둔다 (V7-OPS-01).
 *
 * 저장 경로가 내용의 SHA-256 이라 같은 내용은 파일 하나를 함께 쓴다. 예전에는 그 자리에 파일이 있기만 하면 받은 바이트를
 * 버려서, 저장본이 손상된 뒤에는 같은 파일을 다시 올려도 손상본이 남고 전체 백업이 계속 불완전했다. 이제는 있는 파일의
 * 내용을 받은 것과 대조해 다르면(바이트가 바뀜, 잘림, 읽을 수 없음) 옛 파일을 '<원래 이름>.corrupt-<시각>' 으로 옆에 옮겨
 * 두고(지우지 않는다) 받은 바이트로 되살린다. 근거자료(docs/store.ts saveContentAddressed), 문항 첨부, 편집용 원본, 편집기
 * 그림, 운영 점검의 [원본 다시 올리기]가 모두 이 파일의 함수만 쓴다(V5-REANCHOR-06, R2-09).
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { logChange } from '../db/change-log.js';
import { forgetPreview, generationOf } from './preview.js';
import { sha256OfFile } from './upload-util.js';

export interface Placed {
  /** 두기 전 그 자리의 상태. ok: 멀쩡해서 손대지 않음, missing: 없어서 새로 둠, corrupt: 손상본을 옮겨 두고 되살림 */
  state: 'ok' | 'missing' | 'corrupt';
  /** 옮겨 둔 손상본의 절대 경로(corrupt 일 때만) */
  quarantined?: string;
}

/**
 * 다 쓴 임시 파일을 제자리로 옮긴다. 손상본은 먼저 옆으로 옮기고, 새 파일을 못 옮기면 원래대로 돌린다.
 * 되살린 뒤에는 손상본으로 만들어 둔 첨부 미리보기를 버린다: 같은 내용이면 어느 화면에서 되살렸든 첨부에도 바로 원래대로 보인다.
 * 파일이 없던 때도 버린다: 없어지기 전에 손상본을 열어 보았을 수 있다
 */
function moveIn(tmpFile: string, target: string, sha256: string, state: 'missing' | 'corrupt'): Placed {
  if (state === 'missing') {
    fs.renameSync(tmpFile, target);
    forgetPreview(sha256);
    return { state };
  }
  const quarantined = `${target}.corrupt-${Date.now()}`;
  fs.renameSync(target, quarantined);
  try {
    fs.renameSync(tmpFile, target);
  } catch (err) {
    fs.renameSync(quarantined, target);
    throw err;
  }
  forgetPreview(sha256);
  return { state, quarantined };
}

/** 저장본이 멀쩡한가: 크기가 같고 내용 해시가 맞다. 파일을 흘려 읽는다(첨부는 수백 MB 일 수 있다) */
async function isIntact(target: string, size: number, sha256: string): Promise<boolean> {
  try {
    const st = fs.statSync(target);
    return st.isFile() && st.size === size && (await sha256OfFile(target)) === sha256;
  } catch {
    return false; // 읽을 수 없는 파일도 손상으로 본다
  }
}

/**
 * 디스크로 받은 업로드 임시 파일을 target 에 둔다. sha256 은 임시 파일의 내용 해시이고 target 은 그 해시로 만든 경로다.
 * 저장본이 멀쩡하면 임시 파일만 지운다. 없을 때는 기다림 없이 옮긴다: 새 파일은 확인과 저장 사이에 다른 요청이 끼지 않는다
 */
export async function placeUploadedFile(tmpFile: string, target: string, sha256: string): Promise<Placed> {
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return moveIn(tmpFile, target, sha256, 'missing');
  }
  const generation = generationOf(sha256);
  if (!(await isIntact(target, fs.statSync(tmpFile).size, sha256))) {
    // 대조하는 사이 다른 요청이 먼저 되살렸으면 다시 본다: 멀쩡한 파일을 손상본으로 옮기지 않게
    if (generation !== generationOf(sha256)) return placeUploadedFile(tmpFile, target, sha256);
    return moveIn(tmpFile, target, sha256, 'corrupt');
  }
  fs.rm(tmpFile, { force: true }, () => {});
  forgetPreview(sha256); // 누가 멀쩡한 파일을 직접 넣어 두었을 수 있다: 그 전의 손상본으로 만든 미리보기를 남기지 않는다
  return { state: 'ok' };
}

function sameBytes(target: string, buf: Uint8Array): boolean {
  try {
    const st = fs.statSync(target);
    return st.isFile() && st.size === buf.byteLength && fs.readFileSync(target).equals(buf);
  } catch {
    return false; // 읽을 수 없는 파일도 손상으로 본다
  }
}

/**
 * 메모리로 받은 바이트를 target 에 둔다(임시 파일 + rename: 중단돼도 반쪽 파일이 정식 경로에 남지 않는다).
 * sha256 은 buf 의 내용 해시이고 target 은 그 해시로 만든 경로다. 임시 파일을 다 쓴 뒤에만 손상본을 옮긴다.
 */
export function placeBuffer(target: string, buf: Uint8Array, sha256: string): Placed {
  const state = !fs.existsSync(target) ? 'missing' : sameBytes(target, buf) ? 'ok' : 'corrupt';
  if (state === 'ok') return { state };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, buf);
    return moveIn(tmp, target, sha256, state);
  } catch (err) {
    // 디스크가 차서 쓰다 만 임시 파일을 남기지 않는다(남은 공간을 다시 먹는다). 꺼져서 남은 것은 기동 정리가 지운다
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** 되살린 저장 파일을 변경 이력에 남긴다. ext: 근거자료 저장소(files/sha256)의 파일이면 저장 확장자 */
export function logFileRestored(
  db: Database.Database,
  e: {
    actorId: number | null;
    entity: string;
    entityId: number;
    filesDir: string;
    sha256: string;
    ext?: string;
    placed: Placed;
  },
): void {
  logChange(db, {
    actorId: e.actorId,
    entity: e.entity,
    entityId: e.entityId,
    action: 'restore_file',
    before: {
      file: e.placed.state,
      ...(e.placed.quarantined ? { quarantined: path.relative(e.filesDir, e.placed.quarantined) } : {}),
    },
    after: { file: 'restored', sha256: e.sha256, ...(e.ext ? { ext: e.ext } : {}) },
  });
}
