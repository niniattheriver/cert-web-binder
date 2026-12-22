// packaging/README.md 가 배포 zip 의 실제 모습과 맞는지(DOC-15). zip 에는 npm 이 없고 실행 엔진은 runtime/ 에 있다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readme = fs.readFileSync(path.join(repoRoot, 'packaging', 'README.md'), 'utf8');

describe('packaging/README.md', () => {
  it('zip 에 없는 npm 으로 실행하거나 다시 빌드하라고 하지 않고, 동봉한 runtime 으로 실행한다', () => {
    expect(readme).not.toMatch(/npm start/);
    expect(readme).not.toMatch(/npm rebuild/);
    expect(readme).toContain('NODE_ENV=production runtime/node --import tsx server/src/index.ts');
    expect(readme).toContain('runtime\\node.exe --import tsx server\\src\\index.ts');
    expect(readme).toContain('glibc 2.29');
  });

  it('설정과 백업 안내: trustProxy 를 함께 말하고, 0600 은 Linux 로 한정하고, 실행 중 data 복사를 주의시킨다', () => {
    const cookies = readme.slice(readme.indexOf('`secureCookies`'), readme.indexOf('**세션 시크릿은'));
    expect(cookies).toContain('`trustProxy`');
    expect(readme).toContain('Linux 에서는 권한 0600, Windows 에서는');
    expect(readme).toMatch(/서버가 실행 중이면 DB 파일이 복사 도중 바뀔 수 있으니 서비스를 멈춘 뒤 복사하거나/);
    expect(readme).toContain('THIRD_PARTY_LICENSES.txt       zip 에 든 제3자 구성요소');
  });
});
