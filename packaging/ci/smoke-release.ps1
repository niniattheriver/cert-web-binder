# 릴리스 zip 기동 시험 (Windows). release.yml 의 'Smoke test release zip (Windows)' 단계가 부른다.
#
#   pwsh -NoProfile -ExecutionPolicy Bypass -File packaging\ci\smoke-release.ps1 -Zip <zip 경로> [-Parent <작업 폴더의 부모>] [-Port 18080]
#
# 하는 일: 공백과 한글이 든 임시 폴더에 zip 을 풀고 동봉한 실행 엔진(runtime\node.exe)으로 띄운다. /api/health 를 90초까지
# 기다려 버전이 package.json 과 같은지 보고, 관리자 비밀번호를 만들고 두 번째 설정이 거부되는지 확인한다. 로그인해 비밀번호를 바꾼 뒤
# 읽기 API(/api/me, /api/admin/status)를 부르고 서버를 멈춘다. 실패하면 서버 로그를 찍고 1 로 끝난다.
# 한글 문자열은 스크립트 파일의 인코딩에 기대지 않도록 코드 값으로 만든다(K 함수). 이 파일은 UTF-8 BOM 으로 둔다.
# start-windows.bat 은 끝에서 pause 하고 브라우저를 열려고 하므로 CI 에서는 같은 명령을 직접 실행한다.
# 빌드 도구라 zip 의 packaging\ 사본에는 넣지 않는다(release.mjs 가 ci\ 를 뺀다).
param(
  [Parameter(Mandatory = $true)][string]$Zip,
  [string]$Parent = $env:RUNNER_TEMP,
  [int]$Port = 18080
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function K([int[]]$Codes) { -join ($Codes | ForEach-Object { [char]$_ }) }

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$version = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repoRoot 'package.json') | ConvertFrom-Json).version
if (-not $Parent) { $Parent = [System.IO.Path]::GetTempPath() }
# "설치 시험 폴더 (smoke <PID>)"
$work = Join-Path $Parent ((K 0xC124, 0xCE58, 0x20, 0xC2DC, 0xD5D8, 0x20, 0xD3F4, 0xB354) + " (smoke $PID)")
$log = Join-Path $Parent "smoke-server-$PID.log"
$errLog = Join-Path $Parent "smoke-server-$PID.err.log"
$base = "http://127.0.0.1:$Port"
$proc = $null
$ok = $false
$initialPassword = $env:ADMIN_INITIAL_PASSWORD
$secret = 'smoke-[a-f0-9]+|[A-Z2-9]{4}-[A-Z2-9]{4}'

