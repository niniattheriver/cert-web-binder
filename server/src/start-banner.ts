/**
 * 서버 기동 줄: 버전과 어디로 접속하는지 알린다(index.ts 가 listen 뒤 찍는다).
 *
 * - Windows: 실행 창(start-windows.bat)의 도우미가 이 PC 의 브라우저를 열므로 '이 PC에서 열기'를 먼저 보인다.
 * - Linux: 서버에는 보통 화면과 브라우저가 없다. 직원은 각자 PC 의 Chrome, Edge 에서 '같은 내부망에서 열기' 주소로
 *   들어온다. 그래서 내부망 주소를 먼저 보이고, localhost 는 서버 화면에서 직접 열 때만 쓰는 주소로 덧붙인다(LNX-03).
 *   '같은 내부망에서 열기' 이름은 처음 읽어주세요.txt 와 설치 문서가 가리키므로 바꾸지 않는다.
 */
export function startBannerLines(o: { version: string; port: number; lan: string[]; platform: NodeJS.Platform; needsSetup?: boolean }): string[] {
  const lines = [`[우수검사실 신임인증 웹 바인더] v${o.version}`];
  if (o.needsSetup) lines.push('  브라우저에서 관리자 비밀번호를 만드세요.');
  const lanLines = o.lan.map((ip) => `  같은 내부망에서 열기:  http://${ip}:${o.port}`);
  const ipHint = o.platform === 'win32' ? 'ipconfig' : 'hostname -I';
  const noLan = `  (내부망 주소를 찾지 못했습니다. 다른 PC에서 접속하려면 ${ipHint} 명령으로 IP 주소를 확인하세요.)`;
  if (o.platform !== 'linux') {
    lines.push(`  이 PC에서 열기:        http://localhost:${o.port}`);
    lines.push(...(lanLines.length > 0 ? lanLines : [noLan]));
    return lines;
  }
  if (lanLines.length > 0) {
    lines.push(...lanLines);
    lines.push('  직원은 각자 PC의 Chrome이나 Microsoft Edge에서 위 주소로 접속합니다. 이 서버에는 브라우저가 없어도 됩니다.');
  } else {
    lines.push(noLan);
    lines.push(
      `  직원은 각자 PC의 Chrome이나 Microsoft Edge에서 http://<이 서버의 IP 주소>:${o.port} 로 접속합니다. 이 서버에는 브라우저가 없어도 됩니다.`,
    );
  }
  lines.push(`  (이 서버 화면에서 직접 열 때: http://localhost:${o.port})`);
  return lines;
}
