/**
 * 두 연도 문항이 함께 쓰는 자유형식 문서를 편집 화면에서 고칠 때 (R2-05, V6-VIEWER-01). 데이터를 바꾸는 시험이다.
 * 2027 가상 문항 PDF 2부를 가져와 주기가 둘이 되므로(다른 시험은 주기 하나를 전제한다), 다른 두 연도 시험과 같은 스위치
 * E2E_G3_NEWYEAR=1 일 때만 새로 시드한 서버에서 따로 돌린다:
 *   rm -rf data && npm run seed:demo, 서버 시작,
 *   E2E_G3_NEWYEAR=1 E2E_BASE_URL=... npx playwright test e2e/fix3-w3f-viewer-two-years.spec.ts --workers=1
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Page } from '@playwright/test';

test.skip(process.env.E2E_G3_NEWYEAR !== '1', '데이터를 바꾸는 시험: E2E_G3_NEWYEAR=1 일 때만 새 시드 서버에서 따로 돌린다');
test.describe.configure({ mode: 'serial' });

const expect = baseExpect.configure({ timeout: 15_000 });
const PDF_DIR = path.join(process.cwd(), 'seed', 'demo-pdfs', '2027'); // 저장소 루트에서 실행
const PDFS = ['가상문항-50-개인정보보호.pdf', '가상문항-60-정보보안.pdf'];
const NO = '50.030.010';

interface Boot {
  activeCycle: { id: number; year: number | null } | null;
  cycles: { id: number; year: number | null }[];
}

async function login(page: Page): Promise<void> {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearCard = page.locator('.year-card.is-current');
  await expect(idField.or(yearCard).first()).toBeVisible({ timeout: 30_000 });
  if (await idField.isVisible()) {
    await idField.fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearCard).toBeVisible({ timeout: 30_000 });
}

async function boot(page: Page): Promise<Boot> {
  const r = await page.request.get('/api/bootstrap');
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as Boot;
}

/** 2027 문항 PDF 2부 가져오기 (이미 있으면 건너뜀) */
async function import2027(page: Page): Promise<void> {
  if ((await boot(page)).cycles.some((c) => c.year === 2027)) return;
  const form = new FormData();
  for (const name of PDFS) {
    form.append('files', new Blob([fs.readFileSync(path.join(PDF_DIR, name))], { type: 'application/pdf' }), name);
  }
  const dry = await page.request.post('/api/import/question-pdfs', { multipart: form });
  expect(dry.ok(), `드라이런 ${dry.status()}`).toBeTruthy();
  const { batchId } = (await dry.json()) as { batchId: number };
  const commit = await page.request.post(`/api/import/question-pdfs/${batchId}/commit`, { data: { mode: 'overwrite' } });
  expect(commit.ok(), `커밋 ${commit.status()}`).toBeTruthy();
}

async function questionIdIn(page: Page, no: string, year: number): Promise<number> {
  const r = await page.request.get(`/api/search?q=${encodeURIComponent(no)}&year=${year}`);
  const body = (await r.json()) as { fastpath: { questionId: number } | null };
  expect(body.fastpath, `${year}년 ${no}`).not.toBeNull();
  return body.fastpath!.questionId;
}

interface Shared {
  id: number;
  q26: number;
  q27: number;
  c26: number;
  c27: number;
}

const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/** 이월한 문서처럼 같은 번호의 2026, 2027 문항이 함께 근거로 쓰는 문서 */
async function sharedDoc(page: Page, title: string): Promise<Shared> {
  await import2027(page);
  const cycles = (await boot(page)).cycles;
  const [q26, q27] = [await questionIdIn(page, NO, 2026), await questionIdIn(page, NO, 2027)];
  const r = await page.request.post('/api/richdocs', { data: { title, contentJson: para('처음 본문'), contentPlain: '처음 본문', questionId: q26 } });
  expect(r.status()).toBe(201);
  const { id } = (await r.json()) as { id: number };
  expect((await page.request.post(`/api/richdocs/${id}/links`, { data: { questionId: q27 } })).status()).toBe(201);
  return { id, q26, q27, c26: cycles.find((c) => c.year === 2026)!.id, c27: cycles.find((c) => c.year === 2027)!.id };
}

