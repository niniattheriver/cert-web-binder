// windows-verify.yml(실제 Windows 에서 하는 확인)과 그 스크립트의 약속을 글자로 본다: 손으로 실행하거나 verify/ 브랜치에 올릴
// 때만 돌고, 아무것도 배포하지 않으며, 받아 쓰는 파일은 고정한 주소와 SHA-256 으로만 쓴다. 스크립트의 문법은
// packaging-upgrade-ps1-run.test.ts(pwsh 가 있을 때)가 보고, 실제로 통과하는지는 Windows 러너에서만 알 수 있다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]): string => fs.readFileSync(path.join(repoRoot, ...p), 'utf8').replace(/\r\n/g, '\n');
const workflow = (name: string): string => read('.github', 'workflows', name);
const yml = workflow('windows-verify.yml');
const usesOf = (text: string): string[] => [...text.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map((m) => m[1] ?? '');
const ciDir = path.join(repoRoot, 'packaging', 'ci');

describe('windows-verify.yml', () => {
  it('손으로 실행하거나 verify/ 브랜치에 올릴 때만 돌고, 권한은 읽기만이며, 비밀값도 배포도 없다', () => {
    expect(yml.slice(yml.indexOf('\non:\n') + 5, yml.indexOf('\npermissions:'))).toBe(
      "  workflow_dispatch:\n  push:\n    branches: ['verify/**']\n",
    );
    expect(yml).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(yml.match(/permissions:/g)).toHaveLength(1);
    expect(yml).not.toMatch(/:\s*write\b/);
    expect(yml).not.toMatch(/secrets\.|GITHUB_TOKEN|github\.token|gh release|npm publish/);
  });

  it('이 저장소가 이미 쓰는 액션만 같은 버전으로 쓴다', () => {
    const known = [...usesOf(workflow('ci.yml')), ...usesOf(workflow('release.yml'))];
    const used = [...new Set(usesOf(yml))].sort();
    expect(used).toEqual(['actions/checkout@v4', 'actions/setup-node@v4', 'actions/upload-artifact@v4']);
    for (const u of used) expect(known).toContain(u);
  });

  it('평소의 ci.yml, release.yml 은 이 확인을 부르지 않는다', () => {
    for (const name of ['ci.yml', 'release.yml']) {
      expect(workflow(name)).not.toMatch(/windows-verify|verify-lib|service-test|start-bat-test|e2e-test/);
    }
  });

  it('부르는 스크립트와 인자가 실제로 있다', () => {
    const calls = [...yml.matchAll(/-File (packaging\/ci\/[\w-]+\.ps1)(.*)$/gm)].map((m) => ({ file: m[1] ?? '', args: m[2] ?? '' }));
    expect([...new Set(calls.map((c) => path.basename(c.file)))].sort()).toEqual([
      'e2e-test.ps1',
      'service-test.ps1',
      'smoke-release.ps1',
      'start-bat-test.ps1',
    ]);
    for (const { file, args } of calls) {
      const text = read(...file.split('/'));
      const params = text.slice(text.indexOf('param('), text.indexOf('\n)\n'));
      for (const [, name] of args.matchAll(/ -(\w+)/g)) expect(params, `${file} -${name}`).toContain(`$${name}`);
    }
  });
});

describe('packaging/ci 의 시험 스크립트', () => {
  it('PowerShell 5.1 이 한글을 바로 읽도록 모두 UTF-8 BOM 이다', () => {
    const files = fs.readdirSync(ciDir).filter((f) => f.endsWith('.ps1'));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) expect([...fs.readFileSync(path.join(ciDir, f)).subarray(0, 3)], f).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('WinSW 와 공개된 1.7.1 zip 은 고정한 주소에서 받고 SHA-256 을 확인하며, WinSW 는 설치 안내와 같은 파일이다', () => {
    const text = read('packaging', 'ci', 'service-test.ps1');
    const urls = [...text.matchAll(/https?:\/\/[^\s'"]+/g)].map((m) => m[0]);
    expect(urls).toEqual([
      'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe',
      'https://github.com/niniattheriver/cert-web-binder/releases/download/v$oldVersion/cert-web-binder-$oldVersion-win32-x64.zip',
    ]);
    expect(text).toContain("$oldVersion = '1.7.1'");
    expect(text).toMatch(/Get-Pinned \$winswUrl \$winswSha256 /);
    expect(text).toMatch(/Get-Pinned \$oldUrl \$oldSha256 /);
    const sha = /\$winswSha256 = '([0-9A-F]{64})'/.exec(text)?.[1];
    expect(sha).toBeDefined();
    expect(read('packaging', 'winsw', 'README.md').toUpperCase()).toContain(sha);
    expect(text).toMatch(/\$oldSha256 = '[0-9A-F]{64}'/);
  });

  it('쓰던 설치본이나 자료가 있는 PC 에서는 아무것도 만들기 전에 멈춘다', () => {
    const service = read('packaging', 'ci', 'service-test.ps1');
    const guard = service.indexOf('if (Get-Service -Name $service -ErrorAction SilentlyContinue) { throw');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(service.indexOf('New-Item'));
    const e2e = read('packaging', 'ci', 'e2e-test.ps1');
    const inUse = e2e.indexOf("foreach ($p in $config, (Join-Path $repo 'data'))");
    expect(inUse).toBeGreaterThan(0);
    expect(inUse).toBeLessThan(e2e.indexOf('New-Item'));
  });
});

describe('건너뛴 시험이 통과로 보이지 않게', () => {
  const e2e = read('packaging', 'ci', 'e2e-test.ps1');

  it('새 연도 스위치를 보는 e2e 파일을 찾아서 모두 새 데모 자료로 따로 돌린다', () => {
    const files = fs.readdirSync(path.join(repoRoot, 'e2e'), { recursive: true }).map(String).filter((f) => f.endsWith('.spec.ts'));
    const gated = files.filter((f) => read('e2e', f).includes('E2E_G3_NEWYEAR'));
    expect(gated).toEqual(expect.arrayContaining(['fix-g3-cycle-newyear.spec.ts', 'fix3-w3f-viewer-two-years.spec.ts']));
    // 스크립트가 찾는 자리(e2e 바로 아래)와 글자가 시험 파일의 것과 같다
    expect(gated.filter((f) => path.dirname(f) !== '.')).toEqual([]);
    expect(e2e).toContain("Get-ChildItem -LiteralPath (Join-Path $repo 'e2e') -Filter '*.spec.ts'");
    expect(e2e).toContain("Select-String -LiteralPath $_.FullName -Pattern 'E2E_G3_NEWYEAR' -SimpleMatch -Quiet");
    expect(e2e).toContain('$env:E2E_G3_NEWYEAR = $NewYear');
    // 한 파일이 만든 연도가 다음 파일의 데모 상태를 바꾸지 않게, 파일마다 따로
    expect(e2e).toMatch(/foreach \(\$spec in \$newYearSpecs\) \{\n.*Invoke-Round .+ @\(\$spec\) '1' \}$/m);
    expect(e2e).toContain("Invoke-Round 'main' $files '' $newYearSpecs");
  });

  it('Playwright 가 성공으로 끝나도 돌리지 않은 시험이 있으면 실패로 끝낸다(따로 돌리는 파일의 것은 뺀다)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-e2e-count-'));
    // Playwright 의 JSON 보고서에서 쓰는 만큼: 파일 묶음 > (describe 묶음) > specs > tests[].status
    const spec = (file: string, title: string, status: string) => ({ file, title, tests: [{ status }] });
    const report = (suites: object[]): string => {
      const f = path.join(dir, 'results.json');
      fs.writeFileSync(f, JSON.stringify({ suites }));
      return f;
    };
    const count = (suites: object[], ...apart: string[]) => {
      const r = spawnSync(process.execPath, [path.join(ciDir, 'e2e-count.mjs'), report(suites), ...apart], { encoding: 'utf8' });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const day1 = { file: 'day1.spec.ts', specs: [spec('day1.spec.ts', '가', 'expected')], suites: [{ specs: [spec('day1.spec.ts', '나', 'expected')] }] };
    const gated = { file: 'two.spec.ts', specs: [spec('two.spec.ts', '다', 'skipped'), spec('two.spec.ts', '라', 'skipped')] };
    try {
      expect(count([day1, gated], 'e2e/two.spec.ts')).toEqual({ code: 0, out: '시험 2개 가운데 2개를 돌림\n' });
      const missed = count([day1, gated]);
      expect(missed.code).toBe(1);
      expect(missed.out).toBe('시험 4개 가운데 2개를 돌림\n돌리지 않음: e2e/two.spec.ts 다\n돌리지 않음: e2e/two.spec.ts 라\n');
      // 안쪽 묶음의 시험도 센다
      expect(count([{ ...day1, suites: [{ specs: [spec('day1.spec.ts', '나', 'skipped')] }] }]).code).toBe(1);
      // 실패한 시험은 돌린 시험이다(실패는 Playwright 의 종료 코드로 안다)
      expect(count([{ specs: [spec('day1.spec.ts', '가', 'unexpected')] }]).code).toBe(0);
      expect(count([gated], 'e2e/two.spec.ts').code).toBe(1); // 돌린 것이 하나도 없다
      expect(count([]).code).toBe(1);
      fs.writeFileSync(path.join(dir, 'broken.json'), '{');
      expect(spawnSync(process.execPath, [path.join(ciDir, 'e2e-count.mjs'), path.join(dir, 'broken.json')]).status).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(e2e).toContain("'packaging/ci/e2e-count.mjs', $json) + $Apart");
  });

  it('Windows PowerShell 5.1 시험은 시험 파일이 보는 스위치를 켜고 돌린다(이름이 어긋나면 모두 건너뛰고 통과한다)', () => {
    expect(yml).toMatch(/QAE_PS1_RUN: '1'\n\s+working-directory: server\n\s+run: npx vitest run src\/packaging-upgrade-ps1-run\.test\.ts/);
    expect(read('server', 'src', 'packaging-upgrade-ps1-run.test.ts')).toContain("process.env.QAE_PS1_RUN === '1'");
  });
});
