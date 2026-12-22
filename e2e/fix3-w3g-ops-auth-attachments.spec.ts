/**
 * 문항 첨부를 다시 올릴 때 (1.7.2, w3g-ops-auth V7-OPS-01)
 *  - 이미 있는 첨부를 같은 이름으로 다시 올리면 한 줄 그대로이고 그렇다고 알려 준다(인쇄, 엑셀에 두 번 나오지 않게)
 *  - 없어졌거나 손상된 저장본을 되살린 응답이면 되살렸다고 알려 준다(응답을 흉내 낸다: 저장 폴더는 이 시험이 건드리지 않는다)
 * 전제: npm run seed:demo 데이터(admin/day1pass). 만든 첨부는 끝에서 지운다.
 */
import { test, expect, type Page } from '@playwright/test';

const QID = 6;

async function pick(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<void> {
  await page.locator('.evd-map-btn').click();
  const picker = page.getByRole('dialog', { name: '연결할 근거자료 선택' });
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    picker.getByRole('button', { name: '내 PC에서 선택' }).click(),
  ]);
  await chooser.setFiles(files);
}

test('V7-OPS-01: 같은 첨부를 다시 올려도 한 줄이고, 손상된 저장본을 되살리면 되살렸다고 알린다', async ({ page }) => {
  const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(login.ok()).toBeTruthy();
  // 근거자료로는 받지 않는 형식(zip)이라 첨부로만 남는다
  const name = `다시 올리기 ${Date.now()}.zip`;
  const file = { name, mimeType: 'application/zip', buffer: Buffer.from(`가상 첨부 ${name}`, 'utf8') };
  const note = page.locator('.attach-note');
  const rows = page.locator('.attach-row', { hasText: name });
  try {
    await page.goto(`/q/${QID}`);
    await pick(page, [file]);
    await expect(rows).toHaveCount(1);
    await pick(page, [file]);
    await expect(note).toContainText(`이 문항에 이미 있는 첨부라 하나 더 붙이지 않았습니다: '${name}'.`);
    await expect(rows).toHaveCount(1);
    const list = (await (await page.request.get(`/api/questions/${QID}/files`)).json()) as {
      attachments: { origName: string }[];
    };
    expect(list.attachments.filter((a) => a.origName === name)).toHaveLength(1);

    await page.route(`**/api/questions/${QID}/attachments`, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), existing: true, repaired: true } });
    });
    await pick(page, [file]);
    await expect(note).toContainText(`없어졌거나 손상된 첨부 파일을 되살렸습니다: '${name}'.`);
    await expect(rows).toHaveCount(1);
  } finally {
    await page.unroute(`**/api/questions/${QID}/attachments`).catch(() => {});
    const list = (await (await page.request.get(`/api/questions/${QID}/files`)).json()) as {
      attachments: { id: number; origName: string }[];
    };
    for (const a of list.attachments.filter((x) => x.origName === name)) {
      await page.request.delete(`/api/questions/attachments/${a.id}`);
    }
  }
});
