/** 자유형식 문서를 고치는 사이, 문서를 연 문항만 연결이 풀리면 남은 문항에만 저장됐다고 알린다(v1.7.2, G2-12). 쓰는 문항: 40, 12 */
import { test, expect } from '@playwright/test';
import { adminApi, editor } from './fix3-w3a-edit-helpers';
import { removeRichDoc } from './richdoc-util';

const QID = 40; // 60.030.030
const OTHER = 12; // 50.040.010

test('고치던 문항만 연결이 풀리면, 남은 문항에만 저장됐다고 알린다 (G2-12)', async ({ playwright, browser, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const { ctx, page: p } = await editor(browser, 'w3aA');
  const made = await api.post('/api/richdocs', {
    data: {
      title: '연결 풀림',
      contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'BASE' }] }] },
      contentPlain: 'BASE',
      questionId: QID,
    },
  });
  const { id } = (await made.json()) as { id: number };
  const area = p.locator('.re-editor .ProseMirror');
  try {
    expect((await api.post(`/api/richdocs/${id}/links`, { data: { questionId: OTHER } })).status()).toBe(201);
    await p.goto(`/rich/${id}?question=${QID}`);
    await expect(area).toHaveText('BASE');
    expect((await api.delete(`/api/richdocs/${id}/links/${QID}`)).status()).toBe(200);
    await area.locator('p').last().click();
    await p.keyboard.press('End');
    await p.keyboard.type(' 내 글');
    await expect(p.getByText('60.030.030 문항의 연결이 풀려, 적은 내용은 이 문서를 아직 쓰는 50.040.010 문항의 근거에만')).toBeVisible();
    expect((await (await api.get(`/api/richdocs/${id}`)).json()).contentPlain).toBe('BASE 내 글');
  } finally {
    await ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});
