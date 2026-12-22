// 작업 스레드를 쓴 명령(데모 시드, 가져오기 명령 등)이 일을 마치면 바로 끝나는지(PUB-05).
// 쉬는 스레드는 IDLE_MS(60초) 동안 남아 다시 쓰이지만, 그것 때문에 프로세스가 끝나지 못하면 안 된다.
// 예전에는 worker.unref() 뒤에 'message' 리스너를 달아 스레드 통로가 다시 참조되어, 시드가 끝났다고 찍은 뒤 약 1분을 더 기다렸다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');

describe('작업 스레드를 쓴 프로세스의 종료', () => {
  it('작업을 마친 뒤 쉬는 스레드가 남아 있어도 프로세스는 바로 끝난다', async () => {
    const isolated = JSON.stringify(new URL('./isolated.ts', import.meta.url).href);
    const fixture = JSON.stringify(new URL('./isolated.fixture.ts', import.meta.url).href);
    const script = [
      `const { runIsolated } = await import(${isolated});`,
      `const r = await runIsolated(new URL(${fixture}), 'add', [2, 3], { timeoutMs: 20000 });`,
      `console.log('RESULT=' + r);`,
    ].join('\n');
    // 명령행 도구처럼 파일로 실행한다(-e 의 --input-type 은 작업 스레드에도 물려져 스레드가 뜨지 못한다)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-iso-exit-'));
    const file = path.join(dir, 'run.mjs');
    fs.writeFileSync(file, script);
    const child = spawn(process.execPath, ['--import', 'tsx', file], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let resultAt = 0;
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      if (!resultAt && out.includes('RESULT=')) resultAt = Date.now();
    });
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    // IDLE_MS(60초)보다 훨씬 짧게 기다린다. 그 안에 끝나지 않으면 쉬는 스레드가 프로세스를 붙잡은 것이다
    const code = await new Promise<number | null | 'timeout'>((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve('timeout');
      }, 20_000);
      // 'exit' 는 마지막 출력(RESULT=)보다 먼저 올 수 있어, 출력까지 다 받은 'close' 를 기다린다
      child.on('close', (c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(out, err).toContain('RESULT=5');
    expect(code, `결과를 찍은 뒤 ${resultAt ? Date.now() - resultAt : '?'}ms 동안 끝나지 않음`).toBe(0);
    expect(Date.now() - resultAt).toBeLessThan(5_000);
  }, 30_000);
});
