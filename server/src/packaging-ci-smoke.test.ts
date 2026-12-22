// 릴리스 CI 의 기동 시험(release.yml 'Smoke test release zip'). 워크플로 구조와 packaging/ci/smoke-release.sh 의 흐름을 본다.
// 진짜 zip 을 만들려면 웹 빌드가 필요해 여기서는 가짜 서버를 담은 zip 으로 스크립트를 돌린다(진짜 zip 은 CI 와 로컬에서 직접 확인).
// PowerShell 쪽(smoke-release.ps1)은 이 PC 에서 돌릴 수 없어 packaging-upgrade-ps1.test.ts 에서 정적으로 본다.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const version = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version as string;
const script = path.join(repoRoot, 'packaging', 'ci', 'smoke-release.sh');
const { markUtf8Names } = (await import(pathToFileURL(path.join(repoRoot, 'packaging', 'release-lib.mjs')).href)) as {
  markUtf8Names(zipPath: string): { nonAscii: number; marked: number };
};

describe('release.yml 기동 시험 단계', () => {
  const yml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
  const stepAt = (name: string) => yml.indexOf(`- name: ${name}\n`);

  it('zip 을 만든 뒤, 아티팩트를 올리기 전에 두 OS 에서 각각 돈다', () => {
    const pack = stepAt('Package release zip');
    const linux = stepAt('Smoke test release zip (Linux)');
    const win = stepAt('Smoke test release zip (Windows)');
    const upload = stepAt('Upload artifact');
    expect(pack).toBeGreaterThan(0);
    expect(linux).toBeGreaterThan(pack);
    expect(win).toBeGreaterThan(linux);
    expect(upload).toBeGreaterThan(win);
    const linuxStep = yml.slice(linux, win);
    const winStep = yml.slice(win, upload);
    expect(linuxStep).toContain("if: runner.os == 'Linux'");
    expect(linuxStep).toContain('shell: bash');
    expect(linuxStep).toContain('bash packaging/ci/smoke-release.sh');
    expect(winStep).toContain("if: runner.os == 'Windows'");
    expect(winStep).toContain('shell: pwsh');
    expect(winStep).toContain('-ExecutionPolicy Bypass -File packaging/ci/smoke-release.ps1');
    for (const step of [linuxStep, winStep]) {
      expect(step).toContain('timeout-minutes: 10');
      expect(step).not.toMatch(/^\s*uses:/m); // 외부 액션 없이
    }
  });

  it('권한은 그대로 최소(워크플로 contents: read, 쓰기는 publish 잡에만)', () => {
    expect(yml).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(yml.match(/contents: write/g)?.length ?? 0).toBe(1);
    expect(yml.indexOf('contents: write')).toBeGreaterThan(yml.indexOf('\n  publish:'));
  });

  it('스크립트는 zip 의 packaging/ 에 넣지 않는다', () => {
    expect(fs.readFileSync(path.join(repoRoot, 'packaging', 'release.mjs'), 'utf8')).toContain("base === 'ci'");
  });

  it.each(['sh', 'ps1'])('smoke-release.%s 에서 첫 설정과 두 번째 요청 거부를 확인한다', (ext) => {
    const text = fs.readFileSync(path.join(repoRoot, 'packaging', 'ci', `smoke-release.${ext}`), 'utf8');
    expect(text).toContain('settings.needsSetup');
    expect(text).toContain('settings.setupLocal');
    expect(text).toContain('setup-code.txt');
    expect(text.match(/\/api\/auth\/setup/g)).toHaveLength(2);
    expect(text).toContain('409');
  });

  it('서비스 시험은 1.7.1의 초기 비밀번호로 시작하고 업그레이드 뒤에는 첫 설정이 끝난 상태다', () => {
    const text = fs.readFileSync(path.join(repoRoot, 'packaging', 'ci', 'service-test.ps1'), 'utf8');
    expect(text).toContain("Get-Content -LiteralPath (Join-Path $data 'initial-admin-password.txt')");
    expect(text).toContain('settings.needsSetup');
    expect(text).toContain('setup-code.txt');
  });
});

