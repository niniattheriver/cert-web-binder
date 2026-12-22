/**
 * 인쇄본 바닥글은 아래 여백에 찍히고 본문 글자를 덮지 않는다 (V10-WALKTHROUGH-07).
 * 예전에는 본문 영역 안 고정 위치라, 쪽을 꽉 채운 목차 표의 마지막 행 위에 겹쳐 찍혔다.
 * Chrome 의 PDF 저장(인쇄와 같은 @page 규칙)을 만들어 쪽마다 글자 위치를 본다.
 * 전제: 데모 시드가 들어간 서버(E2E_BASE_URL), admin/day1pass, 창 없는(headless) Chrome(여백 상자는 133, 159 에서 확인). 자료를 바꾸지 않는다.
 */
import { test, expect, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** print.css 의 @page 아래 여백 18mm (pt) */
const BOTTOM_MARGIN = (18 / 25.4) * 72;

interface Line {
  y: number;
  text: string;
}

/** 쪽마다 글자 줄(기준선 y, 왼쪽부터 이은 글자) */
async function printedPages(page: Page): Promise<Line[][]> {
  const data = new Uint8Array(await page.pdf({ preferCSSPageSize: true, printBackground: true }));
  const doc = await getDocument({ data, useSystemFonts: true }).promise;
  const pages: Line[][] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const { items } = await (await doc.getPage(n)).getTextContent();
    const byY = new Map<number, { x: number; s: string }[]>();
    for (const it of items) {
      if (!('str' in it) || it.str.trim() === '') continue;
      const y = Math.round(it.transform[5] * 2) / 2;
      byY.set(y, [...(byY.get(y) ?? []), { x: it.transform[4], s: it.str }]);
    }
    pages.push(
      [...byY].map(([y, parts]) => ({ y, text: parts.sort((a, b) => a.x - b.x).map((p) => p.s).join('') })).sort((a, b) => a.y - b.y),
    );
  }
  await doc.destroy();
  return pages;
}

const squash = (s: string) => s.replace(/\s+/g, '');

async function openPrint(page: Page, systemName?: string): Promise<{ category: string; systemName: string }> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
  const boot = await (await page.request.get('/api/bootstrap')).json();
  if (systemName) {
    boot.settings.systemName = systemName;
    await page.route('**/api/bootstrap*', (route) => route.fulfill({ json: boot }));
    await page.route('**/api/me', async (route) => {
      const res = await route.fetch();
      const me = await res.json();
      await route.fulfill({ response: res, json: { ...me, settings: { ...me.settings, systemName } } });
    });
  }
  const category = boot.categories[0] as { id: number; name: string };
  await page.goto(`/print/${category.id}`);
  await expect(page.locator('.pr-toc-table tbody tr').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return { category: category.name, systemName: boot.settings.systemName };
}

test('인쇄: 쪽마다 바닥글이 아래 여백에 있고, 본문 글자는 여백을 침범하지 않는다', async ({ page }) => {
  const { category, systemName } = await openPrint(page);
  const pages = await printedPages(page);
  expect(pages.length).toBeGreaterThan(3); // 표지, 목차(두 쪽), 문항
  pages.forEach((lines, i) => {
    const footer = lines.filter((l) => l.y < BOTTOM_MARGIN);
    expect(footer, `${i + 1}쪽 아래 여백의 줄`).toHaveLength(1);
    expect(squash(footer[0]!.text), `${i + 1}쪽 바닥글`).toContain(squash(`${category}, ${systemName} 인쇄본`));
    // 분야와 쪽 번호 n/N (설계서 §6.4)
    expect(squash(footer[0]!.text), `${i + 1}쪽 번호`).toMatch(new RegExp(`${i + 1}/${pages.length}$`));
    // 본문 안(여백 위)에는 바닥글이 겹쳐 찍히지 않는다. 표지 제목은 '… 인쇄본'이라 분야명이 붙은 글자로 본다
    const inside = lines.filter((l) => l.y >= BOTTOM_MARGIN && squash(l.text).includes(squash(`${category}, ${systemName}`)));
    expect(inside, `${i + 1}쪽 본문 안의 바닥글`).toEqual([]);
  });
});

test('인쇄: 시스템 이름에 따옴표나 역슬래시가 있어도 바닥글이 그대로 찍힌다', async ({ page }) => {
  const { category, systemName } = await openPrint(page, String.raw`검사실 "바인더" \2026; } 끝`);
  const pages = await printedPages(page);
  const footer = pages[1]!.filter((l) => l.y < BOTTOM_MARGIN);
  expect(footer).toHaveLength(1);
  expect(squash(footer[0]!.text)).toContain(squash(`${category}, ${systemName} 인쇄본`));
});
