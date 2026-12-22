// packaging/upgrade.sh (Linux 업그레이드, 되돌리기) 시험: 가짜 설치 루트와 백업에서 실제로 돌린다.
// systemctl, chown, curl 은 PATH 앞의 가짜 명령으로 바꿔 서비스와 네트워크 없이 흐름만 본다.
//  - WIN-01: 같은 백업으로 두 번 되돌리면 두 번째가 설치 파일을 지우기만 했다(백업의 파일을 옮겨 썼기 때문).
//    이제는 복사해 쓰고, 이미 비어 버린 백업이나 모르는 항목이 든 목록은 서비스를 멈추기 전에 거절한다.
//  - WIN-02: 응답 확인이 HTTP 200 만 봤다. 이제 이 앱의 { ok: true, version } 을 설치한 버전으로, 서버와 같은 포트
//    규칙(유닛의 PORT > config.json)으로 확인한다.
//  - LNX-08: zip 의 한글 이름에 UTF-8 표시를 단 뒤로, UTF-8 로캘이 아닌 셸에서 unzip 이 이름을 #Uxxxx 로 바꿔 푼다.
//  - WIN-06, 07, 08: 되돌리기 직전의 DB 를 남기고, DB 를 찾지 못하면 서비스를 멈추기 전에 거절하고, 도중에 막히거나
//    끊겨도 이전 버전으로 돌아간다.
//  - WIN-10: 서비스를 멈춘 뒤에도 답하는 서버(손으로 켠 start-linux.sh)가 있으면 파일을 바꾸지 않는다.
// upgrade.ps1 의 같은 흐름은 packaging-upgrade-ps1-run.test.ts(pwsh 가 있을 때)가 돌린다. bash 가 없는 Windows 에서는 건너뛴다.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'packaging', 'upgrade.sh');
const { markUtf8Names } = (await import(pathToFileURL(path.join(repoRoot, 'packaging', 'release-lib.mjs')).href)) as {
  markUtf8Names(zipPath: string): { nonAscii: number; marked: number };
};

const JOURNAL = 'upgrade-journal.txt';
/** 1.7.1 까지의 스크립트가 적던 목록: 다 바꾼 뒤에 항목 이름만 */
const OLD_LIST = ['runtime', 'server', 'web', 'node_modules', 'package.json', 'THIRD_PARTY_LICENSES.txt'];

const STUBS: Record<string, string> = {
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$FAKE_LOG"
case "$1" in
  is-active) exit 3 ;;
  show) printf '%s\\n' "$FAKE_UNIT_ENV" ;;
esac
exit 0
`,
  chown: '#!/bin/sh\nexit 0\n',
  sync: '#!/bin/sh\necho sync >> "$FAKE_LOG"\n',
  // 서비스가 켜져 있을 때(마지막 명령이 start) 지금 설치 루트의 server/package.json 버전으로 답한다(FAKE_HEALTH_VERSION 을
  // 주면 그 버전으로). FAKE_BY_HAND=1: 서비스와 상관없이 답하는 서버(손으로 켠 start-linux.sh)
  curl: `#!/bin/sh
for a; do url="$a"; done
echo "curl $url" >> "$FAKE_LOG"
if [ -z "$FAKE_BY_HAND" ]; then
  case "$(grep -E '^systemctl (start|stop) ' "$FAKE_LOG" | tail -n1)" in 'systemctl start '*) ;; *) exit 7 ;; esac
