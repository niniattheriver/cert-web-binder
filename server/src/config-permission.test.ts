// 설치 폴더나 자료 폴더에 쓸 권한이 없을 때의 기동 안내(LNX-06).
// Linux 에서 root 로 푼 설치 폴더(sudo unzip)를 일반 계정으로 'sh start-linux.sh' 하면 config.json 을 만들다 EACCES 가 나
// 영어 원문 스택만 보였다. 이제 '[기동 실패]' 한 줄에 어느 폴더인지, 어떤 계정으로 실행 중인지, 어떻게 고치는지 알린다.
// root 는 권한 검사를 건너뛰므로(시험이 성립하지 않음) root 와 Windows 에서는 새 프로세스 시험을 건너뛴다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { permissionHint } from './config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const canProbe = process.platform !== 'win32' && !isRoot;

describe('권한 안내 문장', () => {
  it('서비스의 자료 폴더에 접근하지 못하면 비밀번호를 다시 만들 때 필요한 실행 권한을 알려 준다', () => {
    expect(permissionHint('C:\\data', { platform: 'win32' })).toContain('[관리자 권한으로 실행]');
    expect(permissionHint('/srv/data', { platform: 'linux' })).toContain('sudo -u qaevidence');
  });

  it('Linux: 실행 계정과 폴더, chown 명령을 알린다(만들어야 하는 폴더는 mkdir 부터)', () => {
    const h = permissionHint('/opt/qaevidence', { platform: 'linux', user: { name: 'binder', chown: 'binder' } });
    expect(h).toContain('binder 계정');
    expect(h).toContain('/opt/qaevidence');
    expect(h).toContain('sudo chown -R binder /opt/qaevidence');
    expect(h).not.toContain('mkdir');
    const c = permissionHint('/srv/qae data', { create: true, platform: 'linux', user: { name: 'uid 1001', chown: '1001' } });
    expect(c).toContain("sudo mkdir -p '/srv/qae data' && sudo chown -R 1001 '/srv/qae data'");
  });

  it('Windows: 폴더 보안 탭의 수정 권한이나 다른 폴더에 압축 풀기를 알린다(chown 은 말하지 않는다)', () => {
    const h = permissionHint('C:\\Program Files\\qaevidence', { platform: 'win32', user: { name: 'staff', chown: 'staff' } });
    expect(h).toContain('staff 계정');
    expect(h).toContain('C:\\Program Files\\qaevidence');
    expect(h).toContain('보안');
    expect(h).not.toContain('chown');
  });
});

describe.skipIf(!canProbe)('쓸 수 없는 폴더에서 기동(새 프로세스)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      // 시험이 막아 둔 권한을 풀고 지운다
      for (const p of [d, path.join(d, 'data')]) if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function startIn(prepare: (root: string) => void): { status: number | null; stderr: string; root: string } {
    // 서버가 알리는 경로는 실제 경로다(macOS 의 /var 는 /private/var 의 링크)
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cfg-perm-')));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'server', 'src'), { recursive: true });
    fs.copyFileSync(path.join(here, 'config.ts'), path.join(root, 'server', 'src', 'config.ts'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
    prepare(root);
    const target = JSON.stringify(pathToFileURL(path.join(root, 'server', 'src', 'config.ts')).href);
    const r = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', `const m = await import(${target}); console.log('DATA=' + m.dataDir);`],
      { cwd: repoRoot, env: { ...process.env, PORT: '' }, encoding: 'utf8' },
    );
    return { status: r.status, stderr: r.stderr, root };
  }

  const user = os.userInfo().username;

  it('root 가 푼 설치 폴더처럼 쓸 수 없는 곳: config.json 을 만들지 못하면 폴더, 계정, 고치는 명령을 한 줄로', () => {
    const r = startIn((root) => fs.chmodSync(root, 0o555));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(r.stderr).toContain('config.json');
    expect(r.stderr).toContain(r.root);
    expect(r.stderr).toContain(`${user} 계정`);
    expect(r.stderr).toContain(`sudo chown -R ${user}`);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it('config.json 은 있지만 자료 폴더(data)를 만들 수 없으면 mkdir, chown 명령을 알린다', () => {
    const r = startIn((root) => {
      fs.writeFileSync(path.join(root, 'config.json'), '{"port":8080,"dataDir":"./data","maxPdfMB":200}');
      fs.chmodSync(root, 0o555);
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(r.stderr).toContain('dataDir');
    expect(r.stderr).toContain(`${user} 계정`);
    expect(r.stderr).toContain(`sudo mkdir -p ${path.join(r.root, 'data')}`);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it('자료 폴더가 이미 있지만 쓸 수 없으면(소유권을 주지 않은 서비스 계정) 기동 단계에서 같은 안내로 멈춘다', () => {
    const r = startIn((root) => {
      fs.writeFileSync(path.join(root, 'config.json'), '{"port":8080,"dataDir":"./data","maxPdfMB":200}');
      fs.mkdirSync(path.join(root, 'data'), { mode: 0o555 });
      fs.chmodSync(path.join(root, 'data'), 0o555);
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(r.stderr).toContain(path.join(r.root, 'data'));
    expect(r.stderr).toContain(`sudo chown -R ${user}`);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });
});
