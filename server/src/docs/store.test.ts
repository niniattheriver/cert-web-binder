// 내용주소 저장소: 이미 있는 파일은 내용을 확인하고, 손상됐으면 옆으로 옮긴 뒤 받은 바이트로 다시 쓴다
// (V5-REANCHOR-06, R2-09). 멀쩡한 파일은 건드리지 않는다
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { placeUploadedFile } from '../files/stored-file.js';
import { attachmentPath, saveAttachmentFile } from '../richdocs/service.js';
import { contentPath, saveContentAddressed, sha256Hex } from './store.js';

const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-store-'));
afterAll(() => fs.rmSync(filesDir, { recursive: true, force: true }));

const bytes = (s: string): Buffer => Buffer.from(s, 'utf8');
/** target 옆의 격리본들 */
const quarantined = (target: string): string[] =>
  fs.readdirSync(path.dirname(target)).filter((n) => n.startsWith(`${path.basename(target)}.corrupt-`));

describe('saveContentAddressed', () => {
  it('없으면 쓰고(missing), 같은 내용이 있으면 그대로 둔다(ok)', () => {
    const buf = bytes('가상 절차 본문');
    const target = contentPath(filesDir, sha256Hex(buf), 'txt');
    expect(saveContentAddressed(filesDir, sha256Hex(buf), buf, 'txt')).toEqual({ state: 'missing' });
    expect(fs.readFileSync(target)).toEqual(buf);
    const mtime = fs.statSync(target).mtimeMs;
    expect(saveContentAddressed(filesDir, sha256Hex(buf), new Uint8Array(buf), 'txt')).toEqual({ state: 'ok' });
    expect(fs.statSync(target).mtimeMs).toBe(mtime);
    expect(quarantined(target)).toEqual([]);
  });

  it('손상된 파일(같은 길이, 잘린 파일, 빈 파일)은 옆으로 옮기고 받은 바이트로 다시 쓴다', () => {
    for (const [name, damage] of [
      ['같은 길이', (b: Buffer): Buffer => Buffer.from(b).fill('x', 0, 3)],
      ['잘림', (b: Buffer): Buffer => b.subarray(0, 5)],
      ['빈 파일', (): Buffer => Buffer.alloc(0)],
    ] as const) {
      const buf = bytes(`fictional procedure ${name}`);
      const target = contentPath(filesDir, sha256Hex(buf));
      saveContentAddressed(filesDir, sha256Hex(buf), buf);
      const bad = damage(buf);
      fs.writeFileSync(target, bad);
      const r = saveContentAddressed(filesDir, sha256Hex(buf), buf);
      expect(r.state, name).toBe('corrupt');
      expect(fs.readFileSync(target), name).toEqual(buf);
      const kept = quarantined(target);
      expect(kept, name).toHaveLength(1);
      expect(r.quarantined, name).toBe(path.join(path.dirname(target), kept[0]!));
      expect(fs.readFileSync(r.quarantined!), name).toEqual(bad);
      expect(fs.readdirSync(path.dirname(target)).filter((n) => n.includes('.tmp-')), name).toEqual([]);
    }
  });

  it('다시 쓰다가 실패하면(공간 부족) 있던 파일을 옮기지 않고, 임시 파일도 남기지 않는다', () => {
    const buf = bytes('fictional procedure ENOSPC');
    const target = contentPath(filesDir, sha256Hex(buf));
    saveContentAddressed(filesDir, sha256Hex(buf), buf);
    fs.writeFileSync(target, 'damaged');
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    try {
      expect(() => saveContentAddressed(filesDir, sha256Hex(buf), buf)).toThrow(/ENOSPC/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('damaged');
    expect(quarantined(target)).toEqual([]);
    expect(fs.readdirSync(path.dirname(target)).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('편집기 그림 저장(saveAttachmentFile)도 같다', () => {
    const buf = bytes('fictional picture bytes');
    const target = attachmentPath(filesDir, sha256Hex(buf));
    saveAttachmentFile(filesDir, sha256Hex(buf), buf);
    fs.writeFileSync(target, bytes('fictional picture BYTES'));
    saveAttachmentFile(filesDir, sha256Hex(buf), buf);
    expect(fs.readFileSync(target)).toEqual(buf);
    expect(quarantined(target)).toHaveLength(1);
    const mtime = fs.statSync(target).mtimeMs;
    saveAttachmentFile(filesDir, sha256Hex(buf), buf);
    expect(fs.statSync(target).mtimeMs).toBe(mtime);
  });
});

describe('placeUploadedFile', () => {
  it('같은 손상본을 둘이 동시에 되살리면 한 번만 되살린다: 되살린 파일은 옮기지 않고, 옮겨 둔 손상본은 그대로 남는다', async () => {
    for (const [name, bad] of [
      ['same length', Buffer.from('xictional record: same length')],
      ['cut', Buffer.from('fic')],
    ] as const) {
      const buf = bytes(`fictional record: ${name}`);
      const target = attachmentPath(filesDir, sha256Hex(buf));
      saveAttachmentFile(filesDir, sha256Hex(buf), buf);
      fs.writeFileSync(target, bad);
      const placed = await Promise.all(
        [1, 2].map((n) => {
          const tmp = path.join(filesDir, `upload-${n}`);
          fs.writeFileSync(tmp, buf);
          return placeUploadedFile(tmp, target, sha256Hex(buf));
        }),
      );
      expect(placed.map((p) => p.state).sort(), name).toEqual(['corrupt', 'ok']);
      expect(fs.readFileSync(target), name).toEqual(buf);
      expect(quarantined(target).map((n) => fs.readFileSync(path.join(path.dirname(target), n))), name).toEqual([bad]);
    }
  });
});
