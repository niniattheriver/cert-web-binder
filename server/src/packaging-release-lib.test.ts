// packaging/release-lib.mjs (릴리스 패키징 함수)와 release.mjs 시작 확인 시험.
//  - 처음 읽어주세요.txt: Linux 안내가 서버에서 브라우저를 열라고 하지 않는다(LNX-03)
//  - 압축 도구(zip)가 없으면 시작할 때 한국어로 알리고 멈춘다(LNX-09)
//  - zip 안의 한글 이름에 UTF-8 표시(비트 11)를 단다(LNX-08)
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface ReleaseLib {
  readmeFirstText(rootScripts: string[]): string;
  zipToolProblem(platform?: string, probe?: (cmd: string, args: string[]) => unknown): string | null;
  markUtf8Names(
    zipPath: string,
    opts?: { dryRun?: boolean },
  ): { total: number; nonAscii: number; marked: number; notUtf8: string[] };
}
const lib = (await import(pathToFileURL(path.join(repoRoot, 'packaging', 'release-lib.mjs')).href)) as ReleaseLib;

describe('처음 읽어주세요.txt', () => {
  it.each(['start-linux.sh', 'start-windows.bat'])('%s: 비밀번호 만들기와 다른 PC에서 쓸 설치 번호를 안내한다', (script) => {
    const t = lib.readmeFirstText([script]);
    expect(t).toContain('관리자 비밀번호 만들기');
    expect(t).toContain('admin');
    expect(t).toContain('설치 번호');
    expect(t).toContain('setup-code.txt');
    expect(t).not.toContain('initial-admin-password.txt');
  });

  it('Linux: 서버에 브라우저가 없어도 되고 직원은 각자 PC 에서 서버 주소로 접속한다(localhost 를 열라고 하지 않는다)', () => {
    const t = lib.readmeFirstText(['start-linux.sh']);
    expect(t).toContain('sh start-linux.sh');
    expect(t).toContain('이 서버에는 브라우저가 없어도 됩니다');
    expect(t).toContain('http://<이 서버의 IP 주소>:8080');
    expect(t).toContain('glibc 2.29');
    expect(t).not.toContain('localhost');
    expect(t).not.toContain('start-windows.bat');
  });

  it('Windows: 더블클릭하면 이 PC 의 브라우저가 열린다는 안내는 그대로', () => {
    const t = lib.readmeFirstText(['start-windows.bat']);
    expect(t).toContain('[Windows] start-windows.bat 파일을 더블클릭하면 실행됩니다.');
    expect(t).toContain('준비가 끝나면 브라우저가 자동으로 열립니다');
    expect(t).not.toContain('[Linux]');
  });

  it('메모장에서 줄이 갈리게 CRLF 로 잇는다', () => {
    const t = lib.readmeFirstText(['start-windows.bat', 'start-linux.sh']);
    expect(t.split('\r\n').length).toBeGreaterThan(10);
    expect(t.replace(/\r\n/g, '')).not.toContain('\n');
  });
});

describe('압축 도구 확인(LNX-09)', () => {
  it('zip 이 없으면 설치 명령을 담은 한국어 안내, 있으면 null, Windows 는 보지 않는다', () => {
    const missing = lib.zipToolProblem('linux', () => {
      throw Object.assign(new Error('spawnSync zip ENOENT'), { code: 'ENOENT' });
    });
    expect(missing).toContain('압축 도구 zip 이 설치돼 있지 않습니다');
    expect(missing).toContain('sudo apt-get install zip');
    expect(missing).toContain('sudo dnf install zip');
    expect(lib.zipToolProblem('linux', () => Buffer.alloc(0))).toBeNull();
    let called = false;
    expect(
      lib.zipToolProblem('win32', () => {
        called = true;
      }),
    ).toBeNull();
    expect(called).toBe(false);
  });

  // 실제 release.mjs 를 zip 이 없는 PATH 로 돌린다: 웹 빌드나 복사를 시작하기 전에 안내하고 1 로 끝나야 한다.
  // Windows 는 zip 을 쓰지 않으므로(확인을 건너뛰고 빌드를 시작한다) 돌리지 않는다
  it.skipIf(process.platform === 'win32')('release.mjs: zip 이 없으면 빌드를 시작하기 전에 안내하고 1 로 끝난다', () => {
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-nozip-'));
    try {
      const r = spawnSync(process.execPath, [path.join(repoRoot, 'packaging', 'release.mjs')], {
        cwd: repoRoot,
        env: { ...process.env, PATH: emptyBin },
        encoding: 'utf8',
        timeout: 60_000,
      });
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status).toBe(1);
      expect(out).toContain('압축 도구 zip 이 설치돼 있지 않습니다');
      expect(out).not.toContain('web 빌드');
      expect(out).not.toMatch(/\n\s+at /);
    } finally {
      fs.rmSync(emptyBin, { recursive: true, force: true });
    }
  });
});

