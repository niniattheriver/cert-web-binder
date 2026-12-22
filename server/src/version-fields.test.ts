// 이 앱의 버전 표기가 한곳만 바뀌지 않았는지 확인한다(DOC-05).
// release.yml 은 태그와 루트 package.json 만 견준다. /api/health 와 기동 줄은 server/package.json 을, zip 이름은 루트를 쓰므로
// package.json 세 개와 package-lock.json 의 네 자리(루트 2, server, web)가 모두 같아야 한다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8')) as Record<string, unknown>;

describe('버전 표기', () => {
  it('package.json 세 개와 package-lock.json 의 버전이 모두 같다', () => {
    const root = readJson('package.json').version;
    const lock = readJson('package-lock.json') as { version: string; packages: Record<string, { version?: string }> };
    const fields = {
      'package.json': root,
      'server/package.json': readJson('server/package.json').version,
      'web/package.json': readJson('web/package.json').version,
      'package-lock.json version': lock.version,
      'package-lock.json packages[""]': lock.packages['']?.version,
      'package-lock.json packages.server': lock.packages['server']?.version,
      'package-lock.json packages.web': lock.packages['web']?.version,
    };
    expect(root).toMatch(/^\d+\.\d+\.\d+$/);
    for (const [where, v] of Object.entries(fields)) expect({ where, v }).toEqual({ where, v: root });
  });
});