fi
v="$FAKE_HEALTH_VERSION"
[ -n "$v" ] || v="$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$FAKE_ROOT/server/package.json" | head -n1)"
printf '{"ok":true,"version":"%s"}' "$v"
`,
};

interface Fixture {
  dir: string;
  root: string;
  backup: string;
  log: string;
  run(args: string[], env?: Record<string, string>): { status: number | null; out: string };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function write(file: string, text: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** 동봉 실행 엔진(runtime/node) 자리: 스크립트가 config.json 을 읽을 때 부른다 */
function writeEngine(root: string): void {
  write(path.join(root, 'runtime', 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  fs.chmodSync(path.join(root, 'runtime', 'node'), 0o755);
}

/** 폴더 안의 모든 파일(상대 경로 → 내용): 아무것도 바꾸지 않았는지 한 번에 견준다 */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const p = path.join(e.parentPath, e.name);
    if (e.isFile()) out[path.relative(root, p)] = fs.readFileSync(p, 'latin1');
    else if (e.isSymbolicLink()) out[path.relative(root, p)] = `-> ${fs.readlinkSync(p)}`;
  }
  return out;
}

/**
 * 1.7.2 가 깔린 설치 루트와, 1.7.1 에서 올릴 때 남은 백업(이 스크립트가 만드는 모양).
 * oldList: 1.7.1 까지의 스크립트가 남긴 백업처럼 항목 이름만 적은 목록(upgrade-items.txt)
 */
function fixture(opts: { emptyBackup?: boolean; oldList?: string[] } = {}): Fixture {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-upgrade-')));
  dirs.push(dir);
  const root = path.join(dir, 'qaevidence');
  const backup = path.join(root, '_upgrade_backup_20261221-090000');
  const log = path.join(dir, 'calls.log');
  // 지금 설치된 새 버전
  write(path.join(root, 'server', 'package.json'), '{\n  "name": "server",\n  "version": "1.7.2"\n}\n');
  write(path.join(root, 'server', 'src', 'index.ts'), '// 1.7.2\n');
  write(path.join(root, 'web', 'dist', 'index.html'), '1.7.2');
  write(path.join(root, 'node_modules', 'x', 'index.js'), '1.7.2');
  write(path.join(root, 'runtime', 'node.marker'), '1.7.2');
  writeEngine(root);
  write(path.join(root, 'package.json'), '{\n  "version": "1.7.2"\n}\n');
  write(path.join(root, 'THIRD_PARTY_LICENSES.txt'), '1.7.2 에서 새로 생긴 파일');
  write(path.join(root, 'config.json'), '\uFEFF{"port": 18999, "dataDir": "./data"}');
  write(path.join(root, 'data', 'app.db'), 'db-after-upgrade');
  // 업그레이드가 남긴 백업: 옮겨 둔 이전 파일, 목록, DB 사본
  // 기록의 모양이 바뀌어(자료 폴더, 옮긴 것과 새로 생긴 것, 끝까지 바꿨다는 줄) 고정 자료도 그 모양으로 둔다
  if (opts.oldList) write(path.join(backup, 'upgrade-items.txt'), opts.oldList.join('\n') + '\n');
  else {
    const lines = ['runtime', 'server', 'web', 'node_modules', 'package.json'].flatMap((i) => [`moving=${i}`, `kept=${i}`]);
    write(path.join(backup, JOURNAL), [`data-dir=${path.join(root, 'data')}`, 'kept=data', ...lines, 'new=THIRD_PARTY_LICENSES.txt', 'complete=1.7.2', ''].join('\n'));
  }
  write(path.join(backup, 'data', 'app.db'), 'db-before-upgrade');
  if (!opts.emptyBackup) {
    write(path.join(backup, 'server', 'package.json'), '{\n  "name": "server",\n  "version": "1.7.1"\n}\n');
    write(path.join(backup, 'server', 'src', 'index.ts'), '// 1.7.1\n');
    write(path.join(backup, 'web', 'dist', 'index.html'), '1.7.1');
    write(path.join(backup, 'node_modules', 'x', 'index.js'), '1.7.1');
    write(path.join(backup, 'runtime', 'node.marker'), '1.7.1');
    writeEngine(backup);
    write(path.join(backup, 'package.json'), '{\n  "version": "1.7.1"\n}\n');
  }
  const bin = path.join(dir, 'fakebin');
  for (const [name, body] of Object.entries(STUBS)) {
    write(path.join(bin, name), body);
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  return {
    dir,
    root,
    backup,
    log,
    run(args, env = {}) {
      const r = spawnSync('bash', [script, ...args], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
          FAKE_LOG: log,
          FAKE_ROOT: root,
          FAKE_UNIT_ENV: 'NODE_ENV=production TZ=Asia/Seoul',
          QAE_HEALTH_TIMEOUT: '4',
          ...env,
        },
        encoding: 'utf8',
        timeout: 60_000,
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    },
  };
}

const read = (f: string): string => fs.readFileSync(f, 'utf8');
const calls = (fx: Fixture): string => (fs.existsSync(fx.log) ? read(fx.log) : '');

// 스크립트를 여러 번 돌린다: 다른 시험과 함께 도는 느린 러너에서 vitest 의 기본 5초를 넘을 수 있다(한 번의 실행은 60초에서 끊는다)
const slow = { timeout: 90_000 };

describe.skipIf(process.platform === 'win32')('upgrade.sh --rollback', slow, () => {
  it('같은 백업으로 두 번 되돌려도 설치 파일이 남고, 백업도 그대로 남는다(WIN-01)', () => {
    const fx = fixture();
    for (const round of [1, 2]) {
      const r = fx.run(['--rollback', fx.root, fx.backup]);
      expect({ round, status: r.status }).toEqual({ round, status: 0 });
      expect(r.out).toContain('[되돌리기] 완료');
      expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.1"');
      expect(read(path.join(fx.root, 'web', 'dist', 'index.html'))).toBe('1.7.1');
      expect(read(path.join(fx.root, 'node_modules', 'x', 'index.js'))).toBe('1.7.1');
      expect(read(path.join(fx.root, 'runtime', 'node.marker'))).toBe('1.7.1');
      // 1.7.1 에 없던 파일은 지운다
      expect(fs.existsSync(path.join(fx.root, 'THIRD_PARTY_LICENSES.txt'))).toBe(false);
      // DB 는 업그레이드 직전 사본으로
      expect(read(path.join(fx.root, 'data', 'app.db'))).toBe('db-before-upgrade');
      // 백업은 옮겨지지 않고 그대로
      expect(read(path.join(fx.backup, 'server', 'package.json'))).toContain('"1.7.1"');
      expect(fs.existsSync(path.join(fx.backup, 'node_modules', 'x', 'index.js'))).toBe(true);
    }
  });

  it('이미 써 버린 백업(1.7.1 까지의 되돌리기가 비운 것)은 서비스를 멈추기 전에 거절하고 설치 폴더를 건드리지 않는다', () => {
    const fx = fixture({ emptyBackup: true, oldList: OLD_LIST });
    const r = fx.run(['--rollback', fx.root, fx.backup]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('이 백업에는 되돌릴 파일이 남아 있지 않습니다');
    expect(calls(fx)).not.toContain('systemctl stop');
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.2"');
    expect(fs.existsSync(path.join(fx.root, 'THIRD_PARTY_LICENSES.txt'))).toBe(true);
  });

  it('목록에 이 스크립트가 바꾸지 않는 항목(예: ..)이 있으면 아무것도 지우지 않고 거절한다', () => {
    const fx = fixture({ oldList: ['server', '..', 'web'] });
    const r = fx.run(['--rollback', fx.root, fx.backup]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('모르는 항목');
    expect(calls(fx)).not.toContain('systemctl stop');
    expect(fs.existsSync(path.join(fx.root, 'server', 'package.json'))).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('upgrade.sh 응답 확인(WIN-02)', slow, () => {
  it('서버와 같은 포트 규칙: BOM 붙은 config.json 의 port, 유닛에 PORT 가 있으면 그 포트', () => {
    const a = fixture();
    expect(a.run(['--rollback', a.root, a.backup]).status).toBe(0);
    expect(calls(a)).toContain('curl http://127.0.0.1:18999/api/health');
    const b = fixture();
    expect(b.run(['--rollback', b.root, b.backup], { FAKE_UNIT_ENV: 'NODE_ENV=production PORT=19001' }).status).toBe(0);
    expect(calls(b)).toContain('curl http://127.0.0.1:19001/api/health');
  });

  it('다른 버전이 응답하면 성공으로 보지 않는다', () => {
    const fx = fixture();
    const r = fx.run(['--rollback', fx.root, fx.backup], { FAKE_HEALTH_VERSION: '1.7.2' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('이전 버전이 응답하지 않습니다');
  }, 30_000);
});

const hasZip = spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0;

/** 1.7.3 의 새 릴리스 zip. drop: 넣지 않을 파일 */
function newRelease(fx: Fixture, drop: string[] = []): string {
  const name = 'cert-web-binder-1.7.3-linux-x64';
  const src = path.join(fx.dir, 'src', name);
  const files: Record<string, string> = {
    'server/package.json': '{\n  "name": "server",\n  "version": "1.7.3"\n}\n',
    'server/src/index.ts': '// 1.7.3\n',
    'web/dist/index.html': '1.7.3',
    'node_modules/x/index.js': '1.7.3',
    'node_modules/better-sqlite3/package.json': '{}',
    'node_modules/tsx/package.json': '{}',
    'package.json': '{\n  "version": "1.7.3"\n}\n',
    'runtime/node.marker': '1.7.3',
    '처음 읽어주세요.txt': '1.7.3 안내',
    'docs/운영런북.md': '1.7.3 런북',
  };
  for (const [f, text] of Object.entries(files)) write(path.join(src, f), text);
  writeEngine(src);
  for (const f of drop) fs.rmSync(path.join(src, f), { recursive: true });
  const zip = path.join(fx.dir, `${name}.zip`);
  // 같은 시험에서 다시 만들 때 zip 이 UTF-8 표시가 붙은 한글 이름을 새 항목으로 덧붙이지 않게 한다.
  fs.rmSync(zip, { force: true });
  execFileSync('zip', ['-r', '-q', zip, name], { cwd: path.join(fx.dir, 'src') });
  expect(markUtf8Names(zip).nonAscii).toBe(2);
  return zip;
}

describe.skipIf(process.platform === 'win32' || !hasZip)('upgrade.sh 새 릴리스 풀기(LNX-08)', slow, () => {
  // Debian, Ubuntu 의 unzip 6.00 은 로캘이 UTF-8 이 아니면 UTF-8 표시가 달린 이름을 '#Ucc98#Uc74c ...' 로 푼다.
  // 그러면 처음 읽어주세요.txt 는 목록에서 말없이 빠지고 docs/운영런북.md 는 다른 이름으로 깔린다.
  // macOS 의 unzip 은 로캘과 상관없이 제 이름으로 풀어서, 그 PC 에서는 마지막의 옵션 확인만 회귀를 잡는다.
  it('로캘이 C 여도 한글 이름 파일(처음 읽어주세요.txt, docs/운영런북.md)을 제 이름으로 바꾼다', () => {
    const fx = fixture();
    write(path.join(fx.root, '처음 읽어주세요.txt'), '1.7.2 안내');
    write(path.join(fx.root, 'docs', '운영런북.md'), '1.7.2 런북');
    const r = fx.run([fx.root, newRelease(fx)], { LC_ALL: 'C', LANG: 'C' });
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.3"');
    expect(read(path.join(fx.root, '처음 읽어주세요.txt'))).toBe('1.7.3 안내');
    expect(fs.readdirSync(path.join(fx.root, 'docs')).map((n) => n.normalize('NFC'))).toEqual(['운영런북.md']);
    expect(read(path.join(fx.root, 'docs', '운영런북.md'))).toBe('1.7.3 런북');
    expect(read(script)).toMatch(/^unzip -q -UU "\$\{RELEASE_ZIP\}"/m);
  });
});

describe.skipIf(process.platform === 'win32' || !hasZip)('upgrade.sh DB 와 도중에 생긴 문제(WIN-06, 07, 08)', slow, () => {
  /** 이번 업그레이드가 남긴 백업(fixture 의 옛 백업이 아닌 것) */
  const newBackup = (fx: Fixture): string | undefined =>
    fs.readdirSync(fx.root).filter((n) => n.startsWith('_upgrade_backup_') && n !== path.basename(fx.backup)).map((n) => path.join(fx.root, n))[0];

  it('되돌리기 직전의 DB 를 지우지 않고 백업 폴더에 남긴다(업그레이드 뒤에 입력한 내용)', () => {
    const fx = fixture();
    write(path.join(fx.root, 'data', 'app.db-wal'), 'wal-after-upgrade');
    const r = fx.run(['--rollback', fx.root, fx.backup]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'data', 'app.db'))).toBe('db-before-upgrade');
    expect(fs.existsSync(path.join(fx.root, 'data', 'app.db-wal'))).toBe(false); // 새 DB 의 WAL 이 옛 DB 에 섞이지 않는다
    const kept = fs.readdirSync(fx.backup).filter((n) => n.startsWith('data-before-rollback-'));
    expect(kept).toHaveLength(1);
    expect(read(path.join(fx.backup, kept[0]!, 'app.db'))).toBe('db-after-upgrade');
    expect(read(path.join(fx.backup, kept[0]!, 'app.db-wal'))).toBe('wal-after-upgrade');
    expect(r.out).toContain(kept[0]!);
  });

  it('DB 를 찾지 못하거나 이 운영체제용 zip 이 아니면(runtime/node 없음) 서비스를 멈추기 전에 거절한다', () => {
    const noDb = fixture();
    write(path.join(noDb.root, 'config.json'), '{"port": 18999, "dataDir": "/no/such/data"}');
    const a = noDb.run([noDb.root, newRelease(noDb)]);
    expect(a.status, a.out).toBe(1);
    expect(a.out).toContain('DB 파일을 찾지 못했습니다: /no/such/data/app.db');
    const windows = fixture();
    const b = windows.run([windows.root, newRelease(windows, ['runtime/node'])]);
    expect(b.status, b.out).toBe(1);
    expect(b.out).toContain('릴리스 zip의 구성이 예상과 다릅니다');
    for (const fx of [noDb, windows]) {
      expect(calls(fx)).not.toContain('systemctl stop');
      expect(newBackup(fx)).toBeUndefined();
      expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.2"');
    }
  });

  // root 는 읽기를 막은 파일도 읽는다
  it.skipIf(process.getuid?.() === 0)('DB 사본을 남기지 못하면 파일을 바꾸지 않고 이전 버전으로 다시 켠다', () => {
    const fx = fixture();
    fs.chmodSync(path.join(fx.root, 'data', 'app.db'), 0o000);
    const r = fx.run([fx.root, newRelease(fx)]);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('이전 파일로 되돌리고');
    expect(calls(fx).trim().split('\n').pop()).toBe('systemctl start qaevidence');
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.2"');
    const back = fx.run(['--rollback', fx.root, newBackup(fx)!]);
    expect(back.out).toContain('업그레이드 백업 폴더가 아닙니다'); // 되돌릴 것이 없는 백업
  });

  it('서비스를 멈춘 뒤에도 답하는 서버가 있으면 업그레이드도 되돌리기도 파일을 바꾸지 않는다(WIN-10)', () => {
    const fx = fixture();
    const before = fs.readdirSync(fx.root).sort();
    for (const args of [[fx.root, newRelease(fx)], ['--rollback', fx.root, fx.backup]]) {
      const r = fx.run(args, { FAKE_BY_HAND: '1' });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('서비스를 멈췄는데도');
      expect(fs.readdirSync(fx.root).sort()).toEqual(before);
      expect(fs.readFileSync(path.join(fx.root, 'web', 'dist', 'index.html'), 'utf8')).toBe('1.7.2');
    }
    expect(calls(fx)).not.toContain('systemctl start');
  });

  it('소유권을 바꾸지 못해도(QAE_USER 가 틀림) 서비스를 멈춘 채 두지 않고 켠다', () => {
    const fx = fixture();
    write(path.join(fx.dir, 'fakebin', 'chown'), '#!/bin/sh\necho "chown: invalid user" >&2\nexit 1\n');
    fs.chmodSync(path.join(fx.dir, 'fakebin', 'chown'), 0o755);
    const r = fx.run([fx.root, newRelease(fx)]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('QAE_USER 로 지정하세요');
    expect(calls(fx)).toContain('systemctl start qaevidence');
  });

  it('파일을 바꾸는 도중에 끊겨도(접속이 끊김, 서버가 꺼짐) 남은 목록으로 되돌릴 수 있다', () => {
    const fx = fixture();
    const before = read(path.join(fx.root, 'data', 'app.db'));
    // web 을 복사하는 순간 스크립트를 죽인다
    write(path.join(fx.dir, 'fakebin', 'cp'), '#!/bin/sh\ncase "$*" in *cert-web-binder-1.7.3*/web*) kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/cp "$@"\n');
    fs.chmodSync(path.join(fx.dir, 'fakebin', 'cp'), 0o755);
    const cut = fx.run([fx.root, newRelease(fx)]);
    expect(cut.status).not.toBe(0);
    expect(fs.existsSync(path.join(fx.root, 'web'))).toBe(false);
    const r = fx.run(['--rollback', fx.root, newBackup(fx)!]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.2"');
    expect(read(path.join(fx.root, 'web', 'dist', 'index.html'))).toBe('1.7.2');
    expect(read(path.join(fx.root, 'node_modules', 'x', 'index.js'))).toBe('1.7.2');
    expect(read(path.join(fx.root, 'data', 'app.db'))).toBe(before);
  });
});

describe.skipIf(process.platform === 'win32' || !hasZip)('upgrade.sh 서비스를 멈추기 전에 거절', slow, () => {
  /** 업그레이드나 되돌리기를 돌려, 서비스를 멈추지도 설치 폴더를 바꾸지도 않고 거절하는지 본다. 화면에 나온 글을 돌려준다 */
  function refused(fx: Fixture, args: string[]): string {
    const before = tree(fx.root);
    const r = fx.run(args);
    expect(r.status, r.out).toBe(1);
    expect(calls(fx)).not.toContain('systemctl stop');
    expect(tree(fx.root)).toEqual(before);
    return r.out;
  }

  // 설정을 읽지 못했는데 기본 폴더(data)로 짚으면 그 폴더에 남은 옛 DB 를 사본으로 남기고 되돌릴 때 그것을 쓴다.
  // 서버도 이런 config.json 으로는 뜨지 않는다(config.ts)
  it.each<[string, string | Buffer]>([
    ['형식(JSON) 오류', '{"port": 18999, "dataDir": "/srv/qae-data"'],
    ['UTF-8 이 아닌 글자', Buffer.concat([Buffer.from('{"dataDir": "./data", "memo": "'), Buffer.from([0xc0, 0xda, 0xb7, 0xe1]), Buffer.from('"}')])],
    ['객체가 아님', '["./data"]'],
    ['dataDir 이 빈 글자', '{"dataDir": "  "}'],
    ['dataDir 이 null', '{"dataDir": null}'],
    ['dataDir 에 제어 문자(역슬래시 하나)', '{"dataDir": "D:\\binder"}'],
  ])('config.json 을 읽지 못하면 업그레이드도 되돌리기도 거절한다: %s', (_why, text) => {
    const fx = fixture();
    write(path.join(fx.root, 'config.json'), text);
    for (const args of [[fx.root, newRelease(fx)], ['--rollback', fx.root, fx.backup]]) {
      expect(refused(fx, args)).toContain('config.json');
    }
  });

  it.each([
    'runtime/node',
    'server/package.json',
    'server/src/index.ts',
    'web/dist/index.html',
    'node_modules/better-sqlite3',
    'node_modules/tsx',
    'package.json',
  ])('새 릴리스 zip 에 %s 이(가) 없으면 거절하고 없는 것을 알려 준다', (missing) => {
    const fx = fixture();
    const out = refused(fx, [fx.root, newRelease(fx, [missing])]);
    expect(out).toContain('릴리스 zip의 구성이 예상과 다릅니다');
    expect(out).toContain(missing);
  });

  /** 자료 폴더를 설치 폴더 기준의 자리로 옮기고 config.json 에 dataDir 을 적는다 */
  function moveData(fx: Fixture, to: string, dataDir: string): void {
    const dest = path.resolve(fx.root, to);
    fs.mkdirSync(dest, { recursive: true });
    fs.renameSync(path.join(fx.root, 'data', 'app.db'), path.join(dest, 'app.db'));
    fs.rmdirSync(path.join(fx.root, 'data'));
    write(path.join(fx.root, 'config.json'), JSON.stringify({ port: 18999, dataDir }));
  }

  // 자료가 배포 파일과 함께 백업으로 옮겨져 새 버전이 빈 DB 로 뜨고, 되돌리면 그 뒤에 입력한 내용까지 지워진다
  it.each<[string, (fx: Fixture) => string]>([
    ['바꾸는 폴더 안', (fx) => (moveData(fx, 'server/data', './server/data'), fx.root)],
    ['바꾸는 폴더 안(.. 으로 돌려 적음)', (fx) => (moveData(fx, 'docs/자료 폴더', '../qaevidence/docs/자료 폴더'), fx.root)],
    ['설치 폴더 밖의 링크가 바꾸는 폴더 안을 가리킴', (fx) => {
      moveData(fx, 'web/data', path.join(fx.dir, 'link'));
      fs.symlinkSync(path.join(fx.root, 'web', 'data'), path.join(fx.dir, 'link'));
      return fx.root;
    }],
    ['설치 폴더를 링크 이름으로 부름', (fx) => {
      moveData(fx, 'node_modules/data', path.join(fx.root, 'node_modules', 'data'));
      fs.symlinkSync(fx.root, path.join(fx.dir, 'alias'));
      return path.join(fx.dir, 'alias');
    }],
    ['설치 폴더 자체', (fx) => (moveData(fx, '.', '.'), fx.root)],
    ['설치 폴더를 품은 폴더', (fx) => (moveData(fx, '..', '../'), fx.root)],
    ['업그레이드가 남긴 백업 폴더 안', (fx) => (moveData(fx, '_upgrade_backup_20261101-090000/data', './_upgrade_backup_20261101-090000/data'), fx.root)],
  ])('자료 폴더가 바꾸거나 치우는 곳과 겹치면 업그레이드도 되돌리기도 거절하고 옮기는 방법을 알려 준다: %s', (_where, prepare) => {
    const fx = fixture();
    const root = prepare(fx);
    for (const args of [[root, newRelease(fx)], ['--rollback', root, fx.backup]]) {
      const out = refused(fx, args);
      expect(out).toContain('자료 폴더가');
      expect(out).toContain('겹치는 곳:');
      expect(out).toMatch(/config\.json 의 dataDir 을 바꿉니다: "dataDir": "\/.+data"/);
    }
  });
});

describe.skipIf(process.platform === 'win32' || !hasZip)('upgrade.sh 자료 폴더의 자리', slow, () => {
  it.each([['./server/data'], ['.']])('겹친 자료 폴더(%s)를 알려 준 순서대로 옮기면 업그레이드된다', (dataDir) => {
    const fx = fixture();
    const from = path.resolve(fx.root, dataDir);
    fs.mkdirSync(from, { recursive: true });
    fs.renameSync(path.join(fx.root, 'data', 'app.db'), path.join(from, 'app.db'));
    fs.rmdirSync(path.join(fx.root, 'data'));
    write(path.join(from, 'files', 'a.pdf'), '원본');
    const config = (d: string): void => write(path.join(fx.root, 'config.json'), JSON.stringify({ port: 18999, dataDir: d }));
    config(dataDir);
    const zip = newRelease(fx);
    const { out } = fx.run([fx.root, zip]);
    const to = /"dataDir": "([^"]+)"/.exec(out)?.[1] ?? '';
    const whole = /sudo mv "([^"]+)" "([^"]+)"/.exec(out);
    if (whole) fs.renameSync(whole[1]!, whole[2]!);
    else {
      expect(out).toContain(`sudo install -d -o qaevidence -g qaevidence -m 700 "${to}"`);
      fs.mkdirSync(to);
      const names = /건너뜀\): (.+)$/m.exec(out)?.[1]?.split(', ') ?? [];
      for (const n of names) if (fs.existsSync(path.join(from, n))) fs.renameSync(path.join(from, n), path.join(to, n));
    }
    config(to);
    const r = fx.run([fx.root, zip]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(to, 'app.db'))).toBe('db-after-upgrade');
    expect(read(path.join(to, 'files', 'a.pdf'))).toBe('원본');
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.3"');
  });

  it('옮기라고 알려 주는 폴더는 아직 없는 이름이다: 있던 폴더로 옮기면 그 폴더의 다른 자료로 켜진다', () => {
    const fx = fixture();
    fs.mkdirSync(path.join(fx.root, 'server', 'data'), { recursive: true });
    fs.renameSync(path.join(fx.root, 'data', 'app.db'), path.join(fx.root, 'server', 'data', 'app.db'));
    write(path.join(fx.root, 'config.json'), JSON.stringify({ port: 18999, dataDir: './server/data' }));
    write(path.join(`${fx.root}-data`, 'app.db'), 'db-of-other');
    fs.mkdirSync(`${fx.root}-data-2-after-upgrade`);
    const { out } = fx.run([fx.root, newRelease(fx)]);
    expect(out).toContain(`" "${fx.root}-data-3"`);
    expect(out).toContain(`"dataDir": "${fx.root}-data-3"`);
  });

  it('이름만 비슷한 이웃 폴더, 설치 폴더 밖으로 이어 둔 data 링크는 그대로 업그레이드한다', () => {
    for (const how of ['이웃', '링크'] as const) {
      const fx = fixture();
      const real = how === '이웃' ? path.join(fx.root, 'server-data') : path.join(fx.dir, 'disk2', 'data');
      fs.mkdirSync(path.dirname(real), { recursive: true });
      fs.renameSync(path.join(fx.root, 'data'), real);
      if (how === '이웃') write(path.join(fx.root, 'config.json'), '{"port": 18999, "dataDir": "./server-data"}');
      else fs.symlinkSync(real, path.join(fx.root, 'data'));
      const r = fx.run([fx.root, newRelease(fx)]);
      expect(r.status, `${how}\n${r.out}`).toBe(0);
      expect(read(path.join(real, 'app.db'))).toBe('db-after-upgrade');
      const made = fs.readdirSync(fx.root).filter((n) => n.startsWith('_upgrade_backup_') && n !== path.basename(fx.backup));
      expect(read(path.join(fx.root, made[0]!, 'data', 'app.db'))).toBe('db-after-upgrade');
    }
  });
});

