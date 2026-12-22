/**
 * 되살린 파일의 미리보기와 그림 (1.7.2)
 *  - 손상된 첨부를 열어 본 뒤 파일까지 없어져도, 운영 점검의 [원본 다시 올리기]로 되살리면 문항의 첨부 미리보기가 원래 내용이다
 *  - 손상된 그림을 본 뒤 되살리면 새로고침하지 않고 다시 열어도 원래 그림이다: 첨부, 근거자료, 자유형식 문서
 * 서버의 저장 폴더에서 이 시험이 올린 파일만 손상시키고 되살린다(서버와 같은 PC 에서 돌릴 때만).
 * 전제: npm run seed:demo 데이터(admin/day1pass). 만든 첨부, 문항 연결, 자유형식 문서는 끝에서 지운다.
 * 근거자료는 지우는 길이 없어 'V-e2e 되살린 그림'으로 시작하는 제목으로 남는다.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect as baseExpect, type Locator, type Page } from '@playwright/test';
import { buildDemoPng } from '../seed/image-fixtures.js';
import { makeDocx, PNG_1X1, pt, sectPr } from '../server/src/office/docx/testkit.js';
import { removeEvidenceLink } from './evidence-util';
import { removeRichDoc } from './richdoc-util';

const expect = baseExpect.configure({ timeout: 15_000 });

const QID = 6;
const RUN = Date.now();
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function login(page: Page): Promise<void> {
  const res = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(res.ok()).toBeTruthy();
}

/** 이 시험이 손상시킨 저장 파일과 그 원본 */
const touched = new Map<string, Buffer>();
// 시험이 도중에 실패해도 다른 시험(운영 점검의 파일 대조)에 손상본을 남기지 않는다. 옮겨 둔 손상본도 지운다
test.afterEach(() => {
  for (const [file, original] of touched) {
    fs.writeFileSync(file, original);
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (name.startsWith(`${path.basename(file)}.corrupt-`)) fs.rmSync(path.join(path.dirname(file), name));
    }
  }
  touched.clear();
});

/** 이 내용의 저장 파일 경로. ext 가 있으면 근거자료, 없으면 첨부와 편집기 그림이다. 다른 PC 의 서버면 시험을 건너뛴다 */
async function storedPath(page: Page, original: Buffer, ext?: string): Promise<string> {
  const { config } = (await (await page.request.get('/api/admin/status')).json()) as { config: { dataDir: string } };
  const sha256 = createHash('sha256').update(original).digest('hex');
  const file = path.join(
    config.dataDir,
    'files',
    ext ? 'sha256' : 'attachments',
    sha256.slice(0, 2),
    sha256.slice(2) + (ext ? `.${ext}` : ''),
  );
  test.skip(!fs.existsSync(file), '서버의 저장 폴더가 이 PC 에 없다');
  touched.set(file, original);
  return file;
}

/** 운영 점검의 [원본 다시 올리기]와 같은 요청. 화면은 되살린 것을 모른다(다른 PC 에서 되살렸을 때처럼) */
async function restore(page: Page, original: Buffer): Promise<void> {
  const file = { name: 'original', mimeType: 'application/octet-stream', buffer: original };
  const res = await page.request.post('/api/admin/files/restore', { multipart: { file } });
  expect(await res.json()).toMatchObject({ restored: 1 });
}

let pictures = 0;
/** 이 시험에만 있는 그림과 그 손상본(가로 1픽셀, 파일 크기는 같다) */
function picture(): { good: Buffer; damaged: Buffer } {
  pictures += 1;
  const good = Buffer.concat([buildDemoPng(), Buffer.from(`${RUN}-${pictures}`)]);
  return { good, damaged: Buffer.concat([PNG_1X1, Buffer.alloc(good.length - PNG_1X1.length)]) };
}

function docxWith(png: Buffer): Buffer {
  return makeDocx({
    rels: [{ id: 'rImg', type: 'image', target: 'media/p.png' }],
    files: { 'word/media/p.png': png },
    body:
      pt('가상 배치도') +
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="4800000" cy="3000000"/><a:graphic><a:graphicData uri="x"><pic:pic><pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      sectPr(),
  });
}

/** 다 받은 그림의 가로 픽셀 수가 손상본(1)인지, 원본(960)인지 */
async function expectPicture(img: Locator, which: 'damaged' | 'good', where: string): Promise<void> {
  await img.scrollIntoViewIfNeeded();
  await expect
    .poll(() => img.evaluate((e: HTMLImageElement) => (e.complete ? e.naturalWidth : 0)), { message: where })
    .toBe(which === 'damaged' ? 1 : 960);
}

