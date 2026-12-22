# 설치 (내부망 오프라인)

우수검사실 신임인증 웹 바인더는 **단일 Node 프로세스**가 웹화면(SPA)과 API를 한 포트로 서빙합니다.
릴리스 zip에는 **실행 엔진(Node)이 동봉**되어 대상 서버에 선행 설치가 필요 없고, 런타임에 인터넷·CDN 접근이 전혀 없습니다.
(소스에서 직접 실행하는 경우에만 Node 22 LTS (22.12 이상) 설치가 필요합니다. 20.19 이상에서도 돌지만 Node 20 은 지원이 끝났습니다.)

**지원 OS: Windows 10, 11 또는 Windows Server 2016 이상(64비트), Linux x64 (glibc 2.29 이상: Ubuntu 20.04, Debian 11, RHEL/Rocky 9 이상).**
Linux 는 Ubuntu 22.04, Debian 12 에서 확인했습니다. Windows Server 는 동봉한 실행 엔진(Node 22)의 지원 조건이고 이 앱으로 직접
확인하지는 않았습니다. RHEL/Rocky 8 (glibc 2.28)과 CentOS 7 (glibc 2.17)에서는 켜지지 않습니다. `start-linux.sh` 는 서버를 켜기 전에
실행 엔진과 데이터베이스 모듈(better-sqlite3)이 이 서버에서 도는지 확인하고, 돌지 않으면 필요한 조건과 이 서버의 glibc 버전
(`ldd --version` 첫 줄)을 알리고 끝냅니다. macOS용 배포본은 제공하지
않습니다: 릴리스 zip의 실행 엔진이 해당 OS 전용이라 맥에서는 실행되지 않고, 맥에서는 소스로 개발 실행만 가능합니다.

## 0. 가장 간단한 실행 (개발 지식 불필요)

릴리스 zip에는 **실행 엔진(Node)이 동봉**되어 있어 아무것도 미리 설치할 필요가 없습니다.
GitHub **Releases에서 zip을 내려받아 푼 뒤**(zip 안의 `처음 읽어주세요.txt`에도 같은 내용이 있습니다):

- **Windows**: 풀기 전에 zip 파일의 [속성]에서 **[차단 해제]** 칸을 체크하고(있을 때만), 이 PC의 로컬 디스크(예:
  `D:\qaevidence`)에 풉니다. 네트워크 드라이브, `\\`로 시작하는 공유 폴더, OneDrive, Dropbox, Google Drive 같은
  동기화 폴더는 켜지지 않거나 데이터베이스 파일이 망가질 수 있어 쓰지 않습니다.
  그다음 `start-windows.bat` **더블클릭** → 준비가 끝나면 브라우저가 자동으로 열립니다.
  (**처음 실행하는 PC에서는 보안 검사 때문에 1~3분** 걸릴 수 있습니다. 검은 창을 닫지 말고
  기다리세요. 실행 스크립트가 서버 응답을 확인한 뒤에 브라우저를 열므로 "연결할 수 없음" 화면이
  뜨지 않습니다. 두 번째 실행부터는 몇 초 만에 열립니다. 브라우저 조건은 아래 0-2절.)
  zip 안에서 바로 열거나 `\\`로 시작하는 네트워크 폴더에서 열면 '프로그램 파일을 찾지 못했습니다' 안내만 나오고 켜지지 않습니다.
  검은 창 안을 마우스로 누르면(글자가 선택되면) 서버가 멈춰 기다릴 수 있습니다. 그 창에서 Esc 키를 누르면 다시 움직입니다.
  'Windows의 PC 보호' 창이 뜨면 [추가 정보]를 누른 뒤 [실행], '게시자를 확인할 수 없습니다' 보안 경고 창이면 [실행]을
  누릅니다. [차단 해제]를 하지 않고 푼 파일을 처음 실행할 때 뜰 수 있습니다.
- **Linux**: `unzip -UU <zip 파일>`로 풀고, 풀린 폴더에서 `sh start-linux.sh`를 실행합니다. 서버에는 브라우저가 없어도
  됩니다. 직원은 각자 PC의 Chrome이나 Edge로 `http://서버주소:8080`(실행 창에 '같은 내부망에서 열기'로 나오는 주소)을
  엽니다. 서버 PC에서 직접 열 때만 `http://localhost:8080`. 방화벽은 아래 0-1절, 시간대는 0-3절.
  (`-UU`를 빼면 로캘이 UTF-8 이 아닌 서버에서 한글 파일 이름이 `#Ucc98...`처럼 바뀝니다. 내용과 실행에는 영향이 없습니다.)

처음에는 **서버 PC에서** 브라우저를 여는 것이 가장 쉽습니다. [관리자 비밀번호 만들기] 화면에서
`admin` 계정의 비밀번호를 두 번 입력하고 **[비밀번호 만들고 시작하기]**를 누르면 바로 로그인됩니다.
다른 PC에서 열면 서버의 실행 창이나 `data/setup-code.txt` 파일에 있는 **설치 번호**도 입력하세요(아래 5장).

창을 닫으면 서버가 꺼지므로, **상시 운영**(부팅 시 자동 시작)은 아래 4장의 서비스 등록을 따르세요.

### 0-1. 방화벽: 다른 PC에서도 접속하려면

- 첫 실행 때 Windows가 **"이 앱의 기능 중 일부를 차단했습니다"** 방화벽 창을 띄우면
  **[액세스 허용]** 버튼을 누르세요. 체크 상자는 기관 네트워크가 "개인 네트워크"로 잡혀 있으면 개인만,
  잘 모르겠으면 둘 다 체크해도 됩니다.
- 허용하지 않으면 **서버 PC에서는 열리지만 다른 PC에서는 접속되지 않습니다.** 나중에 허용하려면:
  제어판 → Windows Defender 방화벽 → "Windows Defender 방화벽을 통해 앱 또는 기능 허용"에서
  `node.exe`(또는 웹 바인더 항목)를 찾아 체크하세요.
