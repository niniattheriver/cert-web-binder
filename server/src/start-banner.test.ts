// 기동 줄이 Linux 관리자에게 서버에서 브라우저를 열라고 하지 않는지(LNX-03).
// Linux 서버에는 보통 브라우저가 없다. 직원은 각자 PC 에서 '같은 내부망에서 열기' 주소로 들어온다.
// Windows 는 실행 창의 도우미가 이 PC 의 브라우저를 열므로 예전 안내 그대로다.
import { describe, expect, it } from 'vitest';
import { startBannerLines } from './start-banner.js';

describe('기동 줄', () => {
  it.each(['win32', 'linux'] as const)('%s에서 처음 설정할 때만 비밀번호 만들기를 안내한다', (platform) => {
    const options = { version: '1.7.2', port: 8301, lan: [], platform };
    const hint = '브라우저에서 관리자 비밀번호를 만드세요';
    expect(startBannerLines({ ...options, needsSetup: true }).join('\n')).toContain(hint);
    expect(startBannerLines(options).join('\n')).not.toContain(hint);
  });

  it('Linux: 내부망 주소를 먼저 보이고, 서버에 브라우저가 없어도 된다고 알린다. localhost 는 서버 화면에서 열 때만', () => {
    const lines = startBannerLines({ version: '1.7.2', port: 8090, lan: ['10.1.2.3'], platform: 'linux' });
    expect(lines[0]).toBe('[우수검사실 신임인증 웹 바인더] v1.7.2');
    expect(lines[1]).toContain('같은 내부망에서 열기:');
    expect(lines[1]).toContain('http://10.1.2.3:8090');
    const text = lines.join('\n');
    expect(text).toContain('이 서버에는 브라우저가 없어도 됩니다');
    expect(text).not.toContain('이 PC에서 열기');
    const local = lines.findIndex((l) => l.includes('http://localhost:8090'));
    expect(local).toBeGreaterThan(1);
    expect(lines[local]).toContain('이 서버 화면에서 직접 열 때');
  });

  it('Linux, 내부망 주소를 못 찾음: hostname -I 로 찾은 주소와 포트로 접속하라고 알린다', () => {
    const text = startBannerLines({ version: '1.7.2', port: 8080, lan: [], platform: 'linux' }).join('\n');
    expect(text).toContain('hostname -I');
    expect(text).toContain(':8080');
    expect(text).toContain('이 서버에는 브라우저가 없어도 됩니다');
    expect(text).not.toContain('이 PC에서 열기');
  });

  it('Windows: 예전처럼 이 PC 주소와 내부망 주소(도우미가 이 PC 의 브라우저를 연다)', () => {
    expect(startBannerLines({ version: '1.7.2', port: 8080, lan: ['192.168.0.7'], platform: 'win32' })).toEqual([
      '[우수검사실 신임인증 웹 바인더] v1.7.2',
      '  이 PC에서 열기:        http://localhost:8080',
      '  같은 내부망에서 열기:  http://192.168.0.7:8080',
    ]);
    expect(startBannerLines({ version: '1.7.2', port: 8080, lan: [], platform: 'win32' })[2]).toContain('ipconfig');
  });
});
