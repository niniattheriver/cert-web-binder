/**
 * Windows 시작 도우미 — 서버가 실제로 응답할 때까지 기다렸다가 브라우저를 연다.
 * start-windows.bat 이 백그라운드로 실행한다(cwd = 설치 루트).
 *
 * 왜 필요한가: 첫 실행 PC에서는 Windows 보안 검사(Defender)가 동봉 실행 엔진과 수천 개
 * 파일을 처음 훑느라 기동까지 1~3분이 걸린다. 고정 지연(3초) 뒤 브라우저를 열면
 * "사이트에 연결할 수 없음"이 떠서 비개발자가 고장으로 오인한다.
 *
 * - 포트는 서버(server/src/config.ts)와 같은 규칙으로 정한다: 환경변수 PORT > config.json 의 port > 8080.
 *   config.json 은 메모장이 붙이는 UTF-8 BOM 을 떼고 읽는다. bat 은 CP949 인코딩이 민감해 설정 파싱을 이 JS 파일이
 *   대신한다(WIN-02, WP-06: 예전에는 PORT 와 BOM 붙은 config.json 을 무시해 다른 포트를 기다렸다).
 * - 최대 10분까지 1초 간격으로 /api/health를 확인하고, 이 앱(설치된 것과 같은 버전)이 ok 로 응답하면 브라우저를 연다.
 *   요청마다 5초 제한을 둔다. 같은 포트에서 다른 버전이 응답하면(이미 켜진 서비스 등) 한 번 알리고 계속 기다린다.
 * - 기본 브라우저가 Internet Explorer이거나 확인되지 않으면, 설치된 Microsoft Edge나 Chrome을 찾아 직접 연다(1.7.1).
 *   IE는 이 앱의 화면 코드를 실행하지 못해 하얀 화면만 보인다(설계서 §7 '브라우저 안내'). 둘 다 있으면 버전 번호가
 *   높은 쪽, 둘 다 없으면 Aside, ego lite 순서로 찾는다. 모두 없으면 기본 브라우저를 연다.
 *   기본 브라우저가 Chrome, Edge, Aside, ego lite, Firefox 등이면 그대로 존중한다.
 */
import { exec, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/** reg.exe 는 시스템 폴더의 것을 절대경로로 부른다. 이름만 쓰면 cwd(설치 루트)의 같은 이름 파일이 먼저 실행될 수 있다 */
const REG_EXE = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'reg.exe');

/** http 주소를 여는 기본 프로그램의 식별자(ProgId). 읽지 못하면 ''. 예: ChromeHTML, MSEdgeHTM, IE.HTTP */
export function readDefaultBrowserProgId() {
  return new Promise((resolve) => {
    execFile(
      REG_EXE,
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', '/v', 'ProgId'],
      { windowsHide: true },
      (err, stdout) => {
        const m = err ? null : /ProgId\s+REG_SZ\s+(\S+)/i.exec(String(stdout));
        resolve(m ? m[1] : '');
      },
    );
  });
}

/** 설치 폴더 안 버전 이름 폴더(예: 118.0.2088.46)에서 가장 높은 주 버전 번호. 없으면 0 */
function installedMajor(dir) {
  let best = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const m = e.isDirectory() ? /^(\d+)\.\d+\.\d+\.\d+$/.exec(e.name) : null;
      if (m) best = Math.max(best, Number(m[1]));
    }
  } catch {
    // 폴더를 읽지 못하면 버전을 모르는 것으로 둔다
  }
  return best;
}

/** 표준 설치 위치에서 Edge와 Chrome을 찾고, 둘 다 없으면 Aside, ego lite 순으로 찾는다. */
export function findBrowsers(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  const kinds = [
    { name: 'Microsoft Edge', sub: path.join('Microsoft', 'Edge', 'Application'), exe: 'msedge.exe' },
    { name: 'Chrome', sub: path.join('Google', 'Chrome', 'Application'), exe: 'chrome.exe' },
    { name: 'Aside', sub: path.join('Aside', 'Application'), exe: 'Aside.exe', fallback: true },
    { name: 'ego lite', sub: path.join('Citro Labs', 'ego lite', 'Application'), exe: 'ego.exe', fallback: true },
  ];
  const found = [];
  for (const k of kinds) {
    if (k.fallback && found.length) break;
    for (const root of roots) {
      const dir = path.join(root, k.sub);
      const file = path.join(dir, k.exe);
      if (fs.existsSync(file)) {
        found.push({ name: k.name, file, major: k.fallback ? 0 : installedMajor(dir) });
        break;
      }
    }
  }
  return found;
}

