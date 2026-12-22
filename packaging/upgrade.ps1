# 인증 근거자료 웹 바인더: 업그레이드 (Windows/WinSW, 설계서 §7)
# 배포 파일을 새 릴리스로 바꾼다: 실행 엔진(runtime\), server\ web\ node_modules\ packaging\ docs\ 와 루트의 package.json,
# config.example.json, 시작 스크립트, 설명서(README.md, 처음 읽어주세요.txt), 고지(NOTICE, LICENSE, THIRD_PARTY_LICENSES.txt).
# 실행 엔진도 함께 바꿔야 새 node_modules 의 네이티브 모듈(better-sqlite3)과 짝이 맞는다.
# config.json, data\, 서비스 파일(qaevidence-service.exe, qaevidence-service.xml, 로그)은 그대로 둔다.
#
# 안전장치
# - zip 의 구성, 서비스 등록, config.json, DB 파일의 위치는 서비스를 멈추기 전에 확인한다. 하나라도 이상하면 아무것도 바꾸지 않는다.
# - 자료 폴더가 바꾸는 폴더(server\ 등)나 백업 폴더와 겹치면 거절하고 옮기는 방법을 알려 준다.
# - 서비스가 멈춘 것을 확인한 뒤에만 파일을 바꾼다. 멈춘 뒤에도 같은 포트에서 답하는 서버(창으로 켠 start-windows.bat 등)가 있으면
#   바꾸지 않는다. 실행 엔진(runtime\)은 먼저 치우고 맨 나중에 넣는다(이유는 Suspend-Runtime).
# - 바꾸기 전의 파일과 DB(data\app.db)는 설치 루트의 _upgrade_backup_<시각>\ 에 남긴다.
# - 파일을 바꾸다 실패하면 이전 파일로 되돌리고 이전 버전으로 서비스를 다시 켠다.
# - 도중에 창이 닫히거나 PC 가 꺼졌으면 되돌리기 명령을 실행하면 된다(옮길 항목을 백업 폴더의 기록에 먼저 적어 둔다). 되돌리기 전에는
#   그 위에 다시 올리지 않는다.
# - 새 버전이 /api/health 에 응답하지 않으면 실패(종료 코드 1)로 끝내고 되돌리는 명령을 알려 준다.
#   응답은 이 앱이 ok 로, 설치한 버전으로 답했는지까지 본다(포트는 서버와 같은 규칙: 서비스 설정의 PORT > config.json).
# - 되돌리기는 백업의 파일을 복사해 쓰므로 백업이 그대로 남는다(같은 백업으로 다시 되돌려도 된다). 백업에 핵심 파일이
#   빠져 있거나 자료 폴더가 업그레이드할 때와 다르면 서비스를 멈추기 전에 거절한다(WIN-01: 예전에는 두 번째 되돌리기가 설치 파일만 지웠다).
#   되돌리기 직전의 DB 는 지우지 않고 백업 폴더의 data-before-rollback-<시각>\ 에 남긴다(업그레이드 뒤에 입력한 내용).
#
# 사용법(관리자 PowerShell). 이 스크립트는 packaging\ 폴더도 바꾸므로 설치 폴더 밖(관리자 PowerShell 이 처음 여는
# C:\Windows\system32 등)에서 절대 경로로 부른다. -ExecutionPolicy Bypass 는 이 한 번의 실행에만 적용되고 PC 의 실행
# 정책은 바꾸지 않는다(그룹 정책으로 막혀 있으면 IT 담당자에게 요청한다). 인터넷에서 받은 zip 은 먼저 차단을 푼다:
#   Unblock-File C:\temp\새릴리스.zip
#   powershell -NoProfile -ExecutionPolicy Bypass -File C:\qaevidence\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -ReleaseZip C:\temp\새릴리스.zip
# 되돌리기(업그레이드가 남긴 백업 폴더로):
#   powershell -NoProfile -ExecutionPolicy Bypass -File C:\qaevidence\packaging\upgrade.ps1 -InstallRoot C:\qaevidence -RollbackFrom C:\qaevidence\_upgrade_backup_20261014-093000
param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [string]$ReleaseZip,
  [string]$RollbackFrom,
  [string]$ServiceExe = "qaevidence-service.exe",
  # 새 버전이 응답할 때까지 기다리는 최대 초 (처음 켜는 PC 는 보안 검사로 1~3분 걸릴 수 있다)
  [int]$HealthTimeoutSec = 180
)
$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 의 진행 막대는 압축 풀기를 몇 배 느리게 한다
$ProgressPreference = "SilentlyContinue"
# 어디서 멈추든 이유 한 줄과 종료 코드 1 로 끝낸다
trap {
  Write-Host "[실패] $($_.Exception.Message) (upgrade.ps1 $($_.InvocationInfo.ScriptLineNumber)행)"
  exit 1
}

