/**
 * 인쇄 보기가 앱이 아는 근거와 채점 상태를 그대로 찍는지(g6 수정 확인: OB-1, PRE-15, OB-2, OB-3, OB-7, SCO-03 인쇄 부분, UI-05).
 * 전제: 데모 시드(개인정보 보호 = 분야 1, 50.030.010 에 발췌 근거 1건). admin / day1pass.
 * 자료를 바꾸는 시험(첨부, 링크 추가)은 끝에 지워 되돌린다. 나머지는 응답을 가로채 상태만 흉내 낸다(시드 자료 무변경).
 */
import { test, expect, type Page, type Route } from '@playwright/test';

async function login(page: Page): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
}

interface ListQuestion {
  id: number;
  questionNo: string;
  answerChoice: 'yes' | 'no' | 'na' | null;
  score: number | null;
  maxScore: number | null;
  scoringMode?: string;
  hasAnswer: boolean | number;
}

async function questionsOf(page: Page, catId: number): Promise<ListQuestion[]> {
  const r = await page.request.get(`/api/categories/${catId}/questions`);
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { questions: ListQuestion[] }).questions;
}

async function qid(page: Page, catId: number, no: string): Promise<number> {
  const q = (await questionsOf(page, catId)).find((x) => x.questionNo === no);
  if (!q) throw new Error(`문항 ${no} 없음`);
  return q.id;
}

function block(page: Page, no: string) {
  return page.locator('article.pr-q', { has: page.locator('.pr-q-num', { hasText: no }) });
}

async function openPrint(page: Page, catId: number): Promise<void> {
  await page.goto(`/print/${catId}`);
  await expect(page.locator('article.pr-q').first()).toBeVisible({ timeout: 20_000 });
}

/** 분야 문항 목록 응답을 가로채 일부 문항의 값을 바꾼다 */
async function patchList(page: Page, catId: number, edit: (q: ListQuestion) => void): Promise<void> {
  await page.route(`**/api/categories/${catId}/questions`, async (route: Route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { questions: ListQuestion[] };
    body.questions.forEach(edit);
    await route.fulfill({ response: res, json: body });
  });
}

test('인쇄: 첨부만, 링크만 있는 문항에 그 첨부와 링크가 찍힌다', async ({ page }) => {
  await login(page);
  const linkQ = await qid(page, 1, '50.010.020');
  const attQ = await qid(page, 1, '50.010.030');
  const made: { links: number[]; attachments: number[] } = { links: [], attachments: [] };
  try {
    const l = await page.request.post(`/api/questions/${linkQ}/links`, {
      data: { url: 'https://intranet.example/qc/2026-03', label: '정도관리 회의록(전자결재)' },
    });
    expect(l.status()).toBe(201);
    made.links.push(((await l.json()) as { id: number }).id);
    const a = await page.request.post(`/api/questions/${attQ}/attachments`, {
      multipart: { file: { name: '정도관리기록.txt', mimeType: 'text/plain', buffer: Buffer.from('정도관리 기록 원본 (가상)\n') } },
    });
    expect(a.status()).toBe(201);
    made.attachments.push(((await a.json()) as { id: number }).id);

    await openPrint(page, 1);
    const linkEv = block(page, '50.010.020').locator('.pr-field-evidence');
    const attEv = block(page, '50.010.030').locator('.pr-field-evidence');
    await expect(linkEv).toContainText('링크: 정도관리 회의록(전자결재) (https://intranet.example/qc/2026-03)');
    await expect(linkEv).not.toContainText('연결된 근거 없음');
    await expect(attEv).toContainText('첨부: 정도관리기록.txt');
    await expect(attEv).not.toContainText('연결된 근거 없음');
  } finally {
    for (const id of made.links) await page.request.delete(`/api/questions/links/${id}`);
    for (const id of made.attachments) await page.request.delete(`/api/questions/attachments/${id}`);
  }
});

