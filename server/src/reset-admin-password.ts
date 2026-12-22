/**
 * 서버 PC에서 관리자 비밀번호 다시 만들기. 설치 폴더의 bat 또는 sh 파일로 실행한다.
 * 자동 실행: node --import tsx server/src/reset-admin-password.ts --user 아이디 --password-stdin
 * 아이디를 생략하면 admin. 새 비밀번호는 UTF-8 한 줄을 표준 입력으로 보내고 입력을 닫는다.
 * 명령줄 인수나 환경변수로 비밀번호를 받지 않는다.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { dataDir, isPermissionError, servicePermissionHint } from './config.js';
import { initialAdminPasswordFile } from './db/bootstrap.js';
import { corruptDbMessage } from './db/open-failure.js';
import { deleteInitialAdminPasswordFile, listAdmins, ResetError, resetAdminPassword, selectAdmin } from './db/password.js';
import { removeSetupCode, setupCodeFile } from './setup-code.js';

const dbFile = path.join(dataDir, 'app.db');

function options() {
  try {
    return parseArgs({ options: { user: { type: 'string' }, 'password-stdin': { type: 'boolean' } } }).values;
  } catch {
    // 잘못 넘긴 인수에 비밀번호가 있을 수 있어 원문은 출력하지 않는다.
    throw new ResetError('실행 방법을 확인해 주세요. 자동으로 실행하려면 --user 아이디 --password-stdin을 사용하세요.');
  }
}

async function passwordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new ResetError('직접 입력할 때는 --password-stdin을 빼고 실행해 주세요.');
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    text += chunk;
    if (text.length > 202) throw new ResetError('비밀번호는 8자 이상 200자 이하로 한 줄만 보내 주세요.');
  }
  const password = text.replace(/\r?\n$/, '');
  if (/[\r\n\u0000\uFFFD]/.test(password)) throw new ResetError('비밀번호는 UTF-8 한 줄로 보내 주세요.');
  return password;
}

async function ask(db: Database.Database, username?: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ResetError('실행 창에서 직접 입력해 주세요. 자동으로 실행할 때는 --password-stdin을 사용하세요.');
  }
  const admins = listAdmins(db);
  if (admins.length) {
    console.log('관리자 계정 목록(아이디, 이름, 활성 여부, 만료 여부)');
    for (const a of admins) {
      const name = a.displayName.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
      console.log(`  ${a.username}, ${name}, ${a.active ? '활성' : '비활성'}, ${a.expired ? '만료됨' : '만료되지 않음'}`);
    }
  }

  // 터미널의 자체 표시를 끄고 아이디만 표시한다. 비밀번호는 입력 기록에도 남기지 않는다.
  let hidden = !admins.length || username !== undefined;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0, prompt: '' });
  // 여러 줄을 한 번에 붙여 넣어도 아이디 다음 줄부터 바로 가린다.
  rl.once('line', () => { hidden = true; });
  rl.on('SIGINT', () => rl.close());
  const lines = rl[Symbol.asyncIterator]();
  async function question(prompt: string): Promise<string> {
    process.stdout.write(prompt);
    const line = await lines.next();
    if (line.done) throw new ResetError('입력을 취소했습니다.');
    return line.value;
  }
  try {
    if (!hidden) {
      username = (await question('비밀번호를 바꿀 아이디를 입력하세요(그냥 Enter를 누르면 admin): ')).trim() || 'admin';
    }
    const target = selectAdmin(db, username ?? 'admin');
    if (target.id === null) console.log('관리자가 없어 admin 계정을 새로 만듭니다.');
    else {
      console.log(`비밀번호를 바꾸면 ${target.username} 계정으로 로그인한 모든 PC에서 로그아웃됩니다.`);
      console.log('비활성 계정은 다시 활성화하고 이미 지난 만료일은 지웁니다.');
    }
    const password = await question('새 비밀번호를 입력하세요(8자 이상 200자 이하, 화면에 표시되지 않습니다): ');
    const confirm = await question('\n같은 비밀번호를 한 번 더 입력하세요: ');
    if (password !== confirm) throw new ResetError('비밀번호가 서로 다릅니다. 처음부터 다시 실행해 주세요.');
    return { target, password };
  } finally {
    rl.close();
    console.log();
  }
}

async function main() {
  const args = options();
  // 경로를 잘못 지정했을 때 빈 DB에 계정을 만들지 않는다. 설치와 마이그레이션은 서버에서만 한다.
  fs.accessSync(dbFile, fs.constants.R_OK | fs.constants.W_OK);
  const db = new Database(dbFile, { fileMustExist: true, timeout: 5000 });
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    const { target, password } = args['password-stdin']
      ? { target: selectAdmin(db, args.user ?? 'admin'), password: await passwordFromStdin() }
      : await ask(db, args.user);
    resetAdminPassword(db, target, password);
    if (target.username === 'admin') {
      deleteInitialAdminPasswordFile(initialAdminPasswordFile(dataDir));
      removeSetupCode(setupCodeFile(dataDir));
    }
    console.log(`${target.username} 계정의 비밀번호를 새로 만들었습니다. 새 비밀번호로 로그인하세요.`);
  } finally {
    db.close();
  }
}

function failureMessage(err: unknown): string {
  if (err instanceof ResetError) return err.message;
  const code = (err as NodeJS.ErrnoException).code ?? '';
  if (code === 'ENOENT') return `자료 파일(${dbFile})이 없습니다. 설치 폴더와 config.json의 dataDir을 확인해 주세요.`;
  if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return '다른 작업이 자료를 저장하고 있습니다. 잠시 후 다시 실행해 주세요.';
  if (isPermissionError(err) || /^SQLITE_(CANTOPEN|READONLY|PERM|IOERR)/.test(code)) {
    return `자료 폴더(${dataDir})를 열거나 쓸 수 없습니다. ${servicePermissionHint()}`;
  }
  return corruptDbMessage(err, dbFile) ?? '자료를 읽거나 저장하지 못했습니다. 자료 폴더와 남은 저장 공간을 확인해 주세요.';
}

main().catch((err) => {
  console.error(`[비밀번호 변경 실패] ${failureMessage(err)}`);
  process.exitCode = 1;
});
