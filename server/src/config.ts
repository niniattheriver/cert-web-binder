/**
 * 설정 로더 (설계서 §1, §9)
 * - 저장소 루트의 config.json을 읽는다. 없으면 기본값으로 생성한다.
 * - config.json은 git 제외(.gitignore) — 커밋용 견본은 config.example.json.
 * - dataDir는 루트 기준 상대경로를 절대경로로 해석하고 디렉토리를 생성한다.
 * - Windows 메모장 등으로 고친 config.json 을 기동 단계에서 검사한다: UTF-8 BOM 은 받아들이고, ANSI(CP949),
 *   UTF-16 으로 저장한 파일과 역슬래시 하나로 쓴 Windows 경로("D:\data", "C:\binder\files")는 깨진 경로나
 *   제어 문자 경로로 조용히 뜨지 않고 고치는 방법을 알린다. 설정 오류와 자료 폴더 생성 실패는 원문 스택 대신
 *   '[기동 실패] …' 한 줄로 알리고 종료 코드 1 로 끝난다.
 * - 설치 폴더나 자료 폴더에 쓸 권한이 없으면(EACCES, EPERM) 그 폴더, 실행 계정, 고치는 명령을 함께 알린다(LNX-06).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppConfig {
  /** HTTP 포트 (SPA + JSON API 단일 포트). 환경변수 PORT가 있으면 그 값이 우선한다. */
  port: number;
  /** 런타임 상태 디렉토리 (app.db, files/, backups/) — git 제외 */
  dataDir: string;
  /** PDF 업로드 최대 크기(MB) */
  maxPdfMB: number;
  /** 세션 쿠키 secure 플래그 (내부망 HTTP 기본이므로 false — HTTPS 종단 시에만 true) */
  secureCookies?: boolean;
  /**
   * 리버스 프록시(예: Nginx/Caddy TLS 종단) 뒤에서 구동할 때 Express 'trust proxy' 값.
   * 프록시가 이 PC 에 있으면 "loopback", 다른 PC 에 있으면 그 PC 의 IP 주소("192.0.2.10"). 홉 수(1)도 받지만 앱 포트에
   * 직접 접속한 사람까지 믿게 되어 기동할 때 경고한다(middleware/api-guards.ts trustProxyWarning). 미설정(기본)이면
   * 프록시를 신뢰하지 않는다: secureCookies:true 를 쓰려면 반드시 함께 설정해야 세션 쿠키가 정상 발급된다.
   */
  trustProxy?: boolean | number | string;
}

const DEFAULTS: AppConfig = { port: 8080, dataDir: './data', maxPdfMB: 200 };

/** 설정 파일 문제(고치는 방법을 담은 문장). 기동 때 '[기동 실패] …' 한 줄로 보이고 끝난다 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** trustProxy 를 적는 법. 이 값을 말하는 문장(오류, 경고)이 모두 이것을 쓴다: 서로 다른 값을 권하지 않게 */
export const TRUST_PROXY_HINT =
  '프록시가 이 PC 에 있으면 "trustProxy": "loopback", 다른 PC 에 있으면 그 PC 의 IP 주소(포트 번호 없이)를 적으세요.';

const WINDOWS_PATH_HINT =
  'Windows 경로는 "D:/qaevidence-data"처럼 /를 쓰거나 역슬래시를 두 번("D:\\\\qaevidence-data") 쓰세요.';
const SAVE_AS_UTF8 = '메모장에서 [다른 이름으로 저장]을 눌러 인코딩을 "UTF-8"로 골라 다시 저장하세요.';

/**
 * config.json 의 바이트를 설정 객체로 읽는다. UTF-8 BOM 은 떼고 받아들인다.
 * UTF-16, UTF-8 이 아닌 인코딩(ANSI, CP949 등), JSON 형식 오류는 고치는 방법을 담은 ConfigError.
 */
