// packaging/upgrade.ps1 실행 시험: 가짜 설치 폴더와 가짜 서비스 프로그램으로 진짜 스크립트를 PowerShell 에서 돌린다.
// 서비스 프로그램은 WinSW 2.12 를 흉내 낸다(출력 글자, 표준 출력으로 나가는 INFO 줄, 종료 코드, 기다리지 않는 stop, 비정상
// 종료 뒤 5초의 자동 재시작과 그 예약이 남아 있는 상태). 켜진 서비스는 진짜 서버처럼 설치된 버전으로 /api/health 에 답하고
// DB 파일을 고친다. 파일이 섞인 채로 켜지면 calls.log 에 mixed 로 남긴다.
//
// 어디서 도는가
// - pwsh 가 있는 Linux, macOS: GitHub 의 ubuntu 러너에는 pwsh 가 들어 있어 ci.yml 에서 돈다. 없으면 건너뛴다
//   (그때는 글자와 구조만 packaging-upgrade-ps1.test.ts 가 본다).
// - Windows: QAE_PS1_RUN=1 일 때만 Windows PowerShell 5.1 로 돌린다(windows-verify.yml). 진짜 WinSW 와 진짜 릴리스 zip 으로
//   하는 확인은 packaging/ci/service-test.ps1.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'packaging', 'upgrade.ps1');
const onWindows = process.platform === 'win32';
const shell = onWindows ? 'powershell' : 'pwsh';
// root 는 권한으로 막아 둔 폴더도 옮기므로 '바꾸지 못하는 항목' 시험이 성립하지 않는다
const canRun = onWindows
  ? process.env.QAE_PS1_RUN === '1'
  : process.getuid?.() !== 0 && spawnSync(shell, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0;

const SERVICE_EXE = onWindows ? 'qaevidence-service.cmd' : 'qaevidence-service.exe';
const NAME = '인증 근거자료 웹 바인더 (qaevidence)';

/** WinSW 2.12 의 명령 줄 흉내: argv = [node, 이 파일, 서비스 파일 경로, 명령] */
const WINSW_STUB = `
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const dir = process.env.QAE_STUB_DIR;
const [svcFile, cmd] = process.argv.slice(2);
const root = path.dirname(svcFile);
const ctl = JSON.parse(fs.readFileSync(path.join(dir, 'control.json'), 'utf8'));
const flag = (n) => path.join(dir, n);
const has = (n) => fs.existsSync(flag(n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.appendFileSync(flag('calls.log'), cmd + '\\n');
const log = (level, msg) => console.log('2026-12-21 12:00:00,123 ' + level.padEnd(5) + ' - ' + msg);
const missing = () => { log('FATAL', 'The specified service does not exist as an installed service.'); process.exit(1060); };
if (cmd === 'status') {
  console.log(!has('installed') ? 'NonExistent' : has('running') ? 'Started' : 'Stopped');
  // 실행 엔진을 치운 바로 뒤에 창이 닫히거나 PC 가 꺼진 상황: upgrade.ps1 을 그 자리에서 죽인다
  if (ctl.killWhenParked && !fs.existsSync(path.join(root, 'runtime'))) process.kill(process.ppid, 'SIGKILL');
} else if (cmd === 'start') {
  if (!has('installed')) missing();
  log('INFO', "Starting service '${NAME}'...");
  if (has('running')) { log('INFO', "Service '${NAME}' has already started."); process.exit(0); }
  fs.rmSync(flag('stop'), { force: true });
  fs.rmSync(flag('failed-once'), { force: true });
  if (has('pending')) fs.writeFileSync(flag('wake'), '');
  else spawn(process.execPath, [flag('service.mjs'), svcFile], { detached: true, stdio: 'ignore', windowsHide: true, cwd: dir }).unref();
  for (let i = 0; i < 200 && !has('running') && !has('failed-once'); i++) await sleep(20);
  log('INFO', "Service '${NAME}' started successfully.");
} else if (cmd === 'stop') {
  if (!has('installed')) missing();
  log('INFO', "Stopping service '${NAME}'...");
  if (has('running')) {
    fs.writeFileSync(flag('stop'), '');
    log('INFO', "Service '${NAME}' stopped successfully.");
  } else {
    if (has('pending')) fs.writeFileSync(flag('late-stop'), ''); // 다시 켜기 예약은 취소되지 않는다
    log('INFO', "Service '${NAME}' has already stopped.");
  }
  // 백신이 방금 푼 새 릴리스를 잡고 있는 상황: 임시 폴더 안의 한 폴더를 지우지 못하게 한다
  const work = ctl.lockWork && fs.readdirSync(root).find((n) => n.startsWith('_upgrade_work_'));
  if (work) {
    const top = path.join(root, work, fs.readdirSync(path.join(root, work))[0], 'docs');
    if (process.platform === 'win32') spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { cwd: top, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else fs.chmodSync(top, 0o555);
  }
} else {
  console.log('Unknown command: ' + cmd);
  process.exit(-1);
}
`;

/** 켜진 서비스(서비스 관리자, WinSW, 서버를 한 프로세스로 흉내): argv = [node, 이 파일, 서비스 파일 경로] */
const SERVICE_STUB = `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const dir = process.env.QAE_STUB_DIR;
const svcFile = process.argv[2];
const root = path.dirname(svcFile);
const ctl = JSON.parse(fs.readFileSync(path.join(dir, 'control.json'), 'utf8'));
const flag = (n) => path.join(dir, n);
const has = (n) => fs.existsSync(flag(n));
const off = (n) => fs.rmSync(flag(n), { force: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { off('running'); process.exit(9); }, 180000).unref();
const text = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/^\\uFEFF/, '');
const until = async (stop) => { while (!stop() && !has('kill')) await sleep(20); };
const stopAsked = () => has('stop') && !ctl.neverStops;
const note = (s) => fs.appendFileSync(flag('calls.log'), '(' + s + ')\\n');

async function serverRun() {
  let version, whole;
  try {
    // WinSW 는 실행 파일이 없으면 켜지 못하고 실패로 끝난다
    const node = text('runtime/node.exe');
    version = JSON.parse(text('server/package.json')).version;
    whole = [node.slice(5), text('web/dist/index.html'), text('node_modules/x/index.js'), JSON.parse(text('package.json')).version].every((v) => v === version);
  } catch { note('cannot start'); return 1; }
  const how = ctl.behave?.[version] ?? 'ok';
  note('server ' + version + (whole ? '' : ' mixed'));
  if (how === 'crash') { await sleep(50); return 1; }
  const cfg = JSON.parse(text('config.json'));
  const db = path.join(path.resolve(root, cfg.dataDir), 'app.db');
  if (fs.existsSync(db)) fs.appendFileSync(db, '|' + version);
  const xml = svcFile.replace(/\\.[^.]+$/, '.xml');
  const m = fs.existsSync(xml) ? /<env name="PORT" value="(\\d+)"/.exec(fs.readFileSync(xml, 'utf8')) : null;
  const port = m ? Number(m[1]) : cfg.port;
  if (how === 'silent') { await until(stopAsked); return 0; }
  const answer = how.startsWith('as ') ? how.slice(3) : version;
  const html = how === 'html';
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/health') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8' }).end(html ? '<html>다른 프로그램</html>' : JSON.stringify({ ok: true, version: answer }));
  });
  const ok = await new Promise((r) => { server.once('error', () => r(false)); server.listen(port, '127.0.0.1', () => r(true)); });
  if (!ok) return 1; // 포트를 다른 프로그램이 쓰는 중(EADDRINUSE): 서버는 1 로 끝난다
  await until(stopAsked);
  await sleep(300); // 멈추는 중(StopPending)에도 status 는 Started 다
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  return 0;
}

let hurry = false;
while (!has('kill')) {
  fs.writeFileSync(flag('running'), String(process.pid));
  off('pending'); off('wake');
  const code = await serverRun();
  off('running');
  if (code === 0 || stopAsked()) break;
  fs.writeFileSync(flag('failed-once'), '');
  fs.writeFileSync(flag('pending'), '');
  // onfailure restart. restartOnStop: 멈춘 서비스에 온 stop 바로 뒤에 다시 켜지고 계속 되풀이한다(파일을 바꾸는 때와 겹치는 가장 나쁜 경우)
  const at = Date.now() + (hurry ? 30 : 5000);
  await until(() => has('wake') || has('stop') || (ctl.restartOnStop && !hurry ? has('late-stop') : Date.now() >= at));
  if (has('late-stop')) hurry = true;
}
off('pending'); off('running');
process.exit(0);
`;

// ── 최소 zip 쓰기(압축 없이, 이름은 UTF-8 표시) ─────────────────────────────
function makeZip(file: string, entries: Record<string, string>): void {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const n = Buffer.from(name, 'utf8');
    const d = Buffer.from(text, 'utf8');
    const crc = zlib.crc32(d);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(0x5d95, 12); // 2026-12-21
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(d.length, 18);
    head.writeUInt32LE(d.length, 22);
    head.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    head.copy(c, 6, 4, 30);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    parts.push(head, n, d);
    offset += head.length + n.length + d.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, cd, end]));
}

