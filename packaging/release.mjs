/**
 * 릴리스 패키징 스크립트 (설계서 §7 배포 구조)
 *
 * 산출물: dist/<name>-<version>-<platform>.zip
 * 압축 해제 시 "설치 루트" 레이아웃이 그대로 펼쳐진다:
 *
 *   설치루트/                     (예: /opt/qaevidence, C:\qaevidence)
 *   ├── server/                   ┐
 *   ├── web/dist/                 │ 설계서 §7의 app/ 묶음 = 업그레이드 시 교체 대상
 *   ├── node_modules/             │ (prod 의존성 + tsx 런타임, 이 플랫폼용으로 빌드됨)
 *   ├── runtime/                  │ (동봉 Node 실행 파일 — 사용자 PC에 Node 설치 불필요,
 *   │                             │  네이티브 모듈과 항상 같은 버전이라 ABI 불일치 없음)
 *   ├── package.json              ┘
 *   ├── config.example.json       ← config.json 으로 복사해 사용(port/dataDir/maxPdfMB)
 *   ├── packaging/                (systemd·WinSW·Dockerfile·설치 안내)
 *   ├── docs/                     (설치·운영 문서, 한국어)
 *   ├── README.md, NOTICE, LICENSE (설명서, 제3자 라이선스 고지, 이 제품의 라이선스)
 *   ├── THIRD_PARTY_LICENSES.txt  (zip 에 든 제3자 구성요소(서버, 웹, Skia 등)의 라이선스 전문)
 *   ├── start-windows.bat 또는 start-linux.sh, 처음 읽어주세요.txt
 *   ├── 관리자 비밀번호 다시 만들기.bat 또는 reset-admin-password.sh
 *   ├── config.json               ← 최초 기동 시 자동 생성(없으면). 업그레이드가 건드리지 않음
 *   └── data/                     ← 모든 런타임 상태. 업그레이드가 절대 건드리지 않음
 *
 * 실행(프로덕션):  NODE_ENV=production node --import tsx server/src/index.ts   (cwd=설치루트)
 * 업그레이드: 서비스 중지 → server/·web/·node_modules/·package.json 교체 → 시작
 *            (config.json·data/ 는 그대로 둔다). packaging/upgrade.* 스크립트가 이를 대신 수행.
 *
 * 원칙:
 *  - 새 npm 의존성을 설치하지 않는다. 이미 설치·빌드된 node_modules 에서 prod 의존성
 *    폐쇄집합(closure)만 복사한다 → 완전 오프라인, 이 플랫폼용 네이티브 바이너리 재사용.
 *  - data/·_로컬자료/·*.test.ts·config.json(실값)은 절대 담지 않는다.
 *  - cMaps/standard_fonts 는 web build(web/dist/pdfjs) 와 node_modules/pdfjs-dist(서버 추출)에 포함.
 *  - 라이선스(RP-03, PUB-02): 폐쇄집합을 허용 목록과 금지 목록에 대조해 어긋나면 멈추고, Node.js 라이선스 원문은
 *    네트워크 없이 실행 파일 옆이나 packaging/licenses/ 의 사본에서 가져오며, zip 에 들어갈 라이선스 파일이 빠졌으면 멈춘다.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkLicensePolicy,
  collectServerClosure,
  copyPracticeMaterials,
  licenseFileProblems,
  markUtf8Names,
  nodeLicenseFor,
  readmeFirstText,
  releaseClosures,
  thirdPartyLicensesText,
  zipToolProblem,
} from './release-lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const log = (...a) => console.log('[release]', ...a);

// ── 메타 ────────────────────────────────────────────────────────────────
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const serverPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server', 'package.json'), 'utf8'));
const version = rootPkg.version ?? '0.0.0';
const name = rootPkg.name ?? 'cert-web-binder';
const platform = `${process.platform}-${process.arch}`;
const stageName = `${name}-${version}-${platform}`;

const distDir = path.join(repoRoot, 'dist');
const stageRoot = path.join(distDir, 'stage');
const stageDir = path.join(stageRoot, stageName);

// ── 유틸: 제외 패턴 있는 재귀 복사 ──────────────────────────────────────
function copyDir(src, dest, skip = () => false) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (skip(s, entry)) continue;
    if (entry.isDirectory()) copyDir(s, d, skip);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d);
    else fs.copyFileSync(s, d);
  }
}

// ── node_modules prod 폐쇄집합 계산(오프라인): release-lib.mjs 의 collectServerClosure ──────
const searchRoots = [
  path.join(repoRoot, 'node_modules'),
  path.join(repoRoot, 'server', 'node_modules'),
];

// ── 실행 ────────────────────────────────────────────────────────────────
log(`패키징 시작: ${stageName}`);

// 시작 전 확인: 압축 도구가 없으면 웹 빌드와 복사를 다 마친 맨 끝에서야 영어 스택으로 멈췄다(LNX-09)
const zipProblem = zipToolProblem();
if (zipProblem) {
  console.error(`[release] ${zipProblem}`);
  process.exit(1);
}

// 0) 정리
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

// 1) 웹 빌드 (copy-pdf-assets(cmaps/standard_fonts) → vite build)
// Windows에서 npm은 npm.cmd(배치 파일)라 shell 없이는 스폰 불가(패치된 Node는 EINVAL) —
// 인자가 정적 문자열뿐이므로 win32에서만 shell 사용해도 이스케이프 위험 없음.
log('web 빌드 (npm run build -w web)…');
execFileSync('npm', ['run', 'build', '-w', 'web'], {
  cwd: repoRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
const webDist = path.join(repoRoot, 'web', 'dist');
if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  throw new Error('web/dist/index.html 이 없습니다 — 웹 빌드 실패');
}

// 2) 서버 소스 (테스트 제외)
copyDir(
  path.join(repoRoot, 'server', 'src'),
  path.join(stageDir, 'server', 'src'),
  (s) => /\.test\.ts$/.test(s) || s.endsWith('.DS_Store'),
);
for (const f of ['package.json', 'tsconfig.json']) {
  fs.copyFileSync(path.join(repoRoot, 'server', f), path.join(stageDir, 'server', f));
}
copyPracticeMaterials(repoRoot, stageDir);

// 3) 웹 dist
copyDir(webDist, path.join(stageDir, 'web', 'dist'), (s) => s.endsWith('.DS_Store'));

// 4) 설정 견본 + 런타임 package.json
fs.copyFileSync(
  path.join(repoRoot, 'config.example.json'),
  path.join(stageDir, 'config.example.json'),
);
fs.writeFileSync(
  path.join(stageDir, 'package.json'),
  JSON.stringify(
    {
      name,
      version,
      private: true,
      type: 'module',
      description: '인증 문항 근거자료 관리 웹 바인더 (배포 번들)',
      scripts: { start: 'node --import tsx server/src/index.ts' },
    },
    null,
    2,
  ) + '\n',
);

// 5) packaging(자기 자신 제외) + docs
copyDir(here, path.join(stageDir, 'packaging'), (s, e) => {
  const base = path.basename(s);
  // 빌드 도구(release*.mjs, check-licenses.mjs), 빌드 때만 쓰는 라이선스 원본(licenses/), CI 기동 시험(ci/)은 설치본에 필요 없다
  return (
    /^release(-lib)?\.mjs$/.test(base) ||
    base === 'check-licenses.mjs' ||
    base === '.DS_Store' ||
    (e.isDirectory() && (base === 'node_modules' || base === 'licenses' || base === 'ci'))
  );
});
// 5-1) 시작과 관리자 비밀번호 다시 만들기는 zip 루트에서도 바로 실행한다.
// 빌드 플랫폼의 zip 에는 그 플랫폼용 스크립트만 담는다(다른 플랫폼 스크립트가 함께 보이면 비개발자가 헷갈린다).
// darwin 로컬 빌드는 검증용이라 둘 다 유지. packaging/ 폴더 사본에는 항상 둘 다 있다(IT 참고용).
const rootScripts = [
  ...(process.platform !== 'linux' ? ['start-windows.bat', '관리자 비밀번호 다시 만들기.bat'] : []),
  ...(process.platform !== 'win32' ? ['start-linux.sh', 'reset-admin-password.sh'] : []),
];
for (const f of rootScripts) {
  fs.copyFileSync(path.join(here, f), path.join(stageDir, f));
  if (f.endsWith('.sh')) fs.chmodSync(path.join(stageDir, f), 0o755);
}

// 5-2) 처음 읽어주세요.txt: 압축 해제 직후 무엇을 실행할지 안내 (UTF-8 BOM + CRLF: 메모장 호환, 본문은 release-lib.mjs)
const readmeFirstBody = readmeFirstText(rootScripts);
fs.writeFileSync(path.join(stageDir, '처음 읽어주세요.txt'), '\uFEFF' + readmeFirstBody + '\r\n');
if (fs.existsSync(path.join(repoRoot, 'docs'))) {
  copyDir(path.join(repoRoot, 'docs'), path.join(stageDir, 'docs'), (s) => s.endsWith('.DS_Store'));
}
// 5-3) 설명서와 라이선스 고지: README(한컴 공개 문서 출처 문구 포함), NOTICE(제3자 라이선스), LICENSE(이 제품)
for (const f of ['README.md', 'NOTICE', 'LICENSE']) {
  fs.copyFileSync(path.join(repoRoot, f), path.join(stageDir, f));
}

// 6) node_modules (prod 폐쇄집합)
log('node_modules prod 폐쇄집합 복사…');
const roots = [...Object.keys(serverPkg.dependencies ?? {}), 'tsx'];
const { found, missing } = collectServerClosure(searchRoots, roots);
const nmDest = path.join(stageDir, 'node_modules');
for (const [dep, srcDir] of found) {
  copyDir(srcDir, path.join(nmDest, ...dep.split('/')), (s) => s.endsWith('.DS_Store'));
}
log(`  패키지 ${found.size}개 복사 (건너뛴 미설치 optional ${missing.size}개)`);
if (!found.has('better-sqlite3') || !found.has('tsx')) {
  throw new Error('필수 런타임 패키지(better-sqlite3/tsx)를 node_modules 에서 찾지 못했습니다');
}

// 6-1) 라이선스(RP-03, PUB-02). 서버 폐쇄집합(중첩 사본 포함)과 웹 의존성 폐쇄집합을 허용 목록, 금지 목록과 대조하고
//      (어긋나면 멈춘다), 세 곳의 전문을 THIRD_PARTY_LICENSES.txt 한 파일에 모은다: 서버 패키지, 웹 번들의 의존성,
//      @napi-rs/canvas 네이티브 파일에 묶인 Skia 등(packaging/licenses/canvas-native-components.txt).
const closures = releaseClosures(repoRoot);
if (closures.serverFound.size !== found.size) {
  throw new Error(`라이선스 검사용 폐쇄집합(${closures.serverFound.size})이 복사한 패키지 수(${found.size})와 다릅니다`);
}
const policy = checkLicensePolicy([...closures.server, ...closures.web]);
for (const p of policy.excepted) log(`  ⚠️ 라이선스 예외(NOTICE 에 밝힘): ${p.name}@${p.version} (${p.license || '표기 없음'})`);
if (policy.forbidden.length || policy.flagged.length) {
  const lines = [
    ...policy.forbidden.map((p) => `  금지 패키지: ${p.relPath}@${p.version}`),
    ...policy.flagged.map((p) => `  허용 목록 밖의 라이선스: ${p.relPath}@${p.version} (${p.license || '표기 없음'})`),
  ];
  throw new Error(`배포할 수 없는 의존성이 있습니다(설계서 §1 의존성 정책).\n${lines.join('\n')}`);
}
fs.writeFileSync(
  path.join(stageDir, 'THIRD_PARTY_LICENSES.txt'),
  thirdPartyLicensesText({
    version,
    platform,
    server: closures.server,
    web: closures.web,
    canvasComponents: fs.readFileSync(path.join(here, 'licenses', 'canvas-native-components.txt'), 'utf8'),
  }) + '\n',
);
log(`  라이선스: 서버 ${closures.server.length}개, 웹 ${closures.web.length}개 → THIRD_PARTY_LICENSES.txt (금지 0, 허용 목록 밖 0, 예외 ${policy.excepted.length})`);

// 6.5) Node 런타임 동봉 — 사용자 PC의 Node 설치·버전 불일치(네이티브 모듈 ABI) 원천 차단.
//      이 zip 의 node_modules 는 지금 이 Node 로 설치·검증된 것이라 항상 짝이 맞는다.
const runtimeDir = path.join(stageDir, 'runtime');
fs.mkdirSync(runtimeDir, { recursive: true });
const nodeBin = process.platform === 'win32' ? 'node.exe' : 'node';
fs.copyFileSync(process.execPath, path.join(runtimeDir, nodeBin));
if (process.platform !== 'win32') fs.chmodSync(path.join(runtimeDir, nodeBin), 0o755);
// 공식 Node 배포판은 단일 정적 바이너리(수십 MB). 수 MB 미만이면 homebrew 등
// 공유 라이브러리(libnode) 빌드라 다른 PC에서 단독 실행이 안 된다 — 배포 금지 경고.
const nodeSize = fs.statSync(path.join(runtimeDir, nodeBin)).size;
if (nodeSize < 20 * 1024 * 1024) {
  log(
    `  ⚠️ 동봉한 Node(${(nodeSize / 1024).toFixed(0)}KB)가 공유 라이브러리 빌드로 보입니다 — ` +
      '이 zip은 이 PC 밖에서 단독 실행되지 않을 수 있습니다. 배포용은 공식 Node 배포판(CI)에서 만드세요.',
  );
}
// Node.js 라이선스 원문 동봉(PUB-02). 네트워크를 쓰지 않는다: 실행 파일 옆의 LICENSE, 없으면 packaging/licenses/ 의
// 같은 주 버전 사본. 둘 다 없으면 nodeLicenseFor 가 멈춘다(예전처럼 두 줄짜리 대체문을 넣지 않는다).
const nodeLicense = nodeLicenseFor({ vendoredDir: path.join(here, 'licenses') });
fs.writeFileSync(path.join(runtimeDir, 'NODE_LICENSE.txt'), nodeLicense.text);
log(`  Node 라이선스: v${nodeLicense.sourceVersion} 원문 (${nodeLicense.source})`);
log(`  런타임 동봉: Node v${process.versions.node} → runtime/${nodeBin}`);

// 6.6) 라이선스 파일 확인(RP-03, PUB-02): 하나라도 빠지면 zip 을 만들지 않고 멈춘다
const licenseProblems = licenseFileProblems(stageDir);
if (licenseProblems.length) {
  throw new Error(`라이선스 파일이 빠졌거나 비어 있어 zip 을 만들지 않습니다:\n  ${licenseProblems.join('\n  ')}`);
}

// 7) ZIP (OS 기본 도구 — 대용량 node_modules는 네이티브 압축이 빠르다)
fs.mkdirSync(distDir, { recursive: true });
const zipPath = path.join(distDir, `${stageName}.zip`);
fs.rmSync(zipPath, { force: true });
log('압축…');
if (process.platform === 'win32') {
  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${stageName}' -DestinationPath '${zipPath}' -Force`],
    { cwd: stageRoot, stdio: 'inherit' },
  );
} else {
  execFileSync('zip', ['-r', '-q', zipPath, stageName], { cwd: stageRoot, stdio: 'inherit' });
  // Info-ZIP zip 3.0 은 한글 이름을 UTF-8 로 쓰면서 UTF-8 표시(비트 11)를 켜지 않아, 규격대로 읽는 도구(Python zipfile,
  // Windows 탐색기 등)에서 '처음 읽어주세요.txt' 같은 이름이 깨졌다. 표시를 달고 다시 읽어 남은 것이 없는지 본다(LNX-08)
  const r = markUtf8Names(zipPath);
  const left = markUtf8Names(zipPath, { dryRun: true });
  if (left.marked > 0) throw new Error(`zip 의 비ASCII 이름 ${left.marked}개에 UTF-8 표시를 달지 못했습니다`);
  log(`  UTF-8 이름 표시: 비ASCII 이름 ${r.nonAscii}개 중 ${r.marked}개에 새로 달았음 (항목 ${r.total}개)`);
  if (r.notUtf8.length > 0) log(`  ⚠️ UTF-8 이 아닌 파일 이름 ${r.notUtf8.length}개(그대로 둠): ${r.notUtf8.slice(0, 5).join(', ')}`);
}

const zipSize = fs.statSync(zipPath).size;
log('완료.');
log(`  산출물: ${zipPath}`);
log(`  크기:   ${(zipSize / 1024 / 1024).toFixed(1)} MB`);
log(`  플랫폼: ${platform} (네이티브 바이너리 포함 — 다른 OS/arch는 해당 플랫폼에서 재패키징)`);
