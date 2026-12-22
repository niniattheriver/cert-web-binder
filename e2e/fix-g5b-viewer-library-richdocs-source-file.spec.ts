/**
 * PDF 버전의 편집용 원본 E2E (ANC-05, ROLE-01, PRE-22).
 * - [새 버전 업로드]에서 이전 버전과 같은 PDF 와 원본을 고르면, 이전 버전의 원본을 바꾸지 않고 이유를 알린다.
 * - 문서 화면: 원본이 없는 현재 버전에는 [원본 첨부…], 원본이 있으면 관리자에게만 [원본 교체…]. 이전 버전에는 없다.
 * 서버 규칙(이전 버전 409, 교체는 관리자의 명시적 요청, 경합 409, 이전 원본 백업 등록)은
 * server/src/routes/docs-source.integration.test.ts 가 본다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 근거자료 문서는 지우는 기능이 없어 남는다(제목에 실행 표지).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { buildTestPdf } from '../server/src/docs/test-pdf-util.js';

const expect = baseExpect.configure({ timeout: 15_000 });
const RUN = Date.now().toString(36);
const THIS_YEAR = new Date().getFullYear();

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

async function upload(
  page: Page,
  o: { buffer: Buffer; title?: string; label: string; documentId?: number },
): Promise<{ documentId: number; versionId: number }> {
  const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = {
    file: { name: 'guide.pdf', mimeType: 'application/pdf', buffer: o.buffer },
    versionLabel: o.label,
    year: String(THIS_YEAR),
  };
  if (o.title) multipart.title = o.title;
  if (o.documentId != null) multipart.documentId = String(o.documentId);
  const res = await page.request.post('/api/docs', { multipart });
  expect(res.status()).toBe(201);
  return (await res.json()) as { documentId: number; versionId: number };
}

async function sourceNames(page: Page, docId: number): Promise<Record<number, string | null>> {
  const det = (await (await page.request.get(`/api/docs/${docId}`)).json()) as {
    versions: { id: number; sourceName?: string | null }[];
  };
  return Object.fromEntries(det.versions.map((v) => [v.id, v.sourceName ?? null]));
}

const file = (name: string, text: string) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(text, 'utf8') });

test('새 버전 업로드에 이전 버전과 같은 PDF 를 고르면 이전 버전의 편집용 원본을 바꾸지 않고 알린다', async ({ page }) => {
  await login(page);
  const title = `V-src ${RUN} 중복 PDF`;
  const pdf1 = Buffer.from(buildTestPdf([[`Version one of the source test ${RUN}`]]));
  const pdf2 = Buffer.from(buildTestPdf([[`Version two of the source test ${RUN}`]]));
  const v1 = await upload(page, { buffer: pdf1, title, label: 'v1' });
  const attach = await page.request.post(`/api/docs/versions/${v1.versionId}/source-file`, { multipart: { file: file('one.xlsx', 'one') } });
  expect(attach.status()).toBe(201);
  const v2 = await upload(page, { buffer: pdf2, label: 'v2', documentId: v1.documentId });

  await page.goto('/docs');
  const row = page
    .locator('tr.doclib-row')
    .filter({ has: page.locator('.doclib-row-title').getByText(title, { exact: true }) })
    .first();
  await row.getByRole('button', { name: '새 버전 업로드' }).click();
  const form = page.locator('form.doclib-upload');
  await form.getByLabel('버전 이름').fill('v3');
  await form.locator('input[type=file]').first().setInputFiles({ name: 'guide.pdf', mimeType: 'application/pdf', buffer: pdf1 });
  await expect(form.locator('input[type=file]')).toHaveCount(2); // PDF 를 고르면 원본 칸이 나온다
  await form.locator('input[type=file]').nth(1).setInputFiles(file('other.xlsx', 'other'));
  await form.getByRole('button', { name: '업로드', exact: true }).click();

  const notice = page.locator('.doclib-notice');
  await expect(notice).toContainText('동일한 파일이 이미 등록되어 있어');
  await expect(notice).toContainText("원본 'other.xlsx'은(는) 첨부하지 않았습니다");
  await expect(notice).toContainText('이전 버전');
  expect(await sourceNames(page, v1.documentId)).toEqual({ [v1.versionId]: 'one.xlsx', [v2.versionId]: null });
});

test('문서 화면: 현재 버전에 원본 첨부, 관리자만 원본 교체, 이전 버전에는 단추가 없다', async ({ page }) => {
  await login(page);
  const title = `V-src ${RUN} 원본 교체`;
  const v1 = await upload(page, { buffer: Buffer.from(buildTestPdf([[`Replace test one ${RUN}`]])), title, label: 'v1' });
  const v2 = await upload(page, {
    buffer: Buffer.from(buildTestPdf([[`Replace test two ${RUN}`]])),
    label: 'v2',
    documentId: v1.documentId,
  });

  await page.goto(`/docs/${v1.documentId}`);
  const actions = page.locator('.docv-head-actions');
  await expect(actions.getByRole('button', { name: '원본 첨부…' })).toBeVisible();
  await actions.locator('input[type=file]').setInputFiles(file('a.hwp', '원본 A'));
  await expect(page.locator('.docv-source-msg')).toContainText("'a.hwp'을(를) 붙였습니다");
  await expect(actions.getByRole('button', { name: '원본 교체…' })).toBeVisible();

  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.accept();
  });
  await actions.locator('input[type=file]').setInputFiles(file('b.hwp', '원본 B'));
  await expect(page.locator('.docv-source-msg')).toContainText("'b.hwp'(으)로 바꿨습니다");
  expect(dialogs[0]).toContain("'a.hwp'");
  expect(await sourceNames(page, v1.documentId)).toEqual({ [v1.versionId]: null, [v2.versionId]: 'b.hwp' });

  // 이전 버전에는 첨부, 교체 단추가 없다
  await page.getByRole('combobox', { name: '버전 선택' }).selectOption(String(v1.versionId));
  await expect(page.locator('.badge', { hasText: '이전 버전(보기만 가능)' })).toBeVisible();
  await expect(actions.getByRole('button', { name: /원본 (첨부|교체)…/ })).toHaveCount(0);

  // 편집자 화면에는 [원본 교체…]가 없다 (로그인 정보의 역할만 편집자로 바꿔 본다)
  await page.route('**/api/me', async (route) => {
    const r = await route.fetch();
    const body = (await r.json()) as { user: Record<string, unknown> };
    await route.fulfill({ response: r, json: { ...body, user: { ...body.user, role: 'editor' } } });
  });
  await page.goto(`/docs/${v1.documentId}`);
  await expect(page.locator('.docv-title')).toHaveText(title);
  await expect(actions.getByRole('button', { name: '근거 연결 모드(M)' })).toBeVisible();
  await expect(actions.getByRole('button', { name: /원본 (첨부|교체)…/ })).toHaveCount(0);
  await page.unroute('**/api/me');
});
