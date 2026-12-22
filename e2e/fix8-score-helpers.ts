/**
 * fix8-score-*.spec.ts 공용 도구(v1.7.2): 화면을 열어 둔 사이 정정본 PDF 가 문항 본문을 바꾸게 한다.
 * 쓰는 문항: 60.070.020(2점). 다른 시험이 현재 연도를 잠깐 바꿔도 되게 연도(2026)를 적어 부른다.
 */
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { resetQuestion, serverQ } from './fix3-w3a-edit-helpers';

const NO = '60.070.020';
const DEMO = '가상문항-60-정보보안.pdf';
const CATEGORY = 2; // 데모 시드의 2026년 '60 정보보안'
export const CHANGED = '연 1회 이상 침해사고 대응 모의훈련을 하지 않은 부서가 있는가?';

/** 이 문항의 채점 요청을 지금 판으로 보낸다 */
export async function scoringApi(api: APIRequestContext, qid: number, method: string, url: string, data: Record<string, unknown>) {
  const r = await api.fetch(`/api/questions/${url}`, { method, data: { ...data, rowVersion: (await serverQ(api, qid)).rowVersion } });
  expect(r.ok(), await r.text()).toBe(true);
  return r.json();
}

/** 합산으로 바꾸고 항목(이름, 배점, 점수)을 넣는다 */
export async function makeComposite(api: APIRequestContext, qid: number, items: [string, number, number | null][]): Promise<number[]> {
  await scoringApi(api, qid, 'PATCH', `${qid}/scoring-mode`, { mode: 'composite' });
  const ids: number[] = [];
  for (const [label, maxScore, score] of items) {
    const { criteria } = await scoringApi(api, qid, 'POST', `${qid}/criteria`, { label, maxScore });
    const id = (criteria as { id: number; label: string }[]).find((c) => c.label === label)!.id;
    if (score != null) await scoringApi(api, qid, 'PATCH', `criteria/${id}`, { score });
    ids.push(id);
  }
  return ids;
}

async function overwrite(api: APIRequestContext, name: string, buffer: Buffer): Promise<void> {
  const res = await api.post('/api/import/question-pdfs', {
    multipart: { year: '2026', files: { name, mimeType: 'application/pdf', buffer } },
  });
  expect(res.status(), await res.text()).toBe(200);
  const { batchId } = (await res.json()) as { batchId: number };
  const done = await api.post(`/api/import/question-pdfs/${batchId}/commit`, { data: { mode: 'overwrite' } });
  expect(await done.json()).toMatchObject({ created: 0, updated: 1 });
}

/** 정정될 문항. correct() 는 본문만 반대 뜻(CHANGED)으로 바꾸고, restore() 는 데모 문항과 빈 채점으로 되돌린다 */
export async function correctable(api: APIRequestContext, page: Page) {
  const { questions } = await (await api.get(`/api/categories/${CATEGORY}/questions`)).json();
  const { id, body } = (questions as { id: number; questionNo: string; body: string }[]).find((x) => x.questionNo === NO)!;
  await resetQuestion(api, id, null);
  const sheets = [
    ['신임인증 심사점검표', '정보보안'],
    ['목 차', '7 침해사고 대응 3'],
    ['7 침해사고 대응', `문항 기본B ${NO} ${CHANGED}`, '배점', '(2) 아니오', '설명', '• 해당사항 없음'],
  ];
  const p = await page.context().newPage();
  await p.setContent(
    sheets
      .map((s) => `<section style="break-after:page">${s.map((l) => `<p style="white-space:nowrap">${l}</p>`).join('')}</section>`)
      .join(''),
  );
  const pdf = await p.pdf({ format: 'A4' });
  await p.close();
  return {
    id,
    no: NO,
    original: body.split('\n')[0]!,
    correct: () => overwrite(api, '정정본-정보보안.pdf', pdf),
    async restore() {
      if ((await serverQ(api, id)).body !== body) {
        await overwrite(api, DEMO, fs.readFileSync(path.join(process.cwd(), 'seed', 'demo-pdfs', DEMO)));
      }
      await resetQuestion(api, id, null);
    },
  };
}
export const bodyCard = (p: Page) => p.locator('.qd3-card', { has: p.getByRole('heading', { name: '문항', exact: true }) });