/** 시험 쪽에서 따로 읽는 zip 항목의 일반 목적 비트(중앙 디렉터리와 로컬 머리글) */
function zipFlags(buf: Buffer) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('EOCD 없음');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Array<{ name: string; central: number; local: number; centralOffset: number; localOffset: number }> = [];
  for (let n = 0; n < total; n++) {
    const nameLen = buf.readUInt16LE(p + 28);
    const centralOffset = p + 8;
    const localOffset = buf.readUInt32LE(p + 42) + 6;
    out.push({
      name: buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'),
      centralOffset,
      localOffset,
      central: buf.readUInt16LE(centralOffset),
      local: buf.readUInt16LE(localOffset),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

function hasZipCli(): boolean {
  try {
    execFileSync('zip', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === 'win32' || !hasZipCli())('zip 의 한글 이름 UTF-8 표시(LNX-08)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('Info-ZIP zip 이 만든 zip 의 한글 이름에만 비트 11 을 달고, 나머지 바이트는 그대로 둔다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-zipflag-'));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'pkg', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkg', '처음 읽어주세요.txt'), '안내\r\n');
    fs.writeFileSync(path.join(dir, 'pkg', 'docs', '운영런북.md'), '# 운영\n');
    fs.writeFileSync(path.join(dir, 'pkg', 'README.md'), 'readme\n');
    const zipPath = path.join(dir, 'out.zip');
    execFileSync('zip', ['-r', '-q', zipPath, 'pkg'], { cwd: dir });
    const before = fs.readFileSync(zipPath);
    const korean = (e: { name: string }) => /[^\x00-\x7f]/.test(e.name);
    // zip 이 한글 이름에 비트 11 을 켜기도 하므로 중앙 디렉터리와 로컬 머리글에서 모두 끄고 시작한다.
    for (const e of zipFlags(before).filter(korean)) {
      before.writeUInt16LE(e.central & ~0x800, e.centralOffset);
      before.writeUInt16LE(e.local & ~0x800, e.localOffset);
    }
    fs.writeFileSync(zipPath, before);
    const unmarked = zipFlags(before).filter((e) => korean(e) && (e.central & 0x800) === 0).length;
    expect(unmarked).toBe(2);

    const r = lib.markUtf8Names(zipPath);
    expect(r).toMatchObject({ nonAscii: 2, marked: unmarked, notUtf8: [] });
    const after = fs.readFileSync(zipPath);
    const flags = zipFlags(after);
    for (const e of flags) {
      const want = korean(e) ? 0x800 : 0;
      expect({ name: e.name, central: e.central & 0x800, local: e.local & 0x800 }).toEqual({ name: e.name, central: want, local: want });
    }
    expect(flags.map((e) => e.name)).toContain('pkg/처음 읽어주세요.txt');
    // 길이가 같고, 달라진 바이트는 비트 11 이 있는 상위 바이트(0x08)뿐
    expect(after.length).toBe(before.length);
    const changed = [...after.keys()].filter((i) => after[i] !== before[i]);
    expect(changed.length).toBe(unmarked * 2); // 항목마다 중앙 디렉터리와 로컬 머리글 한 바이트씩
    for (const i of changed) expect((after[i] ?? 0) ^ (before[i] ?? 0)).toBe(0x08);
    // 다시 해도 바뀌는 것이 없다
    expect(lib.markUtf8Names(zipPath, { dryRun: true }).marked).toBe(0);
    expect(lib.markUtf8Names(zipPath).marked).toBe(0);
  });

  it('zip 이 아닌 파일이면 조용히 넘어가지 않고 멈춘다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-zipflag-'));
    dirs.push(dir);
    const bad = path.join(dir, 'bad.zip');
    fs.writeFileSync(bad, Buffer.alloc(100, 1));
    expect(() => lib.markUtf8Names(bad)).toThrow(/끝 레코드/);
  });
});
