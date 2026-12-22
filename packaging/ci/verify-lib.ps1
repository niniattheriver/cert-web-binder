# windows-verify.yml 의 시험 스크립트(service-test, start-bat-test, e2e-test)가 함께 쓰는 함수. 직접 실행하지 않고 . (점)으로 불러 쓴다.
# Windows PowerShell 5.1 과 PowerShell 7 에서 똑같이 돌게 쓰고, 5.1 이 한글을 바로 읽도록 UTF-8 BOM 으로 둔다.
# 빌드 도구라 zip 의 packaging\ 사본에는 들어가지 않는다(release.mjs 가 ci\ 를 뺀다).
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$ProgressPreference = 'SilentlyContinue' # 5.1 의 진행 막대는 압축 풀기와 내려받기를 몇 배 느리게 한다
# GitHub 러너의 콘솔은 영문(437)이라 그대로 두면 한글 출력이 ? 로 바뀐다. 여기서 켜는 프로그램도 같은 콘솔을 쓴다
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { Write-Host "output encoding: $($_.Exception.Message)" }

$script:results = New-Object System.Collections.Generic.List[object]
$script:startedAt = Get-Date

function Add-Result([string]$Kind, [string]$Name, [string]$Detail) {
  $script:results.Add((New-Object psobject -Property @{ Kind = $Kind; Name = $Name; Detail = ($Detail -replace '\s+', ' ').Trim() }))
}

# 확인 하나. 실패해도 멈추지 않고 적어 둔다
function Check([string]$Name, $Ok, [string]$Detail = '') {
  if ($Ok) {
    Add-Result 'pass' $Name ''
    Write-Host "  [통과] $Name"
  } else {
    Add-Result 'fail' $Name $Detail
    Write-Host "  [실패] $Name  $Detail"
  }
}

# 통과와 실패로 세지 않는 참고 기록
function Note([string]$Text) {
  Add-Result 'note' $Text ''
  Write-Host "  [참고] $Text"
}

# 확인 한 묶음. 안에서 예외가 나면 실패로 적고 다음 묶음으로 간다(한 번 돌려 되도록 많이 알아낸다)
function Section([string]$Name, [scriptblock]$Body) {
  Add-Result 'section' $Name ''
  Write-Host ''
  Write-Host "== $Name (시작 뒤 $([int]((Get-Date) - $script:startedAt).TotalSeconds)초)"
  try { & $Body } catch {
    $at = [System.IO.Path]::GetFileName("$($_.InvocationInfo.ScriptName)")
    Check '이 묶음을 끝까지 진행' $false "$($_.Exception.Message) ($at $($_.InvocationInfo.ScriptLineNumber)행)"
  }
}

# 통과, 실패 목록을 화면, 파일(UTF-8), GitHub 실행 화면의 요약에 적고 실패한 수를 돌려준다
function Write-Report([string]$Title, [string]$File) {
  $bad = @($script:results | Where-Object { $_.Kind -eq 'fail' })
  $good = @($script:results | Where-Object { $_.Kind -eq 'pass' })
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("## ${Title}: 통과 $($good.Count), 실패 $($bad.Count)")
  foreach ($r in $script:results) {
    switch ($r.Kind) {
      'section' { $lines.Add(''); $lines.Add("**$($r.Name)**"); $lines.Add('') }
      'pass' { $lines.Add("- 통과: $($r.Name)") }
      'fail' { $lines.Add("- **실패**: $($r.Name) $($r.Detail)") }
      'note' { $lines.Add("- 참고: $($r.Name)") }
    }
  }
  $text = ($lines -join "`n") + "`n`n"
  Write-Host ''
  Write-Host $text
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($File, $text, $utf8)
  if ($env:GITHUB_STEP_SUMMARY) { [System.IO.File]::AppendAllText($env:GITHUB_STEP_SUMMARY, $text, $utf8) }
  foreach ($r in $bad) { Write-Host "::error::${Title}: $($r.Name) $($r.Detail)" }
  if ($good.Count -eq 0) { return $bad.Count + 1 } # 아무것도 확인하지 못했으면 통과가 아니다
  return $bad.Count
}

# 프로그램을 돌려 화면에 나온 글자(Text)와 종료 코드(Code)를 돌려준다. 5.1 은 Stop 설정에서 stderr 한 줄에도 멈추므로 여기서만 Continue
function Invoke-Program([string]$File, [string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  $lines = @(& $File @Arguments 2>&1 | ForEach-Object { Write-Host "    | $_"; "$_" })
  $code = $LASTEXITCODE
  return New-Object psobject -Property @{ Code = $code; Text = ($lines -join "`n") }
}

# 고정한 주소에서 받고 SHA-256 을 확인한다. 이미 받아 둔 파일(-File)이 있으면 확인만 한다
function Get-Pinned([string]$Url, [string]$Sha256, [string]$File) {
  if (-not (Test-Path -LiteralPath $File)) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $File
  }
  $actual = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
  if ($actual -ne $Sha256) { throw "SHA-256 이 다릅니다: $Url (기대 $Sha256, 실제 $actual)" }
}

# /api/health 가 답하는 버전. 답이 없으면 빈 문자열
function Get-Health([int]$Port) {
  try {
    $r = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
    if ($r.ok -eq $true) { return [string]$r.version }
  } catch { Write-Verbose $_.Exception.Message }
  return ''
}

function Wait-Health([int]$Port, [int]$Seconds) {
  $until = (Get-Date).AddSeconds($Seconds)
  do {
    $v = Get-Health $Port
    if ($v) { return $v }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $until)
  return ''
}

function Invoke-Api([int]$Port, [string]$Method, [string]$Path, $Body, $Web) {
  $a = @{ Method = $Method; Uri = "http://127.0.0.1:$Port$Path"; TimeoutSec = 60; UseBasicParsing = $true }
  if ($null -ne $Body) {
    $a.Body = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Body -Compress))
    $a.ContentType = 'application/json; charset=utf-8'
  }
  if ($null -ne $Web) { $a.WebSession = $Web }
  return Invoke-RestMethod @a
}

# 로그인한 세션. 거절되면 $null
function Connect-App([int]$Port, [string]$User, [string]$Secret) {
  $body = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject @{ username = $User; password = $Secret } -Compress))
  try {
    $null = Invoke-RestMethod -UseBasicParsing -Method Post -Uri "http://127.0.0.1:$Port/api/auth/login" -TimeoutSec 60 `
      -ContentType 'application/json; charset=utf-8' -Body $body -SessionVariable web
    return $web
  } catch {
    Write-Host "    | 로그인되지 않음($User): $($_.Exception.Message)"
    return $null
  }
}
