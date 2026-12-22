/**
 * 인증문항의 여러 파일 가져오기와 선택 삭제. 2026년 데모 서버에서 실행한다.
 * 다른 시험이 쓰는 데모 문항은 그대로 두고, 새 분야의 작은 PDF만 등록하고 지운다.
 */
import { test, expect, type Page } from '@playwright/test';
import { apiPatch, serverQ } from './fix3-w3a-edit-helpers';
import { login, questionId } from './fix3-w3c-cycle-helpers';
import { questionPdf } from './fix6-w4c-import-pdf';

const menu = (page: Page) => page.getByRole('navigation', { name: '주 메뉴' });

test('주 메뉴 순서와 사용 안내의 빈 동그라미 목록', async ({ page }) => {
  await login(page);
  const nav = menu(page);
  await expect(nav.getByRole('link')).toHaveText([
    '인증심사', '인증문항', '근거자료', '결과 요약', /^확인 필요\s*(\d+\+?)?$/, '기관 정보', '사용 안내',
  ]);
  await nav.getByRole('link', { name: '사용 안내' }).click();
  await expect(page.getByRole('article')).toContainText('인증문항');
  await expect(page.locator('.guide-section ul > li').first()).toHaveCSS('list-style-type', 'circle');
  await expect(page.locator('.guide-toc ul').first()).toHaveCSS('list-style-type', 'none');
});

async function confirmDelete(page: Page, accept: boolean): Promise<string> {
  const dialog = page.waitForEvent('dialog');
  const click = page.getByRole('button', { name: '선택 삭제' }).click();
  const prompt = await dialog;
  if (accept) await prompt.accept();
  else await prompt.dismiss();
  await click;
  expect(prompt.type()).toBe('confirm');
  return prompt.message();
}

