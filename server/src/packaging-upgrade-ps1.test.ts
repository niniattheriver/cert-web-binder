// packaging/upgrade.ps1 과 WinSW 설정 정적 시험. PowerShell 이 없는 개발 PC 에서도 돌도록 글자와 구조만 본다. 실제로 돌리는
// 시험은 packaging-upgrade-ps1-run.test.ts(pwsh 가 있을 때), Windows 실기 확인은 packaging/ci/service-test.ps1.
//  - WIN-01: 되돌리기는 백업을 옮기지 않고 복사하며, 백업 확인은 서비스를 멈추기 전에 한다
//  - WIN-02: 응답 확인은 이 앱의 ok 와 설치한 버전을 보고, 포트는 서버 규칙(서비스 설정의 PORT > config.json)
//  - WP-03: 실행 안내는 실행 정책을 이 한 번만 푸는 절대 경로 형식(.\upgrade.ps1 은 기본 실행 정책에 막힌다)
//  - WP-01, DOC-03: WinSW 는 실행 파일과 이름이 같은 .xml 을 읽는다
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bytes = fs.readFileSync(path.join(repoRoot, 'packaging', 'upgrade.ps1'));
const src = bytes.toString('utf8').replace(/^\uFEFF/, '');

/** 문자열과 주석을 건너뛰며 (), {}, [] 짝을 맞춰 본다(문법 전체 검사는 아니고 편집 실수를 잡는 정도) */
function bracketProblem(code: string): string | null {
  const close: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
  const stack: Array<{ ch: string; line: number }> = [];
  let i = 0;
  let line = 1;
  const lineAt = (): number => line;
  function dq(): void {
    // 큰따옴표 문자열: 백틱 이스케이프, "" 는 따옴표 하나, $( … ) 안은 다시 코드
    i++;
    while (i < code.length) {
      const c = code[i];
      if (c === '\n') line++;
      if (c === '`') i += 2;
      else if (c === '"' && code[i + 1] === '"') i += 2;
      else if (c === '"') {
        i++;
        return;
      } else if (c === '$' && code[i + 1] === '(') {
        i += 2;
        codeUntil(')');
      } else i++;
    }
    throw new Error(`닫히지 않은 큰따옴표 문자열 (${lineAt()}행 근처)`);
  }
  function sq(): void {
    i++;
    while (i < code.length) {
      if (code[i] === '\n') line++;
      if (code[i] === "'" && code[i + 1] === "'") i += 2;
      else if (code[i] === "'") {
        i++;
        return;
      } else i++;
    }
    throw new Error(`닫히지 않은 작은따옴표 문자열 (${lineAt()}행 근처)`);
  }
  function codeUntil(end: string | null): void {
    const base = stack.length;
    while (i < code.length) {
      const c = code[i] ?? '';
      if (c === '\n') {
        line++;
        i++;
      } else if (c === '`') i += 2;
      else if (c === '#') {
        while (i < code.length && code[i] !== '\n') i++;
      } else if (c === '"') dq();
      else if (c === "'") sq();
      else if (c === '(' || c === '{' || c === '[') {
        stack.push({ ch: c, line });
        i++;
      } else if (c === ')' || c === '}' || c === ']') {
        if (end && c === end && stack.length === base) {
          i++;
          return;
        }
        const top = stack.pop();
        if (!top || top.ch !== close[c]) throw new Error(`${line}행의 '${c}' 짝이 맞지 않음`);
        i++;
      } else i++;
    }
    if (end) throw new Error(`$( 가 닫히지 않음 (${line}행 근처)`);
  }
  try {
    codeUntil(null);
    if (stack.length) return `${stack[stack.length - 1]?.line}행의 '${stack[stack.length - 1]?.ch}' 가 닫히지 않음`;
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** 함수 하나의 본문(다음 최상위 function 이나 주석 머리 전까지) */
function fnBody(name: string): string {
  const start = src.indexOf(`function ${name}`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const next = src.indexOf('\nfunction ', start + 10);
  return src.slice(start, next < 0 ? undefined : next);
}

describe('upgrade.ps1 정적 확인', () => {
  it('UTF-8 BOM 을 지킨다(없으면 PowerShell 5.1 이 한글을 ANSI 로 읽는다), 괄호와 따옴표 짝이 맞는다', () => {
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bracketProblem(src)).toBeNull();
    // 검사기가 실제로 잡는지
    expect(bracketProblem('if ($a) { "x$($b -join \', \')" ')).not.toBeNull();
    expect(bracketProblem('Write-Host "a $($x.y) b" # 주석 ( \n')).toBeNull();
  });

  it('되돌리기: 백업 확인이 서비스 중지보다 먼저, 백업은 옮기지 않고 복사한다(WIN-01)', () => {
    const start = src.indexOf('if ($RollbackFrom) {');
    const end = src.indexOf('# ── 업그레이드');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const rb = src.slice(start, end);
    const stop = rb.indexOf('Stop-AppService');
    expect(stop).toBeGreaterThan(0);
    const before = rb.slice(0, stop);
    expect(before).toContain('$CoreItems');
    expect(before).toMatch(/throw "이 백업에는 되돌릴 파일이 남아 있지 않습니다/);
    expect(before).toMatch(/\$Items -notcontains \$name/); // 기록의 줄이 '상태=항목'이 되어 항목 이름만 떼어 견준다
    expect(rb).not.toContain('Move-Item');
    expect(rb).toContain('Copy-Item -LiteralPath $b -Destination $d -Recurse -Force');
    expect(src).toMatch(/\$CoreItems = @\("server", "web", "node_modules", "package.json"\)/);
  });

  it('새 릴리스에 꼭 있어야 하는 파일의 목록이 upgrade.sh 와 같고, 서비스를 멈추기 전에 본다', () => {
    const sh = fs.readFileSync(path.join(repoRoot, 'packaging', 'upgrade.sh'), 'utf8');
    const inSh = /^RELEASE_FILES=\(([^)]*)\)/m.exec(sh)?.[1]?.split(/\s+/);
    const inPs = /^\$ReleaseFiles = @\(([^)]*)\)/m.exec(src)?.[1]?.split(', ').map((f) => f.slice(1, -1).replaceAll('\\', '/').replace('node.exe', 'node'));
    expect(inSh).toContain('web/dist/index.html');
    expect(inPs).toEqual(inSh);
    const upgrade = src.slice(src.indexOf('# ── 업그레이드'));
    expect(upgrade.indexOf('$lack = $ReleaseFiles')).toBeGreaterThan(0);
    expect(upgrade.indexOf('$lack = $ReleaseFiles')).toBeLessThan(upgrade.indexOf('Stop-AppService'));
    // Windows 실기 시험이 만드는 가짜 새 버전도 이 목록을 갖춘다(빠지면 켜 보기도 전에 거절된다)
    const ci = fs.readFileSync(path.join(repoRoot, 'packaging', 'ci', 'service-test.ps1'), 'utf8');
    for (const f of inPs ?? []) expect(ci).toContain(`'${f.replace(/node$/, 'node.exe').replaceAll('/', '\\')}`);
  });

  it('자료 폴더가 바꾸는 곳과 겹치는지는 업그레이드와 되돌리기로 갈라지기 전에 보고, 안내는 upgrade.sh 와 같다', () => {
    const check = src.indexOf('\nAssert-DataDirApart\n');
    expect(check).toBeGreaterThan(src.indexOf('\n$dataDir = Get-DataDir\n'));
    expect(check).toBeLessThan(src.indexOf('if ($RollbackFrom) {\n  # ── 되돌리기'));
    const sh = fs.readFileSync(path.join(repoRoot, 'packaging', 'upgrade.sh'), 'utf8');
    for (const code of [src, sh]) {
      expect(code).toContain('자료 폴더가 업그레이드로 바꾸거나 치우는 곳과 겹쳐서 멈췄습니다. 이대로 하면 자료가 함께 옮겨지거나 지워집니다. 설치 폴더는 바꾸지 않았습니다.');
      expect(code).toContain('app.db, app.db-wal, app.db-shm, files, backups, session-secret.txt, initial-admin-password.txt');
      expect(code).toContain('의 dataDir 을 바꿉니다:');
      // 되돌릴 백업에 자료가 묻혀 있을 때(1.7.1 까지의 스크립트로 올린 곳)
      expect(code).toContain('업그레이드한 뒤의 자료를 따로 둡니다: ');
      expect(code).toContain('업그레이드 전의 자료는 배포 파일과 함께 백업으로 옮겨져 있습니다. 꺼내 옵니다(새 버전에서도 그대로 보입니다): ');
    }
  });

  it('백업의 기록: 옮기기 전에 디스크에 적고 옮긴 뒤에 다시 적으며, 끝까지 바꿨다는 줄은 다 바꾼 뒤 켜기 전에 적는다', () => {
    expect(fnBody('Write-Note')).toContain('$f.Flush($true)');
    const inOrder = (code: string, parts: string[]): void => {
      const at = parts.map((x) => code.indexOf(x));
      expect(at).not.toContain(-1);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    };
    inOrder(fnBody('Move-Aside'), ['Write-Note $listTo "moving=$name"', 'Move-Retry $Path $Keep', '$moves.Add(', 'Write-Note $listTo "kept=$name"']);
    inOrder(fnBody('Undo-Moves'), ['Write-Note $listTo "moving=', 'Move-Retry $m.Keep $m.Path']);
    inOrder(src.slice(src.indexOf('# ── 업그레이드')), [
      'Write-Note $listTo "data-dir=$(Get-RealPath $dataDir)"',
      'Suspend-Runtime (',
      'Move-Retry $copying (Join-Path $backup "data")',
      'Write-Note $listTo "kept=data"',
      'Move-Aside $d',
      '-Destination (Join-Path $InstallRoot "runtime")',
      'Write-Note $listTo "complete=',
      'Start-AppAndWait',
    ]);
    // 되돌리기: 확인이 다 끝나고 서비스가 멈춘 뒤에야 시작했다고 적는다(멈추지 못한 되돌리기가 다음 업그레이드를 막지 않게)
    inOrder(src.slice(src.indexOf('if ($RollbackFrom) {'), src.indexOf('# ── 업그레이드')), [
      '$recorded -ne $nowData',
      'Stop-AppService',
      'Assert-NothingAnswers',
      'Write-Note $record "rolling-back=',
      'Suspend-Runtime (',
      'Write-Note $record "rolled-back=',
      'Start-AppAndWait',
    ]);
  });

  it('기록의 이름과 줄, 거절하는 이유가 upgrade.sh 와 같다', () => {
    const sh = fs.readFileSync(path.join(repoRoot, 'packaging', 'upgrade.sh'), 'utf8');
    const same = [
      '"upgrade-journal.txt"',
      '"upgrade-items.txt"',
      ...['data-dir=<자료 폴더>', 'moving=<항목>', 'kept=<항목>', 'new=<항목>', 'complete=<버전>', 'rolling-back=<시각>', 'rolled-back=<시각>'],
      '^(moving|new|complete|rolling-back|rolled-back)=',
      '끊긴 업그레이드를 되돌리는 데 이미 쓴 백업이라 다시 쓰지 않습니다(지금 설치본과 짝이 맞지 않을 수 있음)',
      '이 백업에는 되돌릴 파일이 남아 있지 않습니다(없음: ',
      '옮기다 끊긴 항목이 설치 폴더와 백업 두 곳에 다 있거나 아무 데도 없어 어느 것이 온전한지 알 수 없습니다: ',
      '온전하지 않은 쪽을 지우지 말고 이름을 바꿔 둔 뒤 다시 실행하세요.',
      '이 백업에는 자료 폴더의 기록이 없어 멈췄습니다(1.7.1 이하의 스크립트가 남긴 백업). DB 사본을 되돌려 놓을 곳이 맞는지 확인이 필요합니다.',
      '업그레이드할 때의 자료가 이 폴더에 있으면(그대로 뒀거나 폴더째 옮겼으면) 아래 명령으로 적어 넣은 뒤 다시 실행하세요.',
      '업그레이드할 때와 지금의 자료 폴더가 달라 멈췄습니다. 이대로 되돌리면 다른 자료의 DB 를 덮어쓸 수 있습니다.',
      '앞선 업그레이드나 되돌리기가 도중에 끊긴 설치 폴더입니다. 먼저 아래 명령으로 되돌린 뒤 다시 실행하세요(DB 도 그 업그레이드 직전으로 돌아갑니다):',
      '끊긴 뒤에 웹 바인더를 켜서 자료를 입력해 왔으면 되돌리지 말고, 이 백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 실행하세요: ',
      '앞선 업그레이드가 도중에 끊긴 설치 폴더입니다. 아래 백업 폴더에 있는 것(data 는 빼고)으로 설치 폴더의 같은 이름을 바꿔 넣은 뒤 다시 실행하세요:',
    ];
    for (const text of same) {
      expect(src, text).toContain(text);
      expect(sh, text).toContain(text);
    }
  });

  it('응답 확인: 서비스 설정의 PORT > config.json, 이 앱의 ok 와 설치한 버전(WIN-02)', () => {
    const wait = fnBody('Start-AppAndWait');
    expect(wait).toContain('$port = Get-ServicePort');
    expect(wait).toContain('$want = Get-InstalledVersion');
    expect(wait).toMatch(/\$h\.ok -eq \$true -and \(-not \$want -or \$h\.version -eq \$want\)/);
    expect(wait).not.toMatch(/if \(\$r\.StatusCode -eq 200\) \{ return \$true \}/);
    const port = fnBody('Get-ServicePort');
    expect(port).toContain('[System.IO.Path]::ChangeExtension($svc, ".xml")');
    expect(port).toContain('SelectNodes("/service/env")');
    expect(port).toContain('GetAttribute("name") -eq "PORT"');
    expect(port.indexOf('"PORT"')).toBeLessThan(port.indexOf('Get-ConfigValue "port"'));
    expect(fnBody('Get-InstalledVersion')).toContain('"server\\package.json"');
  });

  it('서비스 프로그램의 출력을 화면이나 변수로 보낸다: 함수의 반환값에 섞이면 응답이 없어도 완료로 읽힌다(WIN-03)', () => {
    const calls = src.split('\n').filter((l) => !l.trimStart().startsWith('#') && l.includes('& $svc'));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const l of calls) expect(l).toMatch(/& \$svc \w+ (\| Out-Host$|2>&1 \| Out-String\)$)/);
  });

  it('새 릴리스를 %TEMP% 에 풀지 않는다: 짧은 한글 계정 이름에서는 PowerShell 이 그 폴더를 지우거나 옮기지 못한다(WIN-04)', () => {
    expect(src).not.toMatch(/\$env:TE?MP\b|GetTempPath/i);
    expect(src).toContain('$work = Join-Path $InstallRoot "_upgrade_work_$stamp"');
  });

  it('실행 엔진(runtime)을 먼저 치우고 파일과 DB 를 바꾼 뒤 맨 나중에 넣는다: 그 사이에 서버가 뜨지 못한다(WIN-05)', () => {
    const upgrade = src.slice(src.indexOf('# ── 업그레이드'));
    const rollback = src.slice(src.indexOf('if ($RollbackFrom) {'), src.indexOf('# ── 업그레이드'));
    for (const flow of [upgrade, rollback]) {
      const park = flow.indexOf('Suspend-Runtime (');
      const items = flow.indexOf('foreach ($item in (');
      const db = flow.indexOf('foreach ($f in $DbFiles)');
      const runtime = flow.indexOf('-Destination (Join-Path $InstallRoot "runtime")');
      expect(park).toBeGreaterThan(flow.indexOf('Stop-AppService'));
      expect(Math.min(items, db)).toBeGreaterThan(park);
      expect(runtime).toBeGreaterThan(Math.max(items, db));
      expect(flow.indexOf('Start-AppAndWait')).toBeGreaterThan(runtime);
    }
  });

  it('실행 안내: 실행 정책을 이 한 번만 풀고 절대 경로로 부른다(WP-03)', () => {
    expect(src).not.toMatch(/\.\\upgrade\.ps1/);
    expect(src).toContain('powershell -NoProfile -ExecutionPolicy Bypass -File C:\\qaevidence\\packaging\\upgrade.ps1');
    expect(src).toContain('Unblock-File');
    expect(src).toContain('-File `"$PSCommandPath`" -InstallRoot');
  });
});