describe.skipIf(process.platform === 'win32' || !hasZip)('upgrade.sh 백업의 기록', slow, () => {
  const made = (fx: Fixture): string => path.join(fx.root, fs.readdirSync(fx.root).filter((n) => n.startsWith('_upgrade_backup_') && n !== path.basename(fx.backup))[0]!);
  const stub = (fx: Fixture, name: string, body: string): void => {
    write(path.join(fx.dir, 'fakebin', name), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(fx.dir, 'fakebin', name), 0o755);
  };
  const unstub = (fx: Fixture, name: string): void => fs.rmSync(path.join(fx.dir, 'fakebin', name));
  /** 설치 폴더의 배포 파일과 자료(백업 폴더는 빼고) */
  const installed = (fx: Fixture): Record<string, string> => Object.fromEntries(Object.entries(tree(fx.root)).filter(([f]) => !f.startsWith('_upgrade_')));
  /** 서비스를 멈추기 전에 거절하는가. 화면에 나온 글을 돌려준다 */
  function refused(fx: Fixture, args: string[]): string {
    const before = tree(fx.root);
    fs.rmSync(fx.log, { force: true });
    const r = fx.run(args);
    expect(r.status, r.out).toBe(1);
    expect(calls(fx)).not.toContain('systemctl stop');
    expect(tree(fx.root)).toEqual(before);
    return r.out;
  }
  const upgraded = (): Fixture => {
    const fx = fixture();
    const r = fx.run([fx.root, newRelease(fx)]);
    expect(r.status, r.out).toBe(0);
    return fx;
  };

  // ── 옮기기 전에 먼저 적는다 ──
  it.each<[string, string, boolean]>([
    ['옮긴 바로 뒤', '/bin/mv "$@"; kill -9 "$PPID"; exit 1', true],
    ['옮기기 바로 앞', 'kill -9 "$PPID"; exit 1', false],
  ])('폴더를 %s 끊겨도 되돌리기가 그 폴더를 잃지 않고, 도중에 끊긴 되돌리기를 다시 실행해도 된다', (_when, body, moved) => {
    const fx = fixture();
    const before = installed(fx);
    stub(fx, 'mv', `case "$1" in "$FAKE_ROOT/server") ${body} ;; esac\nexec /bin/mv "$@"`);
    expect(fx.run([fx.root, newRelease(fx)]).status).not.toBe(0);
    unstub(fx, 'mv');
    expect(fs.existsSync(path.join(fx.root, 'server'))).toBe(!moved);
    // 옮겨진 것은 되돌리는 도중에(server 를 복사한 바로 뒤) 한 번 더 끊긴다. 옮겨지지 않은 것은 되돌리기가 건드리지 않는다
    stub(fx, 'cp', 'case "$*" in */server*) /bin/cp "$@"; kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/cp "$@"');
    const cut = fx.run(['--rollback', fx.root, made(fx)]);
    unstub(fx, 'cp');
    expect(cut.status !== 0).toBe(moved);
    if (moved) {
      const again = fx.run(['--rollback', fx.root, made(fx)]);
      expect(again.status, again.out).toBe(0);
    }
    expect(installed(fx)).toEqual(before);
  });

  it('실행 엔진을 복사하다 끊겨 반쪽 엔진이 남아도 백업의 엔진으로 config.json 을 읽어 되돌린다', () => {
    const fx = fixture();
    const before = installed(fx);
    stub(fx, 'cp', 'case "$*" in *cert-web-binder-1.7.3*/runtime*) mkdir "$FAKE_ROOT/runtime"; printf "\\177ELF\\0\\0" > "$FAKE_ROOT/runtime/node"; chmod 755 "$FAKE_ROOT/runtime/node"; kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/cp "$@"');
    expect(fx.run([fx.root, newRelease(fx)]).status).not.toBe(0);
    unstub(fx, 'cp');
    const r = fx.run(['--rollback', fx.root, made(fx)]);
    expect(r.status, r.out).toBe(0);
    expect(installed(fx)).toEqual(before);
  });

  it('bash 가 스스로 바꾸는 변수 이름을 쓰지 않는다(bash 5 는 터미널에서 LINES 를 창 높이로 덮어쓴다: 여기서는 돌려도 드러나지 않는다)', () => {
    expect(read(script)).not.toMatch(/(^|[\s;(])(LINES|COLUMNS|SECONDS|RANDOM|REPLY|GROUPS|UID|PPID)\+?=/m);
  });

  it('옮기기 전에 적은 줄을 디스크에 쓴 뒤에 옮긴다', () => {
    const fx = fixture();
    stub(fx, 'mv', 'echo "mv $1 $(tail -n1 "$(dirname "$2")/upgrade-journal.txt" 2>/dev/null)" >> "$FAKE_LOG"\nexec /bin/mv "$@"');
    const r = fx.run([fx.root, newRelease(fx)]);
    expect(r.status, r.out).toBe(0);
    const lines = calls(fx).split('\n');
    for (const item of ['runtime', 'server', 'web', 'node_modules', 'package.json']) {
      const at = lines.indexOf(`mv ${path.join(fx.root, item)} moving=${item}`);
      expect(at, item).toBeGreaterThan(0);
      expect(lines[at - 1]).toBe('sync');
    }
  });

  it('끊긴 항목이 두 곳에 다 있거나 아무 데도 없으면 어느 것도 지우지 않고 거절한다', () => {
    const fx = fixture();
    stub(fx, 'mv', 'case "$1" in "$FAKE_ROOT/server") kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/mv "$@"');
    fx.run([fx.root, newRelease(fx)]);
    unstub(fx, 'mv');
    fs.cpSync(path.join(fx.root, 'server'), path.join(made(fx), 'server'), { recursive: true });
    expect(refused(fx, ['--rollback', fx.root, made(fx)])).toContain('server');
    fs.rmSync(path.join(made(fx), 'server'), { recursive: true });
    fs.rmSync(path.join(fx.root, 'server'), { recursive: true });
    expect(refused(fx, ['--rollback', fx.root, made(fx)])).toContain('server');
  });

  it.each([
    ['옮긴 바로 뒤', '/bin/mv "$@"; kill -9 "$PPID"; exit 1'],
    ['옮기기 바로 앞', 'kill -9 "$PPID"; exit 1'],
    ['옮기지 못함', 'exit 1'],
  ])('바꾸다 실패해 제자리로 돌리는 도중에 막히거나 끊겨도(%s) 같은 백업으로 되돌릴 수 있다', (_when, body) => {
    const fx = fixture();
    const before = installed(fx);
    stub(fx, 'cp', 'case "$*" in *cert-web-binder-1.7.3*/web*) exit 1 ;; esac\nexec /bin/cp "$@"');
    stub(fx, 'mv', `case "$1" in */_upgrade_backup_*/server) ${body} ;; esac\nexec /bin/mv "$@"`);
    const cut = fx.run([fx.root, newRelease(fx)]);
    expect(cut.status).not.toBe(0);
    if (body === 'exit 1') expect(cut.out).toContain(`--rollback "${fx.root}" "${made(fx)}"`);
    unstub(fx, 'cp');
    unstub(fx, 'mv');
    const r = fx.run(['--rollback', fx.root, made(fx)]);
    expect(r.status, r.out).toBe(0);
    expect(installed(fx)).toEqual(before);
  });

  it('옮기다 실패해 반쪽 사본이 백업에 남았으면(다른 디스크로는 복사한 뒤 지운다) 기록을 지우지 않고, 되돌리기는 어느 쪽이 온전한지 묻는다', () => {
    const fx = fixture();
    const before = installed(fx);
    stub(fx, 'mv', 'case "$1" in "$FAKE_ROOT/web") mkdir -p "$2/dist"; exit 1 ;; esac\nexec /bin/mv "$@"');
    const r = fx.run([fx.root, newRelease(fx)]);
    unstub(fx, 'mv');
    expect(r.status).toBe(1);
    expect(r.out).toContain(`--rollback "${fx.root}" "${made(fx)}"`);
    expect(refused(fx, ['--rollback', fx.root, made(fx)])).toContain('알 수 없습니다: web');
    fs.renameSync(path.join(made(fx), 'web'), path.join(made(fx), 'web-half')); // 알려 준 대로 이름을 바꿔 둔다
    const back = fx.run(['--rollback', fx.root, made(fx)]);
    expect(back.status, back.out).toBe(0);
    expect(installed(fx)).toEqual(before);
  });

  // ── 끝까지 바꾼 백업은 적힌 것이 모두 있어야 한다 ──
  it('끝까지 바꾼 업그레이드는 버전과 백업에 있는 것을 적어 둔다', () => {
    const fx = upgraded();
    const lines = read(path.join(made(fx), JOURNAL)).trim().split('\n');
    expect(lines[0]).toBe(`data-dir=${path.join(fx.root, 'data')}`);
    expect(lines.filter((l) => l.startsWith('kept='))).toEqual(['data', 'runtime', 'server', 'web', 'node_modules', 'package.json'].map((i) => `kept=${i}`));
    expect(lines.filter((l) => l.startsWith('new='))).toEqual(['new=docs', 'new=처음 읽어주세요.txt']);
    expect(lines.at(-1)).toBe('complete=1.7.3');
  });

  it.each(['runtime', 'server', 'web', 'node_modules', 'package.json', 'data/app.db'])('백업에서 %s 이(가) 사라졌으면 서비스를 멈추기 전에 거절한다', (item) => {
    const fx = upgraded();
    fs.rmSync(path.join(made(fx), item), { recursive: true });
    const out = refused(fx, ['--rollback', fx.root, made(fx)]);
    expect(out).toContain('이 백업에는 되돌릴 파일이 남아 있지 않습니다');
    expect(out).toContain(item);
    // 1.7.1 까지의 스크립트가 남긴 백업도 같다
    const old = fixture({ oldList: OLD_LIST });
    fs.appendFileSync(path.join(old.backup, 'upgrade-items.txt'), `data-dir=${path.join(old.root, 'data')}\n`);
    fs.rmSync(path.join(old.backup, item), { recursive: true });
    expect(refused(old, ['--rollback', old.root, old.backup])).toContain(item);
  });

  it('크기가 0 인 DB 사본은 없는 것으로 보고 거절한다: 되돌리면 문항이 하나도 없는 새 DB 로 켜진다', () => {
    const fx = upgraded();
    write(path.join(made(fx), 'data', 'app.db'), '');
    expect(refused(fx, ['--rollback', fx.root, made(fx)])).toContain('없음: data/app.db');
  });

  it('기록의 뒷부분이 사라진 백업은 거절한다: 적힌 항목만 되돌리면 두 버전의 파일이 섞인다', () => {
    const fx = upgraded();
    const file = path.join(made(fx), JOURNAL);
    const lines = read(file).split('\n');
    write(file, `${lines.slice(0, lines.indexOf('kept=runtime') + 1).join('\n')}\n`);
    const out = refused(fx, ['--rollback', fx.root, made(fx)]);
    expect(out).toContain('백업에 있는데 기록에 없음: server web node_modules package.json');
  });

  it('빈 기록, 항목 없이 끝난 기록, 핵심 항목이 빠진 기록은 거절한다', () => {
    const texts = ['', '\n\n', 'kept=data\n', 'complete=1.7.2\n', 'kept=data\nkept=server\ncomplete=1.7.2\n'];
    for (const [name, text] of [...texts.map((t) => [JOURNAL, t] as const), ['upgrade-items.txt', ''] as const, ['upgrade-items.txt', 'server\nweb\n'] as const]) {
      const fx = fixture();
      fs.rmSync(path.join(fx.backup, JOURNAL));
      write(path.join(fx.backup, name), text === '' ? '' : `data-dir=${path.join(fx.root, 'data')}\n${text}`);
      refused(fx, ['--rollback', fx.root, fx.backup]);
    }
  });

  // ── 자료 폴더가 바뀌었으면 다른 자료의 DB 를 덮어쓰지 않는다 ──
  it('업그레이드 뒤에 dataDir 을 바꿨으면 두 폴더를 알려 주고 거절하고, 알려 준 방법으로 이어 간다', () => {
    for (const how of ['설정을 되돌림', '지금 폴더가 맞음'] as const) {
      const fx = upgraded();
      const other = path.join(fx.dir, 'other');
      write(path.join(other, 'app.db'), 'db-of-other');
      write(path.join(fx.root, 'config.json'), JSON.stringify({ port: 18999, dataDir: other }));
      const out = refused(fx, ['--rollback', fx.root, made(fx)]);
      expect(out).toContain(path.join(fx.root, 'data'));
      expect(out).toContain(other);
      expect(read(path.join(other, 'app.db'))).toBe('db-of-other');
      if (how === '설정을 되돌림') write(path.join(fx.root, 'config.json'), '{"port": 18999, "dataDir": "./data"}');
      else {
        const line = /echo "(data-dir=[^"]+)" \| sudo tee -a "([^"]+)"/.exec(out);
        fs.appendFileSync(line![2]!, `${line![1]}\n`);
      }
      const r = fx.run(['--rollback', fx.root, made(fx)]);
      expect(r.status, r.out).toBe(0);
      expect(read(path.join(fx.root, 'data', 'app.db'))).toBe('db-after-upgrade');
      expect(read(path.join(other, 'app.db'))).toBe(how === '설정을 되돌림' ? 'db-of-other' : 'db-after-upgrade');
      const kept = fs.readdirSync(made(fx)).filter((n) => n.startsWith('data-before-rollback-'));
      if (how === '지금 폴더가 맞음') expect(read(path.join(made(fx), kept[0]!, 'app.db'))).toBe('db-of-other');
    }
  });

  it('설정은 그대로여도 data 링크가 다른 폴더를 가리키게 바뀌었으면 거절한다', () => {
    const fx = fixture();
    const [a, b] = [path.join(fx.dir, 'disk-a'), path.join(fx.dir, 'disk-b')];
    fs.renameSync(path.join(fx.root, 'data'), a);
    fs.symlinkSync(a, path.join(fx.root, 'data'));
    expect(fx.run([fx.root, newRelease(fx)]).status).toBe(0);
    write(path.join(b, 'app.db'), 'db-b');
    fs.rmSync(path.join(fx.root, 'data'));
    fs.symlinkSync(b, path.join(fx.root, 'data'));
    const out = refused(fx, ['--rollback', fx.root, made(fx)]);
    expect(out).toContain(a);
    expect(out).toContain(b);
  });

  it('1.7.1 까지의 스크립트가 남긴 백업은 자료 폴더를 한 번 확인받은 뒤에 되돌린다', () => {
    const fx = fixture({ oldList: OLD_LIST });
    const line = /echo "(data-dir=[^"]+)" \| sudo tee -a "([^"]+)"/.exec(refused(fx, ['--rollback', fx.root, fx.backup]));
    expect(line?.slice(1)).toEqual([`data-dir=${path.join(fx.root, 'data')}`, path.join(fx.backup, 'upgrade-items.txt')]);
    fs.appendFileSync(line![2]!, `${line![1]}\n`);
    const r = fx.run(['--rollback', fx.root, fx.backup]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.1"');
    expect(fs.existsSync(path.join(fx.root, 'THIRD_PARTY_LICENSES.txt'))).toBe(false);
    expect(read(path.join(fx.root, 'data', 'app.db'))).toBe('db-before-upgrade');
  });

  it('server/data 인 채로 1.7.1 까지의 스크립트로 올려 자료가 백업에 묻힌 곳: 그 자료를 꺼내는 순서를 알려 주고, 따르면 원본 파일까지 되돌아온다', () => {
    // 그 스크립트는 server 를 자료째 백업으로 옮겼고, 새 버전은 그 자리에 빈 DB 를 새로 만들었다
    const fx = fixture({ oldList: OLD_LIST });
    fs.rmSync(path.join(fx.root, 'data'), { recursive: true });
    write(path.join(fx.root, 'server', 'data', 'app.db'), '새로 생긴 DB');
    write(path.join(fx.backup, 'server', 'data', 'app.db'), 'db-before-upgrade');
    write(path.join(fx.backup, 'server', 'data', 'files', 'a.pdf'), '원본');
    const config = (d: string): void => write(path.join(fx.root, 'config.json'), JSON.stringify({ port: 18999, dataDir: d }));
    config('./server/data');
    const out = refused(fx, ['--rollback', fx.root, fx.backup]);
    const to = /"dataDir": "([^"]+)"/.exec(out)![1]!;
    for (const [, from, dest] of out.matchAll(/sudo mv "([^"]+)" "([^"]+)"/g)) fs.renameSync(from!, dest!);
    config(to);
    expect(read(path.join(to, 'app.db'))).toBe('db-before-upgrade'); // 새 버전에서도 자료가 보인다
    expect(read(path.join(to, 'files', 'a.pdf'))).toBe('원본');
    expect(read(path.join(`${to}-after-upgrade`, 'app.db'))).toBe('새로 생긴 DB');
    const line = /echo "(data-dir=[^"]+)" \| sudo tee -a "([^"]+)"/.exec(refused(fx, ['--rollback', fx.root, fx.backup]));
    fs.appendFileSync(line![2]!, `${line![1]}\n`);
    const r = fx.run(['--rollback', fx.root, fx.backup]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'server', 'package.json'))).toContain('"1.7.1"');
    expect(read(path.join(to, 'app.db'))).toBe('db-before-upgrade');
    expect(read(path.join(to, 'files', 'a.pdf'))).toBe('원본');
  });

  // ── 끊긴 설치 폴더 위에 다시 올리지 않는다 ──
  it('도중에 끊긴 업그레이드 위에 다시 올리려 하면 되돌리는 명령을 알려 주고, 되돌린 뒤에는 올릴 수 있다', () => {
    const fx = fixture();
    const before = installed(fx);
    const zip = newRelease(fx);
    stub(fx, 'cp', 'case "$*" in *cert-web-binder-1.7.3*/web*) kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/cp "$@"');
    expect(fx.run([fx.root, zip]).status).not.toBe(0);
    unstub(fx, 'cp');
    write(path.join(fx.root, 'web', 'dist', 'half.js'), '복사하다 끊김'); // 핵심 항목은 모두 있지만 반쪽이다
    const out = refused(fx, [fx.root, zip]);
    expect(out).toContain('도중에 끊긴');
    const cmd = /sudo bash "([^"]+)" --rollback "([^"]+)" "([^"]+)"/.exec(out);
    expect(cmd?.slice(1)).toEqual([script, fx.root, made(fx)]);
    const back = fx.run(['--rollback', cmd![2]!, cmd![3]!]);
    expect(back.status, back.out).toBe(0);
    expect(installed(fx)).toEqual(before);
    // 끊긴 업그레이드를 되돌리는 데 쓴 백업은 나중의 설치본과 짝이 맞지 않는다
    expect(refused(fx, ['--rollback', fx.root, cmd![3]!])).toContain('이미');
    const r = fx.run([fx.root, zip]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'web', 'dist', 'index.html'))).toBe('1.7.3');
  });

  it('끊긴 뒤에도 켜서 써 왔으면, 알려 준 대로 백업 폴더를 옮긴 뒤 지금 자료로 올릴 수 있다', () => {
    const fx = fixture();
    const zip = newRelease(fx);
    stub(fx, 'cp', 'case "$*" in *처음*) /bin/cp "$@"; kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/cp "$@"');
    expect(fx.run([fx.root, zip]).status).not.toBe(0);
    unstub(fx, 'cp');
    write(path.join(fx.root, 'data', 'app.db'), 'db-끊긴 뒤에 입력');
    const dir = /백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 실행하세요: (.+)$/m.exec(refused(fx, [fx.root, zip]))?.[1];
    expect(dir).toBe(made(fx));
    fs.renameSync(dir!, path.join(fx.dir, 'moved-out'));
    const r = fx.run([fx.root, zip]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(fx.root, 'data', 'app.db'))).toBe('db-끊긴 뒤에 입력');
    expect(read(path.join(made(fx), 'data', 'app.db'))).toBe('db-끊긴 뒤에 입력');
  });

  it('되돌리기가 도중에 끊긴 설치 폴더에도 올리지 않는다: 반쪽만 복사된 폴더가 온전한 백업으로 적힌다', () => {
    const fx = upgraded();
    const zip = newRelease(fx);
    stub(fx, 'cp', 'case "$*" in */node_modules*) mkdir "$FAKE_ROOT/node_modules"; kill -9 "$PPID"; exit 1 ;; esac\nexec /bin/cp "$@"');
    expect(fx.run(['--rollback', fx.root, made(fx)]).status).not.toBe(0);
    unstub(fx, 'cp');
    const out = refused(fx, [fx.root, zip]);
    expect(out).toContain('도중에 끊긴');
    expect(out).toContain(`--rollback "${fx.root}" "${made(fx)}"`);
    expect(fx.run(['--rollback', fx.root, made(fx)]).status).toBe(0);
    expect(fx.run([fx.root, zip]).status).toBe(0);
  });

  it('서비스가 멈추지 않아 시작하지 못한 되돌리기는 끊긴 것이 아니다: 업그레이드를 막지 않는다', () => {
    const fx = upgraded();
    const real = read(path.join(fx.dir, 'fakebin', 'systemctl'));
    stub(fx, 'systemctl', 'case "$1" in stop) exit 1 ;; is-active) exit 0 ;; esac');
    expect(fx.run(['--rollback', fx.root, made(fx)]).status).not.toBe(0);
    write(path.join(fx.dir, 'fakebin', 'systemctl'), real);
    const r = fx.run([fx.root, newRelease(fx)]);
    expect(r.status, r.out).toBe(0);
  });

  it('1.7.1 까지의 스크립트가 끊긴 설치 폴더(배포 파일이 든 백업에 목록이 없음)에는 올리지 않고, 제자리로 옮기는 방법을 알려 준다', () => {
    const fx = fixture();
    fs.rmSync(fx.backup, { recursive: true });
    write(path.join(fx.backup, 'data', 'app.db'), 'db-after-upgrade');
    for (const item of ['runtime', 'server']) fs.renameSync(path.join(fx.root, item), path.join(fx.backup, item));
    // 새 실행 엔진은 다 넣었고 server 는 반쪽만 복사했다: 핵심 항목은 모두 있다
    fs.cpSync(path.join(fx.backup, 'runtime'), path.join(fx.root, 'runtime'), { recursive: true });
    write(path.join(fx.root, 'server', 'package.json'), '{ "version": "1.7.3" }');
    const zip = newRelease(fx);
    const out = refused(fx, [fx.root, zip]);
    expect(out).toContain('도중에 끊긴');
    expect(out).toContain(fx.backup);
    expect(out).not.toContain('--rollback'); // 기록이 없어 되돌리기 명령은 받지 않는다
    expect(out).toContain(`이 백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 실행하세요: ${fx.backup}`); // 그 뒤로 써 왔을 때
    for (const item of ['runtime', 'server']) {
      fs.rmSync(path.join(fx.root, item), { recursive: true });
      fs.renameSync(path.join(fx.backup, item), path.join(fx.root, item));
    }
    const r = fx.run([fx.root, zip]);
    expect(r.status, r.out).toBe(0);
  });

  it('핵심 항목이 없는 설치 폴더에는 올리지 않는다. 실행 엔진이 들어 있지 않던 1.5.1 까지의 설치 폴더에는 올린다', () => {
    const fx = fixture();
    fs.rmSync(path.join(fx.root, 'server'), { recursive: true });
    expect(refused(fx, [fx.root, newRelease(fx)])).toContain('설치 폴더에 server 이(가) 없습니다');
    const old = fixture();
    fs.rmSync(old.backup, { recursive: true });
    fs.rmSync(path.join(old.root, 'runtime'), { recursive: true });
    const r = old.run([old.root, newRelease(old)]);
    expect(r.status, r.out).toBe(0);
  });
});
