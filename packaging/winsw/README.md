# Windows 서비스 설치 (WinSW)

Windows에서 웹 바인더를 자동 시작·자동 재시작 서비스로 등록하는 방법입니다.
(설계서 §7 — 릴리스 zip에 실행 엔진 동봉, 선행 설치 없음)

## 준비물

1. 릴리스 zip (실행 엔진 `runtime\node.exe` 동봉 — Node 별도 설치 불필요).
2. **WinSW 실행파일** (MIT 라이선스). 내부망 정책상 저장소에는 바이너리를 동봉하지 않습니다.
   보안팀 승인 하에 아래에서 1회 내려받아 사용하세요.
   - https://github.com/winsw/winsw/releases 의 **v2.12.0** `WinSW-x64.exe`(이 버전으로 시험합니다)
   - 받은 파일이 맞는지 PowerShell에서 확인합니다: `Get-FileHash WinSW-x64.exe`의 SHA256이
     `05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA`여야 합니다.
   - 내려받은 파일을 **`qaevidence-service.exe`라는 이름**으로 바꿉니다.
   - WinSW는 실행 파일과 **이름이 같은 설정 파일**(`qaevidence-service.xml`)을 같은 폴더에서 읽습니다.
     이 폴더의 `qaevidence-service.xml`을 이름 그대로 복사하면 됩니다. 이름이 다르면 `install`이
     "Unable to locate qaevidence-service.xml" 오류로 멈춥니다.

## 배치

릴리스 zip을 설치 루트(예: `C:\qaevidence`)에 펼친 뒤, 그 **루트**에 아래 두 파일을 둡니다.

```
C:\qaevidence\
├── qaevidence-service.exe     ← WinSW 실행파일(이름 변경본)
├── qaevidence-service.xml     ← 이 폴더의 파일을 같은 이름으로 복사(실행 파일과 이름이 같아야 함)
├── server\  web\  node_modules\  package.json  config.example.json
├── config.json                ← config.example.json 을 복사해 생성(포트 등 조정)
└── data\                      ← 최초 기동 시 자동 생성
```

`%BASE%`(=서비스 실행파일 폴더)가 설치 루트가 되도록 반드시 루트에 둡니다.

## 설치 폴더 권한 좁히기 (서비스를 등록하기 전에 한 번)

서비스는 Windows의 SYSTEM 계정으로 돌면서 설치 루트의 실행 엔진과 서버 코드를 실행합니다. 그런데 `C:\` 바로 아래에
만든 폴더는 이 PC에 로그인하는 모든 사용자가 고칠 수 있는 권한을 물려받습니다. 그대로 두면 이 PC의 다른 사용자가
서버 코드를 바꿔 SYSTEM 권한으로 실행시키거나, `data\`의 데이터베이스, 세션 비밀값, 설치 번호 파일을 읽을 수
있습니다. 서비스를 등록하기 전에 관리자 명령 프롬프트에서 권한을 관리자와 SYSTEM으로 좁히세요.

```bat
:: 관리자 명령 프롬프트에서: 물려받은 권한을 끊고 Administrators, SYSTEM만 남긴다
icacls C:\qaevidence /inheritance:r /grant:r *S-1-5-32-544:(OI)(CI)F *S-1-5-18:(OI)(CI)F
:: 확인: 결과에 BUILTIN\Users나 Authenticated Users가 없어야 한다
icacls C:\qaevidence
```

- `*S-1-5-32-544`는 Administrators 그룹, `*S-1-5-18`은 SYSTEM입니다. Windows 표시 언어와 상관없이 같습니다.
- 그 뒤로는 설치 번호 파일 열기, 업그레이드, 백업 꺼내기를 관리자 권한(관리자 명령 프롬프트, 관리자 PowerShell)으로 합니다.

## 명령

`start-windows.bat`으로 켜 둔 창이 있으면 먼저 닫습니다. 같은 포트와 DB를 쓰므로 서비스가 켜지지 못합니다.

```bat
:: 관리자 명령 프롬프트에서
cd C:\qaevidence
copy packaging\winsw\qaevidence-service.xml qaevidence-service.xml
qaevidence-service.exe install
qaevidence-service.exe start
qaevidence-service.exe status
```

- 상태:   `qaevidence-service.exe status` (WinSW 2.x 는 `Started`, 3.x 는 `Active (running)`이면 정상)
- 중지:   `qaevidence-service.exe stop` (서버에 Ctrl+C를 보내 데이터베이스를 닫고 끝나게 합니다). WinSW 2.x의 `stop`은
  기다리지 않고 바로 돌아오므로, `data\`를 복사하거나 파일을 바꾸기 전에 `status`가 `Stopped`인지 확인하세요(보통 5초 안).
- 제거:   `qaevidence-service.exe uninstall`
- 로그:   설치 루트의 `qaevidence-service.out.log` / `.err.log`

처음 설치하면 서버 PC의 브라우저에서 `http://localhost:8080`을 열고 관리자(`admin`) 비밀번호를 만드세요.
다른 PC에서 열면 서버의 `data\setup-code.txt`에 있는 설치 번호도 입력하세요. 서비스 로그에는 파일 위치만 나옵니다.
설정을 마치면 서버가 이 파일을 지웁니다.

로그인한 뒤 [사용자 계정 관리]에서 만료일 없는 관리자를 한 명 더 만들어 두세요. 관리자 비밀번호를 잊었다면
서버 PC의 설치 폴더에서 `관리자 비밀번호 다시 만들기.bat`를 오른쪽 클릭하고 **[관리자 권한으로 실행]**을 고르세요.
서비스를 켜 둔 채 관리자 아이디를 고르고 새 비밀번호를 두 번 입력하면 됩니다.

