/**
 * 한글을 조합하던 중에 문항을 옮길 때의 회귀 시험(v1.7.2: V1-EDIT-03).
 * IME 는 CDP 로 흉내 낸다: Input.imeSetComposition 이 조합 중인 글자, Input.insertText 가 확정이다.
 * 쓰는 문항: 50.070.010(23), 50.070.020(24). 시험마다 처음과 끝에 시드 값으로 되돌린다.
 */
import { test, expect } from '@playwright/test';
import {
  adminApi,
  box,
  conflictDialog,
  editor,
  notice,
  openQ,
  railItem,
  resetQuestion,
  saved,
  serverQ,
  title,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';

test('V1-EDIT-03: 조합 중에 뒤로 가면 마지막 음절은 쓰던 문항에 남고, 옮겨 온 문항의 글에는 들어가지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const [q1, q2] = [23, 24]; // 50.070.010, 50.070.020
  await resetQuestion(api, q1, '앞 문항');
  await resetQuestion(api, q2, '뒤 문항');
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, q1, '50.070.010');
    await railItem(B.page, '50.070.020').click();
    await expect(title(B.page)).toHaveText('50.070.020');
    await expect(box(B.page)).toHaveValue('뒤 문항');
    const cdp = await B.ctx.newCDPSession(B.page);
    const compose = (text: string) =>
      cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await typeAtEnd(B.page, ' ');
    await compose('확');
    await cdp.send('Input.insertText', { text: '확' });
    await compose('이');
    await compose('인');
    await expect(box(B.page)).toHaveValue('뒤 문항 확인');
    // 포커스를 그대로 둔 채 뒤로 간다(마우스의 뒤로 단추, Alt+왼쪽 화살표)
    await B.page.evaluate(() => window.history.back());
    await expect(title(B.page)).toHaveText('50.070.010');
    await expect(box(B.page)).toHaveValue('앞 문항');
    // 다음 글자를 치면 IME 가 조합하던 음절을 확정한다
    await cdp.send('Input.insertText', { text: '인' });
    await B.page.waitForTimeout(2_000);
    await expect(box(B.page)).toHaveValue('앞 문항');
    expect((await serverQ(api, q1)).findingsText).toBe('앞 문항');
    expect((await serverQ(api, q2)).findingsText).toBe('뒤 문항 확인');
    // 옮겨 온 문항의 칸에 다시 들어가면 여느 때처럼 쓸 수 있다
    await typeAtEnd(B.page, ' 이어서');
    await box(B.page).blur();
    await expect(saved(B.page)).toBeVisible({ timeout: 10_000 });
    expect((await serverQ(api, q1)).findingsText).toBe('앞 문항 이어서');
    await expect(conflictDialog(B.page)).toHaveCount(0);
    await expect(notice(B.page)).toHaveCount(0);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, q1, null);
    await resetQuestion(api, q2, null);
    await api.dispose();
  }
});
