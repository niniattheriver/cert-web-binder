/**
 * 첫 설치 연습 자료와 근거자료 선택 삭제. 화면 빌드 뒤 데모 서버(E2E_BASE_URL)와 함께 실행한다.
 * 첫 설치는 배포본에 실을 파일로 따로 띄운다. 데모 서버의 기존 문항과 근거는 건드리지 않는다.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { copyPracticeMaterials } from '../packaging/release-lib.mjs';
import { login } from './fix3-w3c-cycle-helpers';

interface Fresh { origin: string; password: string }

const test = base.extend<{ fresh: Fresh }>({
  fresh: async ({}, use) => {
    const root = fs.realpathSync(process.cwd());
    const dir = fs.mkdtempSync(path.join(root, '.practice-e2e-'));
    const port = Number(process.env.E2E_PRACTICE_PORT || 8348);
    const password = randomUUID();
    try {
      for (const file of ['server/src', 'server/package.json', 'web/dist']) {
        fs.cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
      }
      copyPracticeMaterials(root, dir);
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, dataDir: './data' }));
      const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
        cwd: dir,
        windowsHide: true,
        env: { ...process.env, NODE_ENV: 'production', PORT: String(port), ADMIN_INITIAL_PASSWORD: password },
      });
      try {
        // 다른 서버가 포트를 쓰고 있으면 접속하지 않는다. 이 서버의 기동 완료 줄을 기다린다.
        let log = '';
        server.stdout.on('data', (s) => { log += s; });
        server.stderr.on('data', (s) => { log += s; });
        await expect.poll(() => log, { timeout: 30_000 }).toContain('[db]');
        await use({ origin: `http://localhost:${port}`, password });
      } finally {
        if (server.exitCode === null && server.signalCode === null) {
          const closed = once(server, 'close');
          server.kill();
          await closed;
        }
      }
    } finally {
      if (path.dirname(fs.realpathSync(dir)) !== root) throw new Error('임시 설치 경로를 확인하세요.');
      fs.rmSync(dir, { recursive: true, maxRetries: 5 });
    }
  },
});

async function confirmDelete(button: Locator, accept: boolean) {
  const [message] = await Promise.all([
    button.page().waitForEvent('dialog').then(async (dialog) => {
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      return dialog.message();
    }),
    button.click(),
  ]);
  return message;
}

const removePractice = (page: Page) => page.getByRole('button', { name: '연습 자료 지우기' });
const removeSelected = (page: Page) => page.getByRole('button', { name: /선택 삭제/ });
const note = (title: string) => ({ name: `${title}.txt`, mimeType: 'text/plain', buffer: Buffer.from(title) });

async function openPractice(page: Page, fresh: Fresh) {
  await page.goto(fresh.origin);
  await page.getByLabel('아이디').fill('admin');
  await page.getByLabel('비밀번호').fill(fresh.password);
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(removePractice(page)).toBeVisible();
}

test('첫 설치 관리자가 연습 문항과 연결된 지침서를 열고, 직접 올린 자료만 남긴다', async ({ page, fresh }) => {
  await openPractice(page, fresh);
  await expect(page.locator('body')).toContainText('연습용 예시');
  await expect(page.locator('body')).toContainText(/가상\s*기관/);
  await page.getByRole('link', { name: '연습 문항 열기', exact: true }).click();
  const question = page.locator('.qrow-body', { hasText: '50.010.010' });
  await expect(question).toContainText('연습용 예시');
  await question.click();
  await expect(page.locator('.evd-source')).toContainText(/연습용 예시.*개인정보 처리지침/);
  await expect(page.locator('.evd-quote')).toContainText('개인정보 보호책임자');
  await expect(page.locator('.textLayer span').first()).toBeAttached({ timeout: 15_000 });

  await page.goto(`${fresh.origin}/docs`);
  const examples = page.locator('.doclib-row', { hasText: '연습용 예시' });
  await expect(examples).toHaveCount(2);
  await examples.filter({ hasText: '개인정보 처리지침' }).getByRole('checkbox').check();
  const preview = await confirmDelete(removeSelected(page), false);
  expect(preview).toContain('문항 3개에 연결된 근거 3건');
  await expect(examples).toHaveCount(2);
  await page.locator('.doclib-drop input[type=file]').setInputFiles(note('직접 올린 기록'));
  const own = page.locator('.doclib-row', { hasText: '직접 올린 기록' });
  await expect(own).toBeVisible();

  await page.goto(fresh.origin);
  const message = await confirmDelete(removePractice(page), false);
  for (const label of ['문항', '근거', '점수', '첨부']) expect(message).toContain(label);
  await expect(removePractice(page)).toBeVisible();
  await confirmDelete(removePractice(page), true);
  await expect(removePractice(page)).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.year-card.is-current')).toBeVisible();
  await expect(removePractice(page)).toHaveCount(0);
  await page.goto(`${fresh.origin}/docs`);
  await expect(own).toBeVisible();
  await expect(examples).toHaveCount(0);
});

test('인증문항에서 연습용 PDF 한 개를 지우면 남은 문항만 안내하고 정리한다', async ({ page, fresh }) => {
  await openPractice(page, fresh);
  await page.getByRole('link', { name: '인증문항', exact: true }).click();
  const year = page.getByRole('combobox', { name: '심사 연도' });
  await year.selectOption({ label: '연습용 예시' });
  const table = page.getByRole('table', { name: '등록한 문항 PDF' });
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await table.getByRole('checkbox', { name: '가상문항-50-개인정보보호.pdf 선택' }).check();
  const message = await confirmDelete(removeSelected(page), true);
  for (const text of ['연습용 예시', '문항 30개', '근거 연결 3건', '점수 1건', '첨부파일 0개']) {
    expect(message).toContain(text);
  }
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('가상문항-60-정보보안.pdf');

  await page.goto(fresh.origin);
  await expect(removePractice(page)).toBeVisible();
  await expect(page.getByRole('region', { name: '연습용 예시' })).not.toContainText('50.010.010');
  const remaining = await confirmDelete(removePractice(page), true);
  for (const text of ['문항 25개', '점수 1건', '근거 연결 1건', '근거자료 2개']) {
    expect(remaining).toContain(text);
  }
  await expect(removePractice(page)).toHaveCount(0);
});

test('기존 설치에서는 연습 안내 없이 목록과 카드에서 선택한 두 파일만 지운다', async ({ page }) => {
  await login(page);
  await expect(removePractice(page)).toHaveCount(0);
  await page.goto('/docs');
  const titles = ['가', '나'].map((n) => `선택 삭제 시험 ${Date.now()} ${n}`);
  await page.locator('.doclib-drop input[type=file]').setInputFiles(titles.map(note));
  const check = (i: number) => page.getByRole('checkbox', { name: `${titles[i]} 선택`, exact: true });
  const all = page.getByRole('checkbox', { name: '전체 선택' });
  await expect(check(1)).toBeVisible();
  await all.check();
  await expect(check(0)).toBeChecked();
  await expect(check(1)).toBeChecked();
  await all.uncheck();
  await check(0).check();
  await page.getByRole('button', { name: '카드', exact: true }).click();
  await expect(check(0)).toBeChecked();
  await check(1).check();
  const kept = page.getByRole('checkbox', { name: '가상기관 개인정보 처리지침 선택', exact: true });
  await expect(kept).toBeVisible();
  await expect(kept).not.toBeChecked();
  await expect(page.locator('.doclib-card input:checked')).toHaveCount(2);
  const message = await confirmDelete(removeSelected(page), true);
  expect(message).toContain('문항 0개에 연결된 근거 0건');
  await expect(check(0)).toHaveCount(0);
  await expect(check(1)).toHaveCount(0);
  await page.reload();
  await expect(kept).toBeVisible();
  await expect(check(0)).toHaveCount(0);
  await expect(check(1)).toHaveCount(0);
});

test('다른 탭에서 먼저 지운 자료는 목록을 다시 받을 때 본문 검색 결과에서도 사라진다', async ({ page, context }) => {
  await login(page);
  await page.goto('/docs');
  const title = `탭확인${Date.now()}`;
  const item = (tab: Page) => tab.getByRole('checkbox', { name: `${title} 선택`, exact: true });
  await page.locator('.doclib-drop input[type=file]').setInputFiles(note(title));
  await item(page).check();
  await page.getByLabel('근거자료 본문 검색').fill(title);
  await page.getByRole('button', { name: '본문 검색', exact: true }).click();
  const hits = page.locator('.doclib-hit-title');
  await expect(hits).toHaveText(title);

  const other = await context.newPage();
  await other.goto('/docs');
  await item(other).check();
  await confirmDelete(removeSelected(other), true);
  await expect(item(other)).toHaveCount(0);
  await other.close();
  await removeSelected(page).click();
  await expect(page.getByRole('alert')).toContainText('바뀌어 지우지 않았습니다');
  await expect(item(page)).toHaveCount(0);
  await expect(hits).toHaveCount(0);
});