## 자료 폴더를 설치 루트 밖에 둘 때(config.json 의 `dataDir`)

`config.json`에서 `"dataDir": "D:/qaevidence-data"`처럼 다른 폴더를 지정했다면:

- 서비스(SYSTEM 계정)가 그 폴더에 쓸 수 있어야 하고, 위의 **권한 좁히기도 그 폴더에 똑같이** 합니다.
  ```bat
  icacls D:\qaevidence-data /inheritance:r /grant:r *S-1-5-32-544:(OI)(CI)F *S-1-5-18:(OI)(CI)F
  ```
- `upgrade.ps1`은 `config.json`의 `dataDir`을 읽어 그 폴더의 DB 사본을 백업에 남깁니다. 자료 폴더가 `server\`처럼 업그레이드가
  바꾸는 폴더 안에 있으면 아무것도 바꾸지 않고, 자료를 옮기는 방법을 알려 줍니다.
- 백업에서 자료를 되살릴 때는 먼저 `config.json`의 `dataDir`이 가리키는 **실제 폴더**를 확인하고, 서비스를 멈춘 뒤
  그 폴더에 되살립니다(설치 루트의 `data\`가 아닐 수 있습니다).
- 되살린 DB에는 백업 당시의 로그인 기록(세션)도 들어 있습니다. 그때의 로그인이 다시 살아나지 않게 하려면 서비스를
  시작하기 전에 자료 폴더의 `session-secret.txt`를 지웁니다. 새 비밀값이 만들어지고 모든 사용자가 다시 로그인합니다.

## 업그레이드

`packaging\upgrade.ps1` 이 zip의 구성과 DB 위치 확인, 서비스 중지, DB 사본 만들기, 배포 파일(`runtime\ server\ web\ node_modules\`와
고지 등) 교체, 서비스 시작과 응답 확인(이 앱이 새 버전으로 답하는지까지)을 차례로 합니다. **`config.json`과 `data\`, 설치 루트에 둔
서비스 파일(`qaevidence-service.exe`, `qaevidence-service.xml`)은 건드리지 않습니다.** 자세한 내용은 docs\INSTALL.md 의 업그레이드 절에 있습니다.

- 바꾸기 전의 파일과 DB 사본은 `_upgrade_backup_<시각>\`에 남고, `-RollbackFrom`으로 되돌립니다. 백업을 복사해 쓰므로 같은 백업으로
  다시 되돌려도 됩니다. 되돌리기 직전의 DB (업그레이드 뒤에 입력한 내용)는 그 폴더의 `data-before-rollback-<시각>\`에 남습니다.
- 서비스를 멈춘 뒤에도 같은 포트에서 답하는 서버(`start-windows.bat`으로 켜 둔 창 등)가 있으면 아무것도 바꾸지 않고 알려 줍니다.
  그 창을 닫고 다시 실행합니다.
- 되돌리기는 업그레이드할 때의 자료 폴더에만 합니다. 그 뒤에 `dataDir`을 바꿨으면 두 폴더를 보여 주고, 이어서 하는 방법을 알려 줍니다.
- 도중에 창이 닫히거나 PC가 꺼졌으면 같은 명령을 다시 실행합니다. 이전 상태로 돌아가는 명령을 알려 줍니다.
- **1.7.1 이하에서 올릴 때는 설치 폴더의 예전 스크립트 대신 새 zip 안의 스크립트를 씁니다.** 예전 스크립트는 새 버전이 켜지지 않아도
  "완료"로 끝나고, 되돌릴 때 지금의 DB를 지웁니다. 되돌릴 때도 같은 새 스크립트를 씁니다(예전 스크립트는 새 스크립트가 남긴 백업을 받지 않습니다).

관리자 PowerShell에서 **설치 폴더 밖**(관리자 PowerShell이 처음 여는 `C:\Windows\system32` 등)에서 절대 경로로 실행합니다.
스크립트가 `packaging\` 폴더도 바꾸므로, 그 안에서 실행하면 폴더를 바꾸지 못할 수 있습니다.

```powershell
# 인터넷에서 받은 zip 이면 먼저 차단을 풉니다(파일 속성의 [차단 해제]와 같음)
Unblock-File C:\temp\새릴리스.zip
# 새 zip 을 임시 폴더에 풀어 그 안의 스크립트로 올립니다(<버전>은 받은 zip 의 것으로 바꿔 적습니다)
Expand-Archive -LiteralPath C:\temp\새릴리스.zip -DestinationPath C:\temp\qae-new
powershell -NoProfile -ExecutionPolicy Bypass -File C:\temp\qae-new\cert-web-binder-<버전>-win32-x64\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -ReleaseZip C:\temp\새릴리스.zip
# 되돌리기
powershell -NoProfile -ExecutionPolicy Bypass -File C:\temp\qae-new\cert-web-binder-<버전>-win32-x64\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -RollbackFrom C:\qaevidence\_upgrade_backup_20261014-093000
```

- Windows의 기본 실행 정책은 스크립트를 막을 수 있습니다(클라이언트 PC의 Restricted는 모든 스크립트를,
  서버의 RemoteSigned는 인터넷에서 받은 서명 없는 스크립트를 막습니다). `-ExecutionPolicy Bypass`는 이 한 번의
  실행에만 적용되고 PC의 설정은 바꾸지 않습니다.
- 그룹 정책으로 실행 정책이 정해진 PC에서는 `-ExecutionPolicy`로도 풀리지 않습니다. 이때는 IT 담당자에게 요청하거나,
  서비스를 멈추고 위 목록의 폴더와 파일을 새 릴리스의 것으로 직접 바꿉니다.