- 다른 PC에서 접속할 주소는 실행 창(검은 창)에 "**같은 내부망에서 열기: http://…**"로 표시됩니다.
  안 보이면 서버 PC에서 `ipconfig`를 실행해 "IPv4 주소"를 확인하고 `http://그주소:8080`으로 접속하세요.
- **Linux 서버**는 방화벽이 켜져 있으면 8080/tcp (포트를 바꿨으면 그 번호)를 허용합니다.
  - Ubuntu, Debian (ufw): `sudo ufw allow 8080/tcp`
  - Rocky, RHEL (firewalld): `sudo firewall-cmd --permanent --add-port=8080/tcp` 뒤 `sudo firewall-cmd --reload`
  - 서버 주소는 `hostname -I` 로 확인합니다.

### 0-2. 브라우저: Chrome, Edge, Aside, ego lite

- 화면을 여는 PC에서 **Chrome 또는 Microsoft Edge 버전 100 이상**을 사용하세요(최신 버전 권장).
  Chromium 기반 브라우저인 **Aside 2.0.2651.161(Chromium 159), ego lite 0.6.5.39(Chromium 158)**에서도 쓸 수 있습니다.
  화면이 없는 Linux 서버에는 브라우저가 없어도 됩니다.
  Chrome과 Edge의 버전은 주소창에 `chrome://version` 또는 `edge://version`을 입력하면 맨 윗줄에 나옵니다.
  인터넷이 막힌 PC는 브라우저가 저절로 새 버전으로 바뀌지 않으므로 버전을 먼저 확인하세요.
- Aside에서는 Ctrl을 누른 채 [창 분리]를 눌러 새 탭으로 여세요. 다른 모니터에서 보려면 그 탭을 끌어 옮기세요.
  파일이 저장되지 않으면 ego lite로 내려받으세요.
- **Internet Explorer 11과 Edge의 Internet Explorer 모드에서는 열리지 않습니다.** 화면 코드가 최신 형식(ES module)이라
  IE 엔진이 실행하지 못하고, 화면 대신 안내문이 뜹니다(1.7.0 이하는 하얀 화면). 기관 정책(Edge의 IE 모드 사이트 목록)이
  이 주소를 IE 모드로 열도록 정해 두었다면 목록에서 빼야 합니다.
- `start-windows.bat`은 서버가 준비되면 브라우저를 엽니다. 기본 브라우저가 Internet Explorer이거나 확인되지 않으면
  설치된 Edge나 Chrome을 찾아 그것으로 엽니다(둘 다 있으면 버전이 높은 쪽). 둘 다 없으면 Aside, ego lite 순으로 찾습니다.
  네 가지 모두 없으면 기본 브라우저로 엽니다. PC의 기본 브라우저 설정은 바꾸지 않습니다.
- 여는 주소의 포트는 서버와 같은 규칙(환경변수 `PORT`, 없으면 `config.json`의 `port`, 없으면 8080)으로 정하고, 이 폴더와 같은
  버전이 응답할 때만 엽니다. 같은 포트에서 다른 버전이 응답하면 검은 창에 알리니, 이미 켜 둔 창이나 서비스를 끈 뒤 다시
  실행하세요. 접속할 주소는 검은 창의 '이 PC에서 열기' 줄에 나옵니다.
- 버전이 너무 낮아 화면 코드를 실행하지 못하는 브라우저에서는 '이 브라우저에서는 화면을 열지 못했습니다' 안내가 뜹니다.

### 0-3. 서버 시간대

매일 자동 백업(03:00), 로그 시각, 근거자료 버전 이름의 기본 날짜, 엑셀과 백업 파일 이름의 날짜, 엑셀의 최종수정일시는
서버가 쓰는 시간대를 따릅니다. 1.7.2부터는 이렇게 정합니다.

1. 환경변수 `TZ`가 있으면 그 시간대를 씁니다(예: `TZ=Asia/Tokyo`). UTC를 그대로 쓰려면 `TZ=UTC`로 적습니다.
2. `TZ`가 없으면 서버 PC의 시간대를 씁니다. 한국 시간으로 맞춰 둔 Windows와 Linux 서버는 따로 할 일이 없습니다.
3. `TZ`가 없고 서버 PC의 시간대가 UTC이면 한국 시간(Asia/Seoul)을 씁니다. 시간대를 정하지 않은 Linux 서버와 Docker가 흔히 그렇습니다.

서버를 켜면 로그에 `[시간대] Asia/Seoul (UTC+9): 서버 PC 설정`처럼 한 줄이 남고, 운영 점검 화면의 '서버 시각'에서도 볼 수
있습니다. 다른 시간대로 나오면 서버 PC의 시간대를 맞춘 뒤 서버를 다시 켭니다. Linux에서는 다음 명령을 씁니다.

```bash
timedatectl                                  # 'Time zone:' 줄 확인
sudo timedatectl set-timezone Asia/Seoul
```

systemd 유닛(`packaging/qaevidence.service`)과 Docker 이미지에는 `TZ=Asia/Seoul`이 들어 있어, 그것으로 켜면 서버 PC의 시간대와
상관없이 한국 시간을 씁니다. `sh start-linux.sh`로 켤 때 시간대를 바로 정하려면 `TZ=Asia/Seoul sh start-linux.sh`로 켭니다.

> 요약 흐름(상시 운영): (빌드 머신) 릴리스 zip 생성 → (대상 서버) 압축 해제 → `config.json` → 서비스 등록 → 최초 로그인.

## 1. 릴리스 준비 (빌드 머신, 인터넷 가능)

배포 대상과 **같은 OS/아키텍처**에서 릴리스 zip을 만듭니다(네이티브 모듈 `better-sqlite3`·esbuild 포함).

```bash
npm ci                       # 최초 1회
npm run release -w server    # → dist/cert-web-binder-<version>-<platform>.zip
```

이 zip에는 서버 코드 · 빌드된 SPA(`web/dist`) · **prod `node_modules`** · pdf.js cMaps/표준폰트가
모두 들어 있어 대상 서버에서 추가 설치(npm)가 필요 없습니다. (자세히: [`packaging/README.md`](../packaging/README.md))

