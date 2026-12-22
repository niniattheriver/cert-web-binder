/**
 * 릴리스 패키징(release.mjs)이 쓰는 함수 모음. 서버 시험(vitest)에서 바로 불러 검사한다.
 * 빌드 도구라 zip 의 packaging/ 사본에는 넣지 않는다(release.mjs 가 뺀다).
 */
import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

// 첫 기동에 쓰는 가상 자료만 복사한다. 데모 계정 생성기, 개정판, 글꼴 파일은 넣지 않는다.
export function copyPracticeMaterials(repoRoot, stageDir) {
  const dest = path.join(stageDir, 'server', 'practice');
  fs.mkdirSync(dest, { recursive: true });
  for (const file of [
    'demo-pdfs/가상문항-50-개인정보보호.pdf',
    'demo-pdfs/가상문항-60-정보보안.pdf',
    'demo-pdfs/가상지침서-개인정보처리지침.pdf',
    'demo-pdfs/가상지침서-정보보안운영지침.pdf',
    'demo-anchors.json',
    'fonts/OFL.txt',
  ]) {
    fs.copyFileSync(path.join(repoRoot, 'seed', file), path.join(dest, path.basename(file)));
  }
}

/**
 * 압축 도구 확인(LNX-09). Linux, macOS 는 Info-ZIP 의 zip 명령으로 릴리스 zip 을 만든다(Windows 는 PowerShell 의
 * Compress-Archive). 없으면 모든 준비를 마친 맨 끝에서야 영어 스택(spawnSync zip ENOENT)으로 멈췄으므로, 시작할 때 본다.
 * 문제가 없으면 null, 있으면 고치는 방법을 담은 한국어 문장.
 */
