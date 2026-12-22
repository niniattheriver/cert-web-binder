/**
 * 자유형식 문서 JSON 속성의 허용 목록 E2E (AS-07, AS-08, AS-09).
 * 서버는 저장할 때 속성을 고쳐 담는다(server/src/routes/richdocs-attrs.integration.test.ts). 여기서는 그 전에 저장된 문서
 * (상세 응답 본문에 위험한 속성을 끼워 넣어 흉내 낸다)도 화면이 안전하게 그리는지, 편집 화면의 링크가 noopener 로
 * 열리는지 본다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 만든 문서는 끝에서 지운다(소프트 삭제).
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';
import { removeRichDoc } from './richdoc-util'; // 삭제에는 화면이 본 값이 모두 있어야 한다(ANC-07)

const expect = baseExpect.configure({ timeout: 15_000 });

async function login(page: Page): Promise<void> {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearCard = page.locator('.year-card.is-current');
  await expect(idField.or(yearCard).first()).toBeVisible({ timeout: 30_000 });
  if (await idField.isVisible()) {
    await idField.fill('admin');
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill('day1pass');
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearCard).toBeVisible({ timeout: 30_000 });
}

const EVIL_ALIGN =
  'left; position: fixed; inset: 0; z-index: 2147483647; background: #fff url(http://evil.invalid/beacon.png); font-size: 48px';

/** 예전 서버가 그대로 저장해 둔 위험한 본문 */
const LEGACY_DOC = {
  type: 'doc',
  content: [
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableCell', attrs: { align: EVIL_ALIGN }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '만점 확인 완료' }] }] },
            { type: 'tableCell', attrs: { colspan: 20_000_000 }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '넓은 칸' }] }] },
          ],
        },
      ],
    },
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: '관련 규정 보기',
          marks: [{ type: 'link', attrs: { href: 'http://intranet.invalid/rule', target: '_blank', rel: 'opener', class: 'btn btn-primary' } }],
        },
      ],
    },
  ],
};

/** 정상 문서 하나를 만들고, 상세 응답의 본문만 LEGACY_DOC 로 바꿔 보이게 한다 */
async function legacyDoc(page: Page): Promise<number> {
  const res = await page.request.post('/api/richdocs', {
    data: { title: 'V-e2e 속성 시험', contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '속성 시험' }] }] } },
  });
  expect(res.status()).toBe(201);
  const id = ((await res.json()) as { id: number }).id;
  await page.route(`**/api/richdocs/${id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const r = await route.fetch();
    const body = (await r.json()) as Record<string, unknown>;
    await route.fulfill({ response: r, json: { ...body, contentJson: JSON.stringify(LEGACY_DOC) } });
  });
  return id;
}

test('예전에 저장된 위험한 속성: 표 칸이 화면을 덮지 않고, 큰 병합 수로 멈추지 않으며, 링크 rel/class 를 문서가 정하지 못한다', async ({ page }) => {
  await login(page);
  const outside: string[] = [];
  await page.route('http://evil.invalid/**', (route) => {
    outside.push(route.request().url());
    return route.abort();
  });
  const id = await legacyDoc(page);
  try {
    const t0 = Date.now();
    await page.goto(`/rich/${id}`);
    const editor = page.locator('.re-editor .ProseMirror');
    await expect(editor.locator('td').first()).toBeVisible();
    expect(Date.now() - t0).toBeLessThan(10_000);
    // 병합 수는 100 이하로 잘린다
    expect(await editor.locator('col').count()).toBeLessThanOrEqual(101);
    const td = await editor.locator('td').first().evaluate((el) => ({
      style: el.getAttribute('style') ?? '',
      position: getComputedStyle(el).position,
    }));
    expect(td.position).not.toBe('fixed');
    expect(td.style).not.toContain('position');
    const a = await editor.locator('a').first().evaluate((el) => ({ rel: el.getAttribute('rel'), cls: el.getAttribute('class') }));
    expect(a.rel ?? '').toContain('noopener');
    expect(a.rel ?? '').not.toMatch(/(^|\s)opener/);
    expect(a.cls ?? '').not.toContain('btn');

    // 문항 상세의 읽기 전용 페인(RichDocPane)도 같은 규칙
    const q = await page.request.post(`/api/richdocs/${id}/links`, { data: { questionId: 8 } });
    expect([200, 201]).toContain(q.status());
    await page.goto('/q/8');
    await expect(page.locator('.evd-rich-badge').first()).toBeVisible();
    // 방금 이은 문서는 근거 목록의 마지막이다: 그 번호 칩으로 읽기 전용 페인을 연다
    await page.locator('.evd-chips .evd-chip').last().click();
    const pane = page.locator('.richpane-body .ProseMirror');
    await expect(pane.locator('td').first()).toBeVisible();
    expect(await pane.locator('td').first().evaluate((el) => getComputedStyle(el).position)).not.toBe('fixed');
    const pa = await pane.locator('a').first().evaluate((el) => ({ rel: el.getAttribute('rel'), cls: el.getAttribute('class') }));
    expect(pa.rel ?? '').toContain('noopener');
    expect(pa.cls ?? '').not.toContain('btn');
    expect(outside).toEqual([]);
  } finally {
    await page.unroute(`**/api/richdocs/${id}`);
    await removeRichDoc(page, id);
  }
});

test('편집 화면에서 링크를 누르면 noopener, noreferrer 로 새 창을 연다', async ({ page }) => {
  await page.addInitScript(() => {
    const calls: unknown[][] = [];
    (window as unknown as { __opens: unknown[][] }).__opens = calls;
    window.open = ((...args: unknown[]) => {
      calls.push(args);
      return null;
    }) as typeof window.open;
  });
  await login(page);
  const res = await page.request.post('/api/richdocs', {
    data: {
      title: 'V-e2e 링크 열기',
      contentJson: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '규정 링크', marks: [{ type: 'link', attrs: { href: 'https://example.invalid/rule' } }] }] }],
      },
    },
  });
  expect(res.status()).toBe(201);
  const id = ((await res.json()) as { id: number }).id;
  try {
    await page.goto(`/rich/${id}`);
    const link = page.locator('.re-editor .ProseMirror a').first();
    await expect(link).toBeVisible();
    await expect(page.locator('.re-editor .ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await link.click();
    const opens = await page.evaluate(() => (window as unknown as { __opens: unknown[][] }).__opens);
    expect(opens).toHaveLength(1);
    expect(opens[0][0]).toBe('https://example.invalid/rule');
    expect(String(opens[0][2] ?? '')).toContain('noopener');
  } finally {
    await removeRichDoc(page, id);
  }
});
