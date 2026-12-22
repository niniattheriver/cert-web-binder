// 배포 zip 의 라이선스 시험(RP-03, PUB-02). packaging/release-lib.mjs 의 함수와 실제 node_modules 를 쓴다.
//  - 서버 폐쇄집합(중첩 사본 포함)과 웹 의존성 폐쇄집합이 허용 목록 안에 있고 금지 패키지가 없다
//  - THIRD_PARTY_LICENSES.txt 가 서버 패키지, 웹 패키지, @napi-rs/canvas 에 묶인 Skia 등을 모두 담는다
//  - Node.js 라이선스 원문을 네트워크 없이 구하고, 못 구하면 멈춘다
//  - zip 에 들어갈 라이선스 파일이 빠지면 release.mjs 가 멈춘다
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Pkg {
  name: string;
  version: string;
  license: string;
  repository: string;
  author: string;
  dir: string;
  relPath: string;
}
interface LicenseLib {
  releaseClosures(root: string): { serverFound: Map<string, string>; serverMissing: Set<string>; server: Pkg[]; web: Pkg[] };
  licenseAllowed(expr: string): boolean;
  isForbiddenPackage(name: string): boolean;
  checkLicensePolicy(pkgs: Pkg[]): { forbidden: Pkg[]; flagged: Pkg[]; excepted: Pkg[] };
  forbiddenInLockfile(lock: unknown): string[];
  LICENSE_EXCEPTIONS: Record<string, string>;
  thirdPartyLicensesText(o: { version: string; platform: string; server: Pkg[]; web: Pkg[]; canvasComponents: string }): string;
  nodeLicenseFor(o: { execPath?: string; nodeVersion?: string; platform?: string; vendoredDir?: string }): {
    text: string;
    source: string;
    sourceVersion: string;
  };
  REQUIRED_LICENSE_FILES: string[];
  licenseFileProblems(stageDir: string, required?: string[]): string[];
}
const lib = (await import(pathToFileURL(path.join(repoRoot, 'packaging', 'release-lib.mjs')).href)) as LicenseLib;

const NODE_HEAD = 'Node.js is licensed for use as follows:';
const fakeNodeLicense = (tag: string) => `${NODE_HEAD}\n\n"""\nCopyright Node.js contributors. ${tag}\n"""\n${'x'.repeat(12_000)}\n`;

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-lic-')));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('허용 라이선스와 금지 패키지 규칙', () => {
  it('SPDX 식: OR 은 하나만, AND 는 모두 허용 목록에 있어야 한다', () => {
    for (const ok of [
      'MIT',
      'Apache-2.0',
      'ISC',
      '0BSD',
      'BlueOak-1.0.0',
      'MIT/X11',
      '(MIT OR GPL-3.0-or-later)',
      '(MIT OR WTFPL)',
      '(MIT AND Zlib)',
      '(BSD-2-Clause OR MIT OR Apache-2.0)',
      'Apache-2.0 WITH LLVM-exception',
    ]) {
      expect(lib.licenseAllowed(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      'GPL-3.0-only',
      'AGPL-3.0-or-later',
      '(MIT AND GPL-2.0-only)',
      'OFL-1.1',
      'CC-BY-SA-3.0',
      'UNLICENSED',
      'SEE LICENSE IN LICENSE.md',
      'MIT OR',
      '(MIT',
    ]) {
      expect(lib.licenseAllowed(bad), bad).toBe(false);
    }
  });

  it('금지 목록: 설계서 §1 의 이름과 범위(scope)를 막고 비슷한 이름은 막지 않는다', () => {
    for (const n of ['xlsx', 'PyMuPDF', 'lucia', '@lucia-auth/adapter-sqlite', '@react-pdf-viewer/core', 'ckeditor5', '@ckeditor/ckeditor5-react', 'wkhtmltopdf']) {
      expect(lib.isForbiddenPackage(n), n).toBe(true);
    }
    for (const n of ['exceljs', 'xlsx-template-free', 'react-pdf-highlighter-extended', 'pdfjs-dist']) {
      expect(lib.isForbiddenPackage(n), n).toBe(false);
    }
  });
});

