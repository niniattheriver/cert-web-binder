/** fix3-w3c-cycle-*.spec.ts 가 함께 쓰는 도우미: 로그인, 문항 id, 가짜 두 번째 연도(서버 데이터를 바꾸지 않는다) */
import { expect, type Page } from '@playwright/test';

export async function login(page: Page): Promise<void> {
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

export async function questionId(page: Page, no: string): Promise<number> {
  const r = await page.request.get(`/api/search?q=${encodeURIComponent(no)}`);
  expect(r.ok()).toBeTruthy();
  const body = (await r.json()) as { fastpath: { questionId: number } | null };
  expect(body.fastpath, `${no} 문항`).not.toBeNull();
  return body.fastpath!.questionId;
}

export function omnibox(page: Page) {
  return page.getByRole('dialog', { name: '검색' });
}

/** 데모 시드에는 2026 주기 하나뿐이다: 화면에만 보이는 2027 주기 */
export const FAKE_2027 = { id: 9027, name: '2027년 심사', status: 'active', year: 2027 };

/**
 * 연도 고르기에 2027 이 함께 보이도록 bootstrap 응답에만 더한다 (서버는 모른다).
 * current: 화면에만 2027 을 현재로 (함수로 주면 요청 때마다 묻는다: 다른 곳에서 현재 연도가 바뀐 상황)
 */
export async function addFake2027(page: Page, opts: { current?: () => boolean } = {}): Promise<void> {
  await page.route('**/api/bootstrap', async (route) => {
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    const json = (await res.json()) as { cycles?: unknown[] };
    await route.fulfill({
      response: res,
      json: {
        ...json,
        ...(opts.current?.() ? { activeCycle: FAKE_2027 } : {}),
        cycles: [{ ...FAKE_2027, questionCount: 1, answeredCount: 0, confirmedCount: 0, needsReviewCount: 0 }, ...(json.cycles ?? [])],
      },
    });
  });
}

/** 밖에서 열어 줄 때까지 기다리는 문 (응답을 붙잡아 두는 시험용) */
export function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
