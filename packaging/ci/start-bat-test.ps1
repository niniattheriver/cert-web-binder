# start-windows.bat 시험(windows-verify.yml): 새 zip 을 공백, 한글, 괄호, & 가 든 폴더에 풀고 더블클릭처럼 연다.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File packaging\ci\start-bat-test.ps1 -Zip <새 win32-x64 zip> [-Parent <작업 폴더의 부모>] [-Port 18091] [-LogDir <폴더>]
#
# 보는 것: 서버가 답하는지, 명령 창에 보이는 한글(코드 페이지 949), 포트가 이미 쓰이는 중일 때, 창을 닫았을 때 DB 를 닫고 끝나는지,
# zip 안에서 바로 연 것처럼 bat 만 있을 때, 실행 엔진이 빠졌을 때. 시험이 켠 프로그램만 끝낸다(작업 폴더 아래에서 도는 것).
param(
  [Parameter(Mandatory = $true)][string]$Zip,
  [string]$Parent = $env:RUNNER_TEMP,
  [int]$Port = 18091,
  [string]$LogDir = ''
)
. (Join-Path $PSScriptRoot 'verify-lib.ps1')

$Zip = (Resolve-Path -LiteralPath $Zip).ProviderPath
if (-not $Parent) { $Parent = [System.IO.Path]::GetTempPath() }
$work = Join-Path $Parent "start-bat-$PID"
if (-not $LogDir) { $LogDir = Join-Path $work 'logs' }
New-Item -ItemType Directory -Path $work, $LogDir -Force | Out-Null
$LogDir = (Resolve-Path -LiteralPath $LogDir).ProviderPath
$root = Join-Path $work '웹 바인더 (1) & 검사실'
$bat = Join-Path $root 'start-windows.bat'
$s = @{ first = $null; second = $null }

# 작업 폴더의 실행 엔진으로 도는 프로세스(시험이 켠 서버와 도우미)
function Get-OurNode {
  return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($work, [StringComparison]::OrdinalIgnoreCase) })
}

# 명령 창의 글자. 실패하면 빈 문자열
function Read-Console([int]$ProcessId, [string]$Name, [switch]$Close) {
  $out = Join-Path $LogDir "$Name.txt"
  $a = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'console-text.ps1')`" -ProcessId $ProcessId -Out `"$out`""
  if ($Close) { $a += ' -Close' }
  $err = Join-Path $work "$Name.err.txt"
  $p = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList $a -WindowStyle Hidden -PassThru -Wait -RedirectStandardError $err
  if ($p.ExitCode -ne 0) { Write-Host "    | 창 읽기 종료 코드 $($p.ExitCode): $(Get-Content -LiteralPath $err -Raw)" }
  if (Test-Path -LiteralPath $out) { return [System.IO.File]::ReadAllText($out) }
  return ''
}

# 창 너비에서 접힌 줄과, 두 칸을 차지해 두 번 읽힐 수 있는 한글을 감안해 찾는다
function Test-Seen([string]$Screen, [string]$Want) {
  $flat = $Screen -replace '\s', ''
  $pattern = (($Want -replace '\s', '').ToCharArray() | ForEach-Object { [regex]::Escape("$_") + '{1,2}' }) -join ''
  return [regex]::IsMatch($flat, $pattern)
}