for (const method of ['끌어다 놓기', '파일 선택']) {
  test(`인증문항(${method})에서 두 파일을 함께 등록하고 미채점 문항의 확인 필요 여부와 선택 삭제를 확인한다`, async ({ page }) => {
    await login(page);
    const before = await page.request.get('/api/review/summary');
    expect(before.ok()).toBeTruthy();
    const { total } = await before.json();
    const nav = menu(page);
    const open = nav.getByRole('link', { name: '인증문항' });
    await expect(open).toBeVisible();
    await open.click();
    await expect(open).toHaveClass(/is-active/);
    const year = page.locator('.import-year-row select');
    await year.selectOption('2026');
    const drop = method === '끌어다 놓기';
    const fields = drop ? ['가상 점검', '가상 보관'] : ['가상 기록', '가상 교육'];
    const nos = drop ? ['95.010.010', '96.010.010'] : ['97.010.010', '98.010.010'];
    const files = fields.map((field, i) => ({
      name: `${method} 시험 ${i + 1}.pdf`,
      mimeType: 'application/pdf',
      buffer: questionPdf(2026, field, [{ no: nos[i]!, body: '매일 확인하는가?', max: 2 }]),
    }));
    if (drop) {
      const dataTransfer = await page.evaluateHandle((items) => {
        const data = new DataTransfer();
        for (const { name, bytes } of items) {
          data.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
        }
        return data;
      }, files.map((f) => ({ name: f.name, bytes: [...f.buffer] })));
      const zone = page.getByRole('region', { name: '문항 PDF 끌어다 놓기' });
      for (const event of ['dragenter', 'dragover', 'drop']) await zone.dispatchEvent(event, { dataTransfer });
      await dataTransfer.dispose();
    } else {
      const choose = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'PDF 파일 선택' }).click();
      await (await choose).setFiles(files);
    }
    await expect(page.locator('.file-list li')).toHaveCount(2);
    await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
    await expect(page.getByRole('heading', { name: '가져오기 미리보기' })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('main')).toContainText('2026년 심사, 파일 2개, 문항 2개');
    await page.getByRole('button', { name: '가져오기 실행' }).click();
    await expect(page.getByRole('heading', { name: '가져오기 완료' })).toBeVisible();
    const table = page.getByRole('table', { name: '등록한 문항 PDF' });
    for (const [i, f] of files.entries()) {
      const row = table.getByRole('row').filter({ hasText: f.name });
      await expect(row).toContainText(fields[i]!);
      await expect(row.getByRole('cell', { name: /^1(개)?$/ })).toBeVisible();
      await expect(row).toContainText(/\d{4}[-./년]/);
      await expect(row).toContainText('관리자');
    }

    // 미채점 문항이 실제로 생겼어도 그 이유만으로 확인 필요 목록과 배지에 더해지지 않는다.
    const qid = await questionId(page, nos[0]!);
    expect((await serverQ(page.request, qid)).score).toBeNull();
    const review = nav.getByRole('link', { name: /^확인 필요/ });
    await review.click();
    await expect(page.locator('.page-head .head-note')).toHaveText(`미처리 ${total}건`);
    await expect(page.locator('main')).not.toContainText(nos[0]!);
    if (total > 0) await expect(review.locator('.nav-badge')).toHaveText(String(total));
    else await expect(review.locator('.nav-badge')).toHaveCount(0);

    // 첫 파일에만 근거, 점수, 첨부를 넣는다. 0점도 입력한 점수 한 건이다.
    await apiPatch(page.request, qid, { answerChoice: 'no', score: 0 });
    const link = await page.request.post(`/api/questions/${qid}/links`, {
      data: { url: new URL('/guide', page.url()).href, label: '참고 자료' },
    });
    expect(link.ok()).toBeTruthy();
    const attachment = await page.request.post(`/api/questions/${qid}/attachments`, {
      multipart: { file: { name: '점검.txt', mimeType: 'text/plain', buffer: Buffer.from('점검 기록') } },
    });
    expect(attachment.ok()).toBeTruthy();
    await open.click();
    const all = table.getByRole('checkbox', { name: '전체 선택' });
    const checks = files.map((f) => table.getByRole('checkbox', { name: `${f.name} 선택` }));
    const remove = page.getByRole('button', { name: '선택 삭제' });
    await expect(remove).toBeDisabled();
    await all.check();
    for (const box of checks) await expect(box).toBeChecked();
    await all.uncheck();
    await expect(remove).toBeDisabled();
    await checks[0]!.check();
    await year.selectOption('2027');
    for (const box of checks) await expect(box).toHaveCount(0);
    await year.selectOption('2026');
    for (const box of checks) {
      await expect(box).toBeVisible();
      await expect(box).not.toBeChecked();
    }
    await expect(remove).toBeDisabled();
    await checks[0]!.check();
    const message = await confirmDelete(page, false);
    for (const text of ['문항 1개', '근거 연결 1건', '점수 1건', '첨부파일 1개', '화면에서 사라집니다']) {
      expect(message).toContain(text);
    }
    for (const box of checks) await expect(box).toBeVisible();
    if (drop) {
      // 다른 사람이 근거를 더했으면 예전 건수로 삭제할 수 없다.
      const added = await page.request.post(`/api/questions/${qid}/links`, {
        data: { url: new URL('/docs', page.url()).href, label: '추가 자료' },
      });
      expect(added.ok()).toBeTruthy();
      expect(await confirmDelete(page, true)).toContain('근거 연결 1건');
      await expect(page.getByRole('alert')).toContainText('자료가 바뀌어 삭제하지 않았습니다');
      await expect(checks[0]!).toBeVisible();
      await expect(checks[0]!).not.toBeChecked();
    }
    for (const box of checks) await box.check();
    const finalMessage = await confirmDelete(page, true);
    expect(finalMessage).toContain('문항 2개');
    expect(finalMessage).toContain(drop ? '근거 연결 2건' : '근거 연결 1건');
    for (const box of checks) await expect(box).toHaveCount(0);
    await expect.poll(async () => (await page.request.get(`/api/questions/${qid}`)).status()).toBe(404);
  });
}
