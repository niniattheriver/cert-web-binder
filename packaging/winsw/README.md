# Windows 서비스 설치 (WinSW)

Windows에서 웹 바인더를 자동 시작·자동 재시작 서비스로 등록하는 방법입니다.
(설계서 §7 — 릴리스 zip에 실행 엔진 동봉, 선행 설치 없음)

## 준비물

1. 릴리스 zip (실행 엔진 `runtime\node.exe` 동봉 — Node 별도 설치 불필요).
2. **WinSW 실행파일** (MIT 라이선스). 내부망 정책상 저장소에는 바이너리를 동봉하지 않습니다.
   보안팀 승인 하에 아래에서 1회 내려받아 사용하세요.
   - https://github.com/winsw/winsw/releases (예: `WinSW-x64.exe`)
   - 내려받은 파일을 **`qaevidence-service.exe`라는 이름**으로 바꿉니다.

## 배치

릴리스 zip을 설치 루트(예: `C:\qaevidence`)에 펼친 뒤, 그 **루트**에 아래 두 파일을 둡니다.

```
C:\qaevidence\
├── qaevidence-service.exe     ← WinSW 실행파일(이름 변경본)
├── qaevidence.xml             ← 이 폴더의 파일을 복사
├── server\  web\  node_modules\  package.json  config.example.json
├── config.json                ← config.example.json 을 복사해 생성(포트 등 조정)
└── data\                      ← 최초 기동 시 자동 생성
```

`%BASE%`(=서비스 실행파일 폴더)가 설치 루트가 되도록 반드시 루트에 둡니다.

## 설치 폴더 권한 좁히기 (서비스를 등록하기 전에 한 번)

서비스는 Windows의 SYSTEM 계정으로 돌면서 설치 루트의 실행 엔진과 서버 코드를 실행합니다. 그런데 `C:\` 바로 아래에
만든 폴더는 이 PC에 로그인하는 모든 사용자가 고칠 수 있는 권한을 물려받습니다. 그대로 두면 이 PC의 다른 사용자가
서버 코드를 바꿔 SYSTEM 권한으로 실행시키거나, `data\`의 데이터베이스, 세션 비밀값, 초기 비밀번호 파일을 읽을 수
있습니다. 서비스를 등록하기 전에 관리자 명령 프롬프트에서 권한을 관리자와 SYSTEM으로 좁히세요.

```bat
:: 관리자 명령 프롬프트에서: 물려받은 권한을 끊고 Administrators, SYSTEM만 남긴다
icacls C:\qaevidence /inheritance:r /grant:r *S-1-5-32-544:(OI)(CI)F *S-1-5-18:(OI)(CI)F
:: 확인: 결과에 BUILTIN\Users나 Authenticated Users가 없어야 한다
icacls C:\qaevidence
```

- `*S-1-5-32-544`는 Administrators 그룹, `*S-1-5-18`은 SYSTEM입니다. Windows 표시 언어와 상관없이 같습니다.
- 그 뒤로는 초기 비밀번호 파일 열기, 업그레이드, 백업 꺼내기를 관리자 권한(관리자 명령 프롬프트, 관리자 PowerShell)으로 합니다.

## 명령

```bat
:: 관리자 명령 프롬프트에서
cd C:\qaevidence
copy packaging\winsw\qaevidence.xml qaevidence.xml
qaevidence-service.exe install
qaevidence-service.exe start
```

- 상태:   `qaevidence-service.exe status`
- 중지:   `qaevidence-service.exe stop`
- 제거:   `qaevidence-service.exe uninstall`
- 로그:   설치 루트의 `qaevidence-service.out.log` / `.err.log`

## 업그레이드

`packaging\upgrade.ps1` 참고: 서비스 중지 확인 → 배포 파일(`runtime\ server\ web\ node_modules\`와 고지 등) 교체 →
서비스 시작과 응답 확인. **`config.json`과 `data\`, 설치 루트에 둔 서비스 파일(`qaevidence-service.exe`, `qaevidence.xml`)은 건드리지 않습니다.** 바꾸기 전의 파일과 DB
사본은 `_upgrade_backup_<시각>\` 에 남고, `-RollbackFrom`으로 되돌립니다(docs\INSTALL.md 업그레이드 절).
