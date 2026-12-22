// packaging/start-linux.sh (Linux 간단 실행) 시험: 가짜 설치 폴더에서 sh 로 실제로 돌린다.
//  - LNX-07: 동봉 실행 엔진이나 데이터베이스 모듈(better-sqlite3)이 이 서버에서 돌지 않으면(오래된 glibc)
//    로더 오류만 길게 보이는 대신 필요한 조건(glibc 2.29 이상)과 ldd --version 을 알리고 0 이 아닌 코드로 끝난다.
//  - LNX-03: 시작 안내가 서버에서 브라우저를 열라고 하지 않는다(직원은 각자 PC 에서 서버 주소로 접속).
// sh 가 없는 Windows 에서는 건너뛴다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'packaging', 'start-linux.sh');

/**
 * 가짜 실행 엔진: 인자에 따라 정한 대로 성공하거나 실패한다.
 *  -e 0                  → zeroFails 이면 glibc 로더 오류
 *  -e <better-sqlite3>   → sqliteFails 이면 better_sqlite3.node 의 GLIBC_2.29 오류
 *  그 밖(서버 실행)       → 받은 인자를 찍고 끝
 */
function fakeNode(zeroFails: boolean, sqliteFails: boolean): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = "-e" ] && [ "$2" = "0" ]; then',
    zeroFails
      ? "  echo \"./runtime/node: /lib64/libstdc++.so.6: version \\`GLIBCXX_3.4.21' not found (required by ./runtime/node)\" >&2; exit 1"
      : '  exit 0',
    'fi',
    'if [ "$1" = "-e" ]; then',
    '  case "$2" in *better-sqlite3*) ;; *) exit 0 ;; esac',
    sqliteFails
      ? [
          "  echo 'node:internal/modules/cjs/loader:1586' >&2",
          "  echo '  return process.dlopen(module, path.toNamespacedPath(filename));' >&2",
          "  echo \"Error: /lib64/libm.so.6: version \\`GLIBC_2.29' not found (required by /opt/x/node_modules/better-sqlite3/build/Release/better_sqlite3.node)\" >&2",
          "  echo '    at Module._extensions..node (node:internal/modules/cjs/loader:1586:18)' >&2",
          '  exit 1',
        ].join('\n')
      : '  exit 0',
    'fi',
    'echo "SERVER-ARGS: $*"',
    'exit 0',
  ].join('\n');
}

// 셸 스크립트를 실제로 돌린다: 느린 CI 러너에서는 기본 제한 5초가 빠듯하다
describe.skipIf(process.platform === 'win32')('start-linux.sh', { timeout: 60_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function run(zeroFails: boolean, sqliteFails: boolean): { status: number | null; out: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-startlinux-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'runtime'));
    fs.writeFileSync(path.join(root, 'runtime', 'node'), fakeNode(zeroFails, sqliteFails) + '\n', { mode: 0o755 });
    fs.copyFileSync(script, path.join(root, 'start-linux.sh'));
    // ldd 가 없는 macOS 에서도 같은 출력이 되게 가짜 ldd 를 PATH 앞에 둔다
    const bin = path.join(root, 'fakebin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ldd'), '#!/bin/sh\necho "ldd (GNU libc) 2.28"\necho "Copyright (C) 2018"\n', { mode: 0o755 });
    const r = spawnSync('sh', [path.join(root, 'start-linux.sh')], {
      cwd: os.tmpdir(),
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it('실행 엔진이 돌지 않으면(glibc 가 낮음) 필요한 glibc 와 이 서버의 ldd --version 을 알리고 1 로 끝난다', () => {
    const r = run(true, true);
    expect(r.status).toBe(1);
    expect(r.out).toContain('glibc 2.29');
    expect(r.out).toContain('ldd (GNU libc) 2.28');
    expect(r.out).toContain('GLIBCXX_3.4.21');
    expect(r.out).not.toContain('SERVER-ARGS');
    expect(r.out).not.toContain('웹 바인더를 시작합니다');
  });

  it('실행 엔진은 돌지만 데이터베이스 모듈이 GLIBC_2.29 를 못 찾으면(RHEL/Rocky 8) 같은 안내로 멈춘다', () => {
    const r = run(false, true);
    expect(r.status).toBe(1);
    expect(r.out).toContain('better-sqlite3');
    expect(r.out).toContain('glibc 2.29');
    expect(r.out).toContain('ldd (GNU libc) 2.28');
    expect(r.out).toContain("GLIBC_2.29' not found");
    expect(r.out).not.toMatch(/^\s+at /m); // 스택 줄은 빼고 원인 줄만
    expect(r.out).not.toContain('SERVER-ARGS');
  });

  it('둘 다 돌면 서버를 켜고, 안내는 서버에서 브라우저를 열라고 하지 않는다', () => {
    const r = run(false, false);
    expect(r.status).toBe(0);
    expect(r.out).toContain('SERVER-ARGS: --import tsx server/src/index.ts');
    expect(r.out).toContain('웹 바인더를 시작합니다');
    expect(r.out).toContain('브라우저가 없어도 됩니다');
    expect(r.out).toContain('같은 내부망에서 열기');
    expect(r.out).not.toContain('localhost');
  });
});
