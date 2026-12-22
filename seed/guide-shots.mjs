#!/usr/bin/env node
/**
 * 사용 안내 화면 캡처 다시 찍기 → web/public/guide/*.png
 *
 * 버려도 되는 시험 서버에서만 실행한다. 이 스크립트는 데모 자료에 채점, 지적사항, 첨부, 링크,
 * 자유형식 문서, 기관 지표, 계정, 근거자료 새 버전, 2027년 문항 가져오기, 전체 백업을 실제로 써 넣는다.
 * 그래서 로그인 뒤 데모 시드(분야 50, 60, 문항 55개, 제목이 '가상기관'으로 시작하는 근거자료 6개,
 * 손대지 않은 2026년 주기 하나)가 아니면 아무것도 쓰지 않고 멈춘다.
 *
 * 준비(저장소 뿌리에서):
 *   1) 빈 data/ 로 데모 시드:   npm run seed:demo
 *   2) 서버와 웹 띄우기:         npm run dev        (또는 빌드한 서버 하나)
 * 실행:
 *   node seed/guide-shots.mjs --base http://localhost:5173 [--out web/public/guide] [--scale 1.5] [--channel chrome]
 *   Playwright 전용 Chromium 을 받지 않은 PC 는 --channel chrome 으로 설치된 Chrome 을 쓴다.
 *
 * 찍는 순서가 곧 자료 상태다:
 *   A. 데모 활동을 써 넣은 뒤: login, questions, detail, evidence, detach, docs, summary, org, users, search
 *   B. 개인정보 처리지침 2027 개정판을 화면에서 새 버전으로 올린 뒤: moved (자동으로 옮긴 근거), dashboard (빨간 알림),
 *      review, reconnect
 *   C. 2027년 문항 PDF 를 가져온 뒤: import, import-preview, import-done, year2027-detail, home
 *   D. 전체 백업을 만든 뒤: adminops. 서버 PC 의 경로가 보이는 저장 공간 칸은 찍지 않는다
 * 화면 크기는 1280×800, 배율은 --scale(기본 1.5). 마지막에 캡처마다 CSS 크기(픽셀 ÷ 배율)를 출력한다.
 * 사용 안내 Guide.tsx 의 SHOT_SIZE 에 붙여 넣는다: 그림이 늦게 읽혀도 자리가 흔들리지 않고, 작은 캡처는 제 크기로 보인다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const BASE = arg('base', 'http://localhost:5173').replace(/\/$/, '');
const OUT = path.resolve(repoRoot, arg('out', 'web/public/guide'));
const SCALE = Number(arg('scale', '1.5'));
const CHANNEL = arg('channel', undefined);
const VIEW = { width: 1280, height: 800 };
const DEMO_2027 = path.join(repoRoot, 'seed', 'demo-pdfs', '2027');

const log = (...a) => console.log('[guide-shots]', ...a);
const sizes = {};

/** PNG 머리에서 픽셀 크기를 읽는다 */
function pngSize(file) {
  const b = fs.readFileSync(file);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

async function shot(page, name, opts = {}) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(opts.settle ?? 600);
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, ...(opts.clip ? { clip: opts.clip } : {}) });
  sizes[name] = pngSize(file);
  log(`${name}.png ${sizes[name].w}×${sizes[name].h}`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch(CHANNEL ? { channel: CHANNEL } : {});
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: SCALE, locale: 'ko-KR' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const api = page.request;

  const json = async (res, what) => {
    if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await res.text()}`);
    return res.json();
  };
  const get = async (url) => json(await api.get(`${BASE}${url}`), `GET ${url}`);
  const send = async (method, url, data) =>
    json(await api.fetch(`${BASE}${url}`, { method, data }), `${method} ${url}`);

  // ── 0. 로그인 전 화면 ──
  await page.goto(`${BASE}/login`);
  await page.waitForSelector('.login-card');
  await page.waitForTimeout(400);
  const card = await page.locator('.login-card').boundingBox();
  const pad = 56;
  await shot(page, 'login', {
    clip: {
      x: Math.max(0, card.x - pad),
      y: Math.max(0, card.y - pad),
      width: Math.min(VIEW.width, card.width + pad * 2),
      height: Math.min(VIEW.height, card.height + pad * 2),
    },
  });

  await json(
    await api.post(`${BASE}/api/auth/login`, { data: { username: 'admin', password: 'day1pass' } }),
    '로그인',
  );

  // ── 안전장치: 손대지 않은 데모 시드인지 확인 ──
  const boot = await get('/api/bootstrap');
  const cats = boot.categories ?? [];
  const docs = (await get('/api/docs')).docs ?? [];
  const total = cats.reduce((n, c) => n + c.questionCount, 0);
  const answered = cats.reduce((n, c) => n + c.answeredCount, 0);
  const isDemo =
    cats.map((c) => c.code).sort().join(',') === '50,60' &&
    total === 55 &&
    answered <= 1 &&
    docs.length === 6 &&
    docs.every((d) => d.title.startsWith('가상기관')) &&
    (boot.cycles ?? []).length <= 1;
  if (!isDemo) {
    throw new Error(
      `데모 시드 상태가 아닙니다(분야 ${cats.map((c) => c.code).join(',')}, 문항 ${total}, 채점 ${answered}, 근거자료 ${docs.length}). ` +
        '빈 data/에서 npm run seed:demo를 실행한 서버에서만 실행하세요.',
    );
  }
  const cat50 = cats.find((c) => c.code === '50');
  const cat60 = cats.find((c) => c.code === '60');
  const qs50 = (await get(`/api/categories/${cat50.id}/questions`)).questions;
  const qs60 = (await get(`/api/categories/${cat60.id}/questions`)).questions;
  const byNo = new Map([...qs50, ...qs60].map((q) => [q.questionNo, q]));
  const qid = (no) => {
    const q = byNo.get(no);
    if (!q) throw new Error(`문항 없음: ${no}`);
    return q.id;
  };

  // ── A. 데모 활동 써 넣기 (모두 가상 내용) ──
  const score = async (no, choice, delta = 0, extra = {}) => {
    const full = await get(`/api/questions/${qid(no)}`);
    const max = full.maxScore ?? 0;
    const body = { rowVersion: full.rowVersion, answerChoice: choice, ...extra };
    if (choice === 'yes') body.score = Math.max(0, max - delta);
    if (choice === 'no') body.score = 0;
    if (choice === 'na') body.score = null;
    await send('PATCH', `/api/questions/${qid(no)}`, body);
  };
  await score('50.010.010', 'yes');
  await score('50.010.020', 'yes');
  await score('50.010.030', 'no', 0, { findingsText: '2025년 정기 교육을 받지 않은 부서 1곳: 재교육 일정 수립 필요' });
  await score('50.020.010', 'yes', 0.5, { findingsText: '동의서 서식의 보유기간 문구 보완 권고' });
  await score('50.030.020', 'yes');
  await score('50.040.010', 'yes', 0, { reviewed: true });
  await score('50.040.040', 'yes', 0, { reviewed: true });
  await score('60.020.010', 'yes');
  await score('60.020.030', 'yes');
  await score('60.030.010', 'no', 0, { findingsText: '퇴직자 계정 잠금이 늦어진 사례 2건' });
  await score('60.060.010', 'yes', 0, { reviewed: true });
  await score('60.060.020', 'yes');

  await send('POST', `/api/questions/${qid('50.010.020')}/links`, {
    url: 'https://example.org/privacy-policy',
    label: '개인정보 처리방침 게시 화면',
  });
  const csv = '파기일,대상,방법,확인자\r\n2026-03-04,보유기간 지난 검사의뢰서,문서 세단,가상직원A\r\n';
  await json(
    await api.post(`${BASE}/api/questions/${qid('50.030.010')}/attachments`, {
      multipart: { file: { name: '파기대장_2026.csv', mimeType: 'text/csv', buffer: Buffer.from('﻿' + csv, 'utf8') } },
    }),
    '첨부',
  );
  await send('POST', '/api/richdocs', {
    title: '개인정보 파기 이행 현황',
    questionId: qid('50.030.010'),
    contentPlain: '보유기간이 지난 검사의뢰서는 분기마다 세단하고 파기대장에 기록한다.',
    contentJson: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '파기 이행 현황' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '보유기간이 지난 검사의뢰서는 분기마다 세단하고 파기대장에 기록한다.' }],
        },
      ],
    },
  });
  await send('PATCH', '/api/org/settings', { orgName: '가상기관 진단검사의학과' });
  const metric = await send('POST', '/api/org/metrics', {
    metricKey: 'annual_tests',
    label: '전년도 검사 건수',
    unit: '건',
    valueType: 'integer',
    value: 128450,
  });
  const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
  await send('POST', '/api/admin/users', { username: 'kim.editor', displayName: '김편집', role: 'editor' });
  await send('POST', '/api/admin/users', { username: 'lee.viewer', displayName: '이열람', role: 'viewer', expiresAt: inDays(30) });
  await send('POST', '/api/admin/users', {
    username: 'audit.2026',
    displayName: '심사위원(가상)',
    role: 'viewer',
    expiresAt: inDays(14),
  });
  log('A. 데모 활동을 써 넣었습니다');

  // 카드 보기, 근거자료 연도 '전체'로 고정
  await page.goto(`${BASE}/`);
  await page.evaluate(() => {
    localStorage.setItem('dash-view', 'card');
    localStorage.setItem('docs-year', 'all');
  });

  await page.goto(`${BASE}/c/${cat50.id}`);
  await page.waitForSelector('.qrow-body');
  await shot(page, 'questions');

  await page.goto(`${BASE}/q/${qid('50.030.010')}`);
  await page.waitForSelector('.evd-map-btn');
  await page.waitForSelector('.qd3-pane-title');
  await page.waitForTimeout(1500);
  await shot(page, 'detail', { settle: 1200 });

  await page.locator('.evd-map-btn').click();
  await page.waitForSelector('.qpick-panel .omni-item');
  await shot(page, 'evidence');
  await page.keyboard.press('Escape');

  // 창 분리(듀얼 모니터): 문항 창과 떼어 낸 근거자료 창을 두 화면처럼 나란히 한 장에 담는다(브라우저로 합성)
  {
    const popupP = page.waitForEvent('popup');
    await page.locator('.qd3-pane-head').getByRole('button', { name: '창 분리' }).click();
    const pw = await popupP;
    await pw.setViewportSize(VIEW);
    await pw.waitForSelector('.pw-title');
    await pw.waitForSelector('.pvp-root .pdfViewer .page');
    await page.waitForSelector('.qd3-dock-btn');
    await pw.waitForTimeout(1500);
    await page.mouse.move(1, 1);
    const left = await page.screenshot();
    const right = await pw.screenshot();
    await pw.close(); // 문항 창은 오른쪽 칸을 되찾는다
    await page.waitForSelector('.qd3-pane-title');
    const comp = await ctx.newPage();
    await comp.setViewportSize({ width: 1280, height: 424 }); // 두 창(가로 624, 세로 390)과 위아래 여백만큼
    const img = (buf) =>
      `<img style="width:624px;border:1px solid #767676;display:block" src="data:image/png;base64,${buf.toString('base64')}">`;
    await comp.setContent(
      '<!doctype html><html><body style="margin:0;width:1280px;height:424px;background:#d6d6d6;display:flex;' +
        `gap:12px;align-items:center;justify-content:center">${img(left)}${img(right)}</body></html>`,
    );
    await comp.waitForLoadState('load');
    await shot(comp, 'detach', { settle: 300 });
    await comp.close();
  }

  await page.goto(`${BASE}/docs`);
  await page.waitForSelector('.doclib-row'); // 목록 보기가 기본
  await page.mouse.move(1, 1); // 앞 단계에서 남은 마우스 자리가 목록 줄에 걸려 그 줄만 회색으로 찍히지 않게
  await shot(page, 'docs');

  await page.goto(`${BASE}/summary`);
  await page.waitForSelector('.summary-table');
  await shot(page, 'summary');

  await page.goto(`${BASE}/org`);
  await page.waitForSelector('.org-section');
  await shot(page, 'org');

  await page.goto(`${BASE}/users`);
  await page.waitForSelector('table');
  await shot(page, 'users');

  await page.goto(`${BASE}/y/2026`);
  await page.waitForSelector('.dash-card');
  await page.keyboard.press('Control+K');
  await page.waitForSelector('.omni-input');
  await page.locator('.omni-input').fill('파기대장'); // 결과가 스크롤 없이 한 화면에 들어오는 낱말
  await page.waitForSelector('.omni-list li');
  await page.waitForTimeout(800);
  await shot(page, 'search');
  await page.keyboard.press('Escape');

  // ── B. 개인정보 처리지침 2027 개정판을 같은 문서의 새 버전으로 ──
  // 화면에서 올린다: '자동으로 옮긴 근거' 목록은 올린 직후의 이 화면에만 나온다
  const privacy = docs.find((d) => d.title === '가상기관 개인정보 처리지침');
  if (!privacy) throw new Error('가상기관 개인정보 처리지침 문서가 없습니다');
  await page.goto(`${BASE}/docs`);
  await page.locator('.doclib-row', { hasText: privacy.title }).getByRole('button', { name: '새 버전 업로드' }).click();
  const form = page.locator('form.doclib-upload');
  await form.getByLabel('버전 이름').fill('2027-1');
  await page.getByLabel('근거자료 연도').selectOption('2027');
  await form.locator('input[type=file]').first().setInputFiles({
    name: '가상지침서-개인정보처리지침.pdf',
    mimeType: 'application/pdf',
    buffer: fs.readFileSync(path.join(DEMO_2027, '가상지침서-개인정보처리지침.pdf')),
  });
  await form.getByRole('button', { name: '업로드', exact: true }).click();
  await page.waitForSelector('.doclib-moved details', { timeout: 60_000 });
  log(`B. 새 버전 올림: ${await page.locator('.doclib-notice').innerText()}`);
  await page.locator('.doclib-moved summary').click();
  await page.waitForSelector('.doclib-moved li a');
  await page.mouse.move(1, 1);
  await page.evaluate(() => document.querySelector('.app-content')?.scrollTo(0, 0)); // 폼을 누르며 내려간 만큼 되돌린다
  const listBox = await page.locator('.doclib-table').boundingBox();
  await shot(page, 'moved', {
    clip: { x: 0, y: 0, width: VIEW.width, height: Math.min(VIEW.height, Math.ceil(listBox.y + listBox.height) + 18) },
  });

  await page.goto(`${BASE}/y/2026`);
  await page.waitForSelector('.dash-flags');
  await shot(page, 'dashboard');

  // 확인 필요의 세 갈래가 한 장에 보이게 자동배점 문항을 하나 만든다: 점수를 직접 입력한 뒤 지표를 바꾸면, 입력한
  // 점수와 계산한 점수 가운데 고르는 줄이 생긴다
  {
    const id = qid('60.050.010');
    const rowVersion = async () => (await get(`/api/questions/${id}`)).rowVersion;
    const max = byNo.get('60.050.010').maxScore;
    await send('PATCH', `/api/questions/${id}/scoring-mode`, { mode: 'auto', rowVersion: await rowVersion() });
    await send('PUT', `/api/questions/${id}/auto-rule`, {
      sourceMetricKey: 'annual_tests',
      bands: [
        { lower: null, upper: 130000, score: max - 1 },
        { lower: 130000, upper: null, score: max },
      ],
      rowVersion: await rowVersion(),
    });
    await send('POST', `/api/questions/${id}/scoring-override`, {
      score: max - 0.5,
      reason: '건수를 다시 세는 중이라 임시로 입력',
      rowVersion: await rowVersion(),
    });
    await send('PATCH', `/api/org/metrics/${metric.id}`, { value: 131200, rowVersion: metric.rowVersion });
  }
  await page.goto(`${BASE}/review`);
  await page.waitForSelector('h1');
  await page.getByRole('button', { name: '입력한 점수로 확정' }).waitFor();
  await shot(page, 'review');

  await page.goto(`${BASE}/docs/${privacy.id}`);
  await page.waitForSelector('.docv-rail-item');
  await page.waitForTimeout(1500);
  await shot(page, 'reconnect', { settle: 1000 });

  // ── C. 2027년 문항 PDF 가져오기 (연도와 분야는 PDF 내용에서 읽는다: 파일 이름은 그대로) ──
  await page.goto(`${BASE}/import`);
  await page.waitForSelector('.import-year-row select');
  await page.locator('.import-year-row select').selectOption('2027');
  await page.locator('input[type=file]').setInputFiles([
    {
      name: '가상문항-50-개인정보보호.pdf',
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(DEMO_2027, '가상문항-50-개인정보보호.pdf')),
    },
    {
      name: '가상문항-60-정보보안.pdf',
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(DEMO_2027, '가상문항-60-정보보안.pdf')),
    },
  ]);
  await page.waitForSelector('.file-list li');
  await shot(page, 'import');

  await page.getByRole('button', { name: '업로드하고 미리보기' }).click();
  await page.waitForSelector('h1:has-text("가져오기 미리보기")', { timeout: 60_000 });
  await shot(page, 'import-preview');

  await page.getByRole('button', { name: '가져오기 실행' }).click();
  await page.waitForSelector('h1:has-text("가져오기 완료")', { timeout: 60_000 });
  await page.waitForSelector('.import-done-year');
  await page.mouse.move(1, 1);
  await shot(page, 'import-done');

  const boot27 = await get('/api/bootstrap');
  const cycle27 = (boot27.cycles ?? []).find((c) => c.year === 2027);
  if (!cycle27) throw new Error('2027년 주기가 만들어지지 않았습니다');
  const cats27 = (await get(`/api/bootstrap?cycle=${cycle27.id}`)).categories;
  // 60.060.010: 2027년판에서 설명이 바뀐 문항(변경 표시)이고 PDF, Word 근거 두 개를 물려받는다
  const c27 = cats27.find((c) => c.code === '60');
  const q27 = (await get(`/api/categories/${c27.id}/questions`)).questions.find((q) => q.questionNo === '60.060.010');
  await page.goto(`${BASE}/q/${q27.id}`);
  await page.waitForSelector('.qd3-pane-title');
  await page.waitForTimeout(1500);
  await shot(page, 'year2027-detail', { settle: 1200 });

  await page.goto(`${BASE}/`);
  await page.waitForSelector('.year-card');
  await shot(page, 'home');

  // ── D. 전체 백업을 하나 만들고 운영 점검 ──
  await send('POST', '/api/admin/backup/full');
  await page.goto(`${BASE}/admin`);
  await page.waitForSelector('.adminops-table');
  await shot(page, 'adminops');

  await browser.close();
  if (errors.length > 0) log(`화면 오류 ${errors.length}건: ${errors.join(' | ')}`);
  // Guide.tsx 의 SHOT_SIZE 에 붙여 넣을 CSS 크기(픽셀 ÷ 배율): 작은 캡처는 늘리지 않고 제 크기로 보인다
  log('Guide.tsx SHOT_SIZE (CSS px):');
  for (const [k, v] of Object.entries(sizes)) {
    console.log(`  '/guide/${k}.png': [${Math.round(v.w / SCALE)}, ${Math.round(v.h / SCALE)}],`);
  }
}

main().catch((e) => {
  console.error('[guide-shots 실패]', e);
  process.exit(1);
});
