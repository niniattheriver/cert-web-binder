/**
 * 배포 zip 에 들어가는 의존성의 라이선스와 금지 패키지를 검사한다(RP-03, PUB-02).
 *
 * 쓰는 법(저장소 루트에서, npm ci 뒤):
 *   node packaging/check-licenses.mjs           요약과 문제만 찍는다
 *   node packaging/check-licenses.mjs --list    패키지마다 한 줄씩 함께 찍는다
 *
 * release.mjs 와 같은 규칙(release-lib.mjs 의 releaseClosures)으로 서버 폐쇄집합(중첩 사본 포함)과 웹 의존성
 * 폐쇄집합을 모아, 허용 목록(MIT, Apache-2.0, BSD-2/3-Clause, ISC, 0BSD, Unlicense, Zlib, BlueOak-1.0.0) 밖이거나
 * 금지 목록(xlsx, PyMuPDF, lucia, @react-pdf-viewer, ckeditor5, wkhtmltopdf)에 있으면 이유를 찍고 1 로 끝난다.
 * package-lock.json 전체(개발용 포함)에서도 금지 패키지를 찾는다. 알려진 예외(LICENSE_EXCEPTIONS)는 경고만 찍는다.
 * 네트워크를 쓰지 않는다. 빌드 도구라 zip 의 packaging/ 사본에는 넣지 않는다(release.mjs 가 뺀다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLicensePolicy, forbiddenInLockfile, LICENSE_EXCEPTIONS, releaseClosures } from './release-lib.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const list = process.argv.includes('--list');

const { server, web, serverMissing } = releaseClosures(repoRoot);
if (!server.some((p) => p.name === 'better-sqlite3')) {
  console.error('[licenses] node_modules 에서 서버 의존성을 찾지 못했습니다. 먼저 npm ci 를 실행하세요.');
  process.exit(1);
}
const policy = checkLicensePolicy([...server, ...web]);
const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
const lockForbidden = forbiddenInLockfile(lock);

if (list) {
  for (const [tag, pkgs] of [['server', server], ['web', web]]) {
    for (const p of pkgs) console.log(`${tag}\t${p.relPath}\t${p.version}\t${p.license || '(표기 없음)'}`);
  }
}
console.log(
  `[licenses] 서버 ${server.length}개(설치되지 않은 다른 플랫폼용 선택 의존성 ${serverMissing.size}개는 제외), 웹 ${web.length}개`,
);
for (const p of policy.excepted) {
  console.log(`[licenses] 경고: ${p.relPath}@${p.version} (${p.license || '표기 없음'}): ${LICENSE_EXCEPTIONS[`${p.name}@${p.version}`]}`);
}
const problems = [
  ...policy.forbidden.map((p) => `금지 패키지가 배포 폐쇄집합에 있음: ${p.relPath}@${p.version}`),
  ...policy.flagged.map((p) => `허용 목록 밖의 라이선스: ${p.relPath}@${p.version} (${p.license || '표기 없음'})`),
  ...lockForbidden.map((n) => `금지 패키지가 package-lock.json 에 있음: ${n}`),
];
for (const line of problems) console.error(`[licenses] ${line}`);
if (problems.length) {
  console.error('[licenses] 실패: 의존성을 바꾸거나, 근거를 확인한 뒤 NOTICE 와 LICENSE_EXCEPTIONS 에 밝히세요.');
  process.exit(1);
}
console.log(`[licenses] 통과: 금지 0, 허용 목록 밖 0, 예외 ${policy.excepted.length}`);
