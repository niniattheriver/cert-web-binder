/**
 * 채점 패널의 자동 재전송 E2E: 보던 채점과 같아 보여도 문항 내용이 바뀌었으면 다시 보내지 않는다.
 * 합산 문항을 열어 둔 사이 정정본이 문항 본문만 바꾸면, 배점과 세부항목은 그대로라 채점 내용은 같아 보인다.
 * 그때 넣은 항목 점수는 저장하지 않고, 바뀐 본문을 화면에 불러온 뒤 다시 확인하라고 알려야 한다.
 * (지적 저장으로 버전만 오른 경우에 그대로 저장되는 것은 fix-g2-scoring-review.spec.ts 가 본다)
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass, 저장소 루트에서 실행(seed/demo-pdfs 를 읽는다).
 * 60.070.020(배점 2, 다른 시험이 쓰지 않음)을 바꾸고, 데모 문항 PDF 를 다시 반영해 되돌린다. 다른 시험이 현재 연도를
 * 잠깐 바꿔도 되게 연도(2026)를 적어 부른다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const NO = '60.070.020';
const DEMO = '가상문항-60-정보보안.pdf';
const CATEGORY = 2; // 데모 시드의 2026년 '60 정보보안'

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}

/** 문항 하나만 든 정보보안 문항 PDF: 표지, 목차, 본문(데모 문항과 같은 줄 구성) */
async function questionPdf(page: Page, body: string): Promise<Buffer> {
  const sheets = [
    ['신임인증 심사점검표', '정보보안'],
    ['목 차', '7 침해사고 대응 3'],
    ['7 침해사고 대응', `문항 기본B ${NO} ${body}`, '배점', '(2) 아니오', '설명', '• 해당사항 없음'],
  ];
  const p = await page.context().newPage();
  await p.setContent(
    sheets
      .map((s) => `<section style="break-after:page">${s.map((l) => `<p style="white-space:nowrap">${l}</p>`).join('')}</section>`)
      .join(''),
  );
  const pdf = await p.pdf({ format: 'A4' });
  await p.close();
  return pdf;
}

/** 2026년 정보보안 분야에 덮어쓰기로 반영한다 */
async function overwrite(page: Page, name: string, buffer: Buffer): Promise<{ created: number; updated: number }> {
  const res = await page.request.post('/api/import/question-pdfs', {
    multipart: { year: '2026', files: { name, mimeType: 'application/pdf', buffer } },
  });
  expect(res.status(), await res.text()).toBe(200);
  const preview = (await res.json()) as { batchId: number };
  return api(page, 'POST', `/api/import/question-pdfs/${preview.batchId}/commit`, { mode: 'overwrite' });
}

test('합산 채점 중 정정본이 문항 본문만 바꾸면: 점수를 저장하지 않고, 바뀐 본문을 보인 뒤 다시 입력하게 한다', async ({ page }) => {
  await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  const listRow = async () => {
    const { questions } = await api<{ questions: { id: number; questionNo: string; body: string; maxScore: number }[] }>(
      page,
      'GET',
      `/api/categories/${CATEGORY}/questions`,
    );
    return { ...questions.find((x) => x.questionNo === NO)!, updatedAt: null, updatedByName: null };
  };
  const q = await listRow();
  expect(q.maxScore).toBe(2);
  const scoring = () =>
    api<{ rowVersion: number; criteria: { id: number; label: string; score: number | null }[] }>(
      page,
      'GET',
      `/api/questions/${q.id}/scoring`,
    );
  const rowVersion = async () => (await scoring()).rowVersion;
  const original = q.body.split('\n')[0]!;
  const changed = '연 1회 이상 침해사고 대응 모의훈련을 하지 않은 부서가 있는가?';
  let restored: unknown;
  try {
    await api(page, 'PATCH', `/api/questions/${q.id}/scoring-mode`, { mode: 'composite', rowVersion: await rowVersion() });
    for (const label of ['계획', '시행'])
      await api(page, 'POST', `/api/questions/${q.id}/criteria`, { label, maxScore: 1, rowVersion: await rowVersion() });

    await page.goto(`/q/${q.id}`);
    const panel = page.locator('.scoring-panel');
    const card = page.locator('.qd3-card', { has: page.getByRole('heading', { name: '문항', exact: true }) });
    await expect(card).toContainText(original);
    await panel.getByLabel('계획 점수').fill('1');
    await panel.getByLabel('계획 점수').press('Enter');
    await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('1');

    expect(await overwrite(page, '정정본-정보보안.pdf', await questionPdf(page, changed))).toMatchObject({ created: 0, updated: 1 });

    // 화면은 아직 옛 본문이다. 여기서 넣은 점수는 저장되지 않는다
    await expect(card).toContainText(original);
    const sent: number[] = [];
    page.on('response', (r) => {
      if (r.request().method() === 'PATCH' && r.url().includes('/api/questions/criteria/')) sent.push(r.status());
    });
    await panel.getByLabel('시행 점수').fill('1');
    await panel.getByLabel('시행 점수').press('Enter');
    await expect(panel.locator('.error-inline')).toContainText('문항 내용이나 배점이 바뀌어');
    await expect(card).toContainText(changed);
    await expect(panel.getByLabel('시행 점수')).toHaveValue('');
    expect(sent).toEqual([409]);
    expect((await scoring()).criteria.find((c) => c.label === '시행')!.score).toBeNull();

    // 바뀐 본문을 보고 다시 넣으면 저장된다
    await panel.getByLabel('시행 점수').fill('1');
    await panel.getByLabel('시행 점수').press('Enter');
    await expect(panel.locator('.criteria-total td').nth(1)).toHaveText('2');
    await expect(panel.locator('.error-inline')).toHaveCount(0);
    expect(sent).toEqual([409, 200]);
  } finally {
    restored = await overwrite(page, DEMO, fs.readFileSync(path.join(process.cwd(), 'seed', 'demo-pdfs', DEMO)));
    for (const c of (await scoring()).criteria)
      await api(page, 'DELETE', `/api/questions/criteria/${c.id}`, { rowVersion: await rowVersion() });
    await api(page, 'PATCH', `/api/questions/${q.id}/scoring-mode`, { mode: 'simple', rowVersion: await rowVersion() });
    // 채점하던 문항의 본문을 가져오기로 바꾸면 재확인이 붙는다(G3-7)
    await api(page, 'POST', `/api/questions/${q.id}/recheck-resolve`, { rowVersion: await rowVersion() });
  }
  expect(restored).toMatchObject({ created: 0, updated: 1 }); // 이 문항만 되돌아갔다
  expect(await listRow()).toEqual(q);
});