const pkg = (version: string): string => `{\n  "name": "server",\n  "version": "${version}"\n}\n`;

/** 릴리스 하나의 파일(설치 루트 기준). 진짜 zip 의 항목을 종류마다 하나씩 */
function releaseFiles(version: string): Record<string, string> {
  return {
    'runtime/node.exe': `node ${version}`,
    'server/package.json': pkg(version),
    'server/src/index.ts': `// ${version}`,
    'web/dist/index.html': version,
    'node_modules/x/index.js': version,
    'node_modules/better-sqlite3/package.json': '{}',
    'node_modules/tsx/package.json': '{}',
    'packaging/upgrade.ps1': `# ${version}`,
    'docs/INSTALL.md': version,
    'package.json': pkg(version),
    'config.example.json': '{}',
    'start-windows.bat': version,
    'README.md': version,
    '처음 읽어주세요.txt': version,
    NOTICE: version,
    LICENSE: version,
  };
}

/** 업그레이드가 백업 폴더에 남기는 기록, 1.7.1 까지의 목록 */
const JOURNAL = 'upgrade-journal.txt';
const OLD_LIST = 'upgrade-items.txt';
/** 바꾸는 항목(releaseFiles 의 맨 위 이름) */
const ITEMS = [...new Set(Object.keys(releaseFiles('')).map((f) => f.split('/')[0]!))];

interface Options {
  /** 가짜 서비스의 동작: behave[버전] = 'ok' | 'silent'(켜졌지만 답 없음) | 'crash' | 'as <버전>'(다른 버전으로 답함) | 'html'(다른 프로그램처럼 답함) */
  control?: { behave?: Record<string, string>; neverStops?: boolean; restartOnStop?: boolean; lockWork?: boolean; killWhenParked?: boolean };
  installed?: boolean;
  running?: boolean;
  /** config.json 의 dataDir 을 설치 폴더 밖의 절대 경로로 */
  dataOutside?: boolean;
  /** config.json 의 port 대신 서비스 설정(xml)의 PORT 로 */
  portInXml?: boolean;
  config?: (port: number, dataDir: string) => string;
  noDb?: boolean;
  /** 서비스 파일 이름을 기본(qaevidence-service)이 아닌 것으로 */
  serviceBase?: string;
}

interface Fixture {
  dir: string;
  root: string;
  data: string;
  port: number;
  zip: string;
  run(args: string[]): Promise<{ code: number | null; out: string }>;
  /** 업그레이드 한 번. waitSec: 새 버전의 응답을 기다리는 최대 초 */
  upgrade(waitSec?: number): Promise<{ code: number | null; out: string }>;
  rollback(backup: string, waitSec?: number): Promise<{ code: number | null; out: string }>;
  /** 서비스 프로그램이 받은 명령과 서버가 켜진 기록 */
  calls(): string[];
  backups(): string[];
  /** 남아 있는 임시 폴더 */
  leftovers(): string[];
}

const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => {
  // 시험마다 폴더와 포트가 다르다. 서비스가 멈추는 시간(각 300ms)이 쌓이지 않게 함께 정리한다.
  await Promise.all(cleanups.splice(0).map((f) => f()));
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** 설치 루트에서 앱이 바꾸면 안 되는 것과 바꾸는 것을 한 번에 견줄 수 있게: 상대 경로 → 내용 */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(root, p).split(path.sep).join('/').normalize('NFC');
      if (e.isDirectory()) {
        if (!rel.startsWith('_upgrade_backup_') && rel !== 'data') walk(p);
      } else out[rel] = read(p);
    }
  };
  walk(root);
  return out;
}