/** 앱 안 이동. 새로고침이 아니다 */
async function moveTo(page: Page, to: string): Promise<void> {
  await page.evaluate((url) => {
    window.history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  }, to);
}

/** 문항 화면에서 첨부를 눌러 연 미리보기 창 */
async function openPreview(page: Page, name: string) {
  await page.goto(`/q/${QID}`);
  await page.locator('.attach-row', { hasText: name }).locator('.attach-name').click();
  return page.getByRole('dialog', { name: `첨부파일 미리보기: ${name}` }).locator('.attach-preview-body');
}

test('손상된 첨부를 열어 본 뒤 파일이 없어져도, 원본을 다시 올리면 미리보기가 원래 내용으로 보인다', async ({ page }) => {
  await login(page);
  const name = `되살릴 기록 ${RUN}.txt`;
  const original = { name, mimeType: 'text/plain', buffer: Buffer.from(`가상 정도관리 기록: 원래 내용 (${name})`, 'utf8') };
  const up = await page.request.post(`/api/questions/${QID}/attachments`, { multipart: { file: original } });
  expect(up.status()).toBe(201);
  const { id } = (await up.json()) as { id: number };
  try {
    const stored = await storedPath(page, original.buffer);
    fs.writeFileSync(stored, '가상 정도관리 기록: 손상된 내용');
    await expect(await openPreview(page, name)).toContainText('손상된 내용');
    fs.rmSync(stored);

    await page.goto('/admin');
    await page.getByRole('button', { name: '지금 점검 실행' }).click();
    await expect(page.locator('.adminops-table')).toContainText(name);
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: '원본 다시 올리기' }).click(),
    ]);
    await chooser.setFiles(original);
    await expect(page.locator('.adminops-restore-result')).toContainText(`되살림: '${name}'`);

    const body = await openPreview(page, name);
    await expect(body).toContainText('원래 내용');
    await expect(body).not.toContainText('손상된 내용');
  } finally {
    await page.request.delete(`/api/questions/attachments/${id}`);
  }
});

for (const kind of ['png', 'docx'] as const) {
  test(`첨부한 ${kind}의 손상된 그림을 본 뒤 되살리면, 같은 화면에서 다시 연 창에 원래 그림이 보인다`, async ({ page }) => {
    await login(page);
    const pic = picture();
    const good = kind === 'png' ? pic.good : docxWith(pic.good);
    const damaged = kind === 'png' ? pic.damaged : docxWith(pic.damaged);
    const file = { name: `되살릴 그림 ${RUN}.${kind}`, mimeType: kind === 'png' ? 'image/png' : DOCX_MIME, buffer: good };
    const up = await page.request.post(`/api/questions/${QID}/attachments`, { multipart: { file } });
    expect(up.status()).toBe(201);
    const { id } = (await up.json()) as { id: number };
    try {
      fs.writeFileSync(await storedPath(page, good), damaged);
      await expectPicture((await openPreview(page, file.name)).locator('img'), 'damaged', '되살리기 전');
      const dialog = page.getByRole('dialog', { name: `첨부파일 미리보기: ${file.name}` });
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);

      await restore(page, good);
      await page.locator('.attach-row', { hasText: file.name }).locator('.attach-name').click();
      await expectPicture(dialog.locator('.attach-preview-body img'), 'good', '되살린 뒤');
    } finally {
      await page.request.delete(`/api/questions/attachments/${id}`);
    }
  });
}