/**
 * 어떤 브라우저로 열지 정한다(순수 함수).
 * 반환: { kind: 'default' } 또는 { kind: 'exe', browser, defaultIsIE }
 */
export function pickBrowser(progId, browsers) {
  const isIE = /^IE\./i.test(progId);
  // 예전 Edge (EdgeHTML)도 이 앱을 그리지 못한다(Windows 10 초기 버전의 기본 브라우저)
  const isLegacyEdge = /^AppXq0fevzme2pys62n3e0fbqa7peapykr8v$/i.test(progId);
  if (progId && !isIE && !isLegacyEdge) return { kind: 'default' };
  if (!browsers.length) return { kind: 'default', defaultIsIE: isIE };
  // Aside와 ego lite의 제품 버전은 Chromium 버전이 아니므로 Edge와 Chrome끼리만 비교한다.
  const comparable = browsers.filter((b) => b.name === 'Microsoft Edge' || b.name === 'Chrome');
  const browser = comparable.sort((a, b) => b.major - a.major)[0] ?? browsers[0];
  return { kind: 'exe', browser, defaultIsIE: isIE };
}

/** 서버(config.ts)와 같은 규칙의 포트: 환경변수 PORT(1~65535 정수) > config.json 의 port > 8080 */
export function resolvePort(env = process.env, root = process.cwd()) {
  const envPort = Number(env.PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return envPort;
  try {
    const text = fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, '');
    const port = JSON.parse(text).port;
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {
    // config.json이 없거나 읽기 실패: 기본 8080 (설정이 잘못됐으면 서버가 기동 실패를 알린다)
  }
  return 8080;
}

/** 서버가 /api/health 에 내는 버전(server/package.json). 모르면 '' */
export function installedVersion(root = process.cwd()) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

/** /api/health 응답 본문이 이 앱의 것인가: ok 가 true 이고, 기대 버전을 알면 같은 버전 */
export function isOurHealth(body, version) {
  return !!body && body.ok === true && (!version || body.version === version);
}

function main() {
  const port = resolvePort();
  const version = installedVersion();
  const url = `http://localhost:${port}`;
  const deadline = Date.now() + 10 * 60 * 1000; // 첫 실행 보안 검사 대비 최대 10분
  let toldOther = false;

  function openDefault() {
    const cmd = process.platform === 'win32' ? `start "" ${url}` : `open ${url}`;
    exec(cmd, () => {
      // 브라우저 실행 실패는 무시한다. 콘솔 안내에 주소가 이미 표시되어 있다
    });
  }

  async function openBrowser() {
    if (process.platform !== 'win32') return openDefault();
    const choice = pickBrowser(await readDefaultBrowserProgId(), findBrowsers());
    if (choice.kind === 'default') {
      if (choice.defaultIsIE) {
        console.log('');
        console.log('  Internet Explorer에서는 화면이 열리지 않습니다.');
        console.log(`  Chrome이나 Microsoft Edge를 실행해 주소창에 ${url}을 입력하세요.`);
      }
      return openDefault();
    }
    const { browser } = choice;
    if (choice.defaultIsIE) {
      const via = browser.name === 'Chrome' ? 'Chrome으로' : `${browser.name}로`;
      console.log('');
      console.log(`  기본 브라우저가 Internet Explorer라서 ${via} 엽니다.`);
    }
    try {
      const child = spawn(browser.file, [url], { detached: true, stdio: 'ignore' });
      child.on('error', openDefault);
      child.unref();
    } catch {
      openDefault();
    }
  }

  function tick() {
    fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (isOurHealth(body, version)) return openBrowser();
        if (body && body.ok === true && !toldOther) {
          toldOther = true;
          console.log('');
          console.log(`  ${url} 에서 다른 버전(v${body.version})의 웹 바인더가 응답합니다.`);
          console.log('  이미 켜 둔 창이나 서비스가 있으면 그것을 끈 뒤 다시 실행하세요.');
        }
        retry();
      })
      .catch(retry);
  }
  function retry() {
    if (Date.now() < deadline) setTimeout(tick, 1000);
  }
  tick();
}

// 시험 코드가 함수만 불러 쓸 때(globalThis.__openWhenReadyTest = true 뒤 import)는 실행하지 않는다.
// 경로 비교로 가리지 않는 것은 설치 폴더가 정션, 링크 아래일 때 비교가 어긋나 브라우저가 아예 안 열릴 수 있어서다.
if (!globalThis.__openWhenReadyTest) main();