describe('실제 배포 폐쇄집합(node_modules)', () => {
  const closures = lib.releaseClosures(repoRoot);
  const ids = (pkgs: Pkg[]) => pkgs.map((p) => `${p.name}@${p.version}`);

  it('서버 폐쇄집합에 런타임 핵심 패키지와 중첩 사본이 들어 있다', () => {
    const names = new Set(closures.server.map((p) => p.name));
    for (const n of ['better-sqlite3', 'tsx', 'esbuild', 'pdfjs-dist', '@napi-rs/canvas', 'exceljs', 'unzipper']) {
      expect(names.has(n), n).toBe(true);
    }
    expect(closures.server.some((p) => p.relPath.includes('/node_modules/'))).toBe(true);
    expect(closures.web.some((p) => p.name === 'react')).toBe(true);
  });

  it('금지 패키지가 없고, 허용 목록 밖도 없다(라이선스 표기가 없는 buffers 는 unzipper 0.12 로 빠졌다)', () => {
    const r = lib.checkLicensePolicy([...closures.server, ...closures.web]);
    expect(ids(r.forbidden)).toEqual([]);
    expect(r.flagged.map((p) => `${p.relPath}@${p.version} (${p.license || '표기 없음'})`)).toEqual([]);
    expect(ids(r.excepted)).toEqual([]);
    expect(closures.server.map((p) => p.name)).not.toContain('buffers');
  });

  it('package-lock.json 전체(개발용 포함)에도 금지 패키지가 없다', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
    expect(lib.forbiddenInLockfile(lock)).toEqual([]);
    expect(lib.forbiddenInLockfile({ packages: { 'node_modules/xlsx': { version: '0.18.5' } } })).toEqual(['xlsx']);
  });

  it('THIRD_PARTY_LICENSES.txt: 서버 패키지 전부, 라이선스 파일 없는 패키지의 표기와 저장소, 웹 패키지, Skia 절', () => {
    const canvasComponents = fs.readFileSync(path.join(repoRoot, 'packaging', 'licenses', 'canvas-native-components.txt'), 'utf8');
    const t = lib.thirdPartyLicensesText({ version: '9.9.9', platform: 'test-x64', server: closures.server, web: closures.web, canvasComponents });
    for (const p of closures.server) expect(t).toContain(`=== [server] ${p.name}@${p.version} `);
    // 라이선스 파일 없이 package.json 의 표기만 있는 패키지는 그 표기, 저장소, 저자를 적는다
    expect(t).toMatch(/=== \[server\] cookie-signature@[\d.]+ \(MIT\)\n\(패키지에 라이선스 파일이 없습니다\. package\.json 의 license: MIT, 저장소: [^\n]+\)/);
    expect(t).not.toContain('라이선스 표기 없음');
    expect(t).toContain('=== [server] better-sqlite3@');
    expect(t).toMatch(/=== \[web\] react@[\d.]+ \(MIT\)\nMIT License/);
    expect(t).toMatch(/=== \[web\] pdfjs-dist@4\.10\.38 \(Apache-2\.0\): 전문은 \[1\] 서버의 같은 항목에 있습니다\./);
    expect(t).toContain('=== Skia (BSD-3-Clause)');
    expect(t).toContain('UNICODE LICENSE V3');
    expect(t).toContain('runtime/NODE_LICENSE.txt');
    // 서버 머리말이 예전처럼 "서버 쪽은 node_modules 안의 파일에 있다"고 하지 않는다(라이선스 파일이 없는 패키지가 있다)
    expect(t).not.toContain('서버 쪽 구성요소의 라이선스는 node_modules/<패키지>/ 안의 파일에 있고');
  });

  it('packaging/check-licenses.mjs 가 같은 검사를 돌려 통과하고 예외를 경고로 찍는다', () => {
    const r = spawnSync(process.execPath, [path.join(repoRoot, 'packaging', 'check-licenses.mjs')], { encoding: 'utf8', cwd: repoRoot });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('[licenses] 통과: 금지 0, 허용 목록 밖 0');
    expect(r.stdout).not.toContain('경고:');
  });
});