test('근거자료의 손상된 그림을 본 뒤 되살리면, 새로고침하지 않고 다시 연 뷰어, 카드, 비교, 인쇄 화면에 원래 그림이 보인다', async ({ page }) => {
  await login(page);
  const upload = async (title: string, ext: string, mimeType: string, buffer: Buffer, documentId?: number) => {
    const res = await page.request.post('/api/docs', {
      multipart: {
        file: { name: `${title}.${ext}`, mimeType, buffer },
        title,
        versionLabel: documentId == null ? '1판' : '2판',
        ...(documentId == null ? {} : { documentId: String(documentId) }),
      },
    });
    expect(res.status()).toBe(201);
    return (await res.json()) as { documentId: number; versionId: number };
  };
  const title = `V-e2e 되살린 그림 ${RUN}`;
  const pic = picture();
  const { documentId } = await upload(title, 'png', 'image/png', picture().good);
  const { versionId } = await upload(title, 'png', 'image/png', pic.good, documentId);
  const inDocx = picture();
  const doc = { good: docxWith(inDocx.good), damaged: docxWith(inDocx.damaged) };
  const docxDoc = await upload(`${title} 문서`, 'docx', DOCX_MIME, doc.good);
  const link = await page.request.post('/api/anchors/image', { data: { documentVersionId: versionId, questionIds: [QID] } });
  expect(link.status()).toBe(201);
  const { passageId } = (await link.json()) as { passageId: number };
  try {
    const q = (await (await page.request.get(`/api/questions/${QID}`)).json()) as { category: { id: number } };
    const png = { good: pic.good, damaged: pic.damaged, stored: await storedPath(page, pic.good, 'png') };
    const docx = { ...doc, stored: await storedPath(page, doc.good, 'docx') };
    const alt = `근거 그림: ${title}`;
    const screens = [
      { where: '그림 뷰어', to: `/docs/${documentId}`, img: page.locator('.ivp-figure img'), file: png },
      { where: '근거 카드', to: `/q/${QID}`, img: page.locator(`.evd-thumb img[alt="${alt}"]`), file: png },
      { where: '버전 비교', to: `/docs/${documentId}/compare`, img: page.locator('.doccmp-image img').nth(1), file: png },
      { where: '인쇄', to: `/print/${q.category.id}`, img: page.locator(`img.pr-img[alt="${alt}"]`), file: png },
      { where: '문서 뷰어', to: `/docs/${docxDoc.documentId}`, img: page.locator('.ofv-page img'), file: docx },
    ];
    await page.goto('/summary');
    await page.evaluate(() => {
      document.body.dataset.sameDocument = 'yes';
    });
    for (const s of screens) {
      fs.writeFileSync(s.file.stored, s.file.damaged);
      await moveTo(page, s.to);
      await expectPicture(s.img, 'damaged', `${s.where}: 되살리기 전`);
      await moveTo(page, '/summary');
      await expect(s.img).toHaveCount(0);

      await restore(page, s.file.good);
      await moveTo(page, s.to);
      await expectPicture(s.img, 'good', `${s.where}: 되살린 뒤`);
      await moveTo(page, '/summary');
      await expect(s.img).toHaveCount(0);
    }
    await expect(page.locator('body')).toHaveAttribute('data-same-document', 'yes'); // 새로고침한 적이 없다
  } finally {
    await removeEvidenceLink(page.request, passageId, QID);
  }
});

test('편집기 그림이 손상됐을 때 같은 그림을 다시 넣으면 바로 보이고, 문서를 다시 열면 먼저 넣은 그림도 원래대로다', async ({ page }) => {
  await login(page);
  const pic = picture();
  const png = { name: '배치도.png', mimeType: 'image/png', buffer: pic.good };
  const up = await page.request.post('/api/attachments', { multipart: { file: png } });
  expect(up.status()).toBe(201);
  const { url } = (await up.json()) as { url: string };
  const res = await page.request.post('/api/richdocs', {
    data: {
      title: `V-e2e 되살린 그림 ${RUN}`,
      contentJson: { type: 'doc', content: [{ type: 'image', attrs: { src: url } }, { type: 'paragraph' }] },
      contentPlain: '',
    },
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: number };
  try {
    fs.writeFileSync(await storedPath(page, pic.good), pic.damaged);
    await page.goto(`/rich/${id}`);
    const editor = page.locator('.re-editor .ProseMirror');
    // 저장하는 주소는 표지 없는 첨부 주소 그대로다(서버가 그 모양만 받는다)
    const img = editor.locator(`img[src="${url}"]`);
    await expectPicture(img, 'damaged', '되살리기 전');

    await editor.locator('p').click();
    await editor.evaluate((el, b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], '배치도.png', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, pic.good.toString('base64'));
    await expect(img).toHaveCount(2);
    await expectPicture(img.nth(1), 'good', '다시 넣은 그림');
    await expect(page.locator('.save-status')).toContainText('저장됨');

    await moveTo(page, '/summary');
    await expect(img).toHaveCount(0);
    await moveTo(page, `/rich/${id}`);
    await expect(img).toHaveCount(2);
    await expectPicture(img.nth(0), 'good', '다시 연 문서의 첫 그림');
  } finally {
    await removeRichDoc(page, id);
  }
});