- Linux 에서 만들 때는 `zip` 명령이 있어야 합니다(`sudo apt-get install zip` 또는 `sudo dnf install zip`). 없으면 시작할 때
  알리고 멈춥니다.
- 배포할 패키지의 라이선스를 허용 목록과 대조해 어긋나면 멈춥니다. 따로 볼 때는 `node packaging/check-licenses.mjs`.
- 만든 zip을 풀어 띄워 보고 버전, 로그인, 비밀번호 변경, 읽기 API를 확인하려면
  `bash packaging/ci/smoke-release.sh dist/<zip 파일>`(Windows는 `packaging\ci\smoke-release.ps1`)을 실행합니다. GitHub 릴리스도 이
  확인을 통과한 zip만 올립니다.

> 릴리스 zip에는 만든 PC의 실행 엔진(`runtime/`)과 네이티브 모듈이 들어 있어 다른 OS/아키텍처에서는 실행되지 않습니다.
> 대상 서버에는 npm 과 빌드 도구가 없으므로 그 자리에서 고칠 수 없습니다. 대상과 같은 OS/아키텍처의 PC에서 다시
> 만들거나 GitHub Releases 의 해당 OS용 zip을 쓰세요.

## 2. 압축 해제 (대상 서버)

- Linux: `/opt/qaevidence`에 해제(`unzip -UU`, 위 0장). sudo 로 풀면 폴더 주인이 root 가 되므로 서버를 돌릴 계정에 넘깁니다.
  서비스로 돌리면 4장의 설치 순서대로 서비스 계정에(`sudo chown -R qaevidence:qaevidence /opt/qaevidence`), `sh start-linux.sh`로
  직접 켜면 켜는 사람의 계정에(`sudo chown -R "$USER" /opt/qaevidence`) 넘깁니다. 넘기지 않으면 `[기동 실패]` 안내와 함께 켜지지 않습니다.
- Windows: `C:\qaevidence`에 해제(풀기 전에 zip [속성]의 [차단 해제], 위 0장)
- 이 PC의 로컬 디스크에 둡니다. 네트워크 드라이브, `\\`로 시작하는 공유 폴더, 동기화 폴더(OneDrive, Dropbox,
  Google Drive)는 쓰지 않습니다. `data/`를 다른 곳에 두는 경우(`dataDir`)도 같습니다.

압축을 풀면 `cert-web-binder-<버전>-<플랫폼>` 폴더가 나오고, 그 안에 `server/ web/ node_modules/ runtime/ package.json
config.example.json packaging/ docs/`와 시작 스크립트(`start-windows.bat` 또는 `start-linux.sh`),
비밀번호 재설정 파일(`관리자 비밀번호 다시 만들기.bat` 또는 `reset-admin-password.sh`), `처음 읽어주세요.txt`,
`README.md`, `NOTICE`, `LICENSE`, `THIRD_PARTY_LICENSES.txt`가 들어 있습니다. 이 폴더 안의 내용을 위 설치 루트에 둡니다.

## 3. 설정

```bash
cp config.example.json config.json     # Linux. 필요 시 port/dataDir/maxPdfMB 수정
```

```bat
rem Windows 명령 프롬프트
copy config.example.json config.json
```

```json
{ "port": 8080, "dataDir": "./data", "maxPdfMB": 200 }
```

Windows에서 자료 폴더를 다른 드라이브에 두는 예:

```json
{ "port": 8080, "dataDir": "D:/qaevidence-data", "maxPdfMB": 200 }
```

- Windows 경로는 `"D:/qaevidence-data"` 처럼 `/` 로 쓰거나 역슬래시를 두 번(`"D:\\qaevidence-data"`) 씁니다.
  역슬래시 하나(`"D:\data"`)는 JSON 오류나 다른 글자로 읽혀 서버가 `[기동 실패]` 안내와 함께 켜지지 않습니다.
- 메모장으로 고칠 때는 인코딩을 "UTF-8" 로 저장합니다(BOM 있어도 됨). ANSI 나 "유니코드"(UTF-16)로 저장하면 한글
  경로가 깨지므로 서버가 켜지지 않고 안내합니다. PowerShell 5.1 의 `>` 나 `Out-File` 기본값은 UTF-16 이므로
  `Set-Content -Encoding utf8` 을 쓰세요.

- `port`: SPA+API 단일 포트(환경변수 `PORT`가 있으면 우선).
- `dataDir`: 런타임 상태 폴더(설치 루트 기준 상대경로 또는 절대경로). `server/`처럼 업그레이드가 바꾸는 폴더 안에는 두지 않습니다.
- `maxPdfMB`: 근거자료 파일 업로드 최대 크기(MB, 1~2048 사이의 정수). 이름과 달리 PDF, Word(docx, doc), Excel(xlsx, xls),
  PowerPoint(pptx), 한글(hwpx, hwp), 텍스트 모두에 적용됩니다.
- (선택) `secureCookies`: HTTPS를 처리하는 프록시(Nginx, Caddy 등) 뒤에 둘 때만 `true`. 내부망 HTTP 기본은 생략.
- (선택) `trustProxy`: 웹 바인더 앞에 프록시를 둘 때는 **HTTP, HTTPS 어느 쪽이든** 프록시의 주소를 적습니다. 프록시가 같은
  PC에 있으면 `"trustProxy": "loopback"`, 다른 PC에 있으면 그 PC의 IP 주소입니다(여러 개는 쉼표로 이어 적습니다).
  이 값이 없으면 모든 직원이 프록시의 주소 하나로 보여 로그인 시도 제한을 함께 받고, `secureCookies`를 켠 HTTPS 설치에서는
  로그인 쿠키가 발급되지 않아 로그인할 수 없습니다.
