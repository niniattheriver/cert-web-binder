# 진짜 Windows 서비스로 하는 업그레이드와 되돌리기 시험(windows-verify.yml).
# 진짜 WinSW, GitHub 에 공개된 1.7.1 배포본, 방금 만든 zip 을 쓰고, 스크립트는 INSTALL.md 에 적은 명령 그대로 부른다.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File packaging\ci\service-test.ps1 -Zip <새 win32-x64 zip> [-Parent <작업 폴더의 부모>] [-Port 18090] [-LogDir <폴더>]
#
# 관리자 권한이 필요하고, 이미 qaevidence 서비스가 있는 PC 에서는 시작하지 않는다(운영 중인 설치본을 건드리지 않게).
# WinSW 와 1.7.1 zip 은 고정한 주소에서 받아 SHA-256 을 확인한다. 이미 받아 둔 파일이 있으면 -WinSW, -OldZip 으로 준다.
# 끝나면 서비스를 지우고 통과, 실패 목록을 낸다. 하나라도 실패하면 1 로 끝난다. 작업 폴더는 남긴다(자료 폴더에 비밀값이
# 있으므로 -LogDir 에는 로그만 복사한다).
param(
  [Parameter(Mandatory = $true)][string]$Zip,
  [string]$Parent = $env:RUNNER_TEMP,
  [int]$Port = 18090,
  [string]$LogDir = '',
  [string]$WinSW = '',
  [string]$OldZip = ''
)
. (Join-Path $PSScriptRoot 'verify-lib.ps1')

$winswUrl = 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe'
$winswSha256 = '05B82D46AD331CC16BDC00DE5C6332C1EF818DF8CEEFCD49C726553209B3A0DA'
$oldVersion = '1.7.1'
$oldUrl = "https://github.com/niniattheriver/cert-web-binder/releases/download/v$oldVersion/cert-web-binder-$oldVersion-win32-x64.zip"
$oldSha256 = '6442E96BDCD3E45E5339FFAA35C01E1710D4F5BD50DB182BE49D875A53CDA010'
$service = 'qaevidence'

