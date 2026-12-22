/**
 * 가져오기 E2E: 이름이 다른 분야의 확인은 그때 보인 두 이름에만 듣는다 (w4c: R3-11).
 * 물려받기를 끈 채 확인한 뒤 물려받기를 켜면, 그때는 보이지 않던 지난 연도 분야가 새로 나오므로 확인이 지워지고 다시 묻는다.
 * 데모 자료에는 그런 분야가 없어 서버의 미리보기 응답에 충돌만 덧붙인다(확인 값을 정하는 판단은 import-safety.test.ts 가
 * 본다). 자료는 바꾸지 않는다: 실행하지 않는다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs/2027 을 읽는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect } from '@playwright/test';
import { login } from './fix3-w3c-cycle-helpers';

const expect = baseExpect.configure({ timeout: 15_000 });
const DEMO_2027 = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027');
type Sent = { carry: string; confirm: string[] };
type Win = Window & { __sent: Sent[] };

test('물려받기를 바꿔 물을 것이 달라지면 앞서 한 확인이 지워지고 다시 묻는다 (R3-11)', async ({ page }) => {
  // 미리보기 요청에 실린 물려받기와 확인 값을 적어 둔다
  await page.addInitScript(() => {
    const w = window as unknown as Win;
    w.__sent = [];
    const orig = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (init?.body instanceof FormData) {
        w.__sent.push({ carry: String(init.body.get('carry')), confirm: init.body.getAll('confirm').map(String) });
      }
      return orig(input, init);
    };
  });
  const sent = () => page.evaluate(() => (window as unknown as Win).__sent);
  // 서버처럼: 물려받기를 켰을 때만 지난 연도 분야를 함께 묻고, 확인 값은 물은 내용마다 다르다
  await page.route('**/api/import/question-pdfs', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { files: Array<Record<string, unknown>> };
    const { carry, confirm } = (await sent()).at(-1)!;
    const key = carry === '1' ? 'key-both' : 'key-target';
    body.files[0]!.nameConflict = {
      key,
      cover: '가상 A',
      code: '가상_A',
      target: { year: 2027, name: '가상 B', changed: 0 },
      carry: carry === '1' ? { year: 2026, name: '가상 C', matched: 7, withAnswer: 3, withEvidence: 2 } : null,
      confirmed: confirm.includes(key),
    };
    await route.fulfill({ response: res, json: body });
  });

  await login(page);
  await page.goto('/import');
  await page.locator('.import-drop input[type=file]').setInputFiles([
    {
      name: '가상문항-60-정보보안.pdf',
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(DEMO_2027, '가상문항-60-정보보안.pdf')),
    },
  ]);
  await page.getByRole('checkbox', { name: /지난 연도의 근거 연결과 첨부 물려받기/ }).uncheck();
  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 60_000 });

  const card = page.locator('.import-conflict');
  const same = card.getByRole('checkbox');
  const run = page.getByRole('button', { name: '가져오기 실행' });
  const carry = page.locator('.import-carry').getByRole('checkbox');
  await expect(card).toContainText("'가상 B'");
  await expect(card).not.toContainText("'가상 C'");
  await same.check();
  await expect(run).toBeEnabled({ timeout: 60_000 });

  // 물려받기를 켜면 못 보던 '가상 C'가 나온다: 확인하지 않은 상태로 다시 묻는다
  await carry.check();
  await expect(card).toContainText("'가상 C'", { timeout: 60_000 });
  await expect(same).not.toBeChecked();
  await expect(run).toBeDisabled();
  await same.check();
  await expect(run).toBeEnabled({ timeout: 60_000 });

  // 되돌려도 지워진 확인은 되살아나지 않는다
  await carry.uncheck();
  await expect(card).not.toContainText("'가상 C'", { timeout: 60_000 });
  await expect(same).not.toBeChecked();
  await expect(run).toBeDisabled();
  expect(await sent()).toEqual([
    { carry: '0', confirm: [] },
    { carry: '0', confirm: ['key-target'] },
    { carry: '1', confirm: ['key-target'] },
    { carry: '1', confirm: ['key-both'] },
    { carry: '0', confirm: ['key-both'] },
  ]);

  await page.getByRole('button', { name: '처음부터 다시' }).click();
  await expect(page.getByRole('heading', { name: '문항 PDF 가져오기' })).toBeVisible();
});
