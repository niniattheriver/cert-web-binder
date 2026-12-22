/**
 * 문항 화면의 저장 충돌 회귀 시험(v1.7.2: V1-EDIT-01).
 * 쓰는 문항: 50.010.030(3), 50.010.040(4), 50.020.030(7), 50.020.010(5), 50.030.040(11). 시험마다 처음과 끝에 시드 값으로 되돌린다.
 */
import { test, expect } from '@playwright/test';
import {
  adminApi,
  apiPatch,
  box,
  conflictDialog,
  editor,
  isSave,
  openQ,
  radio,
  railItem,
  notice,
  resetQuestion,
  saved,
  serverQ,
  title,
  typeAtEnd,
} from './fix3-w3a-edit-helpers';

for (const [what, qid, no] of [
  ['점수', 3, '50.010.030'],
  ['검토완료', 4, '50.010.040'],
  ['세부항목', 7, '50.020.030'],
] as const) {
  test(`V1-EDIT-01: 다른 편집자가 ${what}만 바꾼 문항에서 쓰던 지적은 비교 창 없이 저장되고, 바뀐 ${what}도 화면에 들어온다`, async ({
    browser,
    playwright,
    baseURL,
  }) => {
    const api = await adminApi(playwright, baseURL);
    await resetQuestion(api, qid, 'BASE');
    const B = await editor(browser, 'w3aB');
    try {
      await openQ(B.page, qid, no);
      await expect(box(B.page)).toHaveValue('BASE');
      if (what === '점수') await apiPatch(api, qid, { answerChoice: 'no', score: 0 });
      else if (what === '검토완료') await apiPatch(api, qid, { reviewed: true });
      else {
        const r = await api.post(`/api/questions/${qid}/criteria`, {
          data: { rowVersion: (await serverQ(api, qid)).rowVersion, label: '세부 하나', maxScore: 0.5 },
        });
        expect(r.status()).toBe(201);
      }
      await typeAtEnd(B.page, ' mine'); // 멈추면 1.5초 뒤 자동 저장
      await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 8_000 }).toBe('BASE mine');
      await expect(saved(B.page)).toBeVisible();
      await expect(conflictDialog(B.page)).toHaveCount(0);
      await expect(box(B.page)).toHaveValue('BASE mine');
      if (what === '점수') {
        await expect(radio(B.page, /^아니오$/).locator('input')).toBeChecked();
        expect((await serverQ(api, qid)).answerChoice).toBe('no');
      }
      if (what === '검토완료') await expect(B.page.getByRole('button', { name: '✓ 검토완료' })).toBeVisible();
    } finally {
      await B.ctx.close();
      await resetQuestion(api, qid, null);
      await api.dispose();
    }
  });
}

