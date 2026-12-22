# Playwright e2e 를 Windows 에서 돌린다(windows-verify.yml): 데모 자료를 새로 만들고, 빌드한 화면을 내는 운영 서버를 켜고,
# PC 에 설치된 Edge 나 Chrome 으로 전체를 돌린다. 브라우저는 내려받지 않는다.
#
#   npm ci; npm run build -w web
#   powershell -NoProfile -ExecutionPolicy Bypass -File packaging\ci\e2e-test.ps1 -Channel msedge|chrome [-Port 18095] [-LogDir <폴더>] [-Specs e2e/day1.spec.ts,…]
#
# 저장소를 새로 받은 폴더에서만 돈다(config.json 이나 data 가 있으면 멈춘다: 쓰던 설정과 자료를 건드리지 않게).
# 연도를 하나 더 만드는 시험($newYearSpecs)은 파일마다 새 데모 자료로 따로 돌린다. 건너뛴 시험이 있으면 실패로 끝낸다(e2e-count.mjs).
# -LogDir 에 묶음마다 보고서(report-*\index.html), 실패 화면과 기록(test-results-*), 서버 로그와 확인용 화면(shots)이 남는다.
param(
  [ValidateSet('msedge', 'chrome')][string]$Channel = 'msedge',
  [int]$Port = 18095,
  [string]$LogDir = '',
  [string[]]$Specs = @()
)
. (Join-Path $PSScriptRoot 'verify-lib.ps1')

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).ProviderPath
$config = Join-Path $repo 'config.json'
foreach ($p in $config, (Join-Path $repo 'data')) {
  if (Test-Path -LiteralPath $p) { throw "이미 쓰던 폴더로 보여 돌리지 않습니다(있음: $p). 저장소를 새로 받은 폴더에서 실행하세요." }
}
if (-not (Test-Path -LiteralPath (Join-Path $repo 'web\dist\index.html'))) { throw '먼저 화면을 빌드하세요: npm run build -w web' }
if (-not $LogDir) { $LogDir = Join-Path ([System.IO.Path]::GetTempPath()) "e2e-$Channel-$PID" }
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$LogDir = (Resolve-Path -LiteralPath $LogDir).ProviderPath
$data = Join-Path ([System.IO.Path]::GetTempPath()) "e2e-data-$PID" # 자료 폴더는 올리지 않는 곳에
$version = [string]([System.IO.File]::ReadAllText((Join-Path $repo 'package.json')) | ConvertFrom-Json).version
Set-Location -LiteralPath $repo
# 연도를 하나 더 만들어 데모 상태를 바꾸는 시험(E2E_G3_NEWYEAR=1 일 때만 돈다)이 든 파일. 이름을 적어 두면 새 파일이 빠지므로 찾는다
$newYearSpecs = @(Get-ChildItem -LiteralPath (Join-Path $repo 'e2e') -Filter '*.spec.ts' |
    Where-Object { Select-String -LiteralPath $_.FullName -Pattern 'E2E_G3_NEWYEAR' -SimpleMatch -Quiet } |
    ForEach-Object { "e2e/$($_.Name)" })
$setupSpec = 'e2e/setup.spec.ts'

# 첫 실행 시험만 빈 자료로, 나머지는 새 데모 자료로 서버를 켠다. $Apart: 따로 돌리는 파일
function Invoke-Round([string]$Round, [string[]]$Files, [string]$NewYear, [string[]]$Apart = @()) {
  $env:SEED_DATA_DIR = "$data-$Round"
  if ($Round -eq 'setup') {
    if (Test-Path -LiteralPath $env:SEED_DATA_DIR) { throw '첫 실행 시험에는 새 자료 폴더가 필요합니다.' }
    $env:ADMIN_INITIAL_PASSWORD = $null
    $env:E2E_SETUP = '1'
    $trace = '--trace=off' # 비밀번호를 보낸 요청을 남기지 않는다
  } else {
    $env:E2E_SETUP = $null
    $Apart += $setupSpec
    $trace = '--trace=retain-on-failure'
    $r = Invoke-Program 'node' @('--import', 'tsx', 'seed/seed-demo.ts')
    Check '데모 자료를 만든다' ($r.Code -eq 0) "종료 코드 $($r.Code)"
  }
  [System.IO.File]::WriteAllText($config, (ConvertTo-Json @{ port = $Port; dataDir = $env:SEED_DATA_DIR }), (New-Object System.Text.UTF8Encoding $false))
  $env:NODE_ENV = 'production'
  $server = Start-Process -FilePath 'node' -ArgumentList '--import', 'tsx', 'server/src/index.ts' -WorkingDirectory $repo -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $LogDir "server-$Round.log") -RedirectStandardError (Join-Path $LogDir "server-$Round.err.log")
  $env:NODE_ENV = $null
  try {
    $v = Wait-Health $Port 120
    Check "서버가 v$version 으로 답한다" ($v -eq $version) "답: '$v'"
    if ($v -ne $version) { return }
    $env:E2E_BASE_URL = "http://localhost:$Port"
    $env:E2E_CHANNEL = $Channel
    $env:E2E_SHOT_DIR = Join-Path $LogDir 'shots'
    $env:E2E_G3_NEWYEAR = $NewYear
    $env:PLAYWRIGHT_HTML_OUTPUT_DIR = Join-Path $LogDir "report-$Round"
    $env:PLAYWRIGHT_HTML_OPEN = 'never'
    $json = Join-Path $LogDir "results-$Round.json"
    $env:PLAYWRIGHT_JSON_OUTPUT_FILE = $json
    $a = @('node_modules/@playwright/test/cli.js', 'test') + $Files + @('--workers=1', '--reporter=list,html,json', $trace, '--output', (Join-Path $LogDir "test-results-$Round"))
    $r = Invoke-Program 'node' $a
    Check "e2e 가 모두 통과한다($Channel)" ($r.Code -eq 0) "종료 코드 $($r.Code)"
    # 결과 파일은 node 로 읽는다: 5.1 의 ConvertFrom-Json 은 긴 JSON 을 받지 않을 수 있다
    $c = Invoke-Program 'node' (@('packaging/ci/e2e-count.mjs', $json) + $Apart)
    $count = ($c.Text -split "`n")[0]
    Check "돌려야 할 시험을 모두 돌렸다($count)" ($c.Code -eq 0) $c.Text
  } finally {
    if (-not $server.HasExited) { Stop-Process -Id $server.Id -Force; $null = $server.WaitForExit(10000) }
  }
}

try {
  $files = @($Specs | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
  $all = $files.Count -eq 0
  $firstRun = $all -or $files -contains $setupSpec
  $newYearSpecs = @($newYearSpecs | Where-Object { $all -or $files -contains $_ })
  $files = @($files | Where-Object { $_ -ne $setupSpec -and $newYearSpecs -notcontains $_ })
  if ($all -or $files.Count) {
    Section "e2e $(if ($files.Count) { $files -join ' ' } else { '전체' })" { Invoke-Round 'main' $files '' $newYearSpecs }
  }
  foreach ($spec in $newYearSpecs) {
    Section "e2e 새 연도: $spec" { Invoke-Round ([System.IO.Path]::GetFileName($spec) -replace '\.spec\.ts$', '') @($spec) '1' }
  }
  if ($firstRun) { Section 'e2e 첫 실행' { Invoke-Round 'setup' @($setupSpec) '' } }
} finally {
  if (Test-Path -LiteralPath $config) { Remove-Item -LiteralPath $config -Force }
}
if ((Write-Report "e2e ($Channel)" (Join-Path $LogDir 'e2e-result.md')) -gt 0) { exit 1 }
