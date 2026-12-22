// packaging/open-when-ready.mjs (Windows 시작 도우미) 시험: 서버와 같은 포트를 기다리고, 이 앱이 응답할 때만 브라우저를 연다.
//  - WIN-02, WP-06: 환경변수 PORT 를 무시하고 config.json 만 읽어 서버와 다른 포트를 기다렸다
//  - WP-04 남은 부분: 메모장이 UTF-8 BOM 을 붙인 config.json 을 읽지 못해 8080 을 기다렸다
//  - WIN-02: HTTP 200 만 보고 열었다(다른 프로그램, 다른 버전도 '준비됨'), 요청 제한 시간도 없었다
// 실제 브라우저는 열지 않는다: 미리 불러오는 파일이 fetch 와 child_process 를 가로채 기록만 한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const helper = path.join(repoRoot, 'packaging', 'open-when-ready.mjs');

type Browser = { name: string; file: string; major: number };
interface Helper {
  findBrowsers(env: Record<string, string>): Browser[];
  pickBrowser(progId: string, browsers: Browser[]): { kind: 'default' | 'exe'; browser?: Browser; defaultIsIE?: boolean };
  resolvePort(env: Record<string, string | undefined>, root: string): number;
  installedVersion(root: string): string;
  isOurHealth(body: unknown, version: string): boolean;
}
(globalThis as { __openWhenReadyTest?: boolean }).__openWhenReadyTest = true;
const owr = (await import(pathToFileURL(helper).href)) as Helper;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** 가짜 설치 루트: config.json(선택, BOM 포함 가능)과 server/package.json(버전) */
function installRoot(opts: { config?: string; version?: string } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-owr-'));
  dirs.push(root);
  if (opts.config !== undefined) fs.writeFileSync(path.join(root, 'config.json'), opts.config);
  if (opts.version) {
    fs.mkdirSync(path.join(root, 'server'));
    fs.writeFileSync(path.join(root, 'server', 'package.json'), JSON.stringify({ name: 'server', version: opts.version }));
  }
  return root;
}

describe('Windows 브라우저 선택', () => {
  it.each([
    ['Aside', 'AsideHTML', 'Aside/Application/Aside.exe'],
    ['ego lite', 'EgoHTML', 'Citro Labs/ego lite/Application/ego.exe'],
  ])('기본 브라우저가 %s이면 그대로 열고, IE이거나 기본을 모르면 설치된 파일로 연다', (name, progId, sub) => {
    const root = installRoot();
    const file = path.join(root, sub);
    fs.mkdirSync(path.join(path.dirname(file), '999.0.0.0'), { recursive: true });
    fs.writeFileSync(file, '');
    const found = owr.findBrowsers({ ProgramFiles: root });
    expect(found).toEqual([{ name, file, major: 0 }]);
    expect(owr.pickBrowser(progId, found)).toEqual({ kind: 'default' });
    expect(owr.pickBrowser('IE.HTTP', found)).toMatchObject({ kind: 'exe', browser: { name, file }, defaultIsIE: true });
    expect(owr.pickBrowser('', found)).toMatchObject({ kind: 'exe', browser: { name, file }, defaultIsIE: false });

    const chrome = path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
    fs.mkdirSync(path.dirname(chrome), { recursive: true });
    fs.writeFileSync(chrome, '');
    const preferred = owr.findBrowsers({ ProgramFiles: root });
    expect(preferred).toEqual([{ name: 'Chrome', file: chrome, major: 0 }]);
    expect(owr.pickBrowser(progId, preferred)).toEqual({ kind: 'default' });
  });

  it('Edge와 Chrome끼리만 버전을 비교하고, 둘 다 없으면 Aside, ego lite 순으로 고른다', () => {
    const edge = { name: 'Microsoft Edge', file: 'msedge.exe', major: 115 };
    const chrome = { name: 'Chrome', file: 'chrome.exe', major: 120 };
    const aside = { name: 'Aside', file: 'Aside.exe', major: 998 };
    const ego = { name: 'ego lite', file: 'ego.exe', major: 999 };
    expect(owr.pickBrowser('IE.HTTP', [edge, chrome, aside, ego]).browser).toEqual(chrome);
    expect(owr.pickBrowser('', [edge, aside, ego]).browser).toEqual(edge);
    expect(owr.pickBrowser('', [aside, ego]).browser).toEqual(aside);
  });
});