# 따옴표로 묶은 경로가 \ 로 끝나면("C:\새 폴더\") 닫는 따옴표가 풀려 뒤의 인자까지 한 값이 된다
foreach ($p in @($InstallRoot, $ReleaseZip, $RollbackFrom)) {
  if ($p -like '*"*') { throw "경로를 잘못 읽었습니다. 따옴표로 묶은 경로 끝의 \ 를 빼고 다시 실행하세요: $p" }
}
if ([string]::IsNullOrEmpty($ReleaseZip) -eq [string]::IsNullOrEmpty($RollbackFrom)) {
  throw "-ReleaseZip(업그레이드)과 -RollbackFrom(되돌리기) 가운데 하나만 지정하세요."
}
if ($env:OS -eq "Windows_NT") {
  $me = New-Object System.Security.Principal.WindowsPrincipal ([System.Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $me.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "서비스를 멈추고 켜려면 관리자 권한이 필요합니다. 시작 메뉴의 PowerShell 을 오른쪽 단추로 눌러 [관리자 권한으로 실행]한 창에서 다시 실행하세요."
  }
}

function Resolve-Existing([string]$Path, [string]$NotFound) {
  if (-not (Test-Path -LiteralPath $Path)) { throw "${NotFound}: $Path" }
  $full = (Resolve-Path -LiteralPath $Path).ProviderPath
  if ($full.Length -gt 3) { $full = $full.TrimEnd([char[]]"\/") }
  return $full
}
$InstallRoot = Resolve-Existing $InstallRoot "설치 폴더가 없습니다"
if ($ReleaseZip) { $ReleaseZip = Resolve-Existing $ReleaseZip "릴리스 zip 파일이 없습니다" }
else { $RollbackFrom = Resolve-Existing $RollbackFrom "백업 폴더가 없습니다" }
$svc = Join-Path $InstallRoot $ServiceExe
if (-not (Test-Path -LiteralPath $svc)) {
  throw "서비스 실행 파일이 없습니다: $svc (다른 이름으로 설치했으면 -ServiceExe 로 파일 이름을 알려 주세요)"
}
# 현재 폴더가 설치 폴더 안이면 Windows 가 그 폴더를 옮기지 못하게 한다: 설치 드라이브의 맨 위로 나간다
$drive = [System.IO.Path]::GetPathRoot($InstallRoot)
Set-Location -LiteralPath $drive
[System.IO.Directory]::SetCurrentDirectory($drive)
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$tag = if ($ReleaseZip) { "[업그레이드]" } else { "[되돌리기]" }

# 새 릴리스로 바꾸는 항목 (release.mjs 가 zip 루트에 두는 것. 이 릴리스에 없는 항목은 건너뛴다)
$Items = @(
  "runtime", "server", "web", "node_modules", "packaging", "docs",
  "package.json", "config.example.json", "start-windows.bat", "start-linux.sh",
  "관리자 비밀번호 다시 만들기.bat", "reset-admin-password.sh",
  "README.md", "처음 읽어주세요.txt", "NOTICE", "LICENSE", "THIRD_PARTY_LICENSES.txt"
)
# 백업 폴더에 남기는 기록. 한 줄에 하나씩, 옮기기 전에 먼저 적는다. 한 항목의 줄이 여럿이면 마지막 줄이 지금 상태다
#   data-dir=<자료 폴더>  그때의 자료 폴더(링크를 따라간 경로)
#   moving=<항목>         옮기려는 중: 어디에 있는지는 설치 폴더와 백업을 다 봐야 안다
#   kept=<항목>           백업에 있다(data 는 DB 사본)
#   new=<항목>            이전 버전에는 없던 것
#   complete=<버전>       모두 바꿨다
#   rolling-back=<시각>   되돌리기를 시작했다. rolled-back=<시각>: 마쳤다
$JournalName = "upgrade-journal.txt"
# 1.7.1 까지의 목록: 다 바꾼 뒤에 항목 이름만 적었다
$OldListName = "upgrade-items.txt"
# 설치본이면 늘 있는 항목: 백업에 이것이 없으면 되돌릴 수 없는 백업이다(이미 써 버렸거나 손상)
$CoreItems = @("server", "web", "node_modules", "package.json")
# 새 릴리스에 꼭 있어야 하는 것: 하나라도 빠진 zip 으로 바꾸면 서버가 뜨지 못하거나 화면만 옛것으로 남는다
$ReleaseFiles = @("runtime\node.exe", "server\package.json", "server\src\index.ts", "web\dist\index.html", "node_modules\better-sqlite3", "node_modules\tsx", "package.json")
$DbFiles = @("app.db", "app.db-wal", "app.db-shm")

# 설정값 하나(그 이름이 없으면 $null). 규칙은 서버(config.ts)와 같다: UTF-8 의 JSON 객체(메모장이 붙인 BOM 은 뗀다), 이름은 대소문자까지
# 같아야 하고, dataDir 은 비어 있지 않은 글자. 파일이 있는데 읽지 못하면 멈춘다: 자료 폴더를 잘못 짚으면 다른 DB 를 사본으로 남긴다
function Get-ConfigValue([string]$Name) {
  $cfg = Join-Path $InstallRoot "config.json"
  if (-not (Test-Path -LiteralPath $cfg)) { return $null }
  try {
    $text = (New-Object System.Text.UTF8Encoding($false, $true)).GetString([System.IO.File]::ReadAllBytes($cfg)).TrimStart([char]0xFEFF)
    if (-not $text.TrimStart().StartsWith("{")) { throw "{ } 로 묶은 설정이 아닙니다" }
    $p = @(($text | ConvertFrom-Json).PSObject.Properties | Where-Object { $_.Name -ceq $Name })
    if ($p.Count -eq 0) { return $null }
    $v = $p[0].Value
    if ($Name -eq "dataDir" -and ($v -isnot [string] -or [string]::IsNullOrWhiteSpace($v) -or $v -match "[\x00-\x1f\x7f]")) { throw "dataDir 값이 올바르지 않습니다" }
    return $v
  } catch { throw "config.json 을 읽지 못했습니다. 형식을 고친 뒤 다시 실행하세요. 설치 폴더는 바꾸지 않았습니다: $($_.Exception.Message)" }
}

# 자료 폴더: 서버(config.ts)와 같은 규칙. 절대 경로는 그대로, 상대 경로는 설치 폴더 기준
function Get-DataDir {
  $d = Get-ConfigValue "dataDir"
  if ($null -eq $d) { $d = "./data" }
  return [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($InstallRoot, $d))
}

# 링크(junction, symbolic link)를 모두 따라간 경로. 견주고 적어 두는 데만 쓴다. 볼륨을 건 폴더(mount point)는 그 폴더가 제자리다
function Get-RealPath([string]$Path, [int]$Depth = 0) {
  $full = [System.IO.Path]::GetFullPath($Path)
  $at = [System.IO.Path]::GetPathRoot($full)
  foreach ($name in $full.Substring($at.Length).Split([char[]]"\/", [System.StringSplitOptions]::RemoveEmptyEntries)) {
    $parent = $at
    $at = [System.IO.Path]::Combine($parent, $name)
    $link = Get-Item -LiteralPath $at -Force -ErrorAction SilentlyContinue
    $to = if (@("Junction", "SymbolicLink") -contains $link.LinkType) { @($link.Target)[0] }
    if ($to -and $to -notlike "*Volume{*" -and $Depth -lt 20) { $at = Get-RealPath ([System.IO.Path]::Combine($parent, $to)) ($Depth + 1) }
  }
  return $at
}

# 한 폴더가 다른 폴더와 같거나 그 안에 있는가(어느 쪽이 안이든). Windows 의 경로는 대소문자를 가리지 않는다
function Test-Nested([string]$A, [string]$B) {
  $a1 = $A.TrimEnd([char[]]"\/") + [System.IO.Path]::DirectorySeparatorChar
  $b1 = $B.TrimEnd([char[]]"\/") + [System.IO.Path]::DirectorySeparatorChar
  $ignoreCase = [System.StringComparison]::OrdinalIgnoreCase
  return ($a1.StartsWith($b1, $ignoreCase) -or $b1.StartsWith($a1, $ignoreCase))
}

# 자료 폴더와 겹치는, 이 스크립트가 바꾸거나 치우는 곳(배포 항목, _upgrade_ 로 시작하는 폴더, 되돌릴 백업)의 경로. 없으면 $null.
# 링크로 이어 둔 폴더도 잡도록 적힌 경로와 링크를 따라간 경로를 모두 견준다
function Get-Overlap {
  foreach ($at in @($dataDir, (Get-RealPath $dataDir))) {
    foreach ($root in @($InstallRoot, (Get-RealPath $InstallRoot))) {
      if ($at.StartsWith((Join-Path $root "_upgrade_"), [System.StringComparison]::OrdinalIgnoreCase)) { return $at }
      foreach ($item in $Items) {
        if (Test-Nested $at (Join-Path $root $item)) { return (Join-Path $root $item) }
      }
    }
    if ($RollbackFrom -and (Test-Nested $at (Get-RealPath $RollbackFrom))) { return $RollbackFrom }
  }
  return $null
}

# 자료 폴더가 바꾸는 곳과 겹치면 옮기는 방법을 알리고 멈춘다: 이대로 하면 자료가 배포 파일과 함께 백업으로 옮겨져 새 버전이 빈 DB 로
# 뜨고, 되돌리면 그 뒤에 입력한 내용까지 지워진다
function Assert-DataDirApart {
  if (-not (Test-Path -LiteralPath $dataDir -PathType Container)) {
    throw "자료 폴더를 찾지 못했습니다: $dataDir. config.json 의 dataDir 을 확인하세요. 설치 폴더는 바꾸지 않았습니다."
  }
  $hit = Get-Overlap
  if (-not $hit) { return }
  $real = Get-RealPath $dataDir
  $to = Join-Path $InstallRoot "data"
  # 이미 있는 폴더로 옮기라고 하면 그 안에 들어가고, 새 설정은 그 폴더에 있던 다른 자료를 가리킨다: 비어 있는 이름을 찾는다
  if (Test-Path -LiteralPath $to) { $to = "$InstallRoot-data" }
  $n = 2
  while ((Test-Path -LiteralPath $to) -or (Test-Path -LiteralPath "$to-after-upgrade")) { $to = "$InstallRoot-data-$n"; $n++ }
  # 배포 파일과 섞여 있을 수 있는 폴더(설치 폴더 자체 등)는 통째로 옮기게 하지 않는다
  $step = "새 폴더 $to 를 만들고 자료만 그리로 옮깁니다(없는 것은 건너뜀): app.db, app.db-wal, app.db-shm, files, backups, session-secret.txt, initial-admin-password.txt"
  $rootReal = Get-RealPath $InstallRoot
  $up = [System.IO.Path]::GetDirectoryName($real)
  if ($up -and $up -ne $rootReal -and (Test-Nested $up $rootReal) -and $up.Length -gt $rootReal.Length) {
    $step = "자료 폴더를 옮깁니다: Move-Item -LiteralPath `"$real`" -Destination `"$to`""
    # 1.7.1 까지의 스크립트로 이미 올린 곳: 그때까지의 자료는 되돌릴 백업에 묻혀 있고, 지금 폴더는 새 버전이 새로 만든 것이다
    $rest = $real.Substring($rootReal.Length)
    if ($RollbackFrom -and (Test-Path -LiteralPath (Join-Path $RollbackFrom (Join-Path $rest "app.db")))) {
      $step = @(
        "업그레이드한 뒤의 자료를 따로 둡니다: Move-Item -LiteralPath `"$real`" -Destination `"$to-after-upgrade`""
        "     업그레이드 전의 자료는 배포 파일과 함께 백업으로 옮겨져 있습니다. 꺼내 옵니다(새 버전에서도 그대로 보입니다): Move-Item -LiteralPath `"$(Join-Path $RollbackFrom $rest)`" -Destination `"$to`""
      ) -join "`n"
    }
  }
  throw @(
    "자료 폴더가 업그레이드로 바꾸거나 치우는 곳과 겹쳐서 멈췄습니다. 이대로 하면 자료가 함께 옮겨지거나 지워집니다. 설치 폴더는 바꾸지 않았습니다."
    "  자료 폴더: $real"
    "  겹치는 곳: $hit"
    "아래 순서로 자료를 옮긴 뒤 다시 실행하세요."
    "  1) 서비스를 멈춥니다: & `"$svc`" stop"
    "  2) $step"
    "  3) $(Join-Path $InstallRoot 'config.json') 의 dataDir 을 바꿉니다: `"dataDir`": `"$($to.Replace('\', '/'))`""
    "  4) 서비스를 켜서 자료가 보이는지 확인합니다: & `"$svc`" start"
    ""
  ) -join "`n"
}

# WinSW status 출력: 2.x 는 Started/Stopped/NonExistent(멈추는 중에도 Started), 3.x 는 Active (…)/Inactive (stopped)/NonExistent
function Get-ServiceState {
  # PowerShell 5.1 은 2>&1 로 받은 오류 줄을 Stop 설정에서 예외로 바꾼다: 이 함수 안에서만 계속 진행
  $ErrorActionPreference = "Continue"
  $out = (& $svc status 2>&1 | Out-String)
  if ($out -match "(?m)^\s*NonExistent\b") { return "nonexistent" }
  if ($out -match "(?m)^\s*(Stopped|Inactive)\b") { return "stopped" }
  if ($out -match "(?m)^\s*(Started|Active)\b") { return "running" }
  return $out.Trim()
}

function Wait-ServiceStopped([int]$Sec) {
  $deadline = (Get-Date).AddSeconds($Sec)
  while ((Get-Date) -lt $deadline) {
    $state = Get-ServiceState
    if ($state -eq "stopped") { return $true }
    if ($state -eq "nonexistent") { return $false }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Stop-AppService {
  Write-Host "$tag 서비스 중지"
  & $svc stop | Out-Host
  if (-not (Wait-ServiceStopped 60)) {
    throw "서비스가 멈추지 않았습니다(상태: $(Get-ServiceState)). 파일은 바꾸지 않았습니다. 잠시 뒤 다시 실행하고, 그래도 멈추지 않으면 PC 를 다시 켠 뒤 실행하세요."
  }
}

# 서비스가 듣는 포트: 서버(config.ts)와 같은 규칙. 서비스의 환경변수는 WinSW 설정 파일(실행 파일과 같은 이름의 .xml)의
# <env name="PORT" .../> 에 있고, 그것이 config.json 의 port 보다 우선한다. 둘 다 없으면 8080 (WIN-02)
function Get-ServicePort {
  $port = 0
  try {
    $xmlPath = [System.IO.Path]::ChangeExtension($svc, ".xml")
    if (Test-Path -LiteralPath $xmlPath) {
      [xml]$x = Get-Content -LiteralPath $xmlPath -Raw -Encoding UTF8
      # 속성은 GetAttribute 로 읽는다(.name 은 PowerShell 에서 요소 이름과 겹칠 수 있다)
      foreach ($e in $x.SelectNodes("/service/env")) {
        if ($e.GetAttribute("name") -eq "PORT") { $port = [int]$e.GetAttribute("value") }
      }
    }
  } catch { $port = 0 }
  if ($port -lt 1 -or $port -gt 65535) {
    try { $port = [int](Get-ConfigValue "port") } catch { $port = 0 }
  }
  if ($port -lt 1 -or $port -gt 65535) { $port = 8080 }
  return $port
}

# 설치된 서버의 버전: 서버가 /api/health 에 내는 server\package.json 의 version. 모르면 빈 문자열
function Get-InstalledVersion {
  try {
    $v = (Get-Content -LiteralPath (Join-Path $InstallRoot "server\package.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($v) { return [string]$v }
  } catch { Write-Verbose $_.Exception.Message }
  return ""
}

# 서비스를 켜고 /api/health 가 이 앱의 응답({ ok: true, version })을 설치한 버전으로 돌려줄 때까지 기다린다.
# HTTP 200 만 보면 같은 포트의 다른 프로그램이나 아직 남은 이전 버전도 성공으로 볼 수 있다(WIN-02).
# 서비스 프로그램(WinSW)은 결과를 표준 출력에 적는다: 화면으로 보내지 않으면 그 줄이 반환값에 섞여 배열이 되고 늘 참으로 읽힌다(WIN-03)
function Start-AppAndWait {
  & $svc start | Out-Host
  if ($LASTEXITCODE -ne 0) { Write-Host "$tag 서비스 시작 명령이 실패했습니다(종료 코드 $LASTEXITCODE)" }
  $port = Get-ServicePort
  $want = Get-InstalledVersion
  $url = "http://127.0.0.1:$port/api/health"
  Write-Host "[확인] $url 에서 버전 $want 의 응답을 기다립니다(최대 ${HealthTimeoutSec}초)"
  $deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $script:seen = "답이 없음(연결되지 않음)"
    try {
      $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
      $script:seen = "이 앱이 아닌 프로그램이 같은 포트에서 답함"
      if ($r.StatusCode -eq 200) {
        $body = $r.Content
        if ($body -is [byte[]]) { $body = [System.Text.Encoding]::UTF8.GetString($body) }
        $h = $body | ConvertFrom-Json
        if ($h.ok -eq $true -and (-not $want -or $h.version -eq $want)) { return $true }
        if ($h.version) { $script:seen = "다른 버전($($h.version))이 답함" }
      }
    } catch {
      if ($_.Exception.Response) { $script:seen = "이 앱이 아닌 프로그램이 같은 포트에서 답함" }
    }
    Start-Sleep -Seconds 2
  }
  return $false
}

# 서비스를 멈췄는데도 같은 포트에서 답하는 프로그램이 있으면 멈춘다(WIN-10). 창으로 켠 서버(start-windows.bat)나 서비스와 떨어져
# 남은 node.exe 는 계속 돌며 파일과 DB 를 쓴다: 그 밑에서 바꾸면 DB 사본이 어긋나고, 새 버전은 포트를 얻지 못한다
function Assert-NothingAnswers {
  $url = "http://127.0.0.1:$(Get-ServicePort)/api/health"
  for ($try = 1; $try -le 3; $try++) {
    $who = ""
    try {
      $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
      $who = "다른 프로그램"
      $h = "$($r.Content)" | ConvertFrom-Json
      if ($h.ok -eq $true) { $who = "웹 바인더($($h.version))" }
    } catch {
      if ($_.Exception.Response) { $who = "다른 프로그램" }
    }
    if (-not $who) { return }
    if ((Get-ServiceState) -eq "stopped") { break }
    Stop-AppService # 비정상 종료 뒤의 자동 재시작으로 그 사이에 다시 켜진 서비스였다
  }
  if ($state -eq "running") {
    & $svc start | Out-Host
  }
  throw "서비스를 멈췄는데도 $url 에서 $who 이(가) 답합니다. start-windows.bat 창이나 그 프로그램을 끈 뒤 다시 실행하세요(보이지 않으면 PC 를 다시 켠 뒤). 설치 폴더는 바꾸지 않았습니다."
}

# 응답이 없을 때 무엇을 볼지
function Show-NoAnswer {
  Write-Host "  마지막으로 본 것: $seen. 서비스 상태: $(Get-ServiceState)"
  Write-Host "  처음 켤 때는 보안 검사로 더 걸릴 수 있습니다. 1~2분 뒤 브라우저로 다시 열어 보세요."
  Write-Host "  그래도 열리지 않으면 설치 루트의 $([System.IO.Path]::GetFileNameWithoutExtension($ServiceExe)).err.log 를 확인하세요."
}

function Get-RollbackCommand([string]$BackupDir) {
  $cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -InstallRoot `"$InstallRoot`" -RollbackFrom `"$BackupDir`""
  if ($ServiceExe -ne "qaevidence-service.exe") { $cmd += " -ServiceExe `"$ServiceExe`"" }
  return $cmd
}

# ── 파일 옮기기 ──────────────────────────────────────────────────────────────
# 임시 폴더. %TEMP% 는 쓰지 않는다: 계정 이름이 짧은 한글이면 %TEMP% 가 8.3 이름(C:\Users\5D3C~1\…)이라 PowerShell 이
# 그 안의 폴더를 지우거나 옮기지 못한다(https://github.com/PowerShell/PowerShell/issues/21070)
$work = Join-Path $InstallRoot "_upgrade_work_$stamp"
# 다 된 뒤에는 앞서 끊긴 실행이 남긴 것까지 지운다("_upgrade_work_*": 배포 파일과 DB 사본의 사본뿐이다). 백신이 잡고 있어
# 지우지 못해도 업그레이드는 계속한다
function Remove-Work([string]$Name = "_upgrade_work_$stamp") {
  $dirs = @(Get-ChildItem -LiteralPath $InstallRoot -Directory -Filter $Name | ForEach-Object { $_.FullName })
  if ($dirs.Count -eq 0) { return }
  Write-Host "$tag 임시 폴더 정리"
  foreach ($dir in $dirs) {
    for ($try = 1; $try -le 5 -and (Test-Path -LiteralPath $dir); $try++) {
      if ($try -gt 1) { Start-Sleep -Seconds 1 }
      try { Remove-Item -LiteralPath $dir -Recurse -Force } catch { Write-Verbose $_.Exception.Message }
    }
    if (Test-Path -LiteralPath $dir) { Write-Host "  임시 폴더를 다 지우지 못했습니다. 나중에 지워도 됩니다: $dir" }
  }
}

# 옮기기는 이름 바꾸기라 통째로 되거나 전혀 안 된다. 방금 멈춘 서버나 백신이 잠깐 잡고 있을 수 있어 몇 번 더 해 본다
function Move-Retry([string]$From, [string]$To) {
  for ($try = 1; $true; $try++) {
    try {
      Move-Item -LiteralPath $From -Destination $To
      return
    } catch {
      if ($try -ge 5) { throw "$From 을(를) 옮기지 못했습니다. 이 폴더나 파일을 연 창(탐색기, 명령 창, start-windows.bat)을 닫고 다시 실행하세요. ($($_.Exception.Message))" }
      Start-Sleep -Seconds 1
    }
  }
}

# 기록 한 줄을 적고 디스크에까지 쓴다: PC 가 갑자기 꺼져도 옮긴 것보다 기록이 먼저 남는다. 백신이 잠깐 잡고 있을 수 있어 몇 번 더 해 본다.
# $Must 를 $false 로 주면 끝내 못 적어도 넘어간다
function Write-Note([string]$File, [string]$Line, [bool]$Must = $true) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes("$Line`r`n")
  for ($try = 1; $true; $try++) {
    try {
      $f = [System.IO.File]::Open($File, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write)
      try {
        $f.Write($bytes, 0, $bytes.Length)
        $f.Flush($true)
      } finally { $f.Dispose() }
      return
    } catch {
      if ($try -ge 5) {
        if (-not $Must) { return }
        throw "기록을 남기지 못했습니다: $File ($($_.Exception.Message))"
      }
      Start-Sleep -Seconds 1
    }
  }
}

# 자리에 있던 것을 $Keep 으로 옮기고 적어 둔다. 실패하면 Undo-Moves 가 거꾸로 푼다.
# 업그레이드는 백업 폴더의 기록($listTo)에도 옮기기 전과 뒤를 적는다: 어디에서 끊겨도 되돌리기가 이전 파일을 찾는다
$moves = New-Object System.Collections.Generic.List[object]
$listTo = $null
function Move-Aside([string]$Path, [string]$Keep) {
  $name = [System.IO.Path]::GetFileName($Path)
  $had = Test-Path -LiteralPath $Path
  if ($had) {
    if ($listTo) { Write-Note $listTo "moving=$name" }
    New-Item -ItemType Directory -Path ([System.IO.Path]::GetDirectoryName($Keep)) -Force | Out-Null
    Move-Retry $Path $Keep
  }
  $moves.Add((New-Object psobject -Property @{ Path = $Path; Keep = $Keep; Had = $had }))
  if ($listTo) {
    if ($had) { Write-Note $listTo "kept=$name" } else { Write-Note $listTo "new=$name" }
  }
}

# 새로 넣은 것은 임시 폴더로 치우고 옮겨 둔 것을 제자리로. 하나가 안 되어도 나머지는 계속하고, 못 돌린 것을 돌려준다
function Undo-Moves {
  $discard = Join-Path $work "discard"
  New-Item -ItemType Directory -Path $discard -Force | Out-Null
  for ($i = $moves.Count - 1; $i -ge 0; $i--) {
    $m = $moves[$i]
    try {
      if (Test-Path -LiteralPath $m.Path) { Move-Retry $m.Path (Join-Path $discard "$i") }
      if ($m.Had) {
        if ($listTo) { Write-Note $listTo "moving=$([System.IO.Path]::GetFileName($m.Path))" $false }
        Move-Retry $m.Keep $m.Path
      }
    } catch { "$($m.Keep) -> $($m.Path)" }
  }
}

# 실행 엔진을 먼저 치운다. 비정상 종료한 서비스는 Windows 가 5초 뒤 다시 켜는데(xml 의 onfailure), 이미 멈춘 서비스에 stop 을
# 보내도 그 예약은 남는다. 그대로 두면 파일과 DB 를 바꾸는 도중에 서버가 뜬다: node.exe 가 없으면 뜨지 못한다.
# 그래서 실행 엔진은 파일과 DB 를 다 바꾼 뒤 맨 나중에 넣는다
function Suspend-Runtime([string]$Keep) {
  for ($try = 1; $true; $try++) {
    try {
      Move-Aside (Join-Path $InstallRoot "runtime") $Keep
      break
    } catch {
      # 이미 옮겼으면(기록만 남기지 못함) 다시 해 볼 일이 아니다
      if ($try -ge 3 -or (Test-Path -LiteralPath $Keep)) { throw }
      Stop-AppService
    }
  }
  if ((Get-ServiceState) -ne "stopped") { Stop-AppService }
}

# 바꾸다 실패했을 때: 모두 제자리로 돌리고 서비스를 다시 켠다
function Restore-AndExit([string]$Why) {
  Write-Host "$tag 파일을 바꾸다 실패했습니다: $Why"
  Write-Host "$tag 바꾸기 전의 파일로 되돌리고 서비스를 다시 켭니다"
  $left = @(Undo-Moves)
  if ($left.Count -gt 0 -and $listTo) {
    Write-Host "$tag 이전 파일로 다 되돌리지 못했습니다(서비스는 멈춘 상태). 원인을 없앤 뒤 아래 명령으로 되돌리세요:"
    Write-Host "  $(Get-RollbackCommand $backup)"
    exit 1
  }
  if ($left.Count -gt 0) {
    Write-Host "$tag 제자리로 돌리지 못한 것이 있어 서비스를 켜지 않았습니다. 아래를 직접 옮긴 뒤 서비스를 켜세요:"
    $left | ForEach-Object { Write-Host "  $_" }
    exit 1
  }
  # 업그레이드의 백업에는 이제 되돌릴 파일이 없다: 기록을 지워 되돌리기가 받지 않게 한다
  if ($listTo -and (Test-Path -LiteralPath $listTo)) { Remove-Item -LiteralPath $listTo -Force -ErrorAction SilentlyContinue }
  # 되돌리기에 실패해 돌아온 곳은 새 버전으로 다 바꾼 상태다: 끊긴 되돌리기로 남기지 않는다
  if (-not $listTo -and $complete) { Write-Note $record "complete=$(Get-InstalledVersion)" $false }
  if (Start-AppAndWait) {
    Write-Host "$tag 하지 못했습니다. 설치 폴더와 자료는 이 명령을 실행하기 전 그대로이고 서비스도 다시 켜졌습니다."
  } else {
    Write-Host "$tag 하지 못했습니다. 설치 폴더와 자료는 이 명령을 실행하기 전 그대로지만 서비스가 응답하지 않습니다."
    Show-NoAnswer
  }
  Remove-Work
  exit 1
}

# ── 서비스를 멈추기 전의 확인 ─────────────────────────────────────────────────
$state = Get-ServiceState
if ($state -eq "nonexistent") {
  throw "이 PC 에 서비스로 등록되어 있지 않습니다($ServiceExe). packaging\winsw\README.md 의 순서로 서비스를 등록한 뒤 다시 실행하세요. 설치 폴더는 바꾸지 않았습니다."
}
if ($state -ne "running" -and $state -ne "stopped") {
  throw "서비스 상태를 알 수 없습니다($ServiceExe status 의 답: $state). 설치 폴더는 바꾸지 않았습니다."
}
$dataDir = Get-DataDir
Assert-DataDirApart

if ($RollbackFrom) {
  # ── 되돌리기 ────────────────────────────────────────────────────────────────
  $backup = $RollbackFrom
  $record = Join-Path $backup $JournalName
  if (-not (Test-Path -LiteralPath $record)) { $record = Join-Path $backup $OldListName }
  if (-not (Test-Path -LiteralPath $record)) { throw "업그레이드 백업 폴더가 아닙니다($JournalName 없음): $backup" }

  # 서비스를 멈추기 전에 기록을 읽고 백업을 확인한다(WIN-01). 기록에는 이 스크립트가 바꾸는 항목만 있어야 한다(지울 대상이므로)
  $recorded = ""
  $complete = $false
  $rolledBack = $false
  $lastState = @{} # 항목 -> moving, kept, new (마지막 줄)
  foreach ($line in @(Get-Content -LiteralPath $record -Encoding UTF8 | Where-Object { $_ -ne "" })) {
    $key, $name = $line -split "=", 2
    if ($null -eq $name) {
      # 1.7.1 까지의 목록. 백업에 없는 것은 그때 새로 생긴 파일이지만, 실행 엔진과 핵심 항목은 백업에 있어야 한다
      $complete = $true
      $name = $line
      $key = "new"
      if ($name -eq "runtime" -or $CoreItems -contains $name -or (Test-Path -LiteralPath (Join-Path $backup $name))) { $key = "kept" }
    }
    if ($key -eq "data-dir") { $recorded = $name }
    elseif ($key -eq "complete") { $complete = $true }
    elseif ($key -eq "rolled-back") { $rolledBack = $true }
    elseif ($key -eq "rolling-back") { continue }
    elseif ($line -ne "kept=data" -and ($Items -notcontains $name -or @("moving", "kept", "new") -notcontains $key)) {
      throw "백업의 기록에 모르는 항목이 있어 되돌리지 않습니다: $name. 설치 폴더는 바꾸지 않았습니다."
    }
    else { $lastState[$name] = $key }
  }
  if (@($Items | Where-Object { $lastState.ContainsKey($_) }).Count -eq 0) {
    throw "이 백업의 기록에는 되돌릴 항목이 없습니다: $backup`n파일을 바꾸기 전에 끊긴 업그레이드라면 되돌릴 것이 없으니 서비스만 켜면 됩니다: & `"$svc`" start`n설치 폴더는 바꾸지 않았습니다.`n"
  }
  if ($rolledBack -and -not $complete) {
    throw "끊긴 업그레이드를 되돌리는 데 이미 쓴 백업이라 다시 쓰지 않습니다(지금 설치본과 짝이 맞지 않을 수 있음). 설치 폴더는 바꾸지 않았습니다: $backup"
  }

  $restore = @() # 백업의 것으로 되돌릴 항목
  $remove = @()  # 이전 버전에 없던 항목
  $found = @()   # 옮기다 끊겼는데 백업에 온전히 있는 항목
  $missing = @() # 백업에 있어야 하는데 없는 것
  $unclear = @() # 어느 쪽이 온전한지 알 수 없는 것
  $unlisted = @() # 끊긴 업그레이드의 백업에 있는데 기록에는 없는 것(옮기기 전에 적으므로 있을 수 없다)
  foreach ($name in $Items) {
    $installed = Test-Path -LiteralPath (Join-Path $InstallRoot $name)
    $inBackup = Test-Path -LiteralPath (Join-Path $backup $name)
    $last = $lastState[$name]
    if ($last -eq "kept" -and $inBackup) { $restore += $name }
    elseif ($last -eq "kept") { $missing += $name }
    elseif ($last -eq "new") { $remove += $name }
    elseif ($last -eq "moving" -and $inBackup -and -not $installed) { $restore += $name; $found += $name }
    elseif ($last -eq "moving" -and $installed -and -not $inBackup) { continue } # 옮기기 전에 끊겼다: 하나뿐인 원본이니 그대로 둔다
    elseif ($last -eq "moving") { $unclear += $name }
    elseif ($complete -and $CoreItems -contains $name) { $missing += $name } # 끝까지 바꾼 백업의 기록에는 핵심 항목이 모두 있다
    elseif (-not $complete -and $inBackup) { $unlisted += $name }
  }
  $dbBackup = Join-Path $backup "data"
  $hasDb = $complete -or $lastState.ContainsKey("data")
  if ($hasDb) {
    # 크기가 0 인 사본을 되돌리면 서버가 새 DB 를 만들어 문항이 하나도 없는 채로 켜진다
    $copy = Get-Item -LiteralPath (Join-Path $dbBackup "app.db") -ErrorAction SilentlyContinue
    if ($null -eq $copy -or $copy.Length -eq 0) { $missing += "data\app.db" }
  }
  if ($missing.Count -gt 0) {
    throw "이 백업에는 되돌릴 파일이 남아 있지 않습니다(없음: $($missing -join ', ')). 이미 되돌리는 데 쓴 백업일 수 있습니다. 설치 폴더는 바꾸지 않았습니다: $backup"
  }
  if ($unclear.Count -gt 0) {
    throw "옮기다 끊긴 항목이 설치 폴더와 백업 두 곳에 다 있거나 아무 데도 없어 어느 것이 온전한지 알 수 없습니다: $($unclear -join ', '). 온전하지 않은 쪽을 지우지 말고 이름을 바꿔 둔 뒤 다시 실행하세요. 설치 폴더는 바꾸지 않았습니다: $backup"
  }
  if ($unlisted.Count -gt 0) {
    throw "백업의 기록이 끝까지 남아 있지 않아 되돌리지 않습니다(백업에 있는데 기록에 없음: $($unlisted -join ', ')). 이대로 하면 파일 일부만 이전 버전이 됩니다. 설치 폴더는 바꾸지 않았습니다.`n되돌리려면 서비스를 멈추고, 아래 백업 폴더에 있는 것(data 는 빼고)으로 설치 폴더의 같은 이름을 바꿔 넣은 뒤, 자료 폴더의 app.db 를 백업의 data\app.db 로 바꿔 넣으세요(지금 것은 지우지 말고 옮겨 둡니다):`n  $backup`n"
  }

  # 업그레이드 직전의 DB 사본은 그때의 자료 폴더에만 되돌린다: 폴더가 바뀌었으면 다른 자료의 DB 를 덮어쓴다
  $nowData = Get-RealPath $dataDir
  $confirm = "  Add-Content -LiteralPath `"$record`" -Value `"data-dir=$nowData`" -Encoding UTF8`n설치 폴더는 바꾸지 않았습니다.`n"
  if (-not $recorded) {
    throw @(
      "이 백업에는 자료 폴더의 기록이 없어 멈췄습니다(1.7.1 이하의 스크립트가 남긴 백업). DB 사본을 되돌려 놓을 곳이 맞는지 확인이 필요합니다."
      "  지금의 자료 폴더: $nowData"
      "업그레이드할 때의 자료가 이 폴더에 있으면(그대로 뒀거나 폴더째 옮겼으면) 아래 명령으로 적어 넣은 뒤 다시 실행하세요."
      $confirm
    ) -join "`n"
  }
  if ($recorded -ne $nowData) {
    throw @(
      "업그레이드할 때와 지금의 자료 폴더가 달라 멈췄습니다. 이대로 되돌리면 다른 자료의 DB 를 덮어쓸 수 있습니다."
      "  업그레이드할 때: $recorded"
      "  지금: $nowData"
      "- config.json 의 dataDir 을 잘못 바꾼 것이면, 업그레이드할 때의 폴더로 고친 뒤 다시 실행하세요."
      "- 자료 폴더를 지금 폴더로 옮긴 것이면, 아래 명령으로 적어 넣은 뒤 다시 실행하세요."
      $confirm
    ) -join "`n"
  }

  # 되돌리기는 복사하므로 이 뒤로는 두 곳에 다 있게 된다: 백업의 것이 원본임을 적어 둬야 도중에 끊겨도 다시 할 수 있다
  foreach ($name in $found) { Write-Note $record "kept=$name" }
  $keepDb = Join-Path $backup "data-before-rollback-$stamp"
  Stop-AppService
  Assert-NothingAnswers
  Write-Note $record "rolling-back=$stamp" $false
  Write-Host "$tag 배포 파일을 백업의 것으로 되돌립니다. 몇 분 걸릴 수 있습니다. 창을 닫지 마세요: $backup"
  if (-not $complete) { Write-Host "$tag 끝까지 바꾸지 못하고 끊긴 업그레이드입니다. 옮긴 항목만 되돌립니다." }
  $targets = $remove + $restore
  try {
    if ($targets -contains "runtime") { Suspend-Runtime (Join-Path $work "runtime") }
    foreach ($item in ($targets | Where-Object { $_ -ne "runtime" })) {
      $d = Join-Path $InstallRoot $item
      Move-Aside $d (Join-Path $work $item)
      $b = Join-Path $backup $item
      # 옮기지 않고 복사한다: 백업이 그대로 남아 중간에 멈춰도 같은 명령을 다시 실행하면 된다
      if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination $d -Recurse -Force }
    }
    # DB 는 업그레이드 직전 사본으로 (새 버전이 마이그레이션으로 바꿨을 수 있다). 지금 것은 WAL 까지 백업 폴더로 옮겨 둔다
    if ($hasDb) {
      foreach ($f in $DbFiles) {
        Move-Aside (Join-Path $dataDir $f) (Join-Path $keepDb $f)
        $b = Join-Path $dbBackup $f
        if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination (Join-Path $dataDir $f) }
      }
    }
    $b = Join-Path $backup "runtime"
    if (($targets -contains "runtime") -and (Test-Path -LiteralPath $b)) {
      Copy-Item -LiteralPath $b -Destination (Join-Path $InstallRoot "runtime") -Recurse -Force
    }
  } catch { Restore-AndExit $_.Exception.Message }
  Write-Note $record "rolled-back=$stamp" $false
  if ($hasDb) {
    Write-Host "$tag DB를 업그레이드 직전 사본으로 되돌렸습니다"
    if (Test-Path -LiteralPath $keepDb) { Write-Host "  되돌리기 직전의 DB(업그레이드 뒤에 입력한 내용 포함)는 지우지 않고 남겼습니다: $keepDb" }
  } else {
    Write-Host "$tag 이 백업에는 DB 사본이 없어 DB 는 지금 것을 그대로 둡니다"
  }
  Write-Host "$tag 서비스 시작"
  $ok = Start-AppAndWait
  Remove-Work "_upgrade_work_*"
  if ($ok) {
    Write-Host "$tag 완료. 이전 버전이 응답합니다."
    exit 0
  }
  Write-Host "$tag 이전 버전이 응답하지 않습니다(${HealthTimeoutSec}초)."
  Show-NoAnswer
  exit 1
}

# ── 업그레이드 ────────────────────────────────────────────────────────────────
# 0) 도중에 끊긴 설치 폴더에는 두 버전의 파일이 섞여 있다: 그 위에 올리면 섞인 것이 이전 버전의 백업으로 남는다
foreach ($dir in @(Get-ChildItem -LiteralPath $InstallRoot -Directory -Filter "_upgrade_backup_*" | ForEach-Object { $_.FullName })) {
  $used = "끊긴 뒤에 웹 바인더를 켜서 자료를 입력해 왔으면 되돌리지 말고, 이 백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 실행하세요: $dir`n설치 폴더는 바꾸지 않았습니다.`n"
  $record = Join-Path $dir $JournalName
  if (-not (Test-Path -LiteralPath $record)) { $record = Join-Path $dir $OldListName }
  if (Test-Path -LiteralPath $record) {
    $at = @(Get-Content -LiteralPath $record -Encoding UTF8) -match "^(moving|new|complete|rolling-back|rolled-back)=" | Select-Object -Last 1
    if ($at -match "^(moving|new|rolling-back)=") {
      throw @(
        "앞선 업그레이드나 되돌리기가 도중에 끊긴 설치 폴더입니다. 먼저 아래 명령으로 되돌린 뒤 다시 실행하세요(DB 도 그 업그레이드 직전으로 돌아갑니다):"
        "  $(Get-RollbackCommand $dir)"
        $used
      ) -join "`n"
    }
  } elseif ((Test-Path -LiteralPath (Join-Path $dir "runtime")) -or (Test-Path -LiteralPath (Join-Path $dir "server"))) {
    # 1.7.1 까지의 스크립트는 다 바꾼 뒤에야 목록을 적었다: 배포 파일만 있고 목록이 없으면 도중에 끊긴 것이다
    throw "앞선 업그레이드가 도중에 끊긴 설치 폴더입니다. 아래 백업 폴더에 있는 것(data 는 빼고)으로 설치 폴더의 같은 이름을 바꿔 넣은 뒤 다시 실행하세요:`n  $dir`n$used"
  }
}
$absent = @($CoreItems | Where-Object { -not (Test-Path -LiteralPath (Join-Path $InstallRoot $_)) })
if ($absent.Count -gt 0) { throw "설치 폴더에 $($absent -join ', ') 이(가) 없습니다: $InstallRoot. 설치 폴더는 바꾸지 않았습니다." }
# DB 를 찾지 못하면 멈춘다: 새 버전은 처음 켤 때 DB 구조를 바꾸므로 사본 없이는 되돌릴 수 없다
if (-not (Test-Path -LiteralPath (Join-Path $dataDir "app.db"))) {
  throw "DB 파일을 찾지 못했습니다: $(Join-Path $dataDir 'app.db'). config.json 의 dataDir 을 확인하세요. 설치 폴더는 바꾸지 않았습니다."
}

# 1) 새 릴리스를 임시 폴더에 풀고 구성을 확인한다 (서비스는 아직 켜져 있다)
Write-Host "$tag 압축 해제: $ReleaseZip (몇 분 걸릴 수 있습니다)"
try { Expand-Archive -LiteralPath $ReleaseZip -DestinationPath $work -Force -ErrorAction Stop } catch {
  $why = $_.Exception.Message
  Remove-Work
  throw "릴리스 zip 을 풀지 못했습니다. 디스크의 남은 공간을 확인하고, zip 을 다시 받아 실행하세요. 설치 폴더는 바꾸지 않았습니다: $ReleaseZip ($why)"
}
$src = (Get-ChildItem -LiteralPath $work -Directory | Select-Object -First 1).FullName
$lack = $ReleaseFiles
if ($src) { $lack = @($lack | Where-Object { -not (Test-Path -LiteralPath (Join-Path $src $_)) }) }
if ($lack.Count -gt 0) {
  Remove-Work
  throw "릴리스 zip 의 구성이 예상과 다릅니다(없음: $($lack -join ', ')). Windows 용 릴리스 zip(cert-web-binder-<버전>-win32-x64.zip)인지 확인하세요. 설치 폴더는 바꾸지 않았습니다: $ReleaseZip"
}

# 2) 서비스 중지 (실행 엔진이 파일을 잡고 있으면 바꿀 수 없다)
try {
  Stop-AppService
  Assert-NothingAnswers
} catch { Remove-Work; throw }

# 3) 이전 것은 백업 폴더로 옮기고 새 것을 복사한다. 실패하면 되돌리고 이전 버전으로 다시 켠다
$backup = Join-Path $InstallRoot "_upgrade_backup_$stamp"
$listTo = Join-Path $backup $JournalName
Write-Host "$tag 배포 파일 교체 (config.json, data\는 그대로). 몇 분 걸릴 수 있습니다. 창을 닫지 마세요"
Write-Host "  이전 파일과 DB 사본을 남기는 곳: $backup"
try {
  New-Item -ItemType Directory -Path $backup | Out-Null
  Write-Note $listTo "data-dir=$(Get-RealPath $dataDir)"
  Suspend-Runtime (Join-Path $backup "runtime")
  # DB 사본은 다 복사한 뒤에 제 이름(data)을 준다: 끊긴 사본으로 되돌리지 않게
  $copying = Join-Path $backup "data-copying"
  New-Item -ItemType Directory -Path $copying | Out-Null
  foreach ($f in $DbFiles) {
    $p = Join-Path $dataDir $f
    if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $copying }
  }
  Move-Retry $copying (Join-Path $backup "data")
  Write-Note $listTo "kept=data"
  foreach ($item in ($Items | Where-Object { $_ -ne "runtime" })) {
    $s = Join-Path $src $item
    if (-not (Test-Path -LiteralPath $s)) { continue }
    $d = Join-Path $InstallRoot $item
    Move-Aside $d (Join-Path $backup $item)
    Copy-Item -LiteralPath $s -Destination $d -Recurse -Force
  }
  Copy-Item -LiteralPath (Join-Path $src "runtime") -Destination (Join-Path $InstallRoot "runtime") -Recurse -Force
  Write-Note $listTo "complete=$(Get-InstalledVersion)"
} catch { Restore-AndExit $_.Exception.Message }

# 4) 새 버전 시작과 응답 확인 (기동 때 DB 마이그레이션이 자동으로 적용된다)
Write-Host "$tag 서비스 시작 (시작할 때 데이터베이스 구조를 새 버전에 맞게 자동으로 바꿉니다)"
$ok = Start-AppAndWait
Remove-Work "_upgrade_work_*"
if ($ok) {
  Write-Host "$tag 완료. 새 버전($(Get-InstalledVersion))이 응답합니다. config.json과 data\는 그대로입니다."
  Write-Host "  이전 파일과 업그레이드 직전 DB 사본: $backup (새 버전을 확인한 뒤 지워도 됩니다)"
  exit 0
}
Write-Host "$tag 새 버전이 ${HealthTimeoutSec}초 안에 응답하지 않습니다."
Show-NoAnswer
Write-Host "  이전 버전으로 되돌리려면(관리자 PowerShell, 설치 폴더 밖에서):"
Write-Host "  $(Get-RollbackCommand $backup)"
exit 1