test('V1-EDIT-01: 같은 사람이 다른 탭에서 점수만 넣은 뒤 이 탭의 지적 저장은 비교 창 없이 된다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 5; // 50.020.010
  await resetQuestion(api, qid, 'BASE');
  const B = await editor(browser, 'w3aB');
  try {
    const tab1 = B.page;
    const tab2 = await B.ctx.newPage();
    await openQ(tab1, qid, '50.020.010');
    await openQ(tab2, qid, '50.020.010');
    await radio(tab2, /^아니오$/).click();
    await expect(saved(tab2)).toBeVisible({ timeout: 10_000 });
    await tab1.bringToFront();
    await typeAtEnd(tab1, ' tab1');
    await expect.poll(async () => (await serverQ(api, qid)).findingsText, { timeout: 8_000 }).toBe('BASE tab1');
    await expect(conflictDialog(tab1)).toHaveCount(0);
    expect((await serverQ(api, qid)).answerChoice).toBe('no');
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-01: 글이 실제로 바뀐 충돌은 비교 창에 그 글을 쓴 사람을 적는다. 내 계정이 먼저 저장한 글이면 다른 사용자라 하지 않고 권장도 붙이지 않는다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 11; // 50.030.040
  await resetQuestion(api, qid, 'BASE');
  const A = await editor(browser, 'w3aA');
  const B = await editor(browser, 'w3aB');
  try {
    await openQ(B.page, qid, '50.030.040');
    await expect(box(B.page)).toHaveValue('BASE');
    // 편집자가가 글을 바꾸고, 그 뒤 관리자가 점수만 바꿨다: 먼저 글을 쓴 사람은 편집자가다
    await apiPatch(A.ctx.request, qid, { findingsText: '가의 글' });
    await apiPatch(api, qid, { answerChoice: 'no', score: 0 });
    await typeAtEnd(B.page, ' 나의 글');
    const dlg = conflictDialog(B.page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.locator('.conflict-title')).toContainText('다른 사용자가 먼저 저장했습니다: 50.030.040');
    await expect(dlg.locator('.conflict-sub')).toContainText('편집자가');
    await expect(dlg.locator('.conflict-sub')).not.toContainText('관리자');
    await dlg.getByRole('button', { name: '최신 내용 불러오기(권장)' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(box(B.page)).toHaveValue('가의 글');

    // 같은 계정의 다른 탭이 먼저 저장한 글
    await apiPatch(B.ctx.request, qid, { findingsText: '다른 탭의 글' });
    await typeAtEnd(B.page, ' 이 탭의 글');
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.locator('.conflict-title')).toContainText('50.030.040');
    await expect(dlg).not.toContainText('다른 사용자');
    await expect(dlg).toContainText('이 계정');
    await expect(dlg).toContainText('다른 탭의 글');
    await expect(dlg.getByRole('button', { name: '최신 내용 불러오기', exact: true })).toBeVisible();
    await dlg.getByRole('button', { name: '내 내용으로 덮어쓰기' }).click();
    await expect(dlg).toHaveCount(0);
    await expect.poll(async () => (await serverQ(api, qid)).findingsText).toBe('가의 글 이 탭의 글');
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await api.dispose();
  }
});

test('V1-EDIT-01: 지적 저장으로 다른 편집자의 새 점수를 받아들이면, 옛 점수를 보고 고른 선택은 그 점수를 덮지 않고 알린다', async ({
  browser,
  playwright,
  baseURL,
}) => {
  const api = await adminApi(playwright, baseURL);
  const qid = 3; // 50.010.030
  const next = 4; // 50.010.040
  await resetQuestion(api, qid, 'BASE');
  const B = await editor(browser, 'w3aB');
  try {
    // 지적 저장의 답을 붙잡아 두고, 그 뒤에 고른 점수는 줄에서 기다리게 한다
    let release!: () => void;
    let held = new Promise<void>((r) => (release = r));
    await B.page.route(new RegExp(`/api/questions/${qid}$`), async (route) => {
      const req = route.request();
      if (!isSave(req.method(), req.url(), qid, req.postData(), 'findingsText')) return route.continue();
      await held;
      return route.continue();
    });

    // 1) 화면에 있는 동안
    await openQ(B.page, qid, '50.010.030');
    await typeAtEnd(B.page, ' 1');
    const sent1 = B.page.waitForRequest((r) => isSave(r.method(), r.url(), qid, r.postData(), 'findingsText'));
    await box(B.page).blur();
    await sent1;
    await radio(B.page, /^예$/).click();
    await B.page.waitForTimeout(900); // 점수 저장이 줄에 들어간 뒤
    await apiPatch(api, qid, { answerChoice: 'no', score: 0 });
    release();
    await expect(B.page.getByText('다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.')).toBeVisible({ timeout: 10_000 });
    await expect(radio(B.page, /^아니오$/).locator('input')).toBeChecked();
    await B.page.waitForTimeout(500);
    expect(await serverQ(api, qid)).toMatchObject({ findingsText: 'BASE 1', answerChoice: 'no', score: 0 });

    // 2) 문항을 옮긴 뒤: 알림으로 남긴다
    held = new Promise<void>((r) => (release = r));
    await typeAtEnd(B.page, ' 2');
    const sent2 = B.page.waitForRequest((r) => isSave(r.method(), r.url(), qid, r.postData(), 'findingsText'));
    await box(B.page).blur();
    await sent2;
    await radio(B.page, /^예$/).click();
    await railItem(B.page, '50.010.040').click();
    await expect(title(B.page)).toHaveText('50.010.040');
    await apiPatch(api, qid, { answerChoice: 'yes', score: 1 });
    release();
    await expect(notice(B.page)).toContainText('「50.010.030」 점수를 저장하지 못했습니다', { timeout: 10_000 });
    expect(await serverQ(api, qid)).toMatchObject({ findingsText: 'BASE 1 2', answerChoice: 'yes', score: 1 });
  } finally {
    await B.ctx.close();
    await resetQuestion(api, qid, null);
    await resetQuestion(api, next, null);
    await api.dispose();
  }
});