describe('Node.js 라이선스 원문(오프라인)', () => {
  it('Unix: 실행 파일의 상위 폴더(bin/ 의 위)에 있는 LICENSE 를 쓴다', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'bin'));
    fs.writeFileSync(path.join(d, 'bin', 'node'), '');
    fs.writeFileSync(path.join(d, 'LICENSE'), fakeNodeLicense('beside'));
    const r = lib.nodeLicenseFor({ execPath: path.join(d, 'bin', 'node'), nodeVersion: '22.30.0', platform: 'linux', vendoredDir: tmp() });
    expect(r.source).toBe(path.join(d, 'LICENSE'));
    expect(r.text).toContain('beside');
    expect(r.sourceVersion).toBe('22.30.0');
  });

  it('Windows: node.exe 와 같은 폴더의 LICENSE 를 쓴다', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'node.exe'), '');
    fs.writeFileSync(path.join(d, 'LICENSE'), fakeNodeLicense('win'));
    const r = lib.nodeLicenseFor({ execPath: path.join(d, 'node.exe'), nodeVersion: '22.30.0', platform: 'win32', vendoredDir: tmp() });
    expect(r.text).toContain('win');
  });

  it('실행 파일 옆에 없으면 저장소의 같은 주 버전 사본을 쓰고, 버전이 다르면 머리에 밝힌다', () => {
    const exe = path.join(tmp(), 'bin', 'node');
    const v = tmp();
    fs.writeFileSync(path.join(v, 'node-v22.1.0-LICENSE.txt'), fakeNodeLicense('old'));
    fs.writeFileSync(path.join(v, 'node-v22.23.1-LICENSE.txt'), fakeNodeLicense('vendored'));
    fs.writeFileSync(path.join(v, 'node-v24.0.0-LICENSE.txt'), fakeNodeLicense('other-major'));
    const r = lib.nodeLicenseFor({ execPath: exe, nodeVersion: '22.24.0', platform: 'linux', vendoredDir: v });
    expect(r.sourceVersion).toBe('22.23.1');
    expect(r.text).toContain('vendored');
    expect(r.text.startsWith('이 파일은 Node.js v22.23.1 의 LICENSE 원문입니다. 함께 든 실행 파일은 v22.24.0 입니다')).toBe(true);
    const same = lib.nodeLicenseFor({ execPath: exe, nodeVersion: '22.23.1', platform: 'linux', vendoredDir: v });
    expect(same.text.startsWith(NODE_HEAD)).toBe(true);
  });

  it('어디에도 없으면(다른 주 버전 사본뿐이어도) 멈추고, 두 줄짜리 대체문을 만들지 않는다', () => {
    const v = tmp();
    fs.writeFileSync(path.join(v, 'node-v24.0.0-LICENSE.txt'), fakeNodeLicense('other-major'));
    expect(() => lib.nodeLicenseFor({ execPath: path.join(tmp(), 'bin', 'node'), nodeVersion: '22.24.0', platform: 'linux', vendoredDir: v })).toThrow(
      /Node\.js v22\.24\.0 의 라이선스 원문\(LICENSE\)을 찾지 못했습니다.*packaging\/licenses\/node-v<버전>-LICENSE\.txt/s,
    );
  });

  it('저장소에 넣어 둔 사본은 Node 22 의 원문이다', () => {
    const dir = path.join(repoRoot, 'packaging', 'licenses');
    const copies = fs.readdirSync(dir).filter((n) => /^node-v22\.\d+\.\d+-LICENSE\.txt$/.test(n));
    expect(copies.length).toBeGreaterThan(0);
    for (const n of copies) {
      const t = fs.readFileSync(path.join(dir, n), 'utf8');
      expect(t.startsWith(NODE_HEAD)).toBe(true);
      expect(t.length).toBeGreaterThan(100_000);
    }
  });
});