- `trustProxy`에 숫자(홉 수)는 적지 마세요. 숫자로 적으면 프록시를 거치지 않고 웹 바인더 포트로 직접 접속한 사람의
  X-Forwarded-For도 믿게 됩니다. 그 사람은 주소를 지어내 로그인 시도 제한을 피하거나 다른 PC의 로그인을 제한에 걸리게 할 수
  있어, 서버가 시작할 때 `[설정 경고]`를 남깁니다. `true`(모든 프록시 신뢰)로 적으면 서버가 켜지지 않습니다.

### 앞단에 프록시를 둘 때

프록시는 직원이 연 주소(Host)를 그대로 넘기게 설정하세요. 넘기지 않는 프록시(Nginx의 기본값) 뒤에서도 1.7.2부터는 로그인과
저장이 되지만, 주소를 넘기면 서버가 요청의 출처를 한 번 더 확인할 수 있습니다. Nginx의 예:

```nginx
location / {
  proxy_pass http://127.0.0.1:8080;
  proxy_set_header Host $http_host;                             # $host 는 포트 번호를 빼므로 쓰지 않습니다
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  client_max_body_size 600m;                                    # maxPdfMB 와 문항 PDF 가져오기(한 번에 최대 512MB)보다 크게
  proxy_read_timeout 300s;                                      # 큰 파일을 읽는 데 1분을 넘길 수 있습니다
}
```

- 직원 PC에서 웹 바인더 포트로 바로 접속하지 못하게, 서버 PC의 방화벽에서 프록시만 허용하세요.
- 거부된 요청이 있으면 서버 로그에 `[요청 거부]`로 시작하는 줄이 남습니다. 거기 적힌 Origin이 직원이 여는 주소인데 받은 Host가
  다르면 프록시가 주소를 바꾸고 있는 것입니다.
- 위 예는 Nginx에서 직접 돌려 보지 않았습니다. 적용한 뒤 로그인, 저장, 파일 올리기를 한 번씩 해 보세요.

`config.json`이 없으면 최초 기동 시 기본값으로 자동 생성됩니다. **세션 시크릿은 설정에 두지 않습니다** —
최초 기동 시 `data/session-secret.txt`(Linux에서는 권한 0600, Windows는 폴더 권한을 따름)로 자동 생성되어
재기동·업그레이드 후에도 유지됩니다.

## 4. 서비스 등록 (자동 시작·자동 재시작)

- **Linux(systemd)** — [`packaging/qaevidence.service`](../packaging/qaevidence.service) 상단 주석대로
  전용 사용자 생성 → 데이터 폴더(`data/`)와 설정 파일(`config.json`) 준비 → 소유권 → `/etc/systemd/system/` 복사 →
  `sudo systemctl enable --now qaevidence`.
- **Windows(WinSW)** — [`packaging/winsw/README.md`](../packaging/winsw/README.md) 참조(WinSW 실행파일은
  내부망 정책상 보안팀 승인 하에 1회 내려받아 `qaevidence-service.exe`로 배치). WinSW는 실행 파일과 이름이 같은
  설정 파일만 읽으므로, `packaging\winsw\qaevidence-service.xml`을 이름을 바꾸지 말고 설치 루트에
  복사합니다(`copy packaging\winsw\qaevidence-service.xml qaevidence-service.xml`). 이름이 다르면 `install` 이 설정 파일을
  찾지 못해 실패합니다. 서비스를 등록하기 전에
  그 문서의 **설치 폴더 권한 좁히기** 단계를 꼭 하세요. `C:\` 바로 아래 폴더는 이 PC의 모든 사용자가 고칠 수 있는
  권한을 물려받는데, 서비스는 SYSTEM 계정으로 그 폴더의 코드를 실행합니다.
- **컨테이너(선택)** — [`packaging/Dockerfile`](../packaging/Dockerfile).
- **수동 실행(점검용)**: 서비스를 멈춘 뒤 설치 루트에서 Windows는 `start-windows.bat`, Linux는 `sh start-linux.sh`를
  실행합니다. 둘 다 동봉 실행 엔진으로 `NODE_ENV=production`을 켜고(`web/dist` 화면을 API와 같은 포트로 냄) 서버를
  띄우므로 오류가 그 창에 그대로 보입니다. 릴리스 zip에는 npm 이 없어 `npm start` 는 쓰지 않습니다. 명령으로 직접
  띄우려면:

  ```bat
  :: Windows 명령 프롬프트(설치 루트에서)
  set NODE_ENV=production
  runtime\node.exe --import tsx server\src\index.ts
  ```

  ```powershell
  # Windows PowerShell (설치 루트에서)
  $env:NODE_ENV = "production"; .\runtime\node.exe --import tsx server\src\index.ts
  ```

  ```bash
  # Linux (설치 루트에서)
  NODE_ENV=production ./runtime/node --import tsx server/src/index.ts
  ```

## 5. 최초 로그인

- 처음 설치하면 서버 PC의 브라우저에서 `http://localhost:8080`을 열고 관리자(`admin`) 비밀번호를
  **8자 이상 200자 이하**로 만드세요. 로그인한 뒤 [사용자 계정 관리]에서
  만료일 없는 관리자를 한 명 더 만들어 두세요.
- 관리자 비밀번호를 잊으면 서버 PC의 설치 폴더에서 `관리자 비밀번호 다시 만들기.bat`(Linux는 `./reset-admin-password.sh`)를
  실행하세요. 서버를 켜 둔 채 관리자 아이디를 고르고 새 비밀번호를 두 번 입력하면 됩니다.
- 다른 PC에서 열거나 프록시를 거치면 **설치 번호**가 필요합니다. 서버의 실행 창이나 `data/setup-code.txt` 파일에서
  확인하세요. 서비스로 켰다면 로그에는 파일 위치만 나옵니다. 영문과 숫자 8자이며 소문자로 쓰거나 붙임표를 빼도 됩니다.
  다른 사람에게 알려 주지 마세요. 설정을 마치면 서버가 이 파일을 지웁니다.
- 서버 PC에 프록시를 함께 설치하면 다른 PC의 요청도 서버 PC에서 온 것처럼 보일 수 있습니다.
  먼저 관리자 비밀번호를 만들고, 위 3장의 예처럼 프록시가 접속 주소를 전달하도록 설정하세요.