describe('관리자 비밀번호 다시 만들기', () => {
  const packaging = path.join(repoRoot, 'packaging');
  const bat = '관리자 비밀번호 다시 만들기.bat';
  const sh = 'reset-admin-password.sh';

  it.each([bat, sh])('%s: 배포와 두 업그레이드의 교체 목록에 있다', (file) => {
    const read = (name: string) => fs.readFileSync(path.join(packaging, name), 'utf8');
    expect(/^const rootScripts = ([^;]+);/m.exec(read('release.mjs'))?.[1]).toContain(file);
    expect(/^\$Items = @\(([^)]*)\)/m.exec(read('upgrade.ps1'))?.[1]).toContain('"' + file + '"');
    expect(/^ITEMS=\(([^)]*)\)/m.exec(read('upgrade.sh'))?.[1]).toContain(file);
  });

  it('Windows: 한글은 CP949, 줄바꿈은 CRLF이고 동봉한 실행 엔진으로 실행한다', () => {
    const bytes = fs.readFileSync(path.join(packaging, bat));
    const text = new TextDecoder('euc-kr', { fatal: true }).decode(bytes);
    expect(() => new TextDecoder('utf8', { fatal: true }).decode(bytes)).toThrow();
    expect(text).toContain('관리자 비밀번호');
    expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    expect(text).toContain('%~dp0runtime\\node.exe');
    expect(text).toContain('"%NODE_EXE%" --import tsx server/src/reset-admin-password.ts %*');
  });

  it('Linux: 줄바꿈은 LF이고 동봉한 실행 엔진으로 실행한다', () => {
    const text = new TextDecoder('utf8', { fatal: true }).decode(fs.readFileSync(path.join(packaging, sh)));
    expect(text).toMatch(/^#!\/bin\/sh\n/);
    expect(text).not.toContain('\r');
    expect(text).toContain('./runtime/node');
    expect(text).toContain('exec "$NODE_BIN" --import tsx server/src/reset-admin-password.ts "$@"');
  });
});

// 가짜 설치본: start-linux.sh 가 작은 node 서버를 띄운다(/api/health, 첫 설정, 로그인, 비밀번호 변경, /api/me, /api/admin/status)
const FAKE_SERVER = `
import fs from 'node:fs';
import http from 'node:http';
fs.mkdirSync('data', { recursive: true });
const codeFile = 'data/setup-code.txt';
fs.writeFileSync(codeFile, 'test');
let pw = '';
const send = (res, code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
const authed = (req) => /sid=ok/.test(req.headers.cookie ?? '');
http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    const j = body ? JSON.parse(body) : {};
    if (req.url === '/api/health') return send(res, 200, { ok: true, version: process.env.FAKE_VERSION });
    if (req.url === '/api/auth/setup' && req.method === 'POST') {
      if (pw) return send(res, 409, { error: 'already_setup' });
      if (typeof j.password !== 'string' || j.password.length < 8) return send(res, 400, { error: 'bad' });
      pw = j.password;
      fs.rmSync(codeFile);
      return send(res, 200, { user: { username: 'admin' } }, { 'Set-Cookie': 'sid=ok; Path=/; HttpOnly' });
    }
    if (req.url === '/api/auth/login' && req.method === 'POST') {
      if (j.username === 'admin' && j.password === pw) return send(res, 200, { user: { username: 'admin' } }, { 'Set-Cookie': 'sid=ok; Path=/; HttpOnly' });
      return send(res, 401, { error: 'invalid_credentials' });
    }
    if (req.url === '/api/auth/change-password' && req.method === 'POST' && authed(req)) {
      if (j.currentPassword !== pw || String(j.newPassword).length < 8) return send(res, 400, { error: 'bad' });
      pw = j.newPassword;
      return send(res, 200, { ok: true });
    }
    if (req.url === '/api/me') return send(res, 200, {
      user: authed(req) ? { username: 'admin' } : null,
      settings: pw ? { needsSetup: false } : { needsSetup: true, setupLocal: true },
    });
    if (req.url === '/api/admin/status' && authed(req)) return send(res, 200, { ok: true });
    send(res, 401, { error: 'unauthorized' });
  });
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('fake server on ' + process.env.PORT));
process.on('SIGTERM', () => process.exit(0));
`;