describe('WinSW 설정 파일 이름(WP-01, DOC-03)', () => {
  it('실행 파일 이름(-ServiceExe 기본값)과 같은 이름의 .xml 을 두고, 안내도 그 이름으로 복사한다', () => {
    const exe = /\[string\]\$ServiceExe = "([^"]+)"/.exec(src)?.[1];
    expect(exe).toBe('qaevidence-service.exe');
    const xml = (exe ?? '').replace(/\.exe$/, '.xml');
    expect(fs.existsSync(path.join(repoRoot, 'packaging', 'winsw', xml))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'packaging', 'winsw', 'qaevidence.xml'))).toBe(false);
    const readme = fs.readFileSync(path.join(repoRoot, 'packaging', 'winsw', 'README.md'), 'utf8');
    expect(readme).toContain(`copy packaging\\winsw\\${xml} ${xml}`);
    expect(readme).not.toMatch(/qaevidence\.xml/);
    expect(fs.readFileSync(path.join(repoRoot, 'packaging', 'README.md'), 'utf8')).toContain(`winsw/${xml}`);
  });
});

describe('릴리스 기동 시험 packaging/ci/smoke-release.ps1 정적 확인', () => {
  const psBytes = fs.readFileSync(path.join(repoRoot, 'packaging', 'ci', 'smoke-release.ps1'));
  const ps = psBytes.toString('utf8').replace(/^\uFEFF/, '');

  it('UTF-8 BOM, 괄호와 따옴표 짝, 한글은 주석에만(문자열은 코드 값으로 만든다)', () => {
    expect([...psBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bracketProblem(ps)).toBeNull();
    const nonAsciiCode = ps
      .split('\n')
      .map((l, i) => ({ code: l.trimStart().startsWith('#') ? '' : l.split(' # ')[0]!, n: i + 1 }))
      .filter((x) => /[^\x00-\x7f]/.test(x.code));
    expect(nonAsciiCode).toEqual([]);
    // 코드 값이 실제로 그 이름이다
    const k = (codes: number[]) => String.fromCharCode(...codes);
    expect(k([0xcc98, 0xc74c, 0x20, 0xc77d, 0xc5b4, 0xc8fc, 0xc138, 0xc694]) + '.txt').toBe('처음 읽어주세요.txt');
    expect(ps).toContain('K 0xCC98, 0xC74C, 0x20, 0xC77D, 0xC5B4, 0xC8FC, 0xC138, 0xC694');
    expect(k([0xc124, 0xce58, 0x20, 0xc2dc, 0xd5d8, 0x20, 0xd3f4, 0xb354])).toBe('설치 시험 폴더');
    expect(ps).toContain('K 0xC124, 0xCE58, 0x20, 0xC2DC, 0xD5D8, 0x20, 0xD3F4, 0xB354');
  });

  it('동봉 실행 엔진으로 띄우고, health 버전, 로그인, 비밀번호 변경, 읽기 API, 실패 시 로그를 본다', () => {
    expect(ps).toContain("Join-Path $root 'runtime\\node.exe'");
    expect(ps).toContain('$health.version -ne $version');
    expect(ps).toContain('/api/auth/login');
    expect(ps).toContain('/api/auth/change-password');
    expect(ps).toContain('/api/me');
    expect(ps).toContain('/api/admin/status');
    expect(ps).toMatch(/AddSeconds\(90\)/);
    expect(ps).toMatch(/finally \{[\s\S]*Stop-Process -Id \$proc\.Id[\s\S]*Get-Content -LiteralPath \$log/);
    expect(ps).toMatch(/if \(-not \$ok\) \{ exit 1 \}\s*$/);
  });
});
