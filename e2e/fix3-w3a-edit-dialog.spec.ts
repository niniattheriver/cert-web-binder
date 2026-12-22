/**
 * 비교 창에서 [최신 내용 불러오기]를 고를 때 내 글이 사라지지 않는지의 회귀 시험(v1.7.2: R2-13, R2-17).
 * 쓰는 문항: 50.060.030(21), 50.060.040(22). 시험마다 처음과 끝에 시드 값으로 되돌린다.
 */
import { test, expect, type Page } from '@playwright/test';
import {
  adminApi,
  apiPatch,
  box,
  conflictDialog,
  editor,
  isSave,
  openQ,
  parked,
  radio,
  resetQuestion,
  serverQ,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** 이 문항의 첫 지적 저장이 받은 답을 문이 열릴 때까지 화면에 넘기지 않는다. status 는 서버가 답한 상태 코드 */
async function holdFirstFindingsAnswer(p: Page, qid: number, until: Promise<void>): Promise<{ status: Promise<number> }> {
  let answered = (_status: number) => {};
  const status = new Promise<number>((resolve) => (answered = resolve));
  let held = false;
  await p.route(`**/api/questions/${qid}`, async (route) => {
    const req = route.request();
    if (held || req.method() !== 'PATCH' || !(req.postData() ?? '').includes('"findingsText"')) return route.fallback();
    held = true;
    const res = await route.fetch();
    answered(res.status());
    await until;
    await route.fulfill({ response: res });
  });
  return { status };
}

test('R2-17: 저장이 거절되는 사이 이어 써서 비교 창에 보인 글은, 최신 내용을 불러올 때 서버의 기록에 남긴다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 21; // 50.060.030
  await resetQuestion(api, qid, 'BASE');
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '50.060.030');
    await expect(box(B.page)).toHaveValue('BASE');
    await apiPatch(api, qid, { findingsText: 'OTHER' });
    const g = gate();
    const first = await holdFirstFindingsAnswer(B.page, qid, g.opened);
    await typeAtEnd(B.page, ' head');
    await box(B.page).blur();
    expect(await first.status).toBe(409);
    await typeAtEnd(B.page, ' tail');
    g.open();
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.locator('.conflict-text').first()).toHaveText('BASE head tail');
    // 거절되며 남은 기록에는 ' tail' 이 없다: 불러오기 전에 창에 보인 글을 통째로 남긴다
    const recorded = B.page.waitForResponse(
      (r) => isSave(r.request().method(), r.url(), qid, r.request().postData(), 'BASE head tail'),
      { timeout: 5_000 },
    );
    await dlg.getByRole('button', { name: '최신 내용 불러오기(권장)' }).click();
    expect((await recorded).status()).toBe(409);
    await expect(dlg).toHaveCount(0);
    await expect(box(B.page)).toHaveValue('OTHER');
    expect((await serverQ(api, qid)).findingsText).toBe('OTHER');
    expect(await parked(B.page)).toEqual([]);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('R2-13: 최신 내용을 다시 받는 동안 비교 창은 닫히지 않고 칸은 고칠 수 없다. 받지 못하면 창에 까닭을 적고 글은 그대로 둔다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 22; // 50.060.040
  await resetQuestion(api, qid, 'BASE');
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '50.060.040');
    await expect(box(B.page)).toHaveValue('BASE');
    await apiPatch(api, qid, { findingsText: 'OTHER' });
    const g = gate();
    const first = await holdFirstFindingsAnswer(B.page, qid, g.opened);
    await typeAtEnd(B.page, ' mine');
    await box(B.page).blur();
    expect(await first.status).toBe(409);
    // 점수 저장이 그 뒤에 줄을 서고, 그사이 다른 사람이 점수를 바꾼다: 비교 창의 서버본보다 새 판을 이 화면이 알게 된다
    await radio(B.page, /^예$/).click();
    await B.page.waitForTimeout(800);
    await apiPatch(api, qid, { answerChoice: 'no' });
    const scoreRejected = B.page.waitForResponse((r) => isSave(r.request().method(), r.url(), qid, r.request().postData(), '"answerChoice"'));
    g.open();
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    expect((await scoreRejected).status()).toBe(409);
    await expect(radio(B.page, /^아니오$/).locator('input')).toBeChecked();

    const load = dlg.getByRole('button', { name: '최신 내용 불러오기(권장)' });
    // 1) 서버에 닿지 않으면 창과 글이 그대로 있다
    let failGet = true;
    let g2 = gate();
    await B.page.route(`**/api/questions/${qid}`, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await g2.opened;
      await (failGet ? route.abort('internetdisconnected') : route.continue());
    });
    await load.click();
    await expect(load).toBeDisabled();
    await B.page.keyboard.press('Escape');
    await B.page.waitForTimeout(300);
    await expect(dlg).toBeVisible();
    await expect(box(B.page)).toHaveJSProperty('readOnly', true);
    g2.open();
    await expect(dlg.getByRole('alert')).toContainText('최신 내용을 불러오지 못했습니다');
    await expect(box(B.page)).toHaveValue('BASE mine');
    // 2) 다시 누르면 받는 동안 창이 떠 있고, 받은 뒤에 칸을 바꾸고 닫는다
    failGet = false;
    g2 = gate();
    await load.click();
    await expect(dlg.getByRole('alert')).toHaveCount(0);
    await B.page.waitForTimeout(300);
    await expect(dlg).toBeVisible();
    await expect(box(B.page)).toHaveValue('BASE mine');
    g2.open();
    await expect(dlg).toHaveCount(0);
    await expect(box(B.page)).toHaveValue('OTHER');
    await expect(box(B.page)).toHaveJSProperty('readOnly', false);
    // 이어서 고친 글은 충돌 없이 저장된다
    await typeAtEnd(B.page, ' next');
    await box(B.page).blur();
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 10_000 }).toBe('OTHER next');
    await expect(dlg).toHaveCount(0);
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});
