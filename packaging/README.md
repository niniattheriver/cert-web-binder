# packaging — 배포·서비스·릴리스

우수검사실 신임인증 웹 바인더의 배포 산출물과 운영체제 서비스 정의를 담습니다. (설계서 §7)

## 파일

| 파일 | 용도 |
|------|------|
| `release.mjs` | 릴리스 zip 생성기(웹 빌드 + 서버 + prod node_modules + cMaps/폰트). `npm run release -w server` |
| `ci/smoke-release.sh`, `ci/smoke-release.ps1` | 릴리스 CI 의 기동 시험: 만든 zip 을 공백과 한글이 든 폴더에 풀어 띄우고 버전, 관리자 비밀번호 만들기, 중복 설정 거부, 로그인, 비밀번호 변경, 읽기 API 를 확인(`bash packaging/ci/smoke-release.sh <zip>`로 로컬에서도). zip 의 packaging/ 에는 넣지 않는다 |
| `ci/service-test.ps1`, `ci/start-bat-test.ps1`, `ci/e2e-test.ps1` | 실제 Windows 에서 하는 확인(아래 "실제 Windows 에서 확인하기"). 함께 쓰는 함수는 `ci/verify-lib.ps1`, `ci/console-text.ps1`, 돌리지 않은 e2e 시험을 찾는 `ci/e2e-count.mjs`. zip 의 packaging/ 에는 넣지 않는다 |
| `check-licenses.mjs`, `licenses/` | 배포 의존성의 라이선스와 금지 패키지 검사(`node packaging/check-licenses.mjs`), 빌드 때 zip 에 넣는 라이선스 원문(Node.js, Skia 등). 둘 다 zip 의 packaging/ 에는 넣지 않는다 |
| `start-windows.bat`, `start-linux.sh` | **간단 실행 스크립트(zip 루트에도 동봉)** — 압축 해제 후 더블클릭(윈도우)/`sh` 실행(리눅스)만으로 기동. 상시 운영은 아래 서비스 등록 |
| `관리자 비밀번호 다시 만들기.bat`, `reset-admin-password.sh` | 서버 PC에서 관리자 비밀번호를 잊었을 때 실행합니다. 설치 폴더에 해당 운영체제용 파일이 들어 있습니다. |
| `qaevidence.service` | Linux systemd 유닛(자동시작·자동재시작) |
| `winsw/qaevidence-service.xml`, `winsw/README.md` | Windows 서비스(WinSW) 정의, 안내(설정 파일 이름은 실행 파일 `qaevidence-service.exe`와 같아야 한다) |
| `Dockerfile` | 컨테이너 이미지(2순위/선택) |
| `upgrade.sh`, `upgrade.ps1` | 배포 파일(실행 엔진 `runtime/`과 고지 포함)을 바꾸고 `config.json`, `data/`를 보존하는 업그레이드. 바꾸기 전 파일과 DB 사본을 `_upgrade_backup_<시각>` 에 남기고 되돌리기(`--rollback`, `-RollbackFrom`)를 지원. 되돌리기 직전의 DB 도 그 폴더의 `data-before-rollback-<시각>` 에 남긴다. 무엇을 옮겼는지와 그때의 자료 폴더는 그 폴더의 `upgrade-journal.txt` 에 적으며, 두 스크립트의 형식이 같다 |

## 릴리스 만들기

```bash
npm run release -w server      # 또는  node packaging/release.mjs
```

- 산출물: `dist/<name>-<version>-<platform>.zip` (git 제외 경로).
- **플랫폼 종속**: `better-sqlite3`, `esbuild`(tsx), `@napi-rs/canvas` 네이티브 바이너리와 실행 엔진(`runtime/`)을
  포함하므로 **배포 대상과 같은 OS/아키텍처**에서 패키징합니다(릴리스 CI 가 ubuntu-22.04 와 windows-2022 에서 각각 만든다).
  zip 에는 npm 이 없고 내부망에서는 내려받을 수도 없으니, 대상 PC 에서 다시 빌드하지 않습니다.
- **실행할 수 있는 서버**: Windows 10, 11 또는 Windows Server 2016 이상(64비트). Linux 는 x64, glibc 2.29 이상
  (Ubuntu 22.04, Debian 12, RHEL/Rocky 9 이상). RHEL/Rocky 8 은 glibc 2.28 이라 `better-sqlite3` 를 불러오지 못하며,
  `start-linux.sh` 가 시작 전에 이를 확인해 알립니다.
- **라이선스**: 빌드할 때 배포 의존성을 허용 목록과 금지 목록에 대조해 어긋나면 멈추고, Node.js 라이선스 원문은 네트워크 없이
  실행 파일 옆이나 `licenses/` 의 사본에서 가져옵니다. zip 에 들어갈 라이선스 파일이 하나라도 빠지면 zip 을 만들지 않습니다.
