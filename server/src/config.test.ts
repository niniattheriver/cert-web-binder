// config.json 을 Windows 메모장 등으로 고쳤을 때 생기는 문제를 기동 단계에서 알기 쉽게 알리는지(g6 SR-06, WP-04, OPS-02).
//  - UTF-8 BOM 은 받아들인다(메모장, PowerShell 이 붙인다).
//  - ANSI(CP949), UTF-16 으로 저장한 파일은 한글 경로를 깨뜨려 엉뚱한 빈 폴더로 뜨지 않고 'UTF-8 로 저장' 안내로 멈춘다.
//  - Windows 경로의 역슬래시 하나("D:\data", "C:\binder\files")는 JSON 오류나 제어 문자 경로가 되므로 / 또는 \\ 안내로 멈춘다.
//  - maxPdfMB 는 1~2048 의 정수만(소수는 업로드 경로가 기동 중에 TypeError 로 멈추게 했다).
//  - 기동 실패는 원문 스택이 아니라 '[기동 실패] …' 한 줄과 종료 코드 1.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, configWarnings, parseConfigBytes, validateConfig, type AppConfig } from './config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const base: AppConfig = { port: 8080, dataDir: './data', maxPdfMB: 200 };

function configError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('ConfigError 가 나지 않았다');
}

describe('config.json 바이트 읽기', () => {
  it('UTF-8 BOM 과 CRLF 가 붙어도 읽는다', () => {
    const buf = Buffer.from('\uFEFF{\r\n  "port": 8579,\r\n  "dataDir": "./data",\r\n  "maxPdfMB": 200\r\n}\r\n', 'utf8');
    expect(parseConfigBytes(buf)).toEqual({ port: 8579, dataDir: './data', maxPdfMB: 200 });
  });

  it('UTF-8 한글 경로는 그대로 읽는다', () => {
    expect(parseConfigBytes(Buffer.from('{"dataDir":"D:/운영데이터"}', 'utf8')).dataDir).toBe('D:/운영데이터');
  });

  it('ANSI(CP949)로 저장한 한글 경로(UTF-8 로는 잘못된 바이트)는 깨진 경로로 쓰지 않고 UTF-8 저장 안내로 멈춘다', () => {
    const buf = Buffer.concat([Buffer.from('{"dataDir":"D:/'), Buffer.from([0xbf, 0xee, 0xbf, 0xb5, 0xb5, 0xa5]), Buffer.from('"}')]);
    const e = configError(() => parseConfigBytes(buf));
    expect(e.message).toContain('config.json');
    expect(e.message).toContain('UTF-8');
  });

  it('이미 깨진 글자(U+FFFD)가 든 경로도 받아들이지 않는다', () => {
    const e = configError(() => parseConfigBytes(Buffer.from('{"dataDir":"D:/\uFFFD\uFFFD"}', 'utf8')));
    expect(e.message).toContain('UTF-8');
  });

  it('UTF-16(유니코드)으로 저장한 파일은 UTF-8 저장 안내로 멈춘다(역슬래시 안내가 아니라)', () => {
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"port":8080}', 'utf16le')]);
    const e = configError(() => parseConfigBytes(buf));
    expect(e.message).toContain('UTF-16');
    expect(e.message).toContain('UTF-8');
    expect(e.message).not.toContain('D:/qaevidence-data');
  });

  it('역슬래시 하나로 쓴 Windows 경로("D:\\data")의 JSON 오류는 / 또는 \\\\ 로 쓰라고 안내한다', () => {
    const e = configError(() => parseConfigBytes(Buffer.from('{ "port": 8080, "dataDir": "D:\\data" }', 'utf8')));
    expect(e.message).toContain('config.json');
    expect(e.message).toContain('D:/qaevidence-data');
  });

  it('역슬래시와 무관한 JSON 오류는 형식 오류만 알린다', () => {
    const e = configError(() => parseConfigBytes(Buffer.from('{ "port": 8080, }', 'utf8')));
    expect(e.message).toContain('config.json');
    expect(e.message).not.toContain('D:/qaevidence-data');
  });
});

