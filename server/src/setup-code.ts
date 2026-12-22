// 다른 PC에서 처음 관리자를 만들 때 쓰는 일회용 설치 번호
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 0, O, 1, I 제외

export function setupCodeFile(dataDir: string): string {
  return path.join(dataDir, 'setup-code.txt');
}

function readCode(file: string): string | null {
  try {
    const code = fs.readFileSync(file, 'utf8').trim();
    return /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

export function ensureSetupCode(file: string): void {
  // 두 번 켜거나 설정 전에 다시 시작해도 먼저 만든 파일을 덮어쓰지 않는다.
  const group = () => Array.from({ length: 4 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
  try {
    fs.writeFileSync(file, group() + '-' + group() + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const code = readCode(file);
  if (!code) {
    console.warn(`[초기 설정] 설치 번호를 읽을 수 없습니다. 서버 PC에서 직접 설정하거나 ${file} 파일을 지우고 다시 시작하세요.`);
    return;
  }
  // 서비스의 표준 출력은 로그로 남는다. 번호는 사람이 보는 실행 창에만 보인다.
  if (process.stdout.isTTY) console.log(`[초기 설정] 다른 PC에서 열 때 쓰는 설치 번호: ${code}`);
  console.log(`[초기 설정] 다른 PC에서 열 때 쓰는 설치 번호는 ${file} 파일에 있습니다.`);
}

export function verifySetupCode(file: string, input: string): boolean {
  // 기동 때 읽은 값은 보관하지 않는다. 파일이 없거나 손상되면 번호로 설정할 수 없다.
  const code = readCode(file);
  if (!code) return false;
  const entered = input.toUpperCase().replace(/\s/g, '').replace(/^(.{4})(.{4})$/, '$1-$2');
  const bytes = Buffer.from(entered);
  return bytes.length === code.length && crypto.timingSafeEqual(bytes, Buffer.from(code));
}

export function removeSetupCode(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    console.warn(`[안내] 설치 번호 파일을 지우지 못했습니다. 직접 지워 주세요: ${file}`);
  }
}