describe('포트 규칙(서버 config.ts 와 같다)', () => {
  it('PORT 환경변수 > config.json 의 port > 8080', () => {
    const root = installRoot({ config: '{"port": 8489, "dataDir": "./data"}' });
    expect(owr.resolvePort({ PORT: '8490' }, root)).toBe(8490);
    expect(owr.resolvePort({}, root)).toBe(8489);
    expect(owr.resolvePort({ PORT: '' }, root)).toBe(8489);
    expect(owr.resolvePort({ PORT: 'abc' }, root)).toBe(8489);
    expect(owr.resolvePort({ PORT: '70000' }, root)).toBe(8489);
    expect(owr.resolvePort({}, installRoot())).toBe(8080);
    expect(owr.resolvePort({}, installRoot({ config: '{ 깨진 JSON' }))).toBe(8080);
  });

  it('메모장이 UTF-8 BOM 을 붙인 config.json 도 읽는다(서버처럼)', () => {
    const root = installRoot({ config: '\uFEFF{"port": 8677}' });
    expect(owr.resolvePort({}, root)).toBe(8677);
  });

  it('이 앱의 응답인지: ok 가 true 이고 버전이 같아야 한다', () => {
    expect(owr.isOurHealth({ ok: true, version: '1.7.2' }, '1.7.2')).toBe(true);
    expect(owr.isOurHealth({ ok: true, version: '1.7.1' }, '1.7.2')).toBe(false);
    expect(owr.isOurHealth({ status: 'up' }, '1.7.2')).toBe(false);
    expect(owr.isOurHealth(null, '1.7.2')).toBe(false);
    expect(owr.isOurHealth({ ok: true, version: '9.9.9' }, '')).toBe(true); // 버전을 모르면 ok 만
    expect(owr.installedVersion(installRoot({ version: '1.7.2' }))).toBe('1.7.2');
    expect(owr.installedVersion(installRoot())).toBe('');
  });
});

/** fetch 와 브라우저 열기를 가로채는 미리 불러오기 파일. 응답 순서는 OWR_REPLIES(JSON) */
const PRELOAD = `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const replies = JSON.parse(process.env.OWR_REPLIES || '["fail"]');
let i = 0;
globalThis.fetch = async (url, init) => {
  console.log('[poll] ' + String(url) + ' timeout=' + (init && init.signal ? 'yes' : 'no'));
  const r = replies[Math.min(i++, replies.length - 1)];
  if (r === 'fail') throw new Error('mock: no server');
  return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status || 200 });
};
const opened = (what) => { console.log('[open] ' + what); process.exit(0); };
cp.exec = (cmd) => opened(cmd);
cp.spawn = (file, args) => opened(file + ' ' + args.join(' '));
cp.execFile = (file, args, opts, cb) => (typeof opts === 'function' ? opts : cb)(new Error('mock'), '');
syncBuiltinESMExports();
`;

/**
 * 도우미를 실제로 돌려 본다. 브라우저를 '열면'(가로챔) 끝나고, 아니면 첫 요청이 보인 때부터 waitMs 뒤 끊는다.
 * 켠 때부터 재면 프로세스가 늦게 뜨는 PC (Windows 러너, 보안 검사)에서 첫 요청 전에 끊긴다.
 */
function runHelper(root: string, env: Record<string, string>, replies: unknown[], waitMs: number): Promise<string> {
  const preload = path.join(root, 'owr-preload.mjs');
  fs.writeFileSync(preload, PRELOAD);
  return new Promise((resolve) => {
    const env2: Record<string, string | undefined> = { ...process.env, OWR_REPLIES: JSON.stringify(replies), ...env };
    if (!('PORT' in env)) delete env2.PORT;
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, helper], { cwd: root, env: env2, windowsHide: true });
    let out = '';
    let timer = setTimeout(() => child.kill(), 20_000); // 첫 요청이 없을 때의 상한
    let polled = false;
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString('utf8');
      if (polled || !out.includes('[poll]')) return;
      polled = true;
      clearTimeout(timer);
      timer = setTimeout(() => child.kill(), waitMs);
    });
    child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
    // 'exit' 는 마지막 출력보다 먼저 올 수 있다
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

describe('도우미 실행(가짜 서버 응답)', () => {
  it('PORT 를 주면 그 포트의 /api/health 를 기다리고, 요청마다 제한 시간을 둔다', async () => {
    const root = installRoot({ config: '\uFEFF{"port": 8489}', version: '1.7.2' });
    const out = await runHelper(root, { PORT: '8490' }, ['fail'], 1500);
    expect(out).toContain('[poll] http://localhost:8490/api/health timeout=yes');
    expect(out).not.toContain('8489');
    expect(out).not.toContain('[open]');
  }, 30_000);

  it('BOM 붙은 config.json 의 포트를 기다린다', async () => {
    const root = installRoot({ config: '\uFEFF{"port": 8677}', version: '1.7.2' });
    const out = await runHelper(root, {}, ['fail'], 1500);
    expect(out).toContain('[poll] http://localhost:8677/api/health');
  }, 30_000);

  it('다른 버전이나 다른 프로그램이 응답하면 열지 않고, 이 버전이 ok 로 응답하면 연다', async () => {
    const root = installRoot({ config: '{"port": 8677}', version: '1.7.2' });
    const out = await runHelper(
      root,
      {},
      [{ body: '<html>다른 프로그램</html>' }, { body: { ok: true, version: '1.7.1' } }, { body: { ok: true, version: '1.7.2' } }],
      8000,
    );
    const polls = out.split('\n').filter((l) => l.startsWith('[poll]')).length;
    expect(polls).toBe(3);
    expect(out).toContain('다른 버전(v1.7.1)의 웹 바인더가 응답합니다');
    expect(out).toMatch(/\[open\] .*http:\/\/localhost:8677/);
  }, 40_000);
});