/** 1.7.1 이 서비스로 깔린 설치 폴더와 1.7.2 zip. 경로에 공백, 한글, 괄호가 있다 */
async function fixture(o: Options = {}): Promise<Fixture> {
  // native: Windows 의 임시 폴더가 8.3 이름(C:\\Users\\RUNNER~1)이어도 긴 이름으로(스크립트가 적는 자료 폴더와 견주려고)
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ps1-')));
  const root = path.join(dir, '웹 바인더 (검사실)');
  const serviceExe = SERVICE_EXE.replace('qaevidence-service', o.serviceBase ?? 'qaevidence-service');
  const data = o.dataOutside ? path.join(dir, '자료 폴더') : path.join(root, 'data');
  const stub = path.join(dir, 'stub');
  const port = await freePort();
  fs.mkdirSync(stub);
  fs.mkdirSync(data, { recursive: true });
  for (const [f, text] of Object.entries(releaseFiles('1.7.1'))) write(path.join(root, f), text);
  const cfg = o.config ?? ((p: number, d: string) => JSON.stringify({ port: p, dataDir: d, maxPdfMB: 200 }));
  write(path.join(root, 'config.json'), cfg(o.portInXml ? 1 : port, o.dataOutside ? data : './data'));
  write(
    path.join(root, serviceExe.replace(/\.[^.]+$/, '.xml')),
    `<?xml version="1.0" encoding="UTF-8"?>\n<service>\n  <id>qaevidence</id>\n  <name>인증 근거자료 웹 바인더</name>\n  <env name="NODE_ENV" value="production"/>\n${o.portInXml ? `  <env name="PORT" value="${port}"/>\n` : ''}</service>\n`,
  );
  if (!o.noDb) {
    write(path.join(data, 'app.db'), 'db');
    write(path.join(data, 'app.db-wal'), 'wal');
    write(path.join(data, 'app.db-shm'), 'shm');
  }
  write(path.join(data, 'files', 'aa', 'original.pdf'), '원본');
  write(path.join(stub, 'winsw.mjs'), WINSW_STUB);
  write(path.join(stub, 'service.mjs'), SERVICE_STUB);
  write(path.join(stub, 'control.json'), JSON.stringify(o.control ?? {}));
  if (o.installed !== false) write(path.join(stub, 'installed'), '');
  const svc = path.join(root, serviceExe);
  write(
    svc,
    onWindows
      ? `@"${process.execPath}" "%QAE_STUB_DIR%\\winsw.mjs" "%~f0" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$QAE_STUB_DIR/winsw.mjs" "$0" "$@"\n`,
  );
  fs.chmodSync(svc, 0o755);
  const name = 'cert-web-binder-1.7.2-win32-x64';
  const zip = path.join(dir, '새 릴리스', `${name}.zip`);
  fs.mkdirSync(path.dirname(zip));
  const files = { ...releaseFiles('1.7.2'), 'THIRD_PARTY_LICENSES.txt': '1.7.2 에서 새로 생긴 파일' };
  makeZip(zip, Object.fromEntries(Object.entries(files).map(([f, t]) => [`${name}/${f}`, t])));

  const env = { ...process.env, QAE_STUB_DIR: stub };
  const running = (): boolean => fs.existsSync(path.join(stub, 'running'));
  cleanups.push(async () => {
    write(path.join(stub, 'kill'), '');
    for (let i = 0; i < 100 && running(); i++) await sleep(50);
    spawnSync(onWindows ? 'attrib' : 'chmod', onWindows ? ['-r', dir, '/s'] : ['-R', 'u+rwX', dir], { stdio: 'ignore' });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  if (o.installed !== false && o.running !== false) {
    spawnSync(process.execPath, [path.join(stub, 'winsw.mjs'), svc, 'start'], { env });
    fs.rmSync(path.join(stub, 'calls.log'));
  }

  const fx: Fixture = {
    dir,
    root,
    data,
    port,
    zip,
    run(args) {
      return new Promise((resolve, reject) => {
        const full = ['-NoProfile', ...(onWindows ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', script, ...args];
        let child: ChildProcess;
        if (onWindows) {
          // 한글 출력을 UTF-8 로 받으려고 콘솔 코드 페이지를 먼저 바꾼다
          const q = (s: string): string => `"${s}"`;
          child = spawn('cmd.exe', ['/d', '/s', '/c', `"chcp 65001 >nul & ${shell} ${full.map(q).join(' ')}"`], {
            cwd: dir,
            env,
            windowsVerbatimArguments: true,
          });
        } else child = spawn(shell, full, { cwd: dir, env });
        const chunks: Buffer[] = [];
        child.stdout?.on('data', (d: Buffer) => chunks.push(d));
        child.stderr?.on('data', (d: Buffer) => chunks.push(d));
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf8') }));
      });
    },
    upgrade: (waitSec = 30) => fx.run(['-InstallRoot', root, '-ReleaseZip', zip, '-ServiceExe', serviceExe, '-HealthTimeoutSec', String(waitSec)]),
    rollback: (backup, waitSec = 30) =>
      fx.run(['-InstallRoot', root, '-RollbackFrom', backup, '-ServiceExe', serviceExe, '-HealthTimeoutSec', String(waitSec)]),
    calls: () => (fs.existsSync(path.join(stub, 'calls.log')) ? read(path.join(stub, 'calls.log')).trim().split('\n') : []),
    backups: () => fs.readdirSync(root).filter((n) => n.startsWith('_upgrade_backup_')).map((n) => path.join(root, n)),
    leftovers: () => fs.readdirSync(root).filter((n) => n.startsWith('_upgrade_work_')),
  };
  return fx;
}

/** 폴더 하나를 옮길 수 없게 한다: POSIX 는 쓰기 금지(다른 폴더로 옮기려면 그 폴더의 쓰기 권한이 필요), Windows 는 작업 폴더로 잡기 */
function lock(folder: string): () => void {
  if (onWindows) {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 90000)'], { cwd: folder, stdio: 'ignore' });
    return () => void holder.kill();
  }
  fs.chmodSync(folder, 0o555);
  return () => fs.chmodSync(folder, 0o755);
}

/** upgrade.ps1 이 화면에 알려 준 되돌리기 명령의 인자(powershell … -File 뒤): 사용자가 그대로 붙여 넣는 것과 같게 */
function printedCommand(out: string): string[] {
  const line = /powershell -NoProfile -ExecutionPolicy Bypass -File (.+)$/m.exec(out)?.[1] ?? '';
  const args = [...line.trim().matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '');
  expect(args[0]).toBe(script);
  return args.slice(1);
}

/** upgrade.ps1 이 알려 준 Add-Content 명령을 PowerShell 창에 그대로 붙여 넣은 것처럼 실행한다 */
function runPrintedNote(out: string): void {
  const line = /^\s*(Add-Content -LiteralPath .+?)\s*$/m.exec(out)?.[1] ?? '';
  expect(line).toContain('data-dir=');
  const r = spawnSync(shell, ['-NoProfile', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')], { encoding: 'utf8' });
  expect(r.status, `${line}\n${r.stdout}${r.stderr}`).toBe(0);
}

/** 1.7.0 에서 1.7.1 로 끝까지 올린 업그레이드가 남긴 백업(이 스크립트가 만드는 모양) */
function completeBackup(fx: Fixture, dir: string): string {
  for (const [f, t] of Object.entries(releaseFiles('1.7.0'))) write(path.join(dir, f), t);
  write(path.join(dir, 'data', 'app.db'), 'db-1.7.0');
  const lines = [`data-dir=${fx.data}`, 'kept=data', ...ITEMS.flatMap((i) => [`moving=${i}`, `kept=${i}`]), 'complete=1.7.1', ''];
  write(path.join(dir, JOURNAL), lines.join('\r\n'));
  return dir;
}

/** 같은 포트의 다른 프로그램. 닫는 일은 시험이 끝날 때 */
async function otherProgram(port: number, body: string, type = 'application/json'): Promise<void> {
  const s = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': type }).end(body));
  await new Promise<void>((r) => s.listen(port, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => {
    s.closeAllConnections();
    s.close(() => r());
  }));
}

const health = async (port: number): Promise<unknown> => (await fetch(`http://127.0.0.1:${port}/api/health`)).json();

const suite = describe.skipIf(!canRun).concurrent;

suite('PowerShell 문법', { timeout: 60_000 }, () => {
  it('packaging 의 .ps1 을 모두 오류 없이 읽는다', ({ expect }) => {
    const files = [script, ...fs.readdirSync(path.join(repoRoot, 'packaging', 'ci')).filter((n) => n.endsWith('.ps1')).map((n) => path.join(repoRoot, 'packaging', 'ci', n))];
    expect(files.length).toBeGreaterThan(1);
    const parse = files.map((f) => `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${f}', [ref]$null, [ref]$e); $e | ForEach-Object { "$($_.Extent.File):$($_.Extent.StartLineNumber) $($_.Message)" }`);
    const r = spawnSync(shell, ['-NoProfile', '-Command', parse.join('\n')], { encoding: 'utf8' });
    expect(`${r.stdout}${r.stderr}`.trim()).toBe('');
    expect(r.status).toBe(0);
  });
});

suite('upgrade.ps1 업그레이드', { timeout: 120_000 }, () => {
  it('성공: 종료 코드 0, 새 파일, config.json 과 자료는 그대로, 바꾸기 전 파일과 DB 사본', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('[업그레이드] 완료. 새 버전(1.7.2)');
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.2' });
    const after = tree(fx.root);
    expect(after['config.json']).toBe(before['config.json']);
    expect(after['qaevidence-service.xml']).toBe(before['qaevidence-service.xml']);
    for (const [f, t] of Object.entries(releaseFiles('1.7.2'))) expect(after[f.normalize('NFC')], f).toBe(t);
    expect(after['THIRD_PARTY_LICENSES.txt']).toContain('새로 생긴');
    expect(read(path.join(fx.data, 'files', 'aa', 'original.pdf'))).toBe('원본');
    // 백업: 이전 파일, DB 세 파일, 목록. 임시 폴더는 남기지 않는다
    expect(fx.backups()).toHaveLength(1);
    const backup = fx.backups()[0]!;
    for (const [f, t] of Object.entries(releaseFiles('1.7.1'))) expect(read(path.join(backup, f)), f).toBe(t);
    expect(read(path.join(backup, 'data', 'app.db'))).toBe('db|1.7.1'); // 멈춘 뒤의 DB
    expect(read(path.join(backup, 'data', 'app.db-wal'))).toBe('wal');
    expect(read(path.join(backup, 'data', 'app.db-shm'))).toBe('shm');
    const lines = read(path.join(backup, JOURNAL)).trim().split('\r\n');
    expect(lines[0]).toBe(`data-dir=${fx.data}`);
    expect(lines.filter((l) => l.startsWith('kept=')).sort()).toEqual(['data', ...ITEMS].map((i) => `kept=${i}`).sort());
    expect(lines.filter((l) => l.startsWith('new='))).toEqual(['new=THIRD_PARTY_LICENSES.txt']);
    expect(lines.at(-1)).toBe('complete=1.7.2');
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.2');
    expect(fx.leftovers()).toEqual([]);
  });

  it('새 버전이 켜졌지만 답하지 않으면 실패(1)로 끝내고, 알려 준 명령을 그대로 붙여 넣으면 이전 버전으로 돌아간다', async ({ expect }) => {
    const fx = await fixture({ control: { behave: { '1.7.2': 'silent' } } });
    const r = await fx.upgrade(6);
    expect(r.code, r.out).toBe(1);
    expect(r.out).not.toContain('완료');
    expect(r.out).toContain('응답하지 않습니다');
    expect(r.out).toContain('답이 없음');
    const args = printedCommand(r.out);
    expect(args).toEqual(expect.arrayContaining(['-InstallRoot', fx.root, '-RollbackFrom', fx.backups()[0]]));
    const back = await fx.run(args);
    expect(back.code, back.out).toBe(0);
    expect(back.out).toContain('[되돌리기] 완료');
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('켠 뒤에 다른 프로그램이나 다른 버전이 답하면 성공으로 보지 않고, 무엇이 답했는지 알린다', async ({ expect }) => {
    const cases: Array<[string, string]> = [
      ['html', '이 앱이 아닌 프로그램'],
      ['as 1.7.0', '다른 버전(1.7.0)'],
    ];
    await Promise.all(cases.map(async ([how, text]) => {
      const fx = await fixture({ control: { behave: { '1.7.2': how } } });
      const r = await fx.upgrade(6);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('응답하지 않습니다');
      expect(r.out).toContain(text);
      expect(r.out).not.toContain('완료');
    }));
  });

  it('서비스 파일 이름이 기본과 다르면 알려 주는 명령에도 -ServiceExe 를 넣는다', async ({ expect }) => {
    const fx = await fixture({ serviceBase: 'binder-service', control: { behave: { '1.7.2': 'silent' } } });
    const r = await fx.upgrade(6);
    expect(r.code, r.out).toBe(1);
    expect(printedCommand(r.out).join(' ')).toMatch(/-ServiceExe binder-service\.(exe|cmd)$/);
    expect(r.out).toContain('binder-service.err.log');
  });
});

suite('upgrade.ps1 도중에 문제가 생겨도 이전 상태로 돌아가고 서비스를 멈춘 채 두지 않는다', { timeout: 120_000 }, () => {
  it('바꾸지 못하는 항목이 있으면 이전 파일로 되돌리고 이전 버전으로 다시 켠다', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const unlock = lock(path.join(fx.root, 'web'));
    const r = await fx.upgrade();
    unlock();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('바꾸기 전의 파일로 되돌리고');
    expect(r.out).toContain('실행하기 전 그대로');
    expect(r.out).not.toContain('완료');
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
    // 쓸 수 없는 백업은 되돌리기가 받지 않는다
    const back = await fx.rollback(fx.backups()[0]!);
    expect(back.code, back.out).toBe(1);
    expect(back.out).toContain('업그레이드 백업 폴더가 아닙니다');
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('임시 폴더를 지우지 못해도(백신이 잡고 있음) 새 버전을 켜고 끝까지 간다', async ({ expect }) => {
    const fx = await fixture({ control: { lockWork: true } });
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('[업그레이드] 완료');
    expect(r.out).toContain('임시 폴더를 다 지우지 못했습니다');
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.2' });
  });

  it.skipIf(onWindows)('DB 사본을 남기지 못하면 아무것도 바꾸지 않고 이전 버전으로 다시 켠다', async ({ expect }) => {
    const fx = await fixture();
    fs.chmodSync(path.join(fx.data, 'app.db-wal'), 0o000);
    const before = tree(fx.root);
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(1);
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('되돌리다 막혀도 되돌리기 전 상태(새 버전, 지금 DB)로 다시 켜고, 원인을 없앤 뒤 같은 명령이 된다', async ({ expect }) => {
    const fx = await fixture();
    const old = tree(fx.root);
    expect((await fx.upgrade()).code).toBe(0);
    const before = tree(fx.root);
    const backup = fx.backups()[0]!;
    const unlock = lock(path.join(fx.root, 'node_modules'));
    const r = await fx.rollback(backup);
    unlock();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('실행하기 전 그대로');
    expect(tree(fx.root)).toEqual(before);
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.2|1.7.2');
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.2' });
    // 끊긴 되돌리기로 남지 않는다: 다음 업그레이드를 막지 않게
    expect(read(path.join(backup, JOURNAL)).trim().split('\r\n').at(-1)).toBe('complete=1.7.2');
    const again = await fx.rollback(backup);
    expect(again.code, again.out).toBe(0);
    expect(tree(fx.root)).toEqual(old);
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.1');
  });

  // Windows 의 스텁은 .cmd 라 부모가 upgrade.ps1 이 아니다: 죽이는 시험은 POSIX 에서만
  it.skipIf(onWindows)('실행 엔진을 치운 직후 창이 닫혀도, 다시 올리려 하면 되돌리는 명령을 알려 주고 그 명령으로 돌아온다', async ({ expect }) => {
    const fx = await fixture({ control: { killWhenParked: true } });
    const before = tree(fx.root);
    const cut = await fx.upgrade();
    expect(cut.code, cut.out).not.toBe(0);
    expect(fs.existsSync(path.join(fx.root, 'runtime'))).toBe(false);
    write(path.join(fx.dir, 'stub', 'control.json'), '{}');
    const again = await fx.upgrade();
    expect(again.code, again.out).toBe(1);
    expect(again.out).toContain('도중에 끊긴 설치 폴더');
    const back = await fx.run(printedCommand(again.out));
    expect(back.code, back.out).toBe(0);
    expect(back.out).toContain('DB 사본이 없어');
    expect(fx.leftovers()).toEqual([]); // 끊긴 실행이 남긴 임시 폴더까지 치운다
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.1');
  });

  it('몇 항목만 바꾸고 끊긴 설치 폴더도 되돌리기로 이전 버전이 된다', async ({ expect }) => {
    const fx = await fixture({ running: false });
    const before = tree(fx.root);
    const backup = path.join(fx.root, '_upgrade_backup_20261221-090000');
    fs.mkdirSync(backup);
    for (const item of ['runtime', 'server', 'web']) {
      fs.renameSync(path.join(fx.root, item), path.join(backup, item));
    }
    write(path.join(backup, 'data', 'app.db'), 'db');
    // 백업에 남기는 것이 항목 이름만 적은 목록에서 기록(옮기기 전과 뒤, 자료 폴더)으로 바뀌었다
    write(path.join(backup, JOURNAL), [`data-dir=${fx.data}`, 'moving=runtime', 'kept=runtime', 'kept=data', 'moving=server', 'kept=server', 'moving=web', 'kept=web', ''].join('\r\n'));
    write(path.join(fx.root, 'server', 'package.json'), pkg('1.7.2'));
    write(path.join(fx.root, 'web', 'dist', 'half.js'), '복사하다 끊김');
    const r = await fx.rollback(backup);
    expect(r.code, r.out).toBe(0);
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('폴더를 옮긴 바로 뒤에 끊겨 옮겼다는 줄이 없어도 그 폴더를 잃지 않고, 옮기기 전에 끊긴 것은 그대로 둔다', async ({ expect }) => {
    for (const moved of [true, false]) {
      const fx = await fixture({ running: false });
      const before = tree(fx.root);
      const backup = path.join(fx.root, '_upgrade_backup_20261221-090000');
      fs.mkdirSync(backup);
      for (const item of moved ? ['runtime', 'server'] : ['runtime']) fs.renameSync(path.join(fx.root, item), path.join(backup, item));
      write(path.join(backup, 'data', 'app.db'), 'db');
      write(path.join(backup, JOURNAL), [`data-dir=${fx.data}`, 'moving=runtime', 'kept=runtime', 'kept=data', 'moving=server', ''].join('\r\n'));
      const again = await fx.upgrade();
      expect(again.code, again.out).toBe(1);
      expect(again.out).toContain('도중에 끊긴 설치 폴더');
      const back = await fx.run(printedCommand(again.out));
      expect(back.code, back.out).toBe(0);
      expect(tree(fx.root)).toEqual(before);
      expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
      // 끊긴 업그레이드를 되돌리는 데 쓴 백업은 나중의 설치본과 짝이 맞지 않는다
      const twice = await fx.rollback(backup);
      expect(twice.code, twice.out).toBe(1);
      expect(twice.out).toContain('이미 쓴 백업');
    }
  });

  it('바꾸다 실패한 뒤 제자리로 돌리지도 못하면 되돌리는 명령을 알려 주고, 원인을 없앤 뒤 그 명령으로 돌아온다', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const server = path.join(fx.root, 'server');
    const replaced = (): boolean => fs.existsSync(path.join(server, 'package.json')) && read(path.join(server, 'package.json')).includes('1.7.2');
    const unlockWeb = lock(path.join(fx.root, 'web'));
    const running = fx.upgrade();
    // web 을 옮기려고 몇 초 되풀이하는 동안, 방금 넣은 새 server 도 치울 수 없게 한다
    for (let i = 0; i < 3000 && !replaced(); i++) await sleep(20);
    const unlockServer = lock(server);
    const r = await running;
    unlockWeb();
    unlockServer();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('이전 파일로 다 되돌리지 못했습니다');
    const back = await fx.run(printedCommand(r.out));
    expect(back.code, back.out).toBe(0);
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('되돌리기가 도중에 끊긴 설치 폴더에 올리려 하면 되돌리는 명령을 알려 준다', async ({ expect }) => {
    const fx = await fixture({ running: false });
    const backup = completeBackup(fx, path.join(fx.root, '_upgrade_backup_20261220-090000'));
    fs.appendFileSync(path.join(backup, JOURNAL), 'rolling-back=20261221-090000\r\n');
    fs.rmSync(path.join(fx.root, 'runtime'), { recursive: true });
    write(path.join(fx.root, 'server', 'package.json'), pkg('1.7.0'));
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('도중에 끊긴 설치 폴더');
    expect(fx.calls()).not.toContain('stop');
    const back = await fx.run(printedCommand(r.out));
    expect(back.code, back.out).toBe(0);
    const after = tree(fx.root);
    for (const [f, t] of Object.entries(releaseFiles('1.7.0'))) expect(after[f.normalize('NFC')], f).toBe(t);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.0' });
  });
});

suite('upgrade.ps1 이 서비스를 멈추기 전에 거절하는 것', { timeout: 120_000 }, () => {
  /** 아무것도 바꾸지 않았고 서비스가 계속 켜져 있는가 */
  async function expectUntouched(fx: Fixture, before: Record<string, string>): Promise<void> {
    expect(fx.calls()).not.toContain('stop');
    expect(tree(fx.root)).toEqual(before);
    expect(fx.backups()).toEqual([]);
    expect(fx.leftovers()).toEqual([]);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  }

  it('구성이 다른 zip, 다른 운영체제용 zip(runtime\\node.exe 없음), 없는 zip, 깨진 zip', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const zip = (name: string, entries: Record<string, string>): string => {
      const f = path.join(fx.dir, name);
      makeZip(f, entries);
      return f;
    };
    const linux: Record<string, string> = { ...releaseFiles('1.7.2'), 'runtime/node': 'linux' };
    delete linux['runtime/node.exe'];
    const part = Object.entries(releaseFiles('1.7.2')).filter(([f]) => !/^(server\/src|web|node_modules\/(better-sqlite3|tsx))\//.test(f));
    const broken = path.join(fx.dir, 'broken.zip');
    fs.writeFileSync(broken, fs.readFileSync(fx.zip).subarray(0, 900));
    const cases: Array<[string, string]> = [
      [zip('flat.zip', releaseFiles('1.7.2')), '릴리스 zip 의 구성이 예상과 다릅니다'], // 풀린 폴더가 한 겹 없음
      [zip('other.zip', { 'source/README.md': 'x', 'source/server.txt': 'x' }), '릴리스 zip 의 구성이 예상과 다릅니다'],
      [zip('linux.zip', Object.fromEntries(Object.entries(linux).map(([f, t]) => [`cert/${f}`, t]))), '(없음: runtime\\node.exe)'],
      [zip('part.zip', Object.fromEntries(part.map(([f, t]) => [`cert/${f}`, t]))), '(없음: server\\src\\index.ts, web\\dist\\index.html, node_modules\\better-sqlite3, node_modules\\tsx)'],
      [path.join(fx.dir, '없는 파일.zip'), '릴리스 zip 파일이 없습니다'],
      [broken, '릴리스 zip 을 풀지 못했습니다'],
    ];
    for (const [file, text] of cases) {
      const r = await fx.run(['-InstallRoot', fx.root, '-ReleaseZip', file, '-ServiceExe', SERVICE_EXE]);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain(text);
    }
    await expectUntouched(fx, before);
  });

  it('DB 를 찾지 못하거나 config.json 을 읽지 못함(사본 없이 바꾸지 않는다)', async ({ expect }) => {
    const noDb = await fixture({ noDb: true });
    const before = tree(noDb.root);
    const r = await noDb.upgrade();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('DB 파일을 찾지 못했습니다');
    await expectUntouched(noDb, before);
    // 서버도 이런 config.json 으로는 뜨지 않는다(config.ts)
    const bad = await fixture({ dataOutside: true });
    const badBefore = tree(bad.root);
    const texts: Array<string | Buffer> = [
      `{"port": ${bad.port}, "dataDir": "D:\\data"}`, // JSON 에서는 \\ 로 써야 한다
      '{"dataDir": "D:\\binder"}', // \b 는 제어 문자로 읽힌다
      '{"dataDir": null}',
      '["./data"]',
      Buffer.concat([Buffer.from('{"dataDir": "./data", "memo": "'), Buffer.from([0xc0, 0xda]), Buffer.from('"}')]), // ANSI 로 저장한 한글
    ];
    for (const text of texts) {
      fs.writeFileSync(path.join(bad.root, 'config.json'), text);
      const b = await bad.upgrade();
      expect(b.code, b.out).toBe(1);
      expect(b.out).toContain('config.json 을 읽지 못했습니다');
    }
    write(path.join(bad.root, 'config.json'), badBefore['config.json']!);
    await expectUntouched(bad, badBefore);
  });

  it('자료 폴더가 바꾸거나 치우는 폴더와 겹침(설치 폴더 자체, 링크로 이어 둔 것 포함): 업그레이드도 되돌리기도 옮기는 방법을 알려 주고 거절한다', async ({ expect }) => {
    const cases: Array<[string, string, (root: string, dir: string) => void]> = [
      ['server/data', './server/data', () => {}],
      ['docs/data', '../웹 바인더 (검사실)/docs/data', () => {}],
      ['web/data', '../link', (root, dir) => fs.symlinkSync(path.join(root, 'web', 'data'), path.join(dir, 'link'), 'junction')],
      ['.', '.', () => {}],
      ['_upgrade_backup_20261101-090000/data', './_upgrade_backup_20261101-090000/data', () => {}],
      // Windows 의 경로는 대소문자를 가리지 않는다
      ...(onWindows ? [['server/data', './SERVER/Data', () => {}] as [string, string, () => void]] : []),
    ];
    for (const [where, dataDir, prepare] of cases) {
      const fx = await fixture({ running: false });
      const to = path.resolve(fx.root, where);
      fs.mkdirSync(to, { recursive: true });
      for (const f of ['app.db', 'app.db-wal', 'app.db-shm']) fs.renameSync(path.join(fx.data, f), path.join(to, f));
      fs.rmSync(fx.data, { recursive: true });
      prepare(fx.root, fx.dir);
      write(path.join(fx.root, 'config.json'), JSON.stringify({ port: fx.port, dataDir }));
      const backup = path.join(fx.dir, '_upgrade_backup_20261220-090000');
      for (const [f, t] of Object.entries(releaseFiles('1.7.0'))) write(path.join(backup, f), t);
      write(path.join(backup, 'upgrade-items.txt'), 'runtime\r\nserver\r\nweb\r\nnode_modules\r\npackage.json\r\n');
      const before = tree(fx.root);
      for (const run of [() => fx.upgrade(6), () => fx.rollback(backup, 6)]) {
        const r = await run();
        expect(r.code, r.out).toBe(1);
        expect(r.out).toContain('자료 폴더가 업그레이드로 바꾸거나 치우는 곳과 겹쳐서 멈췄습니다');
        expect(r.out).toContain('config.json 의 dataDir 을 바꿉니다: "dataDir": "');
        // 설치 폴더 자체는 통째로 옮기게 하지 않는다
        expect(r.out.includes('Move-Item')).toBe(where !== '.');
        expect(fx.calls()).not.toContain('stop');
        expect(tree(fx.root)).toEqual(before);
        expect(read(path.join(to, 'app.db'))).toBe('db');
      }
    }
  });

  it('설치 폴더 밖으로 이어 둔 data 링크와 이름만 비슷한 이웃 폴더는 겹친 것이 아니다', async ({ expect }) => {
    for (const how of ['링크', '이웃']) {
      const fx = await fixture({ running: false });
      const real = how === '링크' ? path.join(fx.dir, 'disk2') : path.join(fx.root, 'server-data');
      fs.renameSync(fx.data, real);
      if (how === '링크') fs.symlinkSync(real, fx.data, 'junction');
      else write(path.join(fx.root, 'config.json'), JSON.stringify({ port: fx.port, dataDir: './server-data' }));
      const r = await fx.upgrade();
      expect(r.code, r.out).toBe(0);
      expect(read(path.join(real, 'app.db'))).toBe('db|1.7.2');
      expect(read(path.join(fx.backups()[0]!, 'data', 'app.db'))).toBe('db');
    }
  });

  it('-ReleaseZip 과 -RollbackFrom 을 둘 다 주거나 둘 다 뺌, 없는 설치 폴더, \\ 로 끝나 뒤의 인자가 붙은 경로', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const svc = ['-ServiceExe', SERVICE_EXE];
    const cases: Array<[string[], string]> = [
      [['-InstallRoot', fx.root, ...svc], '하나만 지정하세요'],
      [['-InstallRoot', fx.root, ...svc, '-ReleaseZip', fx.zip, '-RollbackFrom', fx.dir], '하나만 지정하세요'],
      [['-InstallRoot', path.join(fx.dir, '없는 폴더'), ...svc, '-ReleaseZip', fx.zip], '설치 폴더가 없습니다'],
      [['-InstallRoot', fx.root, '-ReleaseZip', fx.zip, '-ServiceExe', 'other.exe'], '서비스 실행 파일이 없습니다'],
    ];
    // cmd.exe 를 거치는 Windows 실행에서는 따옴표가 든 인자를 만들 수 없다
    if (!onWindows) cases.push([['-InstallRoot', `${fx.root}" -ReleaseZip ${fx.zip}`], '경로 끝의 \\ 를 빼고']);
    for (const [args, text] of cases) {
      const r = await fx.run(args);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain(text);
    }
    await expectUntouched(fx, before);
  });

  it('서비스를 멈춘 뒤에도 같은 포트에서 답하는 프로그램이 있음(창으로 켠 start-windows.bat, 다른 프로그램): 업그레이드도 되돌리기도 파일을 바꾸지 않는다', async ({ expect }) => {
    const cases: Array<[string, string, string]> = [
      ['{"ok":true,"version":"1.7.1"}', 'application/json', '웹 바인더(1.7.1)'],
      ['<html>다른 프로그램</html>', 'text/html; charset=utf-8', '다른 프로그램'],
    ];
    await Promise.all(cases.map(async ([body, type, text]) => {
      const fx = await fixture({ running: false });
      const before = tree(fx.root);
      // 자료 폴더의 기록과 DB 사본이 없는 백업은 이제 서비스를 멈추기 전에 거절하므로, 온전한 백업으로 본다
      const backup = completeBackup(fx, path.join(fx.dir, '_upgrade_backup_20261220-090000'));
      await otherProgram(fx.port, body, type);
      for (const run of [() => fx.upgrade(6), () => fx.rollback(backup, 6)]) {
        const r = await run();
        expect(r.code, r.out).toBe(1);
        expect(r.out).toContain('서비스를 멈췄는데도');
        expect(r.out).toContain(text);
        expect(r.out).toContain('start-windows.bat');
        expect(tree(fx.root)).toEqual(before);
        expect([...fx.backups(), ...fx.leftovers()]).toEqual([]);
        expect(fx.calls()).not.toContain('start'); // 멈춰 있던 서비스는 멈춘 채 둔다
      }
      expect(read(path.join(backup, JOURNAL))).not.toContain('rolling-back');
    }));
  });

  it('1.7.1 까지의 스크립트가 끊긴 설치 폴더(배포 파일이 든 백업에 목록이 없음), 핵심 항목이 없는 설치 폴더', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const backup = path.join(fx.root, '_upgrade_backup_20261220-090000');
    write(path.join(backup, 'runtime', 'node.exe'), 'node 1.7.0');
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('도중에 끊긴 설치 폴더');
    expect(r.out).toContain(backup);
    expect(r.out).not.toContain('-RollbackFrom'); // 기록이 없어 되돌리기는 받지 않는다
    expect(r.out).toContain('이 백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 실행하세요'); // 그 뒤로 써 왔을 때
    fs.rmSync(backup, { recursive: true });
    fs.renameSync(path.join(fx.root, 'web'), path.join(fx.dir, 'web'));
    const n = await fx.upgrade();
    expect(n.code, n.out).toBe(1);
    expect(n.out).toContain('설치 폴더에 web 이(가) 없습니다');
    fs.renameSync(path.join(fx.dir, 'web'), path.join(fx.root, 'web'));
    await expectUntouched(fx, before);
  });

  it('서비스로 등록되지 않은 설치 폴더', async ({ expect }) => {
    const fx = await fixture({ installed: false });
    const before = tree(fx.root);
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('서비스로 등록되어 있지 않습니다');
    expect(fx.calls()).toEqual(['status']);
    expect(tree(fx.root)).toEqual(before);
    expect([...fx.backups(), ...fx.leftovers()]).toEqual([]);
  });
});

suite('upgrade.ps1 되돌리기', { timeout: 150_000 }, () => {
  it('같은 백업으로 두 번 되돌려도 이전 버전, 업그레이드 직전 DB, 백업이 그대로 남는다', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    expect((await fx.upgrade()).code).toBe(0);
    const backup = fx.backups()[0]!;
    for (const round of [1, 2]) {
      const r = await fx.rollback(backup);
      expect(r.code, `${round}번째\n${r.out}`).toBe(0);
      expect(r.out).toContain('[되돌리기] 완료');
      expect(tree(fx.root)).toEqual(before); // 1.7.2 에서 새로 생긴 파일도 사라진다
      expect(fx.leftovers()).toEqual([]);
      expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
      expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.1');
      expect(read(path.join(fx.data, 'app.db-wal'))).toBe('wal');
      expect(read(path.join(backup, 'server', 'package.json'))).toContain('1.7.1');
      expect(read(path.join(backup, 'data', 'app.db'))).toBe('db|1.7.1');
    }
    // 되돌린 뒤 다시 올릴 수 있다
    const again = await fx.upgrade();
    expect(again.code, again.out).toBe(0);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.2' });
  });

  it('되돌리기 직전의 DB 를 지우지 않고 백업 폴더에 남긴다(업그레이드 뒤에 입력한 내용)', async ({ expect }) => {
    const fx = await fixture();
    expect((await fx.upgrade()).code).toBe(0);
    fs.appendFileSync(path.join(fx.data, 'app.db'), '|업그레이드 뒤 입력');
    const backup = fx.backups()[0]!;
    const r = await fx.rollback(backup);
    expect(r.code, r.out).toBe(0);
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.1');
    const kept = fs.readdirSync(backup).filter((n) => n.startsWith('data-before-rollback-'));
    expect(kept).toHaveLength(1);
    expect(read(path.join(backup, kept[0]!, 'app.db'))).toBe('db|1.7.1|1.7.2|업그레이드 뒤 입력');
    expect(r.out).toContain(kept[0]!);
  });

  it('새 버전이 켜지다 죽기를 되풀이해도(onfailure 재시작 예약) 파일과 DB 가 섞인 채로는 켜지지 않는다', async ({ expect }) => {
    const fx = await fixture({ control: { behave: { '1.7.2': 'crash' }, restartOnStop: true } });
    const r = await fx.upgrade(6);
    expect(r.code, r.out).toBe(1);
    const mark = fx.calls().length;
    const back = await fx.rollback(fx.backups()[0]!);
    expect(back.code, back.out).toBe(0);
    const during = fx.calls().slice(mark);
    expect(during).toContain('(cannot start)'); // 되돌리는 동안 실제로 켜려고 했다
    expect(during.filter((l) => l.includes('mixed'))).toEqual([]);
    expect(during.filter((l) => l === '(server 1.7.1)')).toHaveLength(1);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.1');
  });

  it('되돌린 뒤 이전 버전이 답하지 않으면 실패로 끝낸다', async ({ expect }) => {
    const fx = await fixture({ control: { behave: { '1.7.1': 'silent' } }, running: false });
    expect((await fx.upgrade()).code).toBe(0);
    const r = await fx.rollback(fx.backups()[0]!, 6);
    expect(r.code, r.out).toBe(1);
    expect(r.out).not.toContain('완료');
    expect(r.out).toContain('이전 버전이 응답하지 않습니다');
  });

  it('1.7.1 까지의 되돌리기가 비워 놓은 백업, 모르는 항목이 든 목록, 백업이 아닌 폴더는 서비스를 멈추기 전에 거절한다', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const used = path.join(fx.root, '_upgrade_backup_20261101-090000');
    write(path.join(used, 'upgrade-items.txt'), '\uFEFFruntime\r\nserver\r\nweb\r\nnode_modules\r\npackage.json\r\n');
    write(path.join(used, 'data', 'app.db'), 'old');
    const strange = path.join(fx.root, '_upgrade_backup_20261102-090000');
    for (const [f, t] of Object.entries(releaseFiles('1.7.0'))) write(path.join(strange, f), t);
    write(path.join(strange, 'upgrade-items.txt'), 'server\r\n..\\..\\중요한 폴더\r\nconfig.json\r\n');
    const cases: Array<[string, string]> = [
      [used, '되돌릴 파일이 남아 있지 않습니다'],
      [strange, '모르는 항목'],
      [path.join(fx.dir, '새 릴리스'), '업그레이드 백업 폴더가 아닙니다'],
      [path.join(fx.dir, '없는 폴더'), '백업 폴더가 없습니다'],
    ];
    for (const [dir, text] of cases) {
      const r = await fx.rollback(dir);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain(text);
    }
    expect(fx.calls()).not.toContain('stop');
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });
});

suite('upgrade.ps1 되돌리기 전에 백업의 기록을 확인한다', { timeout: 150_000 }, () => {
  it('적힌 것이 백업에서 사라졌거나, 기록이 비었거나, 핵심 항목이 빠졌거나, 끊긴 항목을 어디서 찾을지 모르면 거절한다', async ({ expect }) => {
    const fx = await fixture();
    const before = tree(fx.root);
    const backup = completeBackup(fx, path.join(fx.dir, '백업'));
    const refused = async (text: string): Promise<void> => {
      const r = await fx.rollback(backup);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain(text);
    };
    for (const item of ['runtime', 'server', 'data/app.db']) {
      const away = path.join(fx.dir, 'away');
      fs.renameSync(path.join(backup, item), away);
      await refused(`되돌릴 파일이 남아 있지 않습니다(없음: ${item.replace('/', '\\')})`);
      fs.renameSync(away, path.join(backup, item));
    }
    const db = read(path.join(backup, 'data', 'app.db'));
    write(path.join(backup, 'data', 'app.db'), '');
    await refused('되돌릴 파일이 남아 있지 않습니다(없음: data\\app.db)'); // 크기가 0 인 사본
    write(path.join(backup, 'data', 'app.db'), db);
    const dataDir = `data-dir=${fx.data}\r\n`;
    const cases: Array<[string, string]> = [
      ['', '되돌릴 항목이 없습니다'],
      [`${dataDir}kept=data\r\n`, '되돌릴 항목이 없습니다'],
      [`${dataDir}kept=data\r\nkept=server\r\ncomplete=1.7.1\r\n`, '(없음: web, node_modules, package.json)'],
      [`${dataDir}kept=data\r\nmoving=server\r\n`, '어느 것이 온전한지 알 수 없습니다: server'], // 두 곳에 다 있다
      [`${dataDir}kept=server\r\nkept=..\\..\\중요한 폴더\r\n`, '모르는 항목'],
      // 기록이 runtime 뒤에서 끊겼으므로 백업에 남은 나머지 항목을 모두 알려야 한다.
      [`${dataDir}kept=data\r\nkept=runtime\r\n`, `(백업에 있는데 기록에 없음: ${ITEMS.filter((i) => i !== 'runtime').join(', ')})`],
    ];
    for (const [journal, text] of cases) {
      write(path.join(backup, JOURNAL), journal);
      await refused(text);
    }
    expect(read(path.join(backup, 'server', 'package.json'))).toBe(pkg('1.7.0'));
    expect(fx.calls()).not.toContain('stop');
    expect(tree(fx.root)).toEqual(before);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('업그레이드 뒤에 dataDir 을 바꿨으면 두 폴더를 알려 주고 거절한다. 알려 준 명령으로 적어 넣으면 지금 폴더에 되돌린다', async ({ expect }) => {
    const fx = await fixture({ running: false });
    const backup = completeBackup(fx, path.join(fx.root, '_upgrade_backup_20261220-090000'));
    const other = path.join(fx.dir, '옮긴 자료');
    write(path.join(other, 'app.db'), 'db-other');
    write(path.join(fx.root, 'config.json'), JSON.stringify({ port: fx.port, dataDir: other }));
    const r = await fx.rollback(backup);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`업그레이드할 때: ${fx.data}`);
    expect(r.out).toContain(`지금: ${other}`);
    expect(fx.calls()).not.toContain('stop');
    expect(read(path.join(other, 'app.db'))).toBe('db-other');
    runPrintedNote(r.out);
    const back = await fx.rollback(backup);
    expect(back.code, back.out).toBe(0);
    expect(read(path.join(other, 'app.db'))).toBe('db-1.7.0|1.7.0');
    expect(read(path.join(fx.data, 'app.db'))).toBe('db');
    const kept = fs.readdirSync(backup).filter((n) => n.startsWith('data-before-rollback-'));
    expect(read(path.join(backup, kept[0]!, 'app.db'))).toBe('db-other');
  });

  it('1.7.1 까지의 스크립트가 남긴 백업(항목 이름만 적은 목록)은 자료 폴더를 한 번 확인받은 뒤에 되돌린다', async ({ expect }) => {
    const fx = await fixture({ running: false });
    write(path.join(fx.root, 'THIRD_PARTY_LICENSES.txt'), '1.7.1 에서 새로 생긴 파일');
    const backup = completeBackup(fx, path.join(fx.root, '_upgrade_backup_20261220-090000'));
    fs.rmSync(path.join(backup, JOURNAL));
    write(path.join(backup, OLD_LIST), `\uFEFF${[...ITEMS, 'THIRD_PARTY_LICENSES.txt'].join('\r\n')}\r\n`);
    const r = await fx.rollback(backup);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('자료 폴더의 기록이 없어 멈췄습니다');
    expect(fx.calls()).not.toContain('stop');
    runPrintedNote(r.out);
    const back = await fx.rollback(backup);
    expect(back.code, back.out).toBe(0);
    const after = tree(fx.root);
    for (const [f, t] of Object.entries(releaseFiles('1.7.0'))) expect(after[f.normalize('NFC')], f).toBe(t);
    expect(after['THIRD_PARTY_LICENSES.txt']).toBeUndefined();
    expect(read(path.join(fx.data, 'app.db'))).toBe('db-1.7.0|1.7.0');
  });

  it('server\\data 인 채로 1.7.1 까지의 스크립트로 올려 자료가 백업에 묻힌 곳: 그 자료를 꺼내는 순서를 알려 주고, 따르면 원본 파일까지 되돌아온다', async ({ expect }) => {
    const fx = await fixture({ running: false });
    const backup = completeBackup(fx, path.join(fx.root, '_upgrade_backup_20261220-090000'));
    fs.rmSync(path.join(backup, JOURNAL));
    write(path.join(backup, OLD_LIST), `${ITEMS.join('\r\n')}\r\n`);
    write(path.join(backup, 'server', 'data', 'app.db'), 'db-1.7.0');
    write(path.join(backup, 'server', 'data', 'files', 'a.pdf'), '원본');
    fs.renameSync(fx.data, path.join(fx.root, 'server', 'data')); // 새 버전이 그 자리에 새로 만든 것
    const config = (d: string): void => write(path.join(fx.root, 'config.json'), JSON.stringify({ port: fx.port, dataDir: d }));
    config('./server/data');
    const { out } = await fx.rollback(backup);
    expect(fx.calls()).not.toContain('stop');
    const to = /"dataDir": "([^"]+)"/.exec(out)?.[1] ?? '';
    for (const [, from, dest] of out.matchAll(/Move-Item -LiteralPath "([^"]+)" -Destination "([^"]+)"/g)) fs.renameSync(from!, dest!);
    config(to);
    expect(read(path.join(to, 'files', 'a.pdf'))).toBe('원본');
    expect(read(path.join(`${to}-after-upgrade`, 'app.db'))).toBe('db');
    runPrintedNote((await fx.rollback(backup)).out);
    const back = await fx.rollback(backup);
    expect(back.code, back.out).toBe(0);
    expect(read(path.join(to, 'app.db'))).toBe('db-1.7.0|1.7.0');
    expect(read(path.join(to, 'files', 'a.pdf'))).toBe('원본');
  });
});

suite('upgrade.ps1 서비스와 설정', { timeout: 150_000 }, () => {
  it('서비스가 멈추지 않으면 파일을 바꾸지 않는다', async ({ expect }) => {
    const fx = await fixture({ control: { neverStops: true } });
    const before = tree(fx.root);
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('서비스가 멈추지 않았습니다');
    expect(tree(fx.root)).toEqual(before);
    expect([...fx.backups(), ...fx.leftovers()]).toEqual([]);
    expect(await health(fx.port)).toEqual({ ok: true, version: '1.7.1' });
  });

  it('BOM 붙은 config.json 의 dataDir 이 설치 폴더 밖이면 그 폴더의 DB 를 남기고 되돌린다', async ({ expect }) => {
    const fx = await fixture({ dataOutside: true, config: (port, dataDir) => `\uFEFF${JSON.stringify({ port, dataDir })}` });
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(0);
    const backup = fx.backups()[0]!;
    expect(read(path.join(backup, 'data', 'app.db'))).toBe('db|1.7.1');
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.2');
    const back = await fx.rollback(backup);
    expect(back.code, back.out).toBe(0);
    expect(read(path.join(fx.data, 'app.db'))).toBe('db|1.7.1|1.7.1');
    expect(fs.existsSync(path.join(fx.root, 'data'))).toBe(false);
  });

  it('서비스 설정(xml)의 PORT 가 config.json 의 port 보다 우선한다', async ({ expect }) => {
    const fx = await fixture({ portInXml: true });
    const r = await fx.upgrade();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`http://127.0.0.1:${fx.port}/api/health`);
  });
});
