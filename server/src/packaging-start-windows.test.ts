// packaging/start-windows.bat 정적 시험(개발 PC 와 Linux CI 에서는 bat 을 실행할 수 없어 글자로 검사한다. 실제 Windows 에서는
// windows-verify.yml 의 packaging/ci/start-bat-test.ps1 이 창에 보이는 글자까지 확인한다).
//  - WIN-02, WP-06: 주소를 http://localhost:8080 으로 고정해 찍지 않는다(포트는 config.json 이나 PORT 로 바뀐다).
//    대신 서버 기동 줄의 '이 PC에서 열기'를 가리키므로, 그 이름이 실제 기동 줄(start-banner.ts)과 같은지도 본다.
//  - 한글 echo 가 깨지지 않게 CP949 와 CRLF 를 지킨다(UTF-8 로 저장하면 cmd 창에서 깨진다).
//  - WIN-09: 창의 코드 페이지를 949 로 맞추고(영문 Windows, UTF-8 로 바꾼 Windows), 다 풀지 않은 폴더와 네트워크 폴더를 알린다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { startBannerLines } from './start-banner.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bytes = fs.readFileSync(path.join(repoRoot, 'packaging', 'start-windows.bat'));
const text = new TextDecoder('euc-kr', { fatal: true }).decode(bytes); // WHATWG 의 euc-kr 은 CP949(UHC)
const lines = text.split('\r\n');
const echoes = lines.filter((l) => /^\s*echo\b/i.test(l));

describe('start-windows.bat', () => {
  it('CP949 로 저장되어 있고(UTF-8 이 아님) 줄바꿈은 모두 CRLF', () => {
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toThrow();
    expect(text).toMatch(/[가-힣]/);
    expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('고정 주소(8080, localhost)를 찍지 않고 서버의 "이 PC에서 열기" 줄을 가리킨다', () => {
    expect(echoes.length).toBeGreaterThan(5);
    for (const l of echoes) {
      expect(l).not.toContain('8080');
      expect(l).not.toContain('localhost');
    }
    const label = '이 PC에서 열기';
    expect(echoes.some((l) => l.includes(`"${label}"`))).toBe(true);
    // 서버가 Windows 에서 실제로 찍는 줄에 같은 이름이 있어야 안내가 맞다
    expect(startBannerLines({ version: '0.0.0', port: 8080, lan: [], platform: 'win32' }).join('\n')).toContain(`${label}:`);
  });

  it('괄호 블록 안의 echo 는 닫는 괄호를 ^) 로 막는다(안 막으면 블록이 거기서 끝난다)', () => {
    let depth = 0;
    for (const l of lines) {
      const t = l.trim();
      if (depth > 0 && /^echo\b/i.test(t)) expect(t.replace(/\^\)/g, '')).not.toContain(')');
      if (/\($/.test(t)) depth++;
      if (t === ')') depth--;
    }
    expect(depth).toBe(0);
  });

  it('첫 한글 줄보다 먼저 창의 코드 페이지를 949 로 바꾼다: 영문 Windows 나 UTF-8 로 바꾼 Windows 에서도 한글이 보인다', () => {
    const chcp = lines.findIndex((l) => /^chcp 949 >nul 2>nul$/.test(l));
    const korean = lines.findIndex((l) => /[^\x00-\x7f]/.test(l));
    expect(chcp).toBeGreaterThanOrEqual(0);
    expect(chcp).toBeLessThan(korean);
  });

  it('압축을 다 풀지 않았거나 네트워크 폴더면, PC 에 Node 가 있어도 서버를 켜지 않고 알린다', () => {
    const cd = lines.findIndex((l) => l.startsWith('cd /d "%~dp0"'));
    const check = lines.findIndex((l) => l === 'if not exist "server\\src\\index.ts" goto incomplete');
    const node = lines.findIndex((l) => l.startsWith('where node'));
    expect(check).toBeGreaterThan(cd);
    expect(check).toBeLessThan(node);
    expect(lines).toContain('if not exist "node_modules\\tsx\\package.json" goto incomplete');
    const block = lines.slice(lines.indexOf(':incomplete'), lines.indexOf(':run'));
    expect(block.join('\n')).toMatch(/모두 압축 풀기[\s\S]*네트워크 폴더/);
  });

  it('안내 문단은 goto 로 가고 pause, exit /b 1 로 끝난다: 괄호 블록을 쓰지 않아 글의 괄호가 흐름을 바꾸지 않는다', () => {
    expect(lines.filter((l) => /\($/.test(l.trim()) || l.trim() === ')')).toEqual([]);
    const labels = lines.filter((l) => l.startsWith(':'));
    expect(labels).toEqual([':noengine', ':incomplete', ':run']);
    for (const l of lines) {
      const m = /\bgoto (\w+)$/.exec(l);
      if (m) expect(labels).toContain(`:${m[1]}`);
    }
    for (const label of [':noengine', ':incomplete']) {
      const from = lines.indexOf(label);
      const to = lines.findIndex((l, i) => i > from && l.startsWith(':'));
      expect(lines.slice(to - 2, to)).toEqual(['pause', 'exit /b 1']);
      expect(['goto run', 'exit /b 1']).toContain(lines[from - 1]); // 앞의 흐름이 안내로 흘러들지 않는다
    }
  });

  it('서버를 켜기 전에, 창 안을 눌러 글자가 선택되면 서버가 멈출 수 있고 Esc 로 푼다고 알린다(빠른 편집 모드)', () => {
    const hint = lines.findIndex((l) => /^echo\b/.test(l) && l.includes('마우스로 누르면') && l.includes('Esc'));
    expect(hint).toBeGreaterThan(lines.indexOf(':run'));
    expect(hint).toBeLessThan(lines.findIndex((l) => l.includes('server/src/index.ts')));
  });

  it('도우미를 먼저 백그라운드로 띄우고 서버를 앞에서 실행한다', () => {
    const helper = lines.findIndex((l) => l.includes('packaging\\open-when-ready.mjs'));
    const server = lines.findIndex((l) => l.includes('server/src/index.ts'));
    expect(helper).toBeGreaterThan(0);
    expect(lines[helper]).toMatch(/^start "" \/b /);
    expect(server).toBeGreaterThan(helper);
  });
});
