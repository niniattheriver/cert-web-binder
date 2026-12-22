// DB 파일이 손상돼 열리지 않을 때 영어 스택이 아니라 할 일을 알리는 한 줄로 멈추는지(F7-04)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openDatabase } from './migrate.js';
import { corruptDbMessage } from './open-failure.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-open-failure-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('corruptDbMessage', () => {
  it('SQLite 파일이 아닌 app.db 는 남은 app.db-wal 과 런북을 알리는 문장이 된다', () => {
    const p = path.join(dir, 'app.db');
    fs.writeFileSync(p, Buffer.alloc(8192, 0x41));
    let err: unknown;
    try {
      openDatabase(p);
    } catch (e) {
      err = e;
    }
    const m = corruptDbMessage(err, p);
    expect(m).toContain('SQLITE_NOTADB');
    expect(m).toContain('app.db-wal');
    expect(m).toContain('운영 런북');
  });

  it('손상(SQLITE_CORRUPT)도 같은 안내이고, 다른 오류는 그대로 둔다', () => {
    expect(corruptDbMessage(Object.assign(new Error('malformed'), { code: 'SQLITE_CORRUPT' }), 'app.db')).toContain('SQLITE_CORRUPT');
    for (const code of ['SQLITE_BUSY', 'SQLITE_CANTOPEN', undefined]) expect(corruptDbMessage(Object.assign(new Error('x'), { code }), 'app.db')).toBeNull();
    expect(corruptDbMessage(new Error('마이그레이션 실패'), 'app.db')).toBeNull();
  });
});