- 이전 버전에서 올렸다면 쓰던 계정으로 로그인하세요. 로그인 화면에 `data/initial-admin-password.txt` 안내가 뜨면
  그 파일의 초기 비밀번호로 로그인하고 바로 바꾸세요. 비밀번호를 바꾸면 서버가 파일을 지웁니다.
  실행 창에 파일을 지우지 못했다고 나오면 직접 지워 주세요.
- 사용자가 한 명도 없을 때 `ADMIN_INITIAL_PASSWORD` 환경변수를 지정해 켜면 그 비밀번호로 `admin` 계정이 만들어집니다.
- `data/` 폴더에는 데이터베이스, 올린 원본 파일, 세션 시크릿, 설치 번호 파일이 들어 있습니다. 서버 PC를
  여러 계정이 함께 쓰면 설치 폴더를 운영하는 계정과 관리자만 열 수 있는 곳에 두세요(Windows는 자기 사용자 폴더나
  위 4장의 권한 좁히기, Linux는 `packaging/qaevidence.service` 설치 순서의 `data` 권한 700).

## 6. 확인

- 브라우저에서 `http://서버:8080` 접속 → 로그인.
- `GET /api/health` → `{ "ok": true, "version": … }`

## 업그레이드

- **압축을 풀어 실행해 온 경우**(서비스로 등록하지 않음): 실행 창을 닫고, 새 zip을 다른 폴더에 풉니다. 이전 폴더의
  `data` 폴더와 `config.json`을 새 폴더로 복사한 뒤 새 폴더의 `start-windows.bat`(Linux는 `start-linux.sh`)를 실행합니다.
  이전 폴더는 새 버전을 확인할 때까지 지우지 말고 두세요. 문제가 있으면 새 폴더의 창을 닫고 이전 폴더에서 다시 실행하면
  바꾸기 전 상태로 돌아갑니다.
- **서비스로 등록해 운영하는 경우**: [`packaging/upgrade.sh`](../packaging/upgrade.sh)(Linux) /
  [`packaging/upgrade.ps1`](../packaging/upgrade.ps1)(Windows)를 씁니다. **1.7.1 이하에서 올릴 때는 아래 '1.7.1 이하에서 올릴 때'를 먼저 보세요.**

```bash
# Linux (설치 폴더 밖에서)
sudo bash /opt/qaevidence/packaging/upgrade.sh /opt/qaevidence /path/to/새릴리스.zip
```