describe('설정값 검사', () => {
  it('역슬래시가 \\b, \\f, \\t, \\n 으로 읽혀 제어 문자가 든 dataDir("C:\\binder\\files")은 거절하고 경로 쓰는 법을 알린다', () => {
    const parsed = parseConfigBytes(Buffer.from('{"dataDir":"C:\\binder\\files"}', 'utf8'));
    const e = configError(() => validateConfig({ ...base, ...parsed }));
    expect(e.message).toContain('dataDir');
    expect(e.message).toContain('D:/qaevidence-data');
    const tn = parseConfigBytes(Buffer.from('{"dataDir":"E:\\temp\\new"}', 'utf8'));
    expect(() => validateConfig({ ...base, ...tn })).toThrow(ConfigError);
  });

  it('maxPdfMB 는 1~2048 정수만 받는다', () => {
    expect(() => validateConfig({ ...base, maxPdfMB: 200 })).not.toThrow();
    expect(() => validateConfig({ ...base, maxPdfMB: 1 })).not.toThrow();
    expect(() => validateConfig({ ...base, maxPdfMB: 2048 })).not.toThrow();
    for (const bad of [1.1, 0.5, 0, -1, 2049, Number.NaN]) {
      const e = configError(() => validateConfig({ ...base, maxPdfMB: bad }));
      expect(e.message).toContain('maxPdfMB');
      expect(e.message).toContain('정수');
    }
    expect(() => validateConfig({ ...base, maxPdfMB: '200' as unknown as number })).toThrow(ConfigError);
  });

  it('기존 검사(port, 빈 dataDir, trustProxy:true)도 ConfigError 로 알린다', () => {
    expect(() => validateConfig({ ...base, port: 70000 })).toThrow(ConfigError);
    expect(() => validateConfig({ ...base, dataDir: '  ' })).toThrow(ConfigError);
    // 고치는 방법으로 홉 수를 권하지 않는다: 홉 수로 적으면 기동할 때 경고한다(middleware/api-guards.ts trustProxyWarning)
    const all = configError(() => validateConfig({ ...base, trustProxy: true })).message;
    expect(all).toContain('"trustProxy": "loopback"');
    expect(all).not.toMatch(/홉 수|예: 1/);
  });

  it('secureCookies:true 인데 trustProxy 가 없으면 로그인이 안 된다는 경고를 낸다', () => {
    const text = configWarnings({ ...base, secureCookies: true }).join('\n');
    expect(text).toContain('"trustProxy": "loopback"');
    expect(text).not.toMatch(/홉 수|예: 1/);
    expect(configWarnings({ ...base, secureCookies: true, trustProxy: 1 })).toEqual([]);
    expect(configWarnings(base)).toEqual([]);
  });
});

// 실제 기동처럼 config.ts 를 새 프로세스에서 불러 본다(config.ts 는 자기 위치 기준 두 단계 위의 config.json 을 읽는다)
// 시험마다 node 와 tsx 를 새로 띄운다: Windows 러너나 느린 PC 에서는 기본 제한 5초가 빠듯하다
describe('기동 단계(새 프로세스)', { timeout: 30_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function loadIn(
    configJson: string | Buffer,
    prepare?: (root: string) => void,
  ): { status: number | null; stdout: string; stderr: string; root: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cfg-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'server', 'src'), { recursive: true });
    fs.copyFileSync(path.join(here, 'config.ts'), path.join(root, 'server', 'src', 'config.ts'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
    fs.writeFileSync(path.join(root, 'config.json'), configJson);
    prepare?.(root);
    // import() 에는 file:// 주소로 준다: Windows 의 절대 경로(C:\...)는 'c:' 주소로 읽혀 거절된다(ERR_UNSUPPORTED_ESM_URL_SCHEME)
    const target = JSON.stringify(pathToFileURL(path.join(root, 'server', 'src', 'config.ts')).href);
    const r = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', `const m = await import(${target}); console.log('PORT=' + m.config.port + ' DATA=' + m.dataDir);`],
      { cwd: repoRoot, env: { ...process.env, PORT: '' }, encoding: 'utf8' },
    );
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, root };
  }

  it('BOM + CRLF 인 config.json 으로도 뜬다', () => {
    const r = loadIn('\uFEFF{\r\n  "port": 8579,\r\n  "dataDir": "./data",\r\n  "maxPdfMB": 200\r\n}\r\n');
    expect(r.stderr).not.toContain('SyntaxError');
    expect(r.stdout).toContain('PORT=8579');
  });

  it('역슬래시 하나의 Windows 경로는 원문 스택 없이 [기동 실패] 한 줄과 종료 코드 1', () => {
    const r = loadIn('{ "port": 8080, "dataDir": "D:\\data", "maxPdfMB": 200 }');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(r.stderr).toContain('config.json');
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it('CP949 한글 경로는 깨진 이름의 새 폴더를 만들지 않고 멈춘다', () => {
    const r = loadIn(Buffer.concat([Buffer.from('{"port":8080,"dataDir":"./'), Buffer.from([0xbf, 0xee, 0xbf, 0xb5]), Buffer.from('","maxPdfMB":200}')]));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(fs.readdirSync(r.root).sort()).toEqual(['config.json', 'package.json', 'server']);
  });

  it('소수 maxPdfMB 는 기동 단계에서 멈춘다', () => {
    const r = loadIn('{"port":8080,"dataDir":"./data","maxPdfMB":1.5}');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(r.stderr).toContain('maxPdfMB');
  });

  it('자료 폴더(dataDir)를 만들 수 없으면 원문 스택 없이 [기동 실패] 한 줄', () => {
    // 같은 이름의 파일이 있어 그 아래에 폴더를 만들 수 없다
    const r = loadIn('{"port":8080,"dataDir":"./not-a-dir/data","maxPdfMB":200}', (root) =>
      fs.writeFileSync(path.join(root, 'not-a-dir'), 'x'),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[기동 실패]');
    expect(r.stderr).toContain('dataDir');
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });
});