$me = New-Object System.Security.Principal.WindowsPrincipal ([System.Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { throw '관리자 권한으로 실행하세요.' }
if (Get-Service -Name $service -ErrorAction SilentlyContinue) { throw "이 PC 에 이미 $service 서비스가 있습니다. 운영 중인 설치본일 수 있어 시험하지 않습니다." }

$Zip = (Resolve-Path -LiteralPath $Zip).ProviderPath
if (-not $Parent) { $Parent = [System.IO.Path]::GetTempPath() }
$work = Join-Path $Parent "service-test-$PID"
if (-not $LogDir) { $LogDir = Join-Path $work 'logs' }
New-Item -ItemType Directory -Path $work, $LogDir -Force | Out-Null
$LogDir = (Resolve-Path -LiteralPath $LogDir).ProviderPath
$root = Join-Path $work '우수검사실 웹 바인더' # 공백과 한글이 든 설치 폴더
$svc = Join-Path $root 'qaevidence-service.exe'
$data = Join-Path $root 'data'
$temp0 = $env:TEMP
# 묶음 사이에 넘기는 값
$s = @{ script = ''; version = ''; password = ''; config = ''; xml = ''; backup = ''; temp = $temp0 }

function Read-Text([string]$File) { return [System.IO.File]::ReadAllText($File) }
function Write-Text([string]$File, [string]$Text) { [System.IO.File]::WriteAllText($File, $Text, (New-Object System.Text.UTF8Encoding $false)) }

function Wait-ServiceState([string]$State, [int]$Seconds) {
  $until = (Get-Date).AddSeconds($Seconds)
  while ("$((Get-Service -Name $service).Status)" -ne $State -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 300 }
  return "$((Get-Service -Name $service).Status)" -eq $State
}

# 지운 서비스는 관리 창이 열려 있으면 잠깐 더 목록에 남는다: 사라질 때까지(최대 15초)
function Wait-ServiceGone {
  $until = (Get-Date).AddSeconds(15)
  while ((Get-Service -Name $service -ErrorAction SilentlyContinue) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
  return $null -eq (Get-Service -Name $service -ErrorAction SilentlyContinue)
}

# INSTALL.md 의 명령: 설치 폴더 밖(관리자 PowerShell 이 처음 여는 system32)에서 Windows PowerShell 5.1 로
function Invoke-Upgrade([string[]]$Arguments) {
  $t = Get-Date
  Push-Location -LiteralPath ([Environment]::SystemDirectory)
  try {
    $env:TEMP = $s.temp; $env:TMP = $s.temp
    $r = Invoke-Program 'powershell.exe' (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File') + $Arguments)
  } finally { $env:TEMP = $temp0; $env:TMP = $temp0; Pop-Location }
  Write-Host "    (종료 코드 $($r.Code), $([int]((Get-Date) - $t).TotalSeconds)초)"
  return $r
}
function Get-Backup { return @(Get-ChildItem -LiteralPath $root -Directory -Filter '_upgrade_backup_*' | Sort-Object Name | ForEach-Object { $_.FullName }) }

function Add-AppUser($Web, [string]$Name) {
  $null = Invoke-Api $Port 'Post' '/api/admin/users' @{ username = $Name; displayName = "시험 $Name"; role = 'editor'; password = $s.password } $Web
}

# 바꾸거나 되돌린 뒤마다: 버전, 로그인, 자료, 그대로 두기로 한 파일
function Test-App([string]$Version, [string[]]$Users, [string[]]$Gone) {
  $v = Wait-Health $Port 180
  Check "v$Version 이 답한다" ($v -eq $Version) "답: '$v'"
  if ($Version -ne $oldVersion) {
    $me = Invoke-Api $Port 'Get' '/api/me' $null $null
    Check '업그레이드 뒤 관리자 비밀번호를 다시 만들 필요가 없다' ($me.settings.needsSetup -eq $false)
    Check '설치 번호 파일이 없다' (-not (Test-Path -LiteralPath (Join-Path $data 'setup-code.txt')))
  }
  $web = Connect-App $Port 'admin' $s.password
  Check '바꿔 둔 비밀번호로 로그인된다' ($null -ne $web)
  if ($null -ne $web) {
    $names = @((Invoke-Api $Port 'Get' '/api/admin/users' $null $web).users | ForEach-Object { $_.username })
    foreach ($u in $Users) {
      Check "만들어 둔 계정이 있고 로그인된다: $u" (($names -contains $u) -and $null -ne (Connect-App $Port $u $s.password)) ($names -join ' ')
    }
    foreach ($u in $Gone) { Check "되돌린 DB 에는 업그레이드 뒤에 만든 계정이 없다: $u" ($names -notcontains $u) ($names -join ' ') }
  }
  Check 'config.json 과 서비스 설정(xml)이 그대로다' ((Read-Text (Join-Path $root 'config.json')) -ceq $s.config -and (Read-Text (Join-Path $root 'qaevidence-service.xml')) -ceq $s.xml)
  $left = @(Get-ChildItem -LiteralPath $root -Directory -Filter '_upgrade_work_*')
  Check '임시 폴더가 남지 않았다' ($left.Count -eq 0) ($left -join ' ')
}

# 권한을 관리자와 SYSTEM 으로 좁힌 설치 폴더에서, 바꿔 넣은 파일도 같은 권한인가(다른 사용자가 서버 코드를 고칠 수 없다)
function Test-Acl([string[]]$Files) {
  foreach ($f in $Files) {
    $sids = @((Get-Acl -LiteralPath (Join-Path $root $f)).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
    $other = @($sids | Where-Object { $_ -ne 'S-1-5-18' -and $_ -ne 'S-1-5-32-544' })
    Check "권한이 관리자와 SYSTEM 뿐이다: $f" ($sids.Count -gt 0 -and $other.Count -eq 0) ($sids -join ' ')
  }
}

# 멈춘 서비스의 DB 나 백업의 DB 를 사본으로 열어 본다: 'ok admin 계정1 계정2'
function Read-Db([string]$Folder) {
  $copy = Join-Path $work "db-$([guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path $copy | Out-Null
  Get-ChildItem -LiteralPath $Folder -Filter 'app.db*' | Copy-Item -Destination $copy
  $probe = Join-Path $work 'read-db.cjs'
  Write-Text $probe "const D = require('module').createRequire(process.argv[2])('better-sqlite3');
const d = new D(process.argv[3]);
console.log(d.pragma('integrity_check', { simple: true }), d.prepare('select username from user order by id').all().map((u) => u.username).join(' '));
"
  return (Invoke-Program (Join-Path $root 'runtime\node.exe') @($probe, (Join-Path $root 'package.json'), (Join-Path $copy 'app.db'))).Text
}

# WinSW 의 중지: 서버가 Ctrl+C 를 받아 DB 를 닫고 스스로 끝나는가(15초를 넘기면 WinSW 가 강제로 끝낸다)
function Test-CleanStop {
  $log = Join-Path $root 'qaevidence-service.out.log'
  $seen = @(Select-String -LiteralPath $log -Pattern '[종료] SIGINT' -SimpleMatch -Encoding UTF8).Count
  $t = Get-Date
  $r = Invoke-Program $svc @('stop')
  $stopped = Wait-ServiceState 'Stopped' 60
  $sec = [math]::Round(((Get-Date) - $t).TotalSeconds, 1)
  Check '중지 명령이 0 으로 끝나고 서비스가 멈춘다' ($r.Code -eq 0 -and $stopped) "종료 코드 $($r.Code)"
  Check '강제로 끝내기(15초) 전에 스스로 끝난다' ($sec -lt 15) "${sec}초"
  $now = @(Select-String -LiteralPath $log -Pattern '[종료] SIGINT' -SimpleMatch -Encoding UTF8).Count
  Check '서버가 종료 신호(SIGINT)를 받았다' ($now -gt $seen) "로그의 줄 수 $seen -> $now"
  Check 'DB 를 닫고 끝났다(app.db-wal 이 남지 않음)' ((Test-Path -LiteralPath (Join-Path $data 'app.db')) -and -not (Test-Path -LiteralPath (Join-Path $data 'app.db-wal')))
  Note "중지에 걸린 시간 ${sec}초"
}

try {
  Section '준비: WinSW, 공개된 배포본, 새 zip' {
    if (-not $WinSW) { $script:WinSW = Join-Path $work 'WinSW-x64.exe' }
    Get-Pinned $winswUrl $winswSha256 $script:WinSW
    if (-not $OldZip) { $script:OldZip = Join-Path $work "cert-web-binder-$oldVersion-win32-x64.zip" }
    Get-Pinned $oldUrl $oldSha256 $script:OldZip
    Check 'WinSW 2.12.0 과 1.7.1 배포본의 SHA-256 이 맞다' $true
    Expand-Archive -LiteralPath $Zip -DestinationPath (Join-Path $work 'qae-new')
    $new = (Get-ChildItem -LiteralPath (Join-Path $work 'qae-new') -Directory | Select-Object -First 1).FullName
    $s.script = Join-Path $new 'packaging\upgrade.ps1'
    $s.version = [string](Read-Text (Join-Path $new 'server\package.json') | ConvertFrom-Json).version
    Check '새 zip 에 upgrade.ps1 이 있고 버전이 다르다' ((Test-Path -LiteralPath $s.script) -and $s.version -and $s.version -ne $oldVersion) $s.version
    # 켜지지 않는 새 버전: 실행 엔진 자리에 바로 실패로 끝나는 Windows 프로그램을 둔다
    $bad = Join-Path $work 'cert-web-binder-9.9.9-win32-x64'
    foreach ($d in 'runtime', 'server\src', 'web\dist', 'node_modules\better-sqlite3', 'node_modules\tsx') { New-Item -ItemType Directory -Path (Join-Path $bad $d) -Force | Out-Null }
    Copy-Item -LiteralPath (Join-Path ([Environment]::SystemDirectory) 'whoami.exe') -Destination (Join-Path $bad 'runtime\node.exe')
    foreach ($f in 'server\package.json', 'package.json') { Write-Text (Join-Path $bad $f) '{ "version": "9.9.9" }' }
    foreach ($f in 'server\src\index.ts', 'web\dist\index.html', 'node_modules\better-sqlite3\x.txt', 'node_modules\tsx\x.txt') { Write-Text (Join-Path $bad $f) 'x' }
    Compress-Archive -LiteralPath $bad -DestinationPath "$bad.zip"
    # 계정 이름이 짧은 한글인 PC 흉내(%TEMP% = C:\Users\5D3C~1\…): 짧은 이름이 원래 이름보다 길면 PowerShell 이 그 안의 폴더를 지우지 못한다
    $drive = Join-Path $env:SystemDrive "qae83-$PID"
    New-Item -ItemType Directory -Path (Join-Path $drive 'a') -Force | Out-Null
    $f83 = Invoke-Program 'fsutil.exe' @('file', 'setshortname', (Join-Path $drive 'a'), 'A~1')
    $short = Join-Path $drive 'A~1'
    if ($f83.Code -eq 0 -and (Test-Path -LiteralPath $short)) {
      $s.temp = $short
      New-Item -ItemType Directory -Path (Join-Path $short 'x\y') -Force | Out-Null
      $why = '지워짐'
      try { Remove-Item -LiteralPath (Join-Path $short 'x') -Recurse -Force } catch { $why = "지우지 못함: $($_.Exception.Message)" }
      Note "8.3 이름의 %TEMP%($short)로 업그레이드한다. 이 PowerShell 의 Remove-Item: $why"
    } else { Note '8.3 이름을 만들 수 없는 드라이브라 보통 %TEMP% 로 업그레이드한다' }
  }
  if (@($script:results | Where-Object { $_.Kind -eq 'fail' }).Count -gt 0) { throw '준비를 마치지 못해 멈춥니다' }

  Section "공개된 v$oldVersion 을 winsw\README.md 의 순서로 서비스 설치" {
    Expand-Archive -LiteralPath $script:OldZip -DestinationPath (Join-Path $work 'old')
    Move-Item -LiteralPath (Get-ChildItem -LiteralPath (Join-Path $work 'old') -Directory | Select-Object -First 1).FullName -Destination $root
    $r = Invoke-Program 'icacls.exe' @($root, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F')
    Check '설치 폴더의 권한 좁히기(icacls)' ($r.Code -eq 0) "종료 코드 $($r.Code)"
    Copy-Item -LiteralPath $script:WinSW -Destination $svc
    Copy-Item -LiteralPath (Join-Path $root 'packaging\winsw\qaevidence.xml') -Destination (Join-Path $root 'qaevidence-service.xml') # 1.7.1 의 파일 이름
    Write-Text (Join-Path $root 'config.json') "{ `"port`": $Port, `"dataDir`": `"./data`", `"maxPdfMB`": 200 }"
    $s.config = Read-Text (Join-Path $root 'config.json')
    $s.xml = Read-Text (Join-Path $root 'qaevidence-service.xml')
    foreach ($c in 'install', 'start') {
      $r = Invoke-Program $svc @($c)
      Check "qaevidence-service.exe $c" ($r.Code -eq 0) "종료 코드 $($r.Code)"
    }
    $v = Wait-Health $Port 240
    Check "v$oldVersion 이 답한다" ($v -eq $oldVersion) "답: '$v'"
    $r = Invoke-Program $svc @('status')
    Check 'status 가 Started 다' ($r.Text.Trim() -eq 'Started') $r.Text
    Test-Acl 'server\src\index.ts', 'runtime\node.exe', 'data\app.db'
  }

  # 공개된 1.7.1은 첫 실행 때 초기 비밀번호 파일을 만든다.
  Section '자료 만들기: 초기 비밀번호로 로그인, 비밀번호 변경, 계정 추가' {
    $first = Get-Content -LiteralPath (Join-Path $data 'initial-admin-password.txt') -Encoding UTF8 | Select-Object -First 1
    if ($first -notmatch '^admin [^:]+:\s*(\S+)\s*$') { throw '초기 비밀번호 파일의 형식이 다릅니다' }
    $initial = $Matches[1]
    $web = Connect-App $Port 'admin' $initial
    Check '초기 비밀번호로 로그인된다' ($null -ne $web)
    $s.password = 'verify-' + [guid]::NewGuid().ToString('N').Substring(0, 16)
    $null = Invoke-Api $Port 'Post' '/api/auth/change-password' @{ currentPassword = $initial; newPassword = $s.password } $web
    $web = Connect-App $Port 'admin' $s.password
    Add-AppUser $web 'before-upgrade'
    Test-App $oldVersion @('before-upgrade') @()
  }

  Section 'WinSW 로 멈추면 서버가 DB 를 닫고 끝난다' {
    Test-CleanStop
    $r = Invoke-Program $svc @('start')
    Check '다시 켠다' ($r.Code -eq 0 -and (Wait-Health $Port 180) -eq $oldVersion)
  }

  Section "업그레이드 v$oldVersion -> 새 버전" {
    $r = Invoke-Upgrade @($s.script, '-InstallRoot', $root, '-ReleaseZip', $Zip)
    Check '0 으로 끝나고 완료를 알린다' ($r.Code -eq 0 -and $r.Text -match '\[업그레이드\] 완료') "종료 코드 $($r.Code)"
    $s.backup = @(Get-Backup)[-1]
    Test-App $s.version @('before-upgrade') @()
    Test-Acl 'server\src\index.ts', 'runtime\node.exe', 'data\app.db'
    $db = Read-Db (Join-Path $s.backup 'data')
    Check '백업의 DB 사본이 온전하다' ($db -match '^ok admin before-upgrade$') $db
    Add-AppUser (Connect-App $Port 'admin' $s.password) 'after-upgrade'
  }

  foreach ($round in 1, 2) {
    Section "되돌리기 $round 번째(같은 백업)" {
      $r = Invoke-Upgrade @($s.script, '-InstallRoot', $root, '-RollbackFrom', $s.backup)
      Check '0 으로 끝나고 완료를 알린다' ($r.Code -eq 0 -and $r.Text -match '\[되돌리기\] 완료') "종료 코드 $($r.Code)"
      Test-App $oldVersion @('before-upgrade') @('after-upgrade')
      $kept = @(Get-ChildItem -LiteralPath $s.backup -Directory -Filter 'data-before-rollback-*' | Sort-Object Name)
      Check '되돌리기 직전의 DB 를 백업 폴더에 남겼다' ($kept.Count -eq $round) "$($kept.Count)개"
      if ($round -eq 1 -and $kept.Count -gt 0) {
        $db = Read-Db $kept[0].FullName
        Check '남긴 DB 에 업그레이드 뒤에 만든 계정이 있다' ($db -match '^ok admin before-upgrade after-upgrade$') $db
      }
    }
  }

  Section '켜지지 않는 새 버전: 실패로 끝나고, 알려 준 명령으로 되돌아간다' {
    $r = Invoke-Upgrade @($s.script, '-InstallRoot', $root, '-ReleaseZip', (Join-Path $work 'cert-web-binder-9.9.9-win32-x64.zip'), '-HealthTimeoutSec', '25')
    Check '1 로 끝나고 완료라고 하지 않는다' ($r.Code -eq 1 -and $r.Text -notmatch '완료') "종료 코드 $($r.Code)"
    $line = [regex]::Match($r.Text, '(?m)^\s*powershell -NoProfile -ExecutionPolicy Bypass -File (.+?)\s*$').Groups[1].Value
    Check '되돌리는 명령을 알려 준다' ($line -ne '')
    # 사용자가 읽고 붙여 넣는 동안: 서비스 관리자가 5초마다 다시 켜고 있다(xml 의 onfailure)
    Start-Sleep -Seconds 12
    $words = @([regex]::Matches($line, '"([^"]*)"|(\S+)') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value } })
    $r = Invoke-Upgrade $words
    Check '그 명령이 0 으로 끝난다' ($r.Code -eq 0) "종료 코드 $($r.Code)"
    Test-App $oldVersion @('before-upgrade') @()
  }

  Section '다시 업그레이드' {
    $r = Invoke-Upgrade @($s.script, '-InstallRoot', $root, '-ReleaseZip', $Zip)
    Check '0 으로 끝난다' ($r.Code -eq 0) "종료 코드 $($r.Code)"
    Test-App $s.version @('before-upgrade') @()
  }

  Section '바꿀 수 없는 폴더(다른 프로그램이 web 폴더를 연 채): 이전 상태로 돌아가 다시 켠다' {
    $holder = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-Command', 'Start-Sleep 600' -WorkingDirectory (Join-Path $root 'web') -WindowStyle Hidden -PassThru
    try {
      Start-Sleep -Seconds 2
      $r = Invoke-Upgrade @($s.script, '-InstallRoot', $root, '-ReleaseZip', $Zip)
      Check '1 로 끝나고 이전 상태라고 알린다' ($r.Code -eq 1 -and $r.Text -match '실행하기 전 그대로이고 서비스도 다시 켜졌습니다') "종료 코드 $($r.Code)"
    } finally { Stop-Process -Id $holder.Id -Force }
    Test-App $s.version @('before-upgrade') @()
  }

  Section '창으로 켠 서버가 남아 있을 때: 파일을 바꾸지 않는다' {
    $null = Invoke-Program $svc @('stop')
    $null = Wait-ServiceState 'Stopped' 60
    $hand = Start-Process -FilePath (Join-Path $root 'runtime\node.exe') -ArgumentList '--import', 'tsx', 'server/src/index.ts' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    try {
      Check '서비스 없이 켠 서버가 답한다' ((Wait-Health $Port 180) -eq $s.version)
      $r = Invoke-Upgrade @($s.script, '-InstallRoot', $root, '-ReleaseZip', (Join-Path $work 'cert-web-binder-9.9.9-win32-x64.zip'), '-HealthTimeoutSec', '25')
      Check '1 로 끝나고 이유를 알린다' ($r.Code -eq 1 -and $r.Text -match '서비스를 멈췄는데도') "종료 코드 $($r.Code)"
      $why = '바뀜'
      try {
        Rename-Item -LiteralPath (Join-Path $root 'runtime') -NewName 'runtime-moved'
        Rename-Item -LiteralPath (Join-Path $root 'runtime-moved') -NewName 'runtime'
      } catch { $why = "바뀌지 않음: $($_.Exception.Message)" }
      Note "node.exe 가 도는 동안 runtime 폴더의 이름 바꾸기: $why"
    } finally {
      Stop-Process -Id $hand.Id -Force
      $null = $hand.WaitForExit(10000)
      if (Test-Path -LiteralPath (Join-Path $root 'runtime-moved')) { Rename-Item -LiteralPath (Join-Path $root 'runtime-moved') -NewName 'runtime' }
    }
    $r = Invoke-Program $svc @('start')
    Test-App $s.version @('before-upgrade') @()
  }

  Section '새 버전의 winsw\README.md 순서로 다시 등록' {
    Test-CleanStop
    $db = Read-Db $data
    Check '멈춘 뒤의 DB 가 온전하다' ($db -match '^ok admin before-upgrade$') $db
    $r = Invoke-Program $svc @('uninstall')
    Check 'uninstall' ($r.Code -eq 0 -and (Wait-ServiceGone)) "종료 코드 $($r.Code)"
    Copy-Item -LiteralPath (Join-Path $root 'packaging\winsw\qaevidence-service.xml') -Destination (Join-Path $root 'qaevidence-service.xml') -Force
    $s.xml = Read-Text (Join-Path $root 'qaevidence-service.xml')
    foreach ($c in 'install', 'start') {
      $r = Invoke-Program $svc @($c)
      Check "새 설정 파일로 $c" ($r.Code -eq 0) "종료 코드 $($r.Code)"
    }
    Test-App $s.version @('before-upgrade') @()
    Test-CleanStop
    $r = Invoke-Program $svc @('uninstall')
    Check '서비스를 지운다' ($r.Code -eq 0 -and (Wait-ServiceGone)) "종료 코드 $($r.Code)"
  }
} catch {
  Check '시험을 끝까지 진행' $false $_.Exception.Message
} finally {
  if (Get-Service -Name $service -ErrorAction SilentlyContinue) {
    Write-Host '== 정리: 서비스 중지와 삭제'
    $null = Invoke-Program $svc @('stop')
    $null = Wait-ServiceState 'Stopped' 60
    $null = Invoke-Program $svc @('uninstall')
  }
  # 로그만 남긴다. 자료 폴더(세션 비밀값, DB)는 복사하지 않는다
  if (Test-Path -LiteralPath $root) { Get-ChildItem -LiteralPath $root -Filter '*.log' | Copy-Item -Destination $LogDir }
  try {
    Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Service Control Manager'; StartTime = $script:startedAt } |
      ForEach-Object { "$($_.TimeCreated.ToString('HH:mm:ss')) $($_.Id) $($_.Message -replace '\s+', ' ')" } | Out-File -LiteralPath (Join-Path $LogDir 'service-control-manager.txt') -Encoding utf8
  } catch { Write-Host "service events: $($_.Exception.Message)" }
}
Write-Host "작업 폴더(지우지 않음): $work"
if ((Write-Report 'Windows 서비스 업그레이드' (Join-Path $LogDir 'service-test-result.md')) -gt 0) { exit 1 }