Windows는 관리자 PowerShell에서 스크립트의 전체 경로로 부릅니다. 스크립트는 지금 설치본의 `packaging\` 폴더에
있습니다. Windows의 기본 실행 정책은 스크립트 실행을 막으므로, 이 한 번의 실행에만 정책을 푸는
`-ExecutionPolicy Bypass`를 붙입니다(PC의 정책 설정은 바뀌지 않음).

```powershell
Unblock-File C:\temp\새릴리스.zip      # 인터넷에서 받은 zip 이면 먼저 표시를 지움
powershell -NoProfile -ExecutionPolicy Bypass -File C:\qaevidence\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -ReleaseZip C:\temp\새릴리스.zip
```

- 현재 폴더가 설치 루트 밖일 때(관리자 PowerShell 을 연 기본 위치 등) 부르세요. 스크립트가 설치 루트의 파일과
  `packaging\` 폴더를 바꾸기 때문입니다.
- 관리자 PowerShell이 아니면 시작하지 않습니다. 새 릴리스를 설치 폴더 안의 `_upgrade_work_<시각>`에 잠시 풀므로 그 드라이브에
  남은 공간이 필요합니다(끝나면 지웁니다). Linux는 서버의 임시 폴더(보통 `/tmp`)에 풉니다.
- 그룹 정책으로 스크립트 실행 자체가 막혀 있으면 IT 담당자에게 허용을 요청하거나, 서비스를 멈추고 위 '압축을 풀어
  실행해 온 경우'처럼 새 폴더에 풀어 `data`, `config.json`, 서비스 파일을 옮기는 수동 교체를 합니다.

- **바꾸는 것**: 배포 파일 전부. 실행 엔진(`runtime/`), `server/`, `web/`, `node_modules/`, `packaging/`, `docs/`, 루트의
  `package.json`, `config.example.json`, 시작 스크립트, 설명서(`README.md`, `처음 읽어주세요.txt`), 고지(`NOTICE`, `LICENSE`,
  `THIRD_PARTY_LICENSES.txt`). 실행 엔진도 함께 바꿔야 새 `node_modules`의 네이티브 모듈과 짝이 맞습니다.
- **그대로 두는 것**: `config.json`, `data/`, 서비스 등록 파일(WinSW 실행 파일 `qaevidence-service.exe`와 설정 파일
  `qaevidence-service.xml`, systemd 유닛).
- **안전장치**: zip의 구성과 DB 파일의 위치(Windows는 서비스 등록도)를 서비스를 멈추기 전에 확인하고, 하나라도 이상하면 아무것도
  바꾸지 않습니다. 서비스를 멈춘 뒤에도 같은 포트에서 답하는 서버(`start-windows.bat`이나 `start-linux.sh`로 켜 둔 창)가 있으면 그
  창을 닫으라고 알리고 멈춥니다. 서비스가 멈춘 것을 확인한 뒤에만 파일을 바꿉니다. 바꾸기 전의 파일과 DB (`data/app.db`) 사본을 설치 루트의
  `_upgrade_backup_<시각>`에 남기고, 파일을 바꾸다 실패하면 이전 파일로 되돌려 이전 버전으로 다시 켭니다. 새 버전이 켜지면
  `/api/health`의 응답이 정상이고 버전이 새 zip과 같은지까지 확인하며, 180초 안에 확인되지 않으면 실패로 끝나고 되돌리는 명령을 알려
  줍니다. 확인하는 포트는 서버와 같은 규칙(서비스 설정의 `PORT`, 없으면 `config.json`의 `port`, 없으면 8080)으로 찾습니다.
  자료 폴더(`dataDir`)가 `server/`, `docs/`처럼 업그레이드가 바꾸는 폴더나 `_upgrade_`로 시작하는 폴더와 겹치거나, `config.json`을
  읽지 못하거나, 새 zip에 실행 엔진, 서버, 화면 파일이 하나라도 빠져 있으면 서비스를 멈추기 전에 거절하고 이유와 고치는 방법을
  알려 줍니다.
- **도중에 창이 닫히거나 PC가 꺼졌을 때**: 같은 명령을 다시 실행하세요. 끊긴 설치 폴더에는 다시 올리지 않고, 이전 상태로 되돌리는
  명령을 알려 줍니다. 되돌린 뒤 다시 올리면 됩니다. 끊긴 뒤에 웹 바인더를 켜서 자료를 입력해 왔다면 되돌리지 마세요(DB도 업그레이드
  직전으로 돌아갑니다). 화면의 안내대로 그 백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 올립니다.
- **되돌리기**: `sudo bash /opt/qaevidence/packaging/upgrade.sh --rollback /opt/qaevidence /opt/qaevidence/_upgrade_backup_<시각>` 또는
  `powershell -NoProfile -ExecutionPolicy Bypass -File C:\qaevidence\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -RollbackFrom C:\qaevidence\_upgrade_backup_<시각>`. 배포 파일과 DB를 업그레이드
  직전으로 되돌립니다. 업그레이드 뒤에 입력한 내용은 화면에서 사라지지만, 되돌리기 직전의 DB가 그 백업 폴더의
  `data-before-rollback-<시각>`에 남습니다. 백업의 파일을 복사해 쓰므로, 끝까지 마친 업그레이드의 백업이면 같은 백업으로 다시 되돌려도 됩니다. 도중에 끊긴 업그레이드의 백업은 되돌리기를 한 번 마치면 다시 쓸 수 없습니다. 서비스를 멈추기 전에
  백업에 실행 엔진, 서버, 화면, DB 사본이 모두 있는지(도중에 끊긴 업그레이드의 백업이면 옮긴 것으로 적힌 항목이 있는지), 지금의 자료 폴더가 업그레이드할 때와 같은지 확인합니다. 빠진 것이 있으면
  이름을 알려 주고 거절하고, 자료 폴더가 다르면 두 폴더와 이어서 하는 방법을 알려 주고 멈춥니다. 1.7.0, 1.7.1의 스크립트가 남긴
  백업에는 자료 폴더의 기록이 없어 처음 한 번은 멈추고 확인하는 명령을 알려 줍니다. 그 명령을 실행한 뒤 다시 되돌립니다. 새 버전을 확인했으면 백업 폴더는 지워도 됩니다. 되돌린 적이 있으면 그 안의
  `data-before-rollback-<시각>`이 필요 없는지 먼저 확인하세요.
- 서비스 이름, 실행 계정이 기본(`qaevidence`)과 다르면 Linux는 `QAE_SERVICE`, `QAE_USER`, Windows는 `-ServiceExe`로 지정합니다. 새 버전을
  기다리는 시간은 Linux `QAE_HEALTH_TIMEOUT`, Windows `-HealthTimeoutSec`(초)로 늘립니다.

### 1.7.1 이하에서 올릴 때

설치돼 있는 예전 스크립트 대신 **새 zip 안의 스크립트**를 먼저 꺼내 그것으로 올립니다. 예전 스크립트에는 이런 문제가 있습니다.

- Windows에서는 새 버전이 켜지지 않아도 '완료'로 끝납니다.
- 되돌릴 때 지금의 DB를 지웁니다(업그레이드 뒤에 입력한 내용이 남지 않습니다).
- 같은 백업으로 두 번 되돌리면 설치 파일을 지웁니다.
- 로캘이 UTF-8 이 아닌 Linux 서버에서는 `처음 읽어주세요.txt`를 예전 것으로 남기고 `docs/운영런북.md`의 이름을 깨뜨립니다.

되돌릴 때도 꺼내 둔 스크립트를 씁니다. 되돌리면 설치 폴더의 `packaging/`도 예전 것으로 돌아가고, 예전 스크립트는 새 스크립트가
남긴 백업을 받지 않습니다. 자료 폴더가 `server/`처럼 업그레이드가 바꾸는 폴더 안에 있던 곳을 예전 스크립트로 이미 올렸다면, 자료가
`_upgrade_backup_<시각>` 안으로 함께 옮겨져 새 버전에서 보이지 않습니다. 그 백업 폴더를 지우지 말고 새 스크립트로 되돌리기를
실행하면, 자료를 꺼내는 순서를 알려 줍니다.

```bash
# Linux
unzip -j /path/to/cert-web-binder-1.7.2-linux-x64.zip '*/packaging/upgrade.sh' -d ~/qae-new
sudo bash ~/qae-new/upgrade.sh /opt/qaevidence /path/to/cert-web-binder-1.7.2-linux-x64.zip
```

```powershell
# Windows (관리자 PowerShell)
Unblock-File C:\temp\cert-web-binder-1.7.2-win32-x64.zip
Expand-Archive -LiteralPath C:\temp\cert-web-binder-1.7.2-win32-x64.zip -DestinationPath C:\temp\qae-new
powershell -NoProfile -ExecutionPolicy Bypass -File C:\temp\qae-new\cert-web-binder-1.7.2-win32-x64\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -ReleaseZip C:\temp\cert-web-binder-1.7.2-win32-x64.zip
```

업그레이드는 등록된 systemd 유닛(`/etc/systemd/system/qaevidence.service`)을 바꾸지 않습니다. 예전 유닛에는 시간대 줄이 없지만, 서버의
시간대가 한국 시간이거나 UTC이면 고칠 것이 없습니다(0-3절). 그 밖의 시간대라면 그 파일의 `[Service]` 절에 `Environment=TZ=Asia/Seoul` 한
줄을 넣고 `sudo systemctl daemon-reload`, `sudo systemctl restart qaevidence`를 차례로 실행합니다.

#### 1.7.2로 올린 뒤 처음 한 번

- **다시 로그인**: 모든 사용자가 한 번씩 다시 로그인합니다. 한 서버 PC에 웹 바인더를 두 벌(실사용과 교육용) 띄워도 서로 로그아웃시키지
  않도록 로그인 쿠키의 이름에 포트 번호를 넣었기 때문입니다. 저장하지 않은 입력이 있으면 올리기 전에 저장해 두세요.
- **열어 둔 화면은 새로 고침(F5)**: 올리기 전부터 열려 있던 화면에서 채점이나 근거 연결을 바꾸거나, 재확인의 [확인 완료]를 누르거나,
  기관 지표나 자유형식 문서를 지우면, 무엇을 보고 바꾸는지 확인할 수 없어 바꾸지 않고 새로 고치라는 안내가 나옵니다.
- **공용 PC의 브라우저**: 1.7.1 이하는 Word, Excel 등 PDF가 아닌 문서의 본문과 그림을 브라우저에 1년 동안 보관했습니다. 올린 뒤 그
  브라우저에서 한 번 로그인하면 남아 있던 것을 몇 초 뒤에 저절로 지웁니다. 앞으로 로그인할 일이 없는 공용 PC에서는 Chrome이나 Edge에서
  Ctrl+Shift+Delete를 눌러 '캐시된 이미지 및 파일'을 전체 기간으로 한 번 지우세요(메뉴 이름은 브라우저와 버전에 따라 조금 다릅니다).
  자유형식 문서에 넣은 그림은 저절로 지우지 못하므로, 공용 PC에서 자유형식 문서를 열어 왔다면 같은 방법으로 지우세요.
- **시간대**: 시간대가 UTC이던 서버(Docker, 시간대를 정하지 않은 Linux)는 이제 한국 시간을 씁니다. 새벽 3시 자동 백업이 낮 12시가
  아니라 실제로 새벽 3시에 돌고, 백업과 내보내기 파일 이름의 날짜도 한국 날짜가 됩니다. 이미 시간대를 맞춘 서버는 달라지는 것이 없습니다.
- **합계와 채점 수**: 문항 개정으로 배점을 벗어나게 된 점수는 이제 합계와 채점 완료 수에 넣지 않습니다. 세부항목 배점의 합이 문항
  배점과 다른 합산 문항도 채점 완료 수에 넣지 않습니다. 그런 문항이 남아 있던 기관은
  달성률과 채점 완료 수가 전보다 적게 보이고 운영 점검의 자료 점검에 항목이 나올 수 있습니다. 분야 화면의 [미채점]을 누르면 그런
  문항도 함께 나오니, 문항을 열어 점수를 고치면 됩니다.

### 데이터베이스

기동 시 DB 마이그레이션이 자동 적용됩니다. (v1.6.0의 마이그레이션 008은 기존 근거자료 버전을 모두 PDF로 표시하고,
Word, Excel 등 새 형식을 위한 칸을 더합니다. 기존 자료는 바뀌지 않습니다. 마이그레이션 009는 시스템
표시명이 옛 기본값('우수검사실 인증심사 웹 바인더') 그대로이면 '우수검사실 신임인증 웹 바인더'로 바꾸고, 기관 정보 화면에서
직접 정한 이름은 그대로 둡니다. v1.7.0의 마이그레이션 010은 근거자료에 그림 파일(png, jpg 등)을 받도록 버전 표를 새로 만들어 옮깁니다.
행 번호와 연결은 그대로입니다. v1.7.1에는 새 마이그레이션이 없습니다. v1.7.2는 문항 PDF의 출처를 기록하는 011과
연습 자료를 구분하는 012를 적용합니다. 기존 설치에는 연습 자료가 추가되지 않습니다.) 업그레이드 스크립트는 `data/` 가운데 DB 사본만 남기므로, 바꾸기 전에 운영 점검 화면의
[전체 백업(원본 파일 포함)]도 한 번 받아 두기를 권합니다.

## 문제 해결

| 증상 | 원인·조치 |
|------|-----------|
| 기동 즉시 종료 | 로그(systemd `journalctl -u qaevidence -e` / WinSW `*.err.log`) 확인. 동봉 런타임(`runtime/`) 대신 시스템 Node로 실행했다면 버전(20.19+/22.12+)·네이티브 모듈 호환 여부 확인. |
| `[기동 실패] config.json …` | 메시지가 알려 주는 대로 고칩니다: UTF-8 로 다시 저장, Windows 경로는 `/` 또는 `\\`, `maxPdfMB` 는 1~2048 정수. |
| `[기동 실패] 설치 폴더에 config.json 을 만들 수 없습니다`, `자료 폴더(dataDir)에 쓸 수 없습니다` | 서버를 실행한 계정에 그 폴더의 쓰기 권한이 없음(sudo 로 푼 폴더를 다른 계정으로 켠 경우가 흔함). Linux는 메시지에 나온 `sudo chown -R <계정> <폴더>`를 실행하고, Windows는 폴더 속성의 [보안] 탭에서 '수정' 권한을 주거나 `C:\qaevidence` 같은 폴더에 풉니다. |
| `[기동 실패] 자료 폴더(dataDir)를 만들 수 없습니다` | `dataDir` 경로(드라이브, 상위 폴더)가 있는지, 서비스 계정에 쓰기 권한이 있는지 확인. |
| `[기동 실패]`로 시작하고 `app.db`를 읽을 수 없다고 나옴 | 데이터베이스 파일이 손상됐습니다. 파일을 지우지 말고 `docs/운영런북.md`의 'DB만 되돌리기'대로 백업에서 되돌립니다. |
| `자료 폴더가 업그레이드로 바꾸거나 치우는 곳과 겹쳐서 멈췄습니다` | `config.json`의 `dataDir`이 `server/`처럼 업그레이드가 바꾸는 폴더 안을 가리킴. 아무것도 바뀌지 않았으니 화면에 나온 순서대로 자료를 옮기고 `dataDir`을 고친 뒤 다시 실행합니다. |
| `앞선 업그레이드나 되돌리기가 도중에 끊긴 설치 폴더입니다` | 지난번 실행이 창이 닫히거나 전원이 꺼져 끝나지 않음. 화면에 나온 되돌리기 명령을 먼저 실행한 뒤 다시 올립니다. |
| `업그레이드할 때와 지금의 자료 폴더가 달라 멈췄습니다` | 업그레이드한 뒤에 `dataDir`이 바뀜. 잘못 바꾼 것이면 `dataDir`을 이전 폴더로 고치고, 자료를 옮긴 것이면 화면에 나온 명령을 실행한 뒤 다시 되돌립니다. |
| `이 백업에는 되돌릴 파일이 남아 있지 않습니다` | 백업 폴더의 파일을 지우거나 옮겼거나, 1.7.1 이하의 되돌리기에 이미 쓴 백업임. 괄호 안에 빠진 것이 나옵니다. 다른 `_upgrade_backup_<시각>` 폴더로 되돌립니다. |
| `이 서버에서 웹 바인더의 … 실행할 수 없습니다`(Linux) | glibc 가 2.29 보다 낮거나 x64 가 아닌 서버입니다. 메시지에 이 서버의 glibc 버전과 오류 원문이 함께 나옵니다. 문서 맨 위의 지원 OS 를 쓰는 서버로 옮깁니다. |
| `[설정 경고] … secureCookies … trustProxy …` | HTTPS 프록시 뒤라면 `trustProxy`에 프록시의 주소를 적고(같은 PC면 `"loopback"`), 아니면 `secureCookies` 를 지웁니다. |
| `[설정 경고] … trustProxy 가 홉 수` | 숫자 대신 프록시의 주소를 적습니다(같은 PC면 `"loopback"`, 다른 PC면 그 IP 주소). 위 3장. |
| `better-sqlite3` 로드 오류 | 다른 OS/아키텍처용 zip을 풀었거나, Linux 의 glibc 가 2.29 보다 낮거나(`ldd --version`), 시스템 Node로 실행함 → 대상 OS용 릴리스 zip을 다시 받아 동봉 실행 엔진(`runtime/`)으로 실행. |
| 관리자 비밀번호를 잊었는데 자료 폴더를 열 수 없음 | 서비스로 설치한 Windows에서는 `관리자 비밀번호 다시 만들기.bat`를 오른쪽 클릭하고 [관리자 권한으로 실행]을 고르세요. Linux에서는 설치 폴더에서 서비스 계정으로 실행하세요(예: `sudo -u qaevidence ./reset-admin-password.sh`). [운영런북](운영런북.md#관리자-비밀번호를-잊었을-때) 참고. |
| 로그인 후 바로 로그아웃 | `secureCookies`가 `true`인데 `trustProxy`가 없거나 프록시의 주소와 다름, 또는 `https://`가 아니라 `http://` 주소로 접속함. 위 3장의 `secureCookies`, `trustProxy` 설명대로 고칩니다. |
| '웹 바인더 화면이 보낸 요청인지 확인할 수 없어 처리하지 않았습니다' | 업그레이드 전에 열어 둔 화면이면 새로 고칩니다(F5). 계속 나오면 앞단 프록시가 접속 주소(Host)를 바꾸는 것이니, 서버 로그의 `[요청 거부]` 줄에서 Origin 과 Host 를 비교하고 위 '앞단에 프록시를 둘 때'대로 설정합니다. |
| 로그인이 몇 초씩 걸리거나 '같은 네트워크 주소에서 로그인 실패가 많아…' | 같은 주소에서 1분 안에 30번 틀리면 마지막 실패에서 1분이 지날 때까지 그 주소의 로그인을 2초에 하나씩 확인합니다. 서버 로그의 `[로그인 제한]` 줄에 주소가 있습니다. 프록시 뒤라면 `trustProxy`에 프록시의 주소를 적어야 PC마다 따로 셉니다. |
| 다른 PC에서 접속되지 않음(Linux) | 0-1절의 ufw, firewalld 허용. 주소는 `hostname -I`. |
| 포트 충돌('포트가 이미 사용 중입니다' 또는 '포트를 열 수 없습니다(EACCES)') | `config.json`의 `port` 또는 `PORT` 환경변수를 다른 번호(예: 8090)로 바꿉니다. Windows에서 예약된 범위는 명령 프롬프트의 `netsh interface ipv4 show excludedportrange protocol=tcp`로 볼 수 있습니다. |
| 서버 PC의 검은 창을 마우스로 누른 뒤 모든 PC에서 화면이 멈춤 | 글자가 선택된 동안 Windows 콘솔이 서버의 출력을 붙잡아 서버 전체가 기다립니다. 검은 창을 누르고 Esc 키를 누르세요. 상시 운영은 창이 없는 서비스 등록(4장)을 쓰세요. |
| '프로그램 파일을 찾지 못했습니다'(`start-windows.bat`) | zip 안에서 바로 열었거나 `\\`로 시작하는 네트워크 폴더에서 열었습니다. zip을 이 PC의 폴더에 모두 풀고 그 폴더에서 실행합니다. |
| '서비스를 멈췄는데도 … 답합니다'(업그레이드 스크립트) | `start-windows.bat`이나 `start-linux.sh`로 켜 둔 창, 또는 같은 포트를 쓰는 다른 프로그램이 있습니다. 끄고 다시 실행합니다. 설치 폴더는 바뀌지 않았습니다. |

## 고지

본 제품은 한컴의 HWP 문서 파일(.hwp) 공개 문서를 참고하여 개발하였습니다.
제3자 구성요소의 요약은 배포 zip의 `NOTICE`에, 서버와 화면의 패키지와 그림 모듈에 묶인 Skia 등의
라이선스 전문은 `THIRD_PARTY_LICENSES.txt`에, Node.js 의 원문은 `runtime/NODE_LICENSE.txt`에 있습니다.