try {
  # 1) 공백과 한글이 든 경로에 압축 풀기
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
  New-Item -ItemType Directory -Path $work | Out-Null
  $zipItem = Get-Item -LiteralPath $Zip
  Expand-Archive -LiteralPath $zipItem.FullName -DestinationPath $work
  $root = Join-Path $work $zipItem.BaseName
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw "unzipped folder not found: $root" }
  # "처음 읽어주세요.txt"
  $readme = Join-Path $root ((K 0xCC98, 0xC74C, 0x20, 0xC77D, 0xC5B4, 0xC8FC, 0xC138, 0xC694) + '.txt')
  if (-not (Test-Path -LiteralPath $readme)) { throw 'the Korean file name (readme-first .txt) was not extracted under its own name' }
  # "관리자 비밀번호 다시 만들기.bat"
  $resetAdmin = (K 0xAD00, 0xB9AC, 0xC790, 0x20, 0xBE44, 0xBC00, 0xBC88, 0xD638, 0x20, 0xB2E4, 0xC2DC, 0x20, 0xB9CC, 0xB4E4, 0xAE30) + '.bat'
  foreach ($f in @('LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt', 'runtime\NODE_LICENSE.txt', 'start-windows.bat', $resetAdmin, 'runtime\node.exe')) {
    $p = Join-Path $root $f
    if (-not (Test-Path -LiteralPath $p) -or (Get-Item -LiteralPath $p).Length -eq 0) { throw "missing in zip: $f" }
  }
  foreach ($f in @('data', 'config.json')) {
    if (Test-Path -LiteralPath (Join-Path $root $f)) { throw "zip must not contain $f (created per install)" }
  }

  # 2) 동봉한 실행 엔진으로 시작하고 /api/health 를 90초까지 기다린다
  Write-Host "[smoke] starting in $root (PORT=$Port, expected version $version)"
  $env:PORT = "$Port"
  $env:NODE_ENV = 'production'
  $env:ADMIN_INITIAL_PASSWORD = $null
  $proc = Start-Process -FilePath (Join-Path $root 'runtime\node.exe') -ArgumentList @('--import', 'tsx', 'server/src/index.ts') `
    -WorkingDirectory $root -RedirectStandardOutput $log -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
  $null = $proc.Handle # 끝난 뒤 ExitCode 를 읽으려면 핸들을 먼저 잡아 둔다
  $deadline = (Get-Date).AddSeconds(90)
  $health = $null
  while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) { throw "server exited (code $($proc.ExitCode)) before /api/health answered" }
    try {
      $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 3
      break
    } catch {
      Start-Sleep -Seconds 1
    }
  }
  if ($null -eq $health) { throw '/api/health did not answer within 90 s' }
  if ($health.ok -ne $true) { throw "/api/health is not ok: $($health | ConvertTo-Json -Compress)" }
  if ($health.version -ne $version) { throw "/api/health version $($health.version) != package.json $version" }
  Write-Host "[smoke] /api/health: v$($health.version)"

  # 3) 첫 설정과 자동 로그인, 두 번째 설정 거부, 로그인, 비밀번호 변경, 읽기 API
  $pwFile = Join-Path $root 'data\initial-admin-password.txt'
  $codeFile = Join-Path $root 'data\setup-code.txt'
  if (Test-Path -LiteralPath $pwFile) { throw 'unexpected initial password file' }
  if (-not (Test-Path -LiteralPath $codeFile) -or (Get-Item -LiteralPath $codeFile).Length -eq 0) { throw 'missing or empty setup code file' }
  $me = Invoke-RestMethod -Uri "$base/api/me"
  if ($me.settings.needsSetup -ne $true -or $me.settings.setupLocal -ne $true) { throw 'expected local setup' }
  $pw = 'smoke-' + [guid]::NewGuid().ToString('N')
  $newPw = 'smoke-' + [guid]::NewGuid().ToString('N')
  $json = 'application/json; charset=utf-8'
  Invoke-RestMethod -Method Post -Uri "$base/api/auth/setup" -ContentType $json `
    -Body (@{ password = $pw } | ConvertTo-Json -Compress) -SessionVariable web | Out-Null
  if ((Test-Path -LiteralPath $codeFile) -or (Test-Path -LiteralPath $pwFile)) { throw 'setup left a secret file' }
  $me = Invoke-RestMethod -Uri "$base/api/me" -WebSession $web
  if ($me.settings.needsSetup -ne $false -or $me.user.username -ne 'admin') { throw 'expected admin session after setup' }
  try {
    Invoke-RestMethod -Method Post -Uri "$base/api/auth/setup" -ContentType $json `
      -Body (@{ password = $newPw } | ConvertTo-Json -Compress) | Out-Null
    $status = 200
  } catch { $status = [int]$_.Exception.Response.StatusCode }
  if ($status -ne 409) { throw "second setup returned $status instead of 409" }
  $login = Invoke-RestMethod -Method Post -Uri "$base/api/auth/login" -ContentType $json `
    -Body (@{ username = 'admin'; password = $pw } | ConvertTo-Json -Compress) -SessionVariable web
  if ($login.user.username -ne 'admin') { throw 'login response has no admin user' }
  Invoke-RestMethod -Method Post -Uri "$base/api/auth/change-password" -ContentType $json `
    -Body (@{ currentPassword = $pw; newPassword = $newPw } | ConvertTo-Json -Compress) -WebSession $web | Out-Null
  $me = Invoke-RestMethod -Uri "$base/api/me" -WebSession $web
  if ($null -eq $me.user -or $me.user.username -ne 'admin') { throw 'the login was not kept after the password change' }
  Invoke-RestMethod -Uri "$base/api/admin/status" -WebSession $web | Out-Null
  if (Test-Path -LiteralPath $pwFile) { throw 'the initial password file is still there after the password change' }
  $ok = $true
  Write-Host "[smoke] passed: v$version, path with spaces and Korean, setup, duplicate setup rejected, login, password change, /api/me, /api/admin/status"
} catch {
  Write-Host ("::error::smoke: $($_.Exception.Message)" -creplace $secret, '[hidden]')
} finally {
  $env:ADMIN_INITIAL_PASSWORD = $initialPassword
  # 4) 멈춘다(Windows 에는 SIGTERM 이 없어 프로세스를 끝낸다)
  if ($null -ne $proc -and -not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force
    $null = $proc.WaitForExit(10000)
  }
  if (-not $ok) {
    Write-Host "----- server stdout ($log) -----"
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Encoding UTF8 | ForEach-Object { $_ -creplace $secret, '[hidden]' } }
    Write-Host "----- server stderr ($errLog) -----"
    if (Test-Path -LiteralPath $errLog) { Get-Content -LiteralPath $errLog -Encoding UTF8 | ForEach-Object { $_ -creplace $secret, '[hidden]' } }
    Write-Host "----- end (unzipped folder kept: $work) -----"
  }
}
if (-not $ok) { exit 1 }