# 새 창에서 bat 를 입력 없이 끝까지 돌리고(pause 는 입력이 없으면 지나간다) 글자와 종료 코드를 얻는다
function Invoke-Bat([string]$File, [string]$Name) {
  $out = Join-Path $LogDir "$Name.txt"
  $raw = Join-Path $work "$Name.raw"
  $p = Start-Process -FilePath (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') -ArgumentList "/d /c `"`"$File`" < nul > `"$raw`" 2>&1`"" -WindowStyle Hidden -PassThru -Wait
  $text = [System.Text.Encoding]::GetEncoding(949).GetString([System.IO.File]::ReadAllBytes($raw))
  [System.IO.File]::WriteAllText($out, $text, (New-Object System.Text.UTF8Encoding $false))
  $text -split "`r?`n" | ForEach-Object { Write-Host "    | $_" }
  return New-Object psobject -Property @{ Code = $p.ExitCode; Text = $text }
}

try {
  Section '준비' {
    Expand-Archive -LiteralPath $Zip -DestinationPath (Join-Path $work 'new')
    Move-Item -LiteralPath (Get-ChildItem -LiteralPath (Join-Path $work 'new') -Directory | Select-Object -First 1).FullName -Destination $root
    [System.IO.File]::WriteAllText((Join-Path $root 'config.json'), "{ `"port`": $Port, `"dataDir`": `"./data`" }", (New-Object System.Text.UTF8Encoding $false))
    $s.version = [string]([System.IO.File]::ReadAllText((Join-Path $root 'server\package.json')) | ConvertFrom-Json).version
    Check 'zip 루트에 start-windows.bat 이 있다' (Test-Path -LiteralPath $bat)
    Note "이 PC 의 기본 코드 페이지: $([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage), 폴더: $root"
  }

  Section '더블클릭으로 켜기' {
    $s.first = Start-Process -FilePath $bat -WorkingDirectory $env:SystemRoot -PassThru
    $v = Wait-Health $Port 240
    Check "v$($s.version) 이 답한다" ($v -eq $s.version) "답: '$v'"
    Start-Sleep -Seconds 5
    $screen = Read-Console $s.first.Id 'console-start'
    $screen -split "`r?`n" | ForEach-Object { Write-Host "    | $_" }
    Check '창의 코드 페이지가 949 다' ($screen -match '^codepage=949\b') (($screen -split "`n")[0])
    foreach ($want in '웹 바인더를 시작합니다. 준비가 끝나면 브라우저가 자동으로 열립니다.', '이 창을 닫으면 서버가 종료됩니다.', '이 PC에서 열기:', "http://localhost:$Port") {
      Check "창에 보인다: $want" (Test-Seen $screen $want)
    }
    Check '깨진 글자가 없다' ($screen -ne '' -and $screen -notmatch '\uFFFD|\?{3,}')
    $until = (Get-Date).AddSeconds(60)
    do {
      $tab = @(Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe' or Name = 'chrome.exe'" | Where-Object { "$($_.CommandLine)" -match "localhost:$Port" })
      if ($tab.Count -eq 0) { Start-Sleep -Seconds 2 }
    } while ($tab.Count -eq 0 -and (Get-Date) -lt $until)
    Note "브라우저 자동 열기: $(if ($tab.Count -gt 0) { $tab[0].Name } else { '확인하지 못함(러너에는 기본 브라우저가 정해져 있지 않을 수 있다)' })"
  }

  Section '이미 켜진 채로 한 번 더 켜기' {
    $s.second = Start-Process -FilePath $bat -WorkingDirectory $env:SystemRoot -PassThru
    $screen = ''
    $until = (Get-Date).AddSeconds(120)
    do {
      Start-Sleep -Seconds 3
      $screen = Read-Console $s.second.Id 'console-port-in-use'
    } while (-not (Test-Seen $screen '서버가 종료되었습니다.') -and (Get-Date) -lt $until)
    $screen -split "`r?`n" | Select-Object -Last 12 | ForEach-Object { Write-Host "    | $_" }
    Check "포트가 쓰이는 중이라고 알린다" ((Test-Seen $screen '[기동 실패]') -and (Test-Seen $screen "${Port}번 포트가 이미 사용 중입니다."))
    Check '창이 닫히지 않고 이유가 남는다' ((Test-Seen $screen '서버가 종료되었습니다.') -and -not $s.second.HasExited)
    Check '먼저 켠 서버는 그대로 답한다' ((Get-Health $Port) -eq $s.version)
    $null = Invoke-Program 'taskkill.exe' @('/PID', "$($s.second.Id)", '/T', '/F')
  }

  Section '창을 닫으면 서버가 DB 를 닫고 끝난다' {
    $null = Read-Console $s.first.Id 'console-close' -Close
    $until = (Get-Date).AddSeconds(30)
    while (@(Get-OurNode).Count -gt 0 -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }
    Check '서버가 끝난다' (@(Get-OurNode).Count -eq 0 -and (Get-Health $Port) -eq '')
    Check 'DB 를 닫고 끝났다(app.db-wal 이 남지 않음)' ((Test-Path -LiteralPath (Join-Path $root 'data\app.db')) -and -not (Test-Path -LiteralPath (Join-Path $root 'data\app.db-wal')))
  }

  Section 'zip 안에서 바로 연 것처럼 bat 만 있는 폴더' {
    $dir = Join-Path $work 'Temp1_새 릴리스.zip'
    New-Item -ItemType Directory -Path $dir | Out-Null
    Copy-Item -LiteralPath $bat -Destination $dir
    Note "이 PC 에 설치된 node: $(@(Get-Command node.exe -ErrorAction SilentlyContinue).Count -gt 0)"
    $r = Invoke-Bat (Join-Path $dir 'start-windows.bat') 'bat-only'
    Check '1 로 끝나고 압축을 풀라고 알린다' ($r.Code -eq 1 -and $r.Text -match '프로그램 파일을 찾지 못했습니다' -and $r.Text -match '모두 압축 풀기') "종료 코드 $($r.Code)"
  }

  Section '실행 엔진이 빠진 폴더(백신이 지움), PC 에 Node 없음' {
    $dir = Join-Path $work '일부만 푼 폴더'
    foreach ($f in 'server\src\index.ts', 'node_modules\tsx\package.json') {
      $to = Join-Path $dir $f
      New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
      Copy-Item -LiteralPath (Join-Path $root $f) -Destination $to
    }
    Copy-Item -LiteralPath $bat -Destination $dir
    $path0 = $env:PATH
    try {
      $env:PATH = [Environment]::SystemDirectory
      $r = Invoke-Bat (Join-Path $dir 'start-windows.bat') 'no-runtime'
    } finally { $env:PATH = $path0 }
    Check '1 로 끝나고 실행 엔진이 없다고 알린다' ($r.Code -eq 1 -and $r.Text -match '실행 엔진을 찾지 못했습니다') "종료 코드 $($r.Code)"
  }
} finally {
  foreach ($p in $s.first, $s.second) {
    if ($null -ne $p -and -not $p.HasExited) { $null = Invoke-Program 'taskkill.exe' @('/PID', "$($p.Id)", '/T', '/F') }
  }
  Get-OurNode | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
Write-Host "작업 폴더(지우지 않음): $work"
if ((Write-Report 'start-windows.bat' (Join-Path $LogDir 'start-bat-result.md')) -gt 0) { exit 1 }