export function parseConfigBytes(buf: Buffer): Partial<AppConfig> {
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff) || buf.includes(0)) {
    throw new ConfigError(`config.json 이 UTF-16(유니코드)으로 저장되어 있어 읽을 수 없습니다. ${SAVE_AS_UTF8}`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    text = '\uFFFD';
  }
  // 잘못된 바이트(ANSI, CP949 로 저장한 한글)나 이미 깨진 글자: 그대로 쓰면 깨진 이름의 새 폴더에 빈 시스템이 뜬다
  if (text.includes('\uFFFD')) {
    throw new ConfigError(
      `config.json 이 UTF-8 이 아닌 인코딩(ANSI, CP949 등)으로 저장되어 한글 경로가 깨집니다. ${SAVE_AS_UTF8}`,
    );
  }
  text = text.replace(/^\uFEFF/, ''); // 메모장, PowerShell 이 붙이는 BOM (TextDecoder 가 이미 뗐어도 무해)
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const hint = text.includes('\\') ? ` ${WINDOWS_PATH_HINT}` : '';
    throw new ConfigError(`config.json 형식(JSON)이 올바르지 않습니다: ${(err as Error).message}.${hint}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config.json 은 { "port": 8080, "dataDir": "./data", "maxPdfMB": 200 } 같은 객체여야 합니다.');
  }
  return raw as Partial<AppConfig>;
}

/** 설정값 검사: 잘못된 설정은 기동 단계에서 알기 쉬운 ConfigError 로 실패시킨다 */
export function validateConfig(loaded: AppConfig): void {
  if (!Number.isInteger(loaded.port) || loaded.port < 1 || loaded.port > 65535) {
    throw new ConfigError(`config.json의 port 값이 올바르지 않습니다: ${JSON.stringify(loaded.port)} (1~65535 정수)`);
  }
  // 업로드 상한은 바이트 정수로 쓰인다(multer limits.fileSize): 소수 MB 는 업로드 경로가 TypeError 로 멈춘다
  if (!Number.isInteger(loaded.maxPdfMB) || loaded.maxPdfMB < 1 || loaded.maxPdfMB > 2048) {
    throw new ConfigError(
      `config.json의 maxPdfMB 값이 올바르지 않습니다: ${JSON.stringify(loaded.maxPdfMB)} (1~2048 사이의 정수, MB 단위)`,
    );
  }
  if (typeof loaded.dataDir !== 'string' || loaded.dataDir.trim() === '') {
    throw new ConfigError('config.json의 dataDir 값이 올바르지 않습니다. 비어 있지 않은 경로를 지정하세요.');
  }
  // "C:\binder\files" 의 \b, \f 처럼 역슬래시 하나가 JSON 특수 문자로 읽힌 경로
  if (/[\u0000-\u001f\u007f]/.test(loaded.dataDir)) {
    throw new ConfigError(
      `config.json의 dataDir 에 제어 문자가 들어 있습니다(역슬래시 하나와 뒤 글자가 \\b, \\f, \\n, \\t 같은 특수 문자로 읽혔습니다). ${WINDOWS_PATH_HINT}`,
    );
  }
  if (loaded.trustProxy === true) {
    // true = 모든 프록시 신뢰 → X-Forwarded-* 위조로 IP 기반 방어(로그인 잠금)와
    // secure 쿠키 판정이 무력화된다. 프록시의 주소로 적게 한다.
    throw new ConfigError(`config.json의 trustProxy에는 true(전부 신뢰)를 쓸 수 없습니다. ${TRUST_PROXY_HINT}`);
  }
}

/** 이 서버 프로세스의 실행 계정. 이름을 찾지 못하면(컨테이너의 임의 uid 등) 숫자 uid 를 쓴다(chown 도 숫자를 받는다) */
function runningUser(): { name: string; chown: string } {
  try {
    const name = os.userInfo().username;
    return { name, chown: name };
  } catch {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    return { name: uid ? `uid ${uid}` : '현재', chown: uid || '<실행 계정>' };
  }
}

/** 셸 명령에 그대로 붙여 넣을 수 있게 경로를 감싼다(공백, 따옴표 등이 있을 때만) */
function shellQuote(p: string): string {
  return /^[\w./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

/** 폴더에 쓸 권한이 없어서 난 오류인가 (읽기 전용 마운트 포함) */
export function isPermissionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
}

/** 서비스 설치본은 자료 폴더의 권한을 바꾸지 않고 해당 권한으로 실행한다. */
export function servicePermissionHint(platform = process.platform): string {
  return platform === 'win32'
    ? '서비스로 설치했다면 실행 파일을 오른쪽 클릭하고 [관리자 권한으로 실행]을 고르세요.'
    : '서비스로 설치했다면 서비스 계정으로 실행하세요(기본 계정은 명령 앞에 sudo -u qaevidence를 붙이세요).';
}

/**
 * 폴더에 쓰지 못할 때의 안내(LNX-06): 어느 폴더에, 어떤 계정으로 실행 중인지, 어떻게 고치는지.
 * 흔한 경우는 Linux 에서 root 로 푼 설치 폴더(sudo unzip)를 일반 계정으로 실행하거나, 서비스 계정에 소유권을 주지 않은 것이다.
 * create: 아직 없는 폴더라 만들고 나서 소유권을 줘야 할 때
 */
export function permissionHint(
  folder: string,
  opts: { create?: boolean; platform?: NodeJS.Platform; user?: { name: string; chown: string } } = {},
): string {
  const user = opts.user ?? runningUser();
  if ((opts.platform ?? process.platform) === 'win32') {
    return `${user.name} 계정이 ${folder}에 쓸 수 없습니다. ${servicePermissionHint(opts.platform)} ` +
      `직접 설치했다면 폴더 속성의 [보안] 탭에서 이 계정에 '수정' 권한을 주거나 쓰기 가능한 폴더(예: C:\\qaevidence)에 압축을 풀어 실행하세요.`;
  }
  const q = shellQuote(folder);
  const fix = opts.create
    ? `폴더를 만들고 주인을 실행 계정으로 바꾸거나(sudo mkdir -p ${q} && sudo chown -R ${user.chown} ${q})`
    : `폴더 주인을 실행 계정으로 바꾸거나(sudo chown -R ${user.chown} ${q})`;
  return `${user.name} 계정이 ${folder}에 쓸 수 없습니다. ${servicePermissionHint(opts.platform)} ` +
    `직접 설치했다면 ${fix} 폴더 주인 계정으로 실행하세요.`;
}

/** 기동은 하지만 알려야 할 설정 조합 */
export function configWarnings(c: AppConfig): string[] {
  const out: string[] = [];
  if (c.secureCookies === true && (c.trustProxy === undefined || c.trustProxy === false)) {
    out.push(
      'config.json의 secureCookies 가 true 인데 trustProxy 가 없습니다. 이 앱은 HTTP 로 열리므로 HTTPS 종단 프록시와 trustProxy 없이는 로그인 쿠키가 발급되지 않아 로그인할 수 없습니다. ' +
        TRUST_PROXY_HINT,
    );
  }
  return out;
}

// server/src/config.ts (또는 server/dist/config.js) → 두 단계 위 = 저장소 루트
const here = path.dirname(fileURLToPath(import.meta.url));
export const rootDir = path.resolve(here, '..', '..');

const configPath = path.join(rootDir, 'config.json');

function loadConfig(): AppConfig {
  let loaded: AppConfig;
  if (!fs.existsSync(configPath)) {
    // 임시 파일에 다 쓴 뒤 이름을 바꿔 한 번에 나타나게 한다. 여러 프로세스가 함께 뜰 때(시험 작업자 등)
    // 다른 쪽이 쓰는 도중의 빈 파일을 읽어 JSON 오류로 멈추지 않게 하기 위함이다.
    const tmp = `${configPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(DEFAULTS, null, 2) + '\n', 'utf8');
      try {
        fs.renameSync(tmp, configPath);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        if (!fs.existsSync(configPath)) throw e;
      }
    } catch (err) {
      // root 로 푼 설치 폴더를 일반 계정으로 실행하면 여기서 EACCES (영어 원문 스택 대신 고치는 방법)
      if (!isPermissionError(err)) throw err;
      throw new ConfigError(
        `설치 폴더에 config.json 을 만들 수 없습니다(${(err as { code?: string }).code}). ${permissionHint(rootDir)}`,
      );
    }
    loaded = { ...DEFAULTS };
  } else {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(configPath);
    } catch (err) {
      const code = (err as { code?: string }).code ?? String(err);
      const hint = isPermissionError(err) ? ' ' + servicePermissionHint() : '';
      throw new ConfigError(`config.json 을 읽을 수 없습니다(${code}). 파일 권한을 확인하세요: ${configPath}${hint}`);
    }
    loaded = { ...DEFAULTS, ...parseConfigBytes(buf) };
  }
  // 환경변수 PORT 오버라이드 (검증·임시 기동용 — config.json은 건드리지 않음)
  const envPort = Number(process.env.PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) {
    loaded.port = envPort;
  }
  validateConfig(loaded);
  for (const w of configWarnings(loaded)) console.warn(`[설정 경고] ${w}`);
  return loaded;
}

