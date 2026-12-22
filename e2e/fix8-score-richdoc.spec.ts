/**
 * 자유형식 문서: 앞 저장이 늦게 실패해도 지금 내용이 저장됐으면 저장됨이라고 하고(G2-10), 떠난 뒤 연결이 모두 풀린 문서에만 남은
 * 글은 저장된 것으로 보지 않는다(G2-13, v1.7.2).
 * 시험마다 문서를 하나 만들고 끝에 지운다. 쓰는 문항: 60.030.030(40).
 */
import { test, expect } from '@playwright/test';
import { adminApi, editor, notice } from './fix3-w3a-edit-helpers';
import { saveGate } from './fix6-w4a-edit-helpers';
import { removeRichDoc } from './richdoc-util';

test('앞 저장의 실패 안내는 뒤이은 저장이 성공하면 사라진다(G2-10)', async ({ playwright, browser, baseURL }) => {
  const api = await adminApi(playwright, baseURL);
  const made = await api.post('/api/richdocs', {
    data: { title: '기록 A', contentJson: { type: 'doc', content: [{ type: 'paragraph' }] }, contentPlain: '', questionId: 40 },
  });
  const { id } = (await made.json()) as { id: number };
  const { ctx, page: p } = await editor(browser, 'w3aA');
  try {
    let fail = () => {};
    let arrived = false;
    const failing = new Promise<void>((r) => (fail = r));
    await p.route(`**/api/richdocs/${id}`, async (route) => {
      if (route.request().method() !== 'PATCH' || arrived) return route.fallback();
      arrived = true;
      await failing;
      await route.fulfill({ status: 503, json: { error: 'busy', details: '저장할 수 없습니다' } });
    });
    await p.goto(`/rich/${id}?question=40`);
    const title = p.getByRole('textbox', { name: '문서 제목' });
    const save = p.getByRole('button', { name: '저장', exact: true });
    const status = p.locator('.re-head .save-status');
    await expect(title).toHaveValue('기록 A');
    await title.fill('기록 B');
    await save.click();
    await expect.poll(() => arrived).toBe(true);
    await title.fill('기록 C');
    await save.click();
    fail();
    await expect.poll(async () => (await (await api.get(`/api/richdocs/${id}`)).json()).title).toBe('기록 C');
    await expect(status).toContainText('저장됨');
    await expect(status).not.toHaveClass(/is-error/);
  } finally {
    await ctx.close();
    await removeRichDoc({ request: api }, id);
    await api.dispose();
  }
});

const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

for (const [what, sameText] of [
  ['다른 사람이 같은 글을 저장하고 연결을 모두 풀었으면', true],
  ['다른 사람이 연결만 모두 풀었으면', false],
] as const) {
  test(`저장을 보내고 떠난 사이 ${what}, 글을 버리지 않고 문항을 열 링크를 보인다(G2-13)`, async ({ playwright, browser, baseURL }) => {
    const api = await adminApi(playwright, baseURL);
    const gate = await saveGate(baseURL);
    const { ctx, page: p } = await editor(browser, 'w3aA', gate.origin);
    const text = 'BASE 같은 글';
    const made = await api.post('/api/richdocs', {
      data: { title: '풀린 문서', contentJson: para('BASE'), contentPlain: 'BASE', questionId: 40 },
    });
    const { id } = (await made.json()) as { id: number };
    const area = p.locator('.re-editor .ProseMirror');
    try {
      await p.goto(`/rich/${id}?question=40`);
      await expect(area).toHaveText('BASE');
      gate.plan((b) => (b.contentPlain === text ? 'hold' : 'pass'));
      await area.locator('p').last().click();
      await p.keyboard.press('End');
      await p.keyboard.type(' 같은 글');
      await p.getByRole('link', { name: '60.030.030' }).first().click();
      const save = await gate.next((b) => b.contentPlain === text);
      if (sameText) {
        const r = await api.patch(`/api/richdocs/${id}`, {
          data: { rowVersion: 1, title: '풀린 문서', contentJson: para(text), contentPlain: text },
        });
        expect(r.status()).toBe(200);
      }
      expect((await api.delete(`/api/richdocs/${id}/links/40`)).ok()).toBe(true);
      gate.plan(() => 'pass');
      for (const s of gate.saves) s.release();
      await expect.poll(() => save.status).toBe(sameText ? 409 : 200);
      await p.goto('/c/1');
      await expect(notice(p)).toContainText('자유형식 문서 「풀린 문서」의 내용을 저장하지 못했습니다');
      // 두 번 열어 보고 떠나도 버릴 때까지 남는다
      for (let i = 0; i < 2; i++) {
        await notice(p).getByRole('button', { name: '문서 열기' }).click();
        await expect(area).toHaveText(text);
        await expect(p.locator('.re-conflict')).toContainText('이제 이 문서를 근거로 쓰지 않습니다');
        await expect(p.locator('.re-conflict').getByRole('link', { name: '문항 열기' })).toHaveAttribute('href', '/q/40');
        await p.goto('/c/1');
        await expect(notice(p)).toContainText('「풀린 문서」');
      }
    } finally {
      await ctx.close();
      await gate.close();
      await removeRichDoc({ request: api }, id);
      await api.dispose();
    }
  });
}