test('인쇄: 위치가 확정되지 않은 근거는 확인 필요로 찍고 현재 버전 라벨을 출처처럼 붙이지 않는다', async ({ page }) => {
  await login(page);
  const q8 = await qid(page, 1, '50.030.010');
  const real = (await (await page.request.get(`/api/questions/${q8}/evidence`)).json()) as {
    items: { type: string; docTitle: string; versionLabel: string; status: string }[];
  };
  const passage = real.items.find((i) => i.type === 'passage')!;
  expect(passage.status).toBe('resolved');
  // 새 버전 업로드의 재앵커링이 남기는 상태(확인 필요, 쪽 정보 없음, 이전 버전 인용)를 흉내 낸다
  await page.route(`**/api/questions/${q8}/evidence`, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    const p = body.items.find((i) => i.type === 'passage')!;
    p.status = 'needs_review';
    p.pageStart = null;
    p.pageLabel = null;
    await route.fulfill({ response: res, json: body });
  });
  await openPrint(page, 1);
  const ev = block(page, '50.030.010').locator('.pr-field-evidence');
  await expect(ev.locator('.badge-recheck')).toHaveText('확인 필요');
  await expect(ev.locator('.pr-source').first()).toHaveText(
    `${passage.docTitle}: 이전 버전 인용, 현재 버전 v${passage.versionLabel}에서 위치 확인 전`,
  );
  await expect(ev).not.toContainText(`${passage.docTitle} v${passage.versionLabel}`);
});

test('인쇄: 예만 고르고 점수를 넣지 않은 문항과 선택 전 문항은 0점이 아니라 미채점으로 찍는다', async ({ page }) => {
  await login(page);
  await patchList(page, 1, (q) => {
    if (q.questionNo === '50.010.040') Object.assign(q, { answerChoice: 'yes', score: null, scoringMode: 'simple' });
    if (q.questionNo === '50.010.020') Object.assign(q, { answerChoice: null, score: null, scoringMode: 'simple' });
    if (q.questionNo === '50.010.030') Object.assign(q, { answerChoice: 'no', score: 0, scoringMode: 'simple' });
  });
  await openPrint(page, 1);
  const max = async (no: string) =>
    ((await questionsOf(page, 1)).find((q) => q.questionNo === no)!.maxScore ?? 0).toString();
  await expect(block(page, '50.010.040').locator('.pr-grade')).toContainText(`점수: 미채점 / ${await max('50.010.040')}`);
  await expect(block(page, '50.010.020').locator('.pr-grade')).toContainText(`점수: 미채점 / ${await max('50.010.020')}`);
  await expect(block(page, '50.010.030').locator('.pr-grade')).toContainText(`점수: 0 / ${await max('50.010.030')}`);
  const tocRow = page.locator('.pr-toc-table tr', { hasText: '50.010.040' });
  await expect(tocRow.locator('.pr-toc-score')).toHaveText(`미채점 / ${await max('50.010.040')}`);
});

test('인쇄: 답변이 없는 문항에는 답변 칸을 찍지 않고, 답변이 있으면 싣는다', async ({ page }) => {
  await login(page);
  const q8 = await qid(page, 1, '50.030.010');
  await patchList(page, 1, (q) => {
    if (q.id === q8) q.hasAnswer = true;
  });
  await page.route(new RegExp(`/api/questions/${q8}$`), async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    body.answerPlain = '파기 대장을 분기마다 점검한다.';
    await route.fulfill({ response: res, json: body });
  });
  await openPrint(page, 1);
  await expect(page.locator('body')).not.toContainText('작성된 답변 없음');
  await expect(page.locator('.pr-field-answer')).toHaveCount(1);
  await expect(block(page, '50.030.010').locator('.pr-field-answer')).toContainText('파기 대장을 분기마다 점검한다.');
});

test('인쇄: 답변, 근거 조회가 실패하면 없음이 아니라 불러오지 못함으로 찍고 다시 불러올 수 있다', async ({ page }) => {
  await login(page);
  const q8 = await qid(page, 1, '50.030.010');
  await patchList(page, 1, (q) => {
    if (q.id === q8) q.hasAnswer = true;
  });
  let failing = true;
  await page.route(`**/api/questions/${q8}/evidence`, (route) => (failing ? route.abort('failed') : route.continue()));
  await page.route(new RegExp(`/api/questions/${q8}$`), (route) => (failing ? route.abort('failed') : route.continue()));
  await openPrint(page, 1);
  const b = block(page, '50.030.010');
  await expect(b.locator('.pr-field-answer')).toContainText('답변을 불러오지 못했습니다');
  await expect(b.locator('.pr-field-evidence')).toContainText('근거 목록을 불러오지 못했습니다');
  await expect(b).not.toContainText('연결된 근거 없음');
  const banner = page.locator('.pr-load-error[role="alert"]');
  await expect(banner).toContainText('1개 문항의 답변이나 근거를 불러오지 못했습니다');

  failing = false;
  await banner.getByRole('button', { name: '다시 불러오기' }).click();
  await expect(banner).toHaveCount(0);
  await expect(b.locator('.pr-field-evidence .pr-quote')).toHaveCount(1);
  await expect(b).not.toContainText('불러오지 못했습니다');
});