- 새 npm 의존성을 설치하지 않고, 이미 설치·빌드된 `node_modules`에서 prod 폐쇄집합만
  복사합니다(완전 오프라인). zip 압축에는 OS 기본 도구(`zip` / PowerShell `Compress-Archive`)를 씁니다.
  Linux, macOS 에서 `zip` 명령이 없으면 시작할 때 설치 명령을 알리고 멈춥니다(`sudo apt-get install zip`, `sudo dnf install zip`).

## 실제 Windows 에서 확인하기(windows-verify)

`.github/workflows/windows-verify.yml` 은 GitHub 의 Windows 러너(windows-2022)에서 배포본을 실제로 설치해 써 봅니다. 평소의 CI,
릴리스와 따로이며 손으로 실행하거나 `verify/` 로 시작하는 브랜치에 올릴 때만 돕니다. 배포하는 것도, 쓰는 비밀값도 없습니다.

| 작업 | 확인하는 것 |
|------|------|
| `checks` | 타입 검사, 서버 시험 전체, 업그레이드 스크립트 시험(Windows PowerShell 5.1) |
| `package` | 배포 zip 만들기와 기동 시험. 진짜 WinSW 서비스로 공개된 1.7.1 을 설치해 새 버전으로 올리고, 두 번 되돌리고, 다시 올리고, 지우기. `start-windows.bat` 을 더블클릭처럼 열기 |
| `e2e` | 새 데모 자료로 켠 운영 서버에서 Playwright 전체를 Edge, Chrome 으로 한 번씩. 연도를 하나 더 만드는 시험(`E2E_G3_NEWYEAR`)은 파일마다 새 자료로 따로. 돌리지 않은 시험이 있으면 실패 |

실행 방법은 두 가지입니다.

- 저장소의 Actions 탭에서 windows-verify 를 고르고 [Run workflow] 를 누릅니다(기본 브랜치에 이 파일이 있을 때 보입니다).
- 확인할 커밋을 `verify/` 브랜치로 올립니다: `git push origin HEAD:refs/heads/verify/1.7.2`

실행 화면의 요약(Summary)에 통과와 실패 목록이 나옵니다. 파일은 14일 동안 내려받을 수 있습니다: `windows-zip`(만든 zip),
`windows-logs`(서비스 로그, 명령 창의 글자), `e2e-msedge`, `e2e-chrome`(보고서, 실패한 화면, 서버 로그).

`ci/service-test.ps1` 은 관리자 권한으로 다른 Windows PC 에서 직접 돌려도 됩니다(명령은 파일 머리말). 이미 `qaevidence` 서비스가
있는 PC 에서는 시작하지 않습니다.

## 압축 해제 후 레이아웃 (설치 루트)

Linux 에서는 `unzip -UU <zip>` 으로 풉니다. zip 의 한글 파일 이름에는 UTF-8 표시가 있어,
서버의 로캘이 UTF-8 이 아니면 `-UU` 없는 `unzip` 이 이름을 `#Ucc98...` 로 바꿔 풉니다(내용과 실행에는 영향이 없습니다).

```
설치루트/                    (예: /opt/qaevidence, C:\qaevidence)
├── server/                 ┐
├── web/dist/               │ 설계서 §7의 "app/" 묶음 = 업그레이드 시 교체 대상
├── node_modules/           │ (runtime/, packaging/, docs/, 시작과 비밀번호 재설정 파일, 설명서, 고지도 함께 바꾼다)
├── package.json            ┘
├── runtime/                동봉 Node 실행 파일(사용자 PC에 Node 설치 불필요). node_modules 와 짝이라 함께 교체
├── config.example.json     → config.json 으로 복사(필요 시 port/dataDir/maxPdfMB 수정)
├── packaging/  docs/
├── README.md  NOTICE  LICENSE     설명서, 제3자 라이선스 고지, 이 제품의 라이선스
├── THIRD_PARTY_LICENSES.txt       zip 에 든 제3자 구성요소(서버, 웹 화면, Skia 등)의 라이선스 전문
├── start-windows.bat 또는 start-linux.sh, 처음 읽어주세요.txt
├── 관리자 비밀번호 다시 만들기.bat 또는 reset-admin-password.sh
├── config.json             ← 최초 기동 시 자동 생성(없으면 기본값). 업그레이드가 건드리지 않음
└── data/                   ← 모든 런타임 상태(app.db, files/, backups/, 세션시크릿).
                              업그레이드가 절대 건드리지 않음
```

> 참고: 설계서 §7 다이어그램은 app 파일을 `app/` 하위폴더로 묶습니다. 이 릴리스는 서버 코드가
> 기대하는 경로(설치 루트 직속)에 그대로 펼쳐, `config.json`·`data/`를 형제 위치에 두어
> 업그레이드 불변성을 보장합니다. "app/만 교체" 원칙은 `upgrade.sh`/`upgrade.ps1`이 릴리스가 만든 배포 파일
> (server/, web/, node_modules/, runtime/, packaging/, docs/, 루트의 package.json, 시작과 비밀번호 재설정 파일, 설명서, 고지)만 바꾸고
> `config.json`, `data/`, 서비스 등록 파일은 건드리지 않는 것으로 구현됩니다. 실행 엔진을 함께 바꾸지 않으면 새
> node_modules의 네이티브 모듈과 짝이 어긋날 수 있습니다.