/** 문항의 자유형식 근거 가운데 제목이 title 인 문서의 본문 */
async function textsOf(page: Page, questionId: number, title: string): Promise<{ id: number; plain: string }[]> {
  const r = await page.request.get(`/api/questions/${questionId}/evidence`);
  const { items } = (await r.json()) as { items: { type: string; richDocId?: number; title?: string }[] };
  const out: { id: number; plain: string }[] = [];
  for (const it of items) {
    if (it.type !== 'richdoc' || it.title !== title) continue;
    const d = (await (await page.request.get(`/api/richdocs/${it.richDocId}`)).json()) as { contentPlain: string };
    out.push({ id: it.richDocId!, plain: d.contentPlain });
  }
  return out;
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  const editor = page.locator('.re-editor .ProseMirror[contenteditable="true"]');
  await editor.locator('p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

/** 다른 사용자가 편집 화면에서 저장한 것과 같은 요청 */
async function saveAsOther(page: Page, id: number, cycleId: number, title: string, text: string): Promise<void> {
  const d = (await (await page.request.get(`/api/richdocs/${id}`)).json()) as { rowVersion: number };
  const r = await page.request.patch(`/api/richdocs/${id}`, {
    data: { rowVersion: d.rowVersion, cycleId, title, contentJson: para(text), contentPlain: text },
  });
  expect(r.status()).toBe(200);
}

test('다른 사용자가 2027 로 먼저 저장해 문서가 나뉘면, 2026 을 고치던 화면은 저장하지 않고 알린다 (R2-05)', async ({ page }) => {
  await login(page);
  const title = 'R2-05 두 연도 공유';
  const d = await sharedDoc(page, title);
  await page.goto(`/rich/${d.id}`);
  await page.getByRole('combobox', { name: '고칠 연도' }).selectOption({ label: '2026년' });
  await saveAsOther(page, d.id, d.c27, title, '다른 사용자의 2027 본문');

  await typeAtEnd(page, ' 내 2026 고침');
  const banner = page.locator('.re-banner[role=alert]');
  await expect(banner).toContainText('2026년 문항은 이제 이 문서를 근거로 쓰지 않습니다');
  await expect(banner.getByRole('button', { name: '내 내용으로 덮어쓰기' })).toHaveCount(0);
  expect(await textsOf(page, d.q27, title)).toEqual([{ id: d.id, plain: '다른 사용자의 2027 본문' }]);
  const [copy] = await textsOf(page, d.q26, title);
  expect(copy!.id).not.toBe(d.id);
  expect(copy!.plain).toBe('처음 본문');

  // 안내의 링크로 2026 문항을 새 탭에서 열면 지금 쓰는 문서가 보인다. 적던 글은 이 탭에 남아 있다
  const popup = page.waitForEvent('popup');
  await banner.getByRole('link', { name: `2026년 ${NO} 열기` }).click();
  const qPage = await popup;
  await expect(qPage.locator('.evd-card-rich', { hasText: title })).toBeVisible();
  expect(new URL(qPage.url()).pathname).toBe(`/q/${d.q26}`);
  await qPage.close();
  await expect(page.locator('.re-editor .ProseMirror')).toContainText('내 2026 고침');
});

test('고치던 연도 문항의 연결이 풀리면 남은 연도의 근거에 저장하지 않는다 (R2-05)', async ({ page }) => {
  await login(page);
  const title = 'R2-05 연결 풀림';
  const d = await sharedDoc(page, title);
  await page.goto(`/rich/${d.id}`);
  await page.getByRole('combobox', { name: '고칠 연도' }).selectOption({ label: '2026년' });
  expect((await page.request.delete(`/api/richdocs/${d.id}/links/${d.q26}`)).ok()).toBeTruthy();
  await typeAtEnd(page, ' 내 2026 고침');
  await expect(page.locator('.re-banner[role=alert]')).toContainText('2026년 문항은 이제 이 문서를 근거로 쓰지 않습니다');
  expect(await textsOf(page, d.q27, title)).toEqual([{ id: d.id, plain: '처음 본문' }]);
});

test('2026 문항에서 열면 2026 근거를 고치고, 2027 에 남은 사본을 링크와 함께 알린다 (V6-VIEWER-01)', async ({ page }) => {
  await login(page);
  const title = 'V6 두 연도 공유';
  const d = await sharedDoc(page, title);
  expect((await boot(page)).activeCycle?.year).toBe(2026); // 가져오기는 현재 연도를 바꾸지 않는다

  // 2027 문항에서 열면 2027 이, 문항을 모르고 열면 현재 연도(2026)가 골라져 있다
  const yearSelect = page.getByRole('combobox', { name: '고칠 연도' });
  await page.goto(`/q/${d.q27}`);
  await page.locator('.evd-card-rich', { hasText: title }).getByRole('button', { name: '열기/편집' }).click();
  await expect(yearSelect).toHaveValue(String(d.c27));
  await page.goto(`/rich/${d.id}`);
  await expect(yearSelect).toHaveValue(String(d.c26));

  await page.goto(`/q/${d.q26}`);
  await page.locator('.evd-card-rich', { hasText: title }).getByRole('button', { name: '열기/편집' }).click();
  await expect(yearSelect).toHaveValue(String(d.c26));
  await typeAtEnd(page, ' 오타 수정');
  const notice = page.locator('.re-notice');
  await expect(notice).toContainText('고친 내용은 2026년 문항에만 적용했습니다. 2027년 문항의 근거에는 고치기 전 내용이 사본으로 남았습니다.');
  expect(await textsOf(page, d.q26, title)).toEqual([{ id: d.id, plain: '처음 본문 오타 수정' }]);
  const [copy] = await textsOf(page, d.q27, title);
  expect(copy!.plain).toBe('처음 본문');

  const popup = page.waitForEvent('popup');
  await notice.getByRole('link', { name: '2027년 사본 열기' }).click();
  const copyPage = await popup;
  await expect(copyPage.locator('.re-linked-item')).toHaveText([/2027년/]);
  expect(new URL(copyPage.url()).pathname).toBe(`/rich/${copy!.id}`);
  await expect(copyPage.locator('.re-editor .ProseMirror')).toHaveAttribute('contenteditable', 'true');
  await copyPage.close();

  // 나뉘기 전에 열어 둔 2027 문항 화면의 옛 링크: 2026 근거를 모르고 고치지 않게 읽기 전용으로 연다
  await page.goto(`/rich/${d.id}?question=${d.q27}`);
  await expect(page.locator('.re-origin-gone')).toContainText('이 화면을 연 문항은 이제 이 문서를 근거로 쓰지 않습니다');
  await expect(page.locator('.re-editor .ProseMirror')).toHaveAttribute('contenteditable', 'false');
});
