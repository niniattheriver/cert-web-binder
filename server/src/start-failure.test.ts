// 시작하지 못할 때 영어 원문 스택이 아니라 할 일을 담은 '[기동 실패]' 한 줄과 종료 코드 1 로 끝나는지.
// 서버를 실제로 새 프로세스로 켠다: 서버는 자기 위치에서 두 단계 위의 config.json 과 자료 폴더를 쓰므로 임시 폴더에 복사해 켠다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const src = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(src, '..', '..');
let root: string;

beforeAll(() => {
  // 서버가 알리는 경로는 실제 경로다(macOS 의 /var 는 /private/var 의 링크)
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-start-failure-')));
  fs.cpSync(src, path.join(root, 'server', 'src'), { recursive: true, filter: (p) => !p.endsWith('.test.ts') });
  fs.copyFileSync(path.join(src, '..', 'package.json'), path.join(root, 'server', 'package.json'));
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'), 'junction');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** 이 설정으로 서버를 켠다. 켜지는 데 성공하면(시험 실패) 제한 시간 뒤에 끝낸다 */
function start(settings: Record<string, unknown>): { status: number | null; stderr: string } {
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ port: 65533, dataDir: './data', maxPdfMB: 200, ...settings }));
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'server', 'src', 'index.ts')], {
    cwd: root,
    env: { ...process.env, PORT: '' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { status: r.status, stderr: r.stderr };
}

/** 서버 창에 남은 것이 시각이 붙은 '[기동 실패] …' 한 줄뿐인지 보고 그 문장을 돌려준다 */
function onlyLine(stderr: string): string {
  const lines = stderr.trimEnd().split('\n');
  expect(lines, stderr).toHaveLength(1);
  expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[기동 실패\] /);
  return lines[0]!;
}

// 시험마다 서버를 새로 켠다: Windows 러너나 느린 PC 에서는 기본 제한 5초가 빠듯하다
describe('시작하지 못할 때', { timeout: 30_000 }, () => {
  it.each(['proxy.example', '192.0.2.10:443', ''])('주소로 읽을 수 없는 trustProxy(%j)는 고치는 방법을 알리고 끝난다', (value) => {
    const r = start({ trustProxy: value });
    expect(r.status).toBe(1);
    const line = onlyLine(r.stderr);
    expect(line).toContain(JSON.stringify(value));
    expect(line).toContain('"trustProxy": "loopback"');
  });
});