export function zipToolProblem(platform = process.platform, probe = (cmd, args) => execFileSync(cmd, args, { stdio: 'ignore' })) {
  if (platform === 'win32') return null;
  try {
    probe('zip', ['-v']);
    return null;
  } catch (err) {
    const why = err && err.code === 'ENOENT' ? '설치돼 있지 않습니다' : `실행되지 않습니다(${err && (err.code ?? err.message)})`;
    return [
      `압축 도구 zip 이 ${why}. 릴리스 zip 을 만들려면 먼저 설치하세요.`,
      '  Ubuntu, Debian: sudo apt-get install zip',
      '  RHEL, Rocky:    sudo dnf install zip',
    ].join('\n');
  }
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const FLAG_UTF8 = 0x0800; // 일반 목적 비트 11: 파일 이름이 UTF-8 (APPNOTE 4.4.4)

/**
 * zip 안의 한글 같은 비ASCII 파일 이름에 UTF-8 표시(비트 11)를 단다(LNX-08).
 * Info-ZIP zip 3.0 은 이름을 UTF-8 바이트 그대로 쓰면서 이 비트를 켜지 않아, 규격대로 읽는 도구(Python zipfile,
 * Windows 탐색기 등)가 '처음 읽어주세요.txt' 같은 이름을 깨뜨린다. 중앙 디렉터리와 각 파일의 로컬 머리글 양쪽의
 * 비트만 고치고 나머지 바이트(압축 자료, CRC)는 건드리지 않는다. 이름이 UTF-8 이 아닌 항목은 그대로 두고 알린다.
 * zip64(항목 65535개 초과 또는 4GB 초과)는 다루지 않으므로 그런 zip 이면 멈춘다(조용히 틀린 zip 을 만들지 않게).
 * 돌려주는 값: { total, nonAscii, marked, notUtf8: 이름 목록 }
 */
export function markUtf8Names(zipPath, { dryRun = false } = {}) {
  const fd = fs.openSync(zipPath, dryRun ? 'r' : 'r+');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_END) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error(`zip 의 끝 레코드를 찾지 못했습니다: ${zipPath}`);
    const total = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    const zip64 = eocd >= 20 && tail.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR;
    if (zip64 || total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error(`zip64 형식이라 UTF-8 이름 표시를 달 수 없습니다(항목 ${total}개): ${zipPath}`);
    }
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    let p = 0;
    let nonAscii = 0;
    let marked = 0;
    const notUtf8 = [];
    for (let n = 0; n < total; n++) {
      if (p + 46 > cdSize || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new Error(`zip 의 중앙 디렉터리가 예상과 다릅니다(${n}번째 항목)`);
      const flags = cd.readUInt16LE(p + 8);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const localOffset = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nameLen);
      if (name.some((b) => b >= 0x80)) {
        nonAscii++;
        if (!isUtf8(name)) {
          notUtf8.push(name.toString('latin1'));
        } else if (!(flags & FLAG_UTF8)) {
          if (localOffset === 0xffffffff) throw new Error('zip64 항목이 있어 UTF-8 이름 표시를 달 수 없습니다');
          const lh = Buffer.alloc(30 + nameLen);
          fs.readSync(fd, lh, 0, lh.length, localOffset);
          if (lh.readUInt32LE(0) !== SIG_LOCAL || lh.readUInt16LE(26) !== nameLen || !lh.subarray(30).equals(name)) {
            throw new Error(`zip 의 로컬 머리글이 중앙 디렉터리와 다릅니다: ${name.toString('utf8')}`);
          }
          if (!dryRun) {
            const lflags = Buffer.alloc(2);
            lflags.writeUInt16LE(lh.readUInt16LE(6) | FLAG_UTF8);
            fs.writeSync(fd, lflags, 0, 2, localOffset + 6);
            cd.writeUInt16LE(flags | FLAG_UTF8, p + 8);
          }
          marked++;
        }
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (p !== cdSize) throw new Error('zip 의 중앙 디렉터리 길이가 항목 수와 맞지 않습니다');
    if (marked && !dryRun) fs.writeSync(fd, cd, 0, cdSize, cdOffset);
    return { total, nonAscii, marked, notUtf8 };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 처음 읽어주세요.txt 본문(줄바꿈 CRLF, BOM 은 쓰는 쪽에서 붙인다).
 * rootScripts: zip 루트에 넣는 간단 실행 스크립트 이름들(이 플랫폼용만)
 */
export function readmeFirstText(rootScripts) {
  return [
    '우수검사실 신임인증 웹 바인더: 처음 읽어주세요',
    '',
    ...(rootScripts.includes('start-windows.bat')
      ? [
          '[Windows] start-windows.bat 파일을 더블클릭하면 실행됩니다.',
          '  - 검은 창이 뜨고, 준비가 끝나면 브라우저가 자동으로 열립니다.',
          '  - 처음 실행하는 PC에서는 보안 검사 때문에 1~3분 걸릴 수 있습니다.',
          '    화면이 늦게 떠도 고장이 아닙니다. 검은 창을 닫지 말고 기다려 주세요.',
          '  - 검은 창을 닫으면 프로그램도 종료됩니다.',
        ]
      : []),
    // Linux 서버에는 보통 화면과 브라우저가 없다: 서버에서 브라우저를 열라고 하지 않는다(LNX-03)
    ...(rootScripts.includes('start-linux.sh')
      ? [
          '[Linux] 터미널에서 sh start-linux.sh를 실행합니다. 상시 운영(자동 시작)은 docs 폴더의 INSTALL 문서를 보세요.',
          '  - 이 서버에는 브라우저가 없어도 됩니다. 직원은 각자 PC의 Chrome이나 Microsoft Edge에서',
          '    http://<이 서버의 IP 주소>:8080 으로 접속합니다(포트는 config.json의 port).',
          '  - 서버의 주소는 실행 화면의 "같은 내부망에서 열기" 줄에 나옵니다.',
          '  - 필요한 환경: Linux x64, glibc 2.29 이상(Ubuntu 22.04, Debian 12, RHEL/Rocky 9 이상).',
        ]
      : []),
    '',
    // 브라우저 조건(설계서 §7 '브라우저 안내'). 버전 번호는 README '필요한 환경'과 같게 둔다.
    '[필요한 환경]',
    '  - 인터넷: 필요 없습니다. 실행 엔진, 글꼴, PDF 부품이 모두 이 폴더 안에 있어',
    '    인터넷이 막힌 내부망(폐쇄망) PC에서도 그대로 동작합니다.',
    '  - 브라우저: Chrome 또는 Microsoft Edge, 버전 100 이상(최신 버전 권장).',
    '    Chrome과 Edge의 버전은 주소창에 chrome://version 또는 edge://version을 입력하면 맨 윗줄에 나옵니다.',
    '    Chromium 기반 브라우저인 Aside 2.0.2651.161(Chromium 159),',
    '    ego lite 0.6.5.39(Chromium 158)에서도 쓸 수 있습니다.',
    '    Aside에서는 Ctrl을 누른 채 [창 분리]를 눌러 새 탭으로 여세요.',
    '    파일이 저장되지 않으면 ego lite로 내려받으세요.',
    '  - Internet Explorer와 Edge의 Internet Explorer 모드에서는 열리지 않습니다.',
    '    Chrome이나 Edge를 직접 실행해 주소창에 주소를 입력하세요. PC의 기본 브라우저는 바꾸지 않아도 됩니다.',
    '',
    '처음에는 브라우저의 "관리자 비밀번호 만들기" 화면에서 비밀번호를 정하세요. 아이디는 admin입니다.',
    '다른 PC에서 처음 설정할 때는 서버 실행 창이나 서버의 data 폴더 안에 있는 setup-code.txt 파일에서',
    '설치 번호를 확인해 입력하세요. 설정을 마치면 이 파일은 자동으로 지워집니다.',
    '로그인한 뒤 [사용자 계정 관리]에서 만료일 없는 관리자를 한 명 더 만들어 두세요.',
    '',
    '관리자 비밀번호를 잊으면 서버 PC에서 다음과 같이 새로 정하세요. 서버를 끌 필요는 없습니다.',
    ...(rootScripts.includes('start-windows.bat')
      ? [
          '  - Windows에서는 이 폴더의 "관리자 비밀번호 다시 만들기.bat"를 더블클릭하세요.',
          '    서비스로 설치했다면 파일을 오른쪽 클릭하고 [관리자 권한으로 실행]을 고르세요.',
        ]
      : []),
    ...(rootScripts.includes('start-linux.sh')
      ? [
          '  - Linux에서는 이 폴더에서 ./reset-admin-password.sh를 실행하세요.',
          '    서비스로 설치했다면 서비스 계정으로 실행하세요(예: sudo -u qaevidence ./reset-admin-password.sh).',
        ]
      : []),
    '관리자 아이디를 고르고 새 비밀번호를 두 번 입력하세요. 그 계정으로 열어 둔 화면은 모두 로그아웃됩니다.',
    '',
    '다른 PC에서 접속하려면 실행 창에 표시되는 "같은 내부망에서 열기" 주소를 사용하세요.',
    '자세한 설치, 운영 방법은 docs 폴더의 INSTALL 문서를 참고하세요.',
    '제3자 구성요소의 라이선스는 NOTICE 파일에 있습니다.',
    '',
    '심사점검표(인증 문항)의 저작권은 진단검사의학재단에 있습니다. 이 프로그램에는 문항이 들어 있지 않습니다.',
    '기관이 받은 문항 PDF를 직접 등록해 기관 안의 신임인증 준비에만 쓰세요(사용 안내의 심사점검표 저작권 참고).',
    '',
    '본 제품은 한컴의 HWP 문서 파일(.hwp) 공개 문서를 참고하여 개발하였습니다.',
  ].join('\r\n');
}

// ── 라이선스(RP-03, PUB-02) ───────────────────────────────────────────────
// 배포 zip 에 실제로 들어가는 패키지를 release.mjs 와 같은 규칙으로 모으고, 허용 라이선스와 금지 패키지를 검사하고,
// THIRD_PARTY_LICENSES.txt 를 만든다. release.mjs, packaging/check-licenses.mjs, 서버 시험이 같은 함수를 쓴다.

function readPkgJson(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return {};
  }
}

function findPkgDir(searchRoots, name) {
  for (const root of searchRoots) {
    const p = path.join(root, ...name.split('/'));
    if (fs.existsSync(path.join(p, 'package.json'))) return p;
  }
  return null;
}

/** dir/node_modules 바로 아래의 패키지 폴더들(@scope/이름 포함) */
function nestedPkgDirs(dir) {
  const nm = path.join(dir, 'node_modules');
  if (!fs.existsSync(nm)) return [];
  const out = [];
  for (const e of fs.readdirSync(nm, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    if (e.name.startsWith('@')) {
      for (const s of fs.readdirSync(path.join(nm, e.name), { withFileTypes: true })) {
        if (s.isDirectory()) out.push(path.join(nm, e.name, s.name));
      }
    } else {
      out.push(path.join(nm, e.name));
    }
  }
  return out;
}

/**
 * 서버 쪽 prod 폐쇄집합(release.mjs 가 zip 의 node_modules 로 복사하는 것). roots 에서 dependencies,
 * optionalDependencies 를 따라간다. 패키지가 자체 중첩 node_modules(디듀프 안 된 사본)를 가지면 사본은 폴더째
 * 함께 복사되지만, 그 사본이 요구하는 의존성은 최상위로 호이스팅되어 있을 수 있어 그 의존성도 큐에 넣는다
 * (미탐지 시 배포본이 부팅 실패, 예: lazystream/node_modules/readable-stream@2 → process-nextick-args).
 * found: 이름 → 최상위 폴더. missing: 설치되지 않은 optional(다른 플랫폼용 등).
 */
export function collectServerClosure(searchRoots, roots) {
  const found = new Map();
  const missing = new Set();
  const queue = [...roots];
  const enqueueDeps = (pj) => {
    for (const set of [pj.dependencies, pj.optionalDependencies]) {
      if (set) for (const n of Object.keys(set)) queue.push(n);
    }
  };
  const enqueueNested = (dir) => {
    for (const pdir of nestedPkgDirs(dir)) {
      enqueueDeps(readPkgJson(pdir));
      enqueueNested(pdir);
    }
  };
  while (queue.length) {
    const dep = queue.shift();
    if (found.has(dep) || missing.has(dep)) continue;
    const dir = findPkgDir(searchRoots, dep);
    if (!dir) {
      missing.add(dep);
      continue;
    }
    found.set(dep, dir);
    enqueueDeps(readPkgJson(dir));
    enqueueNested(dir);
  }
  return { found, missing };
}

/** 웹 쪽 의존성 폐쇄집합(dependencies, optional, peer). web/dist 번들을 만든 패키지들(번들에 안 들어가는 선택 의존성 포함) */
export function collectWebClosure(searchRoots, roots) {
  const found = new Map();
  const queue = [...roots];
  while (queue.length) {
    const dep = queue.shift();
    if (found.has(dep)) continue;
    const dir = findPkgDir(searchRoots, dep);
    if (!dir) continue; // 미설치 optional, peer
    found.set(dep, dir);
    const pj = readPkgJson(dir);
    for (const set of [pj.dependencies, pj.optionalDependencies, pj.peerDependencies]) {
      if (set) for (const n of Object.keys(set)) queue.push(n);
    }
  }
  return found;
}

/** package.json 의 라이선스 표기(옛 형식 license.type, licenses[] 포함). 없으면 '' */
export function declaredLicense(pj) {
  if (typeof pj.license === 'string') return pj.license.trim();
  if (pj.license && typeof pj.license.type === 'string') return pj.license.type.trim();
  if (Array.isArray(pj.licenses)) {
    const t = pj.licenses.map((l) => (typeof l === 'string' ? l : l?.type)).filter(Boolean);
    if (t.length === 1) return t[0];
    if (t.length > 1) return `(${t.join(' OR ')})`;
  }
  return '';
}

function repositoryOf(pj) {
  const r = typeof pj.repository === 'string' ? pj.repository : pj.repository?.url;
  return r ? String(r) : '';
}

function authorOf(pj) {
  const a = typeof pj.author === 'string' ? pj.author : pj.author?.name;
  // 이름만 적는다(전자우편, 누리집 주소는 뺀다)
  return a ? String(a).replace(/<[^>]*>/g, '').replace(/\([^)]*\)/g, '').trim() : '';
}

/**
 * 폐쇄집합(이름 → 최상위 폴더)을 zip 에 실제로 들어가는 패키지 목록으로 편다. nested 이면 각 패키지 안의
 * 중첩 사본(node_modules/a/node_modules/b)도 따로 센다(copyDir 가 폴더째 복사하므로 함께 배포된다).
 */
export function shippedPackages(found, { nested = true } = {}) {
  const out = [];
  const add = (dir, relPath) => {
    const pj = readPkgJson(dir);
    out.push({
      name: pj.name ?? relPath.split('/node_modules/').pop(),
      version: pj.version ?? '?',
      license: declaredLicense(pj),
      repository: repositoryOf(pj),
      author: authorOf(pj),
      dir,
      relPath,
    });
    if (nested) {
      for (const sub of nestedPkgDirs(dir)) {
        add(sub, `${relPath}/node_modules/${path.relative(path.join(dir, 'node_modules'), sub).split(path.sep).join('/')}`);
      }
    }
  };
  for (const [name, dir] of found) add(dir, name);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** release.mjs 와 같은 규칙으로 서버, 웹 폐쇄집합을 모은다 */
export function releaseClosures(repoRoot) {
  const serverPkg = readPkgJson(path.join(repoRoot, 'server'));
  const webPkg = readPkgJson(path.join(repoRoot, 'web'));
  const serverRoots = [...Object.keys(serverPkg.dependencies ?? {}), 'tsx'];
  const { found, missing } = collectServerClosure(
    [path.join(repoRoot, 'node_modules'), path.join(repoRoot, 'server', 'node_modules')],
    serverRoots,
  );
  const webFound = collectWebClosure(
    [path.join(repoRoot, 'web', 'node_modules'), path.join(repoRoot, 'node_modules')],
    Object.keys(webPkg.dependencies ?? {}),
  );
  return {
    serverFound: found,
    serverMissing: missing,
    server: shippedPackages(found),
    web: shippedPackages(webFound, { nested: false }),
  };
}

/**
 * 허용 라이선스(설계서 §1 의존성 정책: MIT/Apache 계열의 permissive). 글꼴의 SIL OFL 1.1 은 글꼴 자산
 * (Pretendard, pdf.js 의 Liberation)에만 허용하므로 npm 패키지에서 나오면 걸러 낸다.
 */
export const ALLOWED_LICENSES = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'Zlib', 'BlueOak-1.0.0'];
// SPDX 이전의 표기 가운데 뜻이 분명한 것
const LEGACY_LICENSE_NAMES = { 'MIT/X11': 'MIT' };

/**
 * 간단한 SPDX 식(괄호, AND, OR, WITH)을 허용 목록과 대조한다. OR 은 하나만 허용 목록에 있으면 된다(그 라이선스를
 * 골라 쓴다). AND 는 모두 있어야 한다. WITH 의 예외 조항은 권리를 더할 뿐이라 앞의 라이선스로 판단한다.
 * 해석할 수 없는 표기와 빈 표기는 허용하지 않는다.
 */
export function licenseAllowed(expr, allowed = ALLOWED_LICENSES) {
  const raw = String(expr ?? '').trim();
  const text = LEGACY_LICENSE_NAMES[raw] ?? raw;
  if (!text) return false;
  const tokens = text.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').trim().split(/\s+/);
  let i = 0;
  const fail = () => {
    throw new Error('parse');
  };
  const factor = () => {
    const t = tokens[i++];
    if (t === undefined) fail();
    if (t === '(') {
      const v = orExpr();
      if (tokens[i++] !== ')') fail();
      return v;
    }
    if (t === ')' || /^(AND|OR|WITH)$/i.test(t)) fail();
    if (/^WITH$/i.test(tokens[i] ?? '')) {
      i += 1;
      if (tokens[i++] === undefined) fail();
    }
    return allowed.includes(LEGACY_LICENSE_NAMES[t] ?? t);
  };
  const andExpr = () => {
    let v = factor();
    while (/^AND$/i.test(tokens[i] ?? '')) {
      i += 1;
      const w = factor();
      v = v && w;
    }
    return v;
  };
  const orExpr = () => {
    let v = andExpr();
    while (/^OR$/i.test(tokens[i] ?? '')) {
      i += 1;
      const w = andExpr();
      v = v || w;
    }
    return v;
  };
  try {
    const v = orExpr();
    return i === tokens.length ? v : false;
  } catch {
    return false;
  }
}

/** 설계서 §1 과 CLAUDE.md 의 금지 목록(이름 끝의 '/*' 는 그 범위(scope)의 모든 패키지). PyMuPDF 는 파이썬이지만 같은 이름이 오면 막는다 */
export const FORBIDDEN_PACKAGES = ['xlsx', 'pymupdf', 'lucia', '@lucia-auth/*', '@react-pdf-viewer/*', 'ckeditor5', '@ckeditor/*', 'wkhtmltopdf'];

export function isForbiddenPackage(name) {
  const n = String(name).toLowerCase();
  return FORBIDDEN_PACKAGES.some((f) => (f.endsWith('/*') ? n.startsWith(f.slice(0, -1)) : n === f));
}

/**
 * 허용 목록 밖이지만 이유를 확인하고 NOTICE 에 밝힌 것('이름@버전': '이유'). 경고는 계속 찍는다. 새 항목은 근거 없이 더하지 않는다.
 * 지금은 비어 있다: 라이선스 표기가 없던 buffers 0.1.1 은 package.json 의 overrides 로 unzipper 를 0.12 로 올려 빠졌다.
 */
export const LICENSE_EXCEPTIONS = {};

/** 패키지 목록을 검사한다: forbidden(금지 패키지), flagged(허용 목록 밖, 예외 아님), excepted(예외로 밝힌 것) */
export function checkLicensePolicy(pkgs) {
  const forbidden = [];
  const flagged = [];
  const excepted = [];
  for (const p of pkgs) {
    if (isForbiddenPackage(p.name)) forbidden.push(p);
    else if (!licenseAllowed(p.license)) (LICENSE_EXCEPTIONS[`${p.name}@${p.version}`] ? excepted : flagged).push(p);
  }
  return { forbidden, flagged, excepted };
}

/** package-lock.json 의 모든 패키지(개발용 포함) 가운데 금지 패키지 이름 */
export function forbiddenInLockfile(lock) {
  const names = new Set();
  for (const [key, v] of Object.entries(lock?.packages ?? {})) {
    const name = v?.name ?? key.split('node_modules/').pop();
    if (name && isForbiddenPackage(name)) names.add(name);
  }
  return [...names].sort();
}

const LICENSE_FILE_RE = /^(licen[cs]e|copying|notice)([.-]|$)/i;

export function licenseFilesIn(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && LICENSE_FILE_RE.test(e.name))
    .map((e) => e.name)
    .sort();
}

function noLicenseFileNote(p) {
  const meta = `package.json 의 license: ${p.license || '없음'}, 저장소: ${p.repository || '없음'}, 저자: ${p.author || '없음'}`;
  if (p.name.startsWith('@napi-rs/canvas-')) {
    return `(이 플랫폼 패키지에는 라이선스 파일이 없습니다. @napi-rs/canvas 의 MIT 라이선스를 따르고, 네이티브 파일에 묶인 Skia 등의 전문은 [3] 절에 있습니다. ${meta})`;
  }
  if (p.name.startsWith('@esbuild/')) {
    return `(이 플랫폼 패키지에는 라이선스 파일이 없습니다. esbuild 항목의 MIT 라이선스를 따릅니다. ${meta})`;
  }
  return `(패키지에 라이선스 파일이 없습니다. ${meta})`;
}

/**
 * THIRD_PARTY_LICENSES.txt 본문. server, web: shippedPackages() 결과. canvasComponents: @napi-rs/canvas 네이티브 파일에
 * 묶인 구성요소의 전문(packaging/licenses/canvas-native-components.txt).
 */
export function thirdPartyLicensesText({ version, platform, server, web, canvasComponents }) {
  const lines = [
    `인증 근거자료 웹 바인더 ${version} (${platform}) 배포 zip 에 든 제3자 구성요소의 라이선스 전문입니다.`,
    '요약은 NOTICE 에 있습니다. 릴리스 스크립트(packaging/release.mjs)가 빌드할 때 node_modules 에서 모았습니다.',
    '',
    '[1] 서버: zip 의 node_modules/ 에 그대로 들어 있는 패키지(중첩 사본 포함)',
    '[2] 웹 화면: web/dist 번들을 만든 의존성 폐쇄집합(번들은 라이선스 주석을 남기지 않습니다)',
    '[3] @napi-rs/canvas 네이티브 파일에 묶인 구성요소(Skia 등)',
    '[4] Node.js 실행 파일: runtime/NODE_LICENSE.txt',
    '',
    `${'='.repeat(72)}`,
    `[1] 서버: 패키지 ${server.length}개`,
    `${'='.repeat(72)}`,
    '',
  ];
  const entry = (tag, p) => {
    lines.push(`=== [${tag}] ${p.name}@${p.version} (${p.license || '라이선스 표기 없음'})${p.relPath !== p.name ? `  위치: node_modules/${p.relPath}` : ''}`);
    const files = licenseFilesIn(p.dir);
    if (!files.length) lines.push(noLicenseFileNote(p));
    for (const f of files) lines.push(fs.readFileSync(path.join(p.dir, f), 'utf8').trim());
    lines.push('');
  };
  for (const p of server) entry('server', p);
  const serverIds = new Set(server.map((p) => `${p.name}@${p.version}`));
  lines.push(`${'='.repeat(72)}`, `[2] 웹 화면: 패키지 ${web.length}개`, `${'='.repeat(72)}`, '');
  for (const p of web) {
    if (serverIds.has(`${p.name}@${p.version}`)) {
      lines.push(`=== [web] ${p.name}@${p.version} (${p.license || '라이선스 표기 없음'}): 전문은 [1] 서버의 같은 항목에 있습니다.`, '');
    } else {
      entry('web', p);
    }
  }
  lines.push(`${'='.repeat(72)}`, '[3] @napi-rs/canvas 네이티브 파일에 묶인 구성요소', `${'='.repeat(72)}`, '');
  lines.push(String(canvasComponents ?? '').trim(), '');
  lines.push(`${'='.repeat(72)}`, '[4] Node.js 실행 파일', `${'='.repeat(72)}`, '');
  lines.push('runtime/ 의 Node.js 실행 파일의 라이선스 전문은 runtime/NODE_LICENSE.txt 에 있습니다.', '');
  return lines.join('\n');
}

const NODE_LICENSE_HEAD = 'Node.js is licensed for use as follows:';

function readNodeLicense(file) {
  try {
    const t = fs.readFileSync(file, 'utf8');
    return t.startsWith(NODE_LICENSE_HEAD) && t.length > 10_000 ? t : null;
  } catch {
    return null;
  }
}

/**
 * 동봉할 Node.js 의 라이선스 원문(PUB-02). 네트워크를 쓰지 않는다. 먼저 빌드에 쓰는 Node 실행 파일 옆(공식 배포판은
 * Windows 는 node.exe 와 같은 폴더, 그 밖에는 bin/ 의 상위 폴더에 LICENSE 가 있다)을 보고, 없으면 저장소에 넣어 둔
 * 같은 주 버전의 사본(vendoredDir/node-v<버전>-LICENSE.txt)을 쓴다. 둘 다 없으면 멈춘다(두 줄짜리 대체문을 넣지 않는다).
 */
export function nodeLicenseFor({ execPath = process.execPath, nodeVersion = process.versions.node, platform = process.platform, vendoredDir }) {
  const beside =
    platform === 'win32'
      ? [path.join(path.dirname(execPath), 'LICENSE')]
      : [path.join(path.dirname(path.dirname(execPath)), 'LICENSE'), path.join(path.dirname(execPath), 'LICENSE')];
  for (const file of beside) {
    const text = readNodeLicense(file);
    if (text) return { text, source: file, sourceVersion: nodeVersion };
  }
  const major = String(nodeVersion).split('.')[0];
  const cmp = (a, b) => {
    for (let k = 1; k <= 3; k++) if (Number(a[k]) !== Number(b[k])) return Number(b[k]) - Number(a[k]);
    return 0;
  };
  const copies = (vendoredDir && fs.existsSync(vendoredDir) ? fs.readdirSync(vendoredDir) : [])
    .map((n) => /^node-v(\d+)\.(\d+)\.(\d+)-LICENSE\.txt$/.exec(n))
    .filter((m) => m && m[1] === major)
    .sort(cmp);
  for (const m of copies) {
    const file = path.join(vendoredDir, m[0]);
    const text = readNodeLicense(file);
    if (!text) continue;
    const v = `${m[1]}.${m[2]}.${m[3]}`;
    const head =
      v === nodeVersion
        ? ''
        : `이 파일은 Node.js v${v} 의 LICENSE 원문입니다. 함께 든 실행 파일은 v${nodeVersion} 입니다` +
          '(빌드한 PC 의 Node 실행 파일 옆에 LICENSE 가 없어 저장소에 넣어 둔 같은 주 버전의 사본을 썼습니다).\n\n';
    return { text: head + text, source: file, sourceVersion: v };
  }
  throw new Error(
    `Node.js v${nodeVersion} 의 라이선스 원문(LICENSE)을 찾지 못했습니다. 실행 파일 옆(${beside.join(', ')})에도, ` +
      `${vendoredDir ?? 'packaging/licenses'} 에도 v${major} 사본이 없습니다. 공식 Node 배포판의 LICENSE 를 ` +
      `packaging/licenses/node-v<버전>-LICENSE.txt 로 넣은 뒤 다시 만드세요.`,
  );
}

/** 배포 zip 에 꼭 있어야 하는 라이선스 파일(설치 루트 기준 경로) */
export const REQUIRED_LICENSE_FILES = [
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_LICENSES.txt',
  'runtime/NODE_LICENSE.txt',
  'server/practice/OFL.txt',
  'web/dist/fonts/LICENSE-Pretendard.txt',
  'web/dist/pdfjs/cmaps/LICENSE',
  'web/dist/pdfjs/standard_fonts/LICENSE_FOXIT',
  'web/dist/pdfjs/standard_fonts/LICENSE_LIBERATION',
  'node_modules/pdfjs-dist/LICENSE',
  'node_modules/pdfjs-dist/cmaps/LICENSE',
  'node_modules/pdfjs-dist/standard_fonts/LICENSE_FOXIT',
  'node_modules/pdfjs-dist/standard_fonts/LICENSE_LIBERATION',
  'node_modules/@napi-rs/canvas/LICENSE',
];

/**
 * 준비한 설치 폴더(stageDir)의 라이선스 파일 문제 목록(비었으면 통과). 파일이 없거나 거의 비었거나,
 * Node 라이선스가 원문이 아니거나, THIRD_PARTY_LICENSES.txt 에 Skia 절이 없으면 알린다.
 */
export function licenseFileProblems(stageDir, required = REQUIRED_LICENSE_FILES) {
  const problems = [];
  for (const rel of required) {
    const p = path.join(stageDir, ...rel.split('/'));
    let size = -1;
    try {
      size = fs.statSync(p).size;
    } catch {
      /* 없음 */
    }
    if (size < 0) problems.push(`${rel}: 없음`);
    else if (size < 200) problems.push(`${rel}: 내용이 거의 없음(${size}바이트)`);
  }
  const node = path.join(stageDir, 'runtime', 'NODE_LICENSE.txt');
  if (fs.existsSync(node) && !fs.readFileSync(node, 'utf8').includes(NODE_LICENSE_HEAD)) {
    problems.push('runtime/NODE_LICENSE.txt: Node.js 라이선스 원문이 아님');
  }
  const third = path.join(stageDir, 'THIRD_PARTY_LICENSES.txt');
  if (fs.existsSync(third) && !/=== Skia \(BSD-3-Clause\)/.test(fs.readFileSync(third, 'utf8'))) {
    problems.push('THIRD_PARTY_LICENSES.txt: @napi-rs/canvas 에 묶인 Skia 등의 전문([3] 절)이 없음');
  }
  return problems;
}