/** 설정 문제는 원문 스택 대신 '[기동 실패] …' 한 줄로 알리고 끝낸다(index.ts 의 포트 사용 중 안내와 같은 형식) */
function orExit<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[기동 실패] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

export const config: AppConfig = orExit(loadConfig);

/** dataDir 절대경로 (상대경로면 저장소 루트 기준) */
export const dataDir = path.isAbsolute(config.dataDir)
  ? config.dataDir
  : path.resolve(rootDir, config.dataDir);

orExit(() => {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch (err) {
    const code = (err as { code?: string }).code ?? String(err);
    if (isPermissionError(err)) {
      throw new ConfigError(`자료 폴더(dataDir)를 만들 수 없습니다(${code}). ${permissionHint(dataDir, { create: true })}`);
    }
    throw new ConfigError(
      `자료 폴더(dataDir)를 만들 수 없습니다(${code}): ${dataDir}. config.json 의 dataDir 경로가 맞는지, 그 위치에 쓸 권한이 있는지 확인하세요.`,
    );
  }
  // 이미 있지만 쓸 수 없는 자료 폴더(서비스 계정에 소유권을 주지 않음): DB 를 열다 원문 오류로 멈추기 전에 알린다.
  // Windows 의 access() 는 폴더 ACL 을 보지 않아 늘 통과한다(그때는 예전과 같다)
  try {
    fs.accessSync(dataDir, fs.constants.W_OK);
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    throw new ConfigError(`자료 폴더(dataDir)에 쓸 수 없습니다(${(err as { code?: string }).code}). ${permissionHint(dataDir)}`);
  }
});