describe('zip 에 들어갈 라이선스 파일 확인', () => {
  const makeStage = () => {
    const d = tmp();
    for (const rel of lib.REQUIRED_LICENSE_FILES) {
      const p = path.join(d, ...rel.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `license text for ${rel}\n${'.'.repeat(300)}\n`);
    }
    fs.writeFileSync(path.join(d, 'runtime', 'NODE_LICENSE.txt'), fakeNodeLicense('stage'));
    fs.writeFileSync(path.join(d, 'THIRD_PARTY_LICENSES.txt'), `[1]\n=== Skia (BSD-3-Clause)\n${'.'.repeat(300)}\n`);
    return d;
  };

  it('모두 있으면 문제가 없다', () => {
    expect(lib.licenseFileProblems(makeStage())).toEqual([]);
  });

  it('빠진 파일, 빈 파일, 두 줄짜리 Node 라이선스, Skia 절 없는 THIRD_PARTY 를 하나하나 알린다', () => {
    const d = makeStage();
    fs.rmSync(path.join(d, 'web', 'dist', 'pdfjs', 'cmaps', 'LICENSE'));
    fs.writeFileSync(path.join(d, 'web', 'dist', 'fonts', 'LICENSE-Pretendard.txt'), '');
    fs.writeFileSync(path.join(d, 'runtime', 'NODE_LICENSE.txt'), `Node.js v22.24.0 MIT License\n${'.'.repeat(300)}\n`);
    fs.writeFileSync(path.join(d, 'THIRD_PARTY_LICENSES.txt'), `[1]\n${'.'.repeat(300)}\n`);
    const problems = lib.licenseFileProblems(d);
    expect(problems).toContain('web/dist/pdfjs/cmaps/LICENSE: 없음');
    expect(problems).toContain('web/dist/fonts/LICENSE-Pretendard.txt: 내용이 거의 없음(0바이트)');
    expect(problems).toContain('runtime/NODE_LICENSE.txt: Node.js 라이선스 원문이 아님');
    expect(problems.some((p) => p.startsWith('THIRD_PARTY_LICENSES.txt: @napi-rs/canvas 에 묶인 Skia'))).toBe(true);
  });

  it('release.mjs 는 검사 결과가 있으면 zip 을 만들기 전에 멈추고, 네트워크로 라이선스를 받지 않는다', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'packaging', 'release.mjs'), 'utf8');
    const check = src.indexOf('const licenseProblems = licenseFileProblems(stageDir);');
    expect(check).toBeGreaterThan(0);
    expect(src.indexOf('throw new Error(`라이선스 파일이 빠졌거나 비어 있어 zip 을 만들지 않습니다', check)).toBeGreaterThan(check);
    expect(check).toBeLessThan(src.indexOf("execFileSync('zip'"));
    expect(src).toContain("nodeLicenseFor({ vendoredDir: path.join(here, 'licenses') })");
    expect(src).toContain('checkLicensePolicy([...closures.server, ...closures.web])');
    expect(src).not.toMatch(/\bfetch\(/);
  });
});

describe('NOTICE', () => {
  const notice = fs.readFileSync(path.join(repoRoot, 'NOTICE'), 'utf8');

  it('zip 에 실제로 든 것(@napi-rs/canvas 와 Skia, pdf.js cMaps, standard_fonts)을 밝히고, 들어 있지 않은 것은 적지 않는다', () => {
    expect(notice).toContain('@napi-rs/canvas');
    expect(notice).toContain('Skia (BSD-3-Clause)');
    expect(notice).toContain('ICU 74 (Unicode-3.0)');
    expect(notice).toContain('pdf.js cMaps (Adobe)');
    expect(notice).toContain('pdf.js standard_fonts');
    expect(notice).toContain('LICENSE_FOXIT, LICENSE_LIBERATION');
    expect(notice).not.toContain('buffers 0.1.1');
    expect(notice).not.toContain('approx-string-match');
    expect(notice).toContain('THIRD_PARTY_LICENSES.txt');
    expect(notice).toContain('seed/demo-pdfs/**/*.pdf');
  });

  it('근거 없는 문장(모두 permissive, 서버 라이선스는 node_modules 의 LICENSE 파일에)을 더는 쓰지 않는다', () => {
    expect(notice).not.toContain('모두 permissive');
    expect(notice).not.toContain('하위 LICENSE 파일에');
  });
});