## 실행 (프로덕션)

```bash
# Linux: 설치 루트에서. 동봉한 실행 엔진(runtime/)을 쓴다(zip 에는 npm 이 없다)
NODE_ENV=production runtime/node --import tsx server/src/index.ts
```

```bat
rem Windows 명령 프롬프트: 설치 루트에서
set "NODE_ENV=production"
runtime\node.exe --import tsx server\src\index.ts
```

- `start-linux.sh`, `start-windows.bat` 가 같은 명령을 실행합니다(Windows 는 준비되면 브라우저도 엽니다).
- `NODE_ENV=production`이면 서버가 `web/dist` SPA를 API와 **같은 포트**로 정적 서빙합니다.
- 서비스로 상시 구동하려면 systemd/WinSW를 쓰세요(각 파일 상단 주석 참조).

## 설정과 세션 시크릿

`config.json`(설치 루트):

```json
{ "port": 8080, "dataDir": "./data", "maxPdfMB": 200 }
```

- `port`: SPA + API 단일 포트. 환경변수 `PORT`가 있으면 우선.
- `dataDir`: 런타임 상태 폴더(설치 루트 기준 상대경로 또는 절대경로). `server/`처럼 업그레이드가 바꾸는 폴더 안에는 두지
  않습니다. 그런 설치 폴더에서는 업그레이드와 되돌리기가 아무것도 바꾸지 않고, 자료를 옮기는 방법을 알려 줍니다.
- `maxPdfMB`: 근거자료 파일 업로드 최대 크기(MB). PDF, Word(docx, doc), Excel(xlsx, xls), PowerPoint(pptx),
  한글(hwpx, hwp), 텍스트에 모두 적용.
- (선택) `secureCookies`: HTTPS 종단 뒤에 둘 때만 `true`. 내부망 HTTP 기본은 `false`.
  리버스 프록시 뒤라면 `trustProxy`에 프록시의 주소도 적어야 로그인이 유지됩니다(프록시가 같은 PC에 있으면 `"loopback"`,
  다른 PC에 있으면 그 PC의 IP 주소). `secureCookies`만 `true`이고 `trustProxy`가 없으면 기동할 때 경고하고(로그인 쿠키가
  발급되지 않아 로그인할 수 없음), `trustProxy`를 숫자(홉 수)로 적어도 경고합니다(주소를 지어낸 요청을 믿게 됨).
  `true`(전부 신뢰)이면 기동을 거부합니다.

**세션 시크릿은 설정에 두지 않습니다.** 최초 기동 시 `data/session-secret.txt`(Linux 에서는 권한 0600, Windows 에서는
자료 폴더의 권한을 따름)로 자동 생성되어 재기동이나 업그레이드 뒤에도 유지됩니다. `data/`를 복사하거나 복원하면 세션
시크릿도 함께 따라옵니다(복원한 뒤 모두 다시 로그인하게 하려면 서비스를 멈춘 상태에서 이 파일을 지우고 시작합니다).

처음 설치하면 서버 PC의 브라우저에서 관리자(`admin`) 비밀번호를 직접 만드세요. 다른 PC에서 열거나 프록시를 거치면
서버의 실행 창이나 `data/setup-code.txt` 파일에 있는 설치 번호도 입력하세요. 서비스 로그에는 파일 위치만 나옵니다.
설정을 마치면 서버가 설치 번호 파일을 지웁니다. 이전 버전에서 올렸다면 쓰던 계정으로 로그인하세요.

## 백업·복원 (설계서 §7)

- **자동**: 앱이 매일 **03:00**에 `data/backups/app-YYYYMMDD.db`(VACUUM INTO) 생성 — 일 30 + 월 12 보존.
  cron/작업 스케줄러 설정이 필요 없습니다.
- **즉시 백업**: `POST /api/admin/backup`(admin) → DB 스냅샷 + 파일 매니페스트 ZIP을
  `data/backups/backup-….zip`으로 생성.
- **기관 측 절차(한 줄)**: `data/` 폴더를 다른 장비로 복사(robocopy/rsync — 내용주소·불변이라 자연 증분).
  **복원 = 폴더 되돌리고 서비스 시작.**
  서버가 실행 중이면 DB 파일이 복사 도중 바뀔 수 있으니 서비스를 멈춘 뒤 복사하거나, 관리 화면의
  [전체 백업(원본 파일 포함)]으로 만든 ZIP 을 복사하세요.

## 무결성 점검

- 기동 직후 + 주간 자동 점검(§2 불변식). 결과는 `GET /api/admin/integrity`(admin)로 확인.
- 즉시 점검: `POST /api/admin/integrity/run`(admin).
- 대시보드 요약(디스크 게이지·백업·무결성): `GET /api/admin/status`(admin).