const hasZip = spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0;
const canRun = process.platform !== 'win32' && hasZip;

// 셸 스크립트를 실제로 돌린다(스크립트마다 60초 상한): 느린 CI 러너에서는 기본 제한 5초가 빠듯하다
describe.skipIf(!canRun)('packaging/ci/smoke-release.sh 흐름(가짜 설치본)', { timeout: 60_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function makeZip(fakeVersion: string): { zip: string; parent: string } {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-smoke-')));
    dirs.push(base);
    const name = `cert-web-binder-${version}-test-x64`;
    const root = path.join(base, 'src', name);
    fs.mkdirSync(path.join(root, 'runtime'), { recursive: true });
    for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt', 'runtime/NODE_LICENSE.txt']) fs.writeFileSync(path.join(root, f), `${f}\n`);
    fs.writeFileSync(path.join(root, '처음 읽어주세요.txt'), '안내\n');
    fs.writeFileSync(path.join(root, 'reset-admin-password.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'fake-server.mjs'), FAKE_SERVER);
    fs.writeFileSync(
      path.join(root, 'start-linux.sh'),
      `#!/bin/sh\ncd "$(dirname "$0")" || exit 1\necho "웹 바인더를 시작합니다. 이 서버에는 브라우저가 없어도 됩니다."\nFAKE_VERSION=${fakeVersion} exec "${process.execPath}" fake-server.mjs\n`,
    );
    const zip = path.join(base, `${name}.zip`);
    execFileSync('zip', ['-r', '-q', zip, name], { cwd: path.join(base, 'src') });
    expect(markUtf8Names(zip).nonAscii).toBe(1); // 진짜 릴리스 zip 처럼 UTF-8 이름 표시를 단다
    const parent = path.join(base, 'work');
    fs.mkdirSync(parent);
    return { zip, parent };
  }

  const port = () => 18400 + Math.floor(Math.random() * 500);
  // 스크립트에 준 60초보다 길게: 다른 시험과 함께 도는 느린 러너에서 vitest 의 기본 5초를 넘을 수 있다
  const LIMIT = 90_000;

  it('버전이 맞으면 공백과 한글 경로에 풀어 띄우고, 첫 설정, 로그인, 비밀번호 변경, 읽기 API, 종료까지 통과한다', () => {
    const { zip, parent } = makeZip(version);
    const r = spawnSync('bash', [script, zip, parent, String(port())], { encoding: 'utf8', timeout: 60_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`[smoke] /api/health 응답: v${version}`);
    expect(r.stdout).toContain('[smoke] 통과');
    expect(fs.readdirSync(parent)).toEqual([]); // 통과하면 압축 푼 폴더와 로그를 지운다
  }, LIMIT);

  it('러너의 로캘이 C 여도 한글 이름 확인에서 멈추지 않는다(LNX-08)', () => {
    // Debian, Ubuntu 의 unzip 은 C 로캘에서 UTF-8 표시가 달린 이름을 #Uxxxx 로 푼다. macOS 의 unzip 은 그러지 않아
    // 그 PC 에서는 마지막의 옵션 확인만 회귀를 잡는다.
    const { zip, parent } = makeZip(version);
    const r = spawnSync('bash', [script, zip, parent, String(port())], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.readFileSync(script, 'utf8')).toMatch(/^unzip -q -UU "\$ZIP"/m);
  }, LIMIT);

  it('버전이 다르면 1 로 끝나고 서버 로그를 찍는다', () => {
    const { zip, parent } = makeZip('0.0.1');
    const r = spawnSync('bash', [script, zip, parent, String(port())], { encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`/api/health 의 버전 0.0.1 이 package.json 의 ${version} 과 다릅니다`);
    expect(r.stdout).toContain('----- 서버 로그');
    expect(r.stdout).toContain('fake server on');
  }, LIMIT);
});
