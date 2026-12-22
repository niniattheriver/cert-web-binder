/**
 * 기관 지표 삭제는 화면이 본 값과 연도 그대로일 때만 (w4c: R3-10).
 * - 목록을 연 뒤 다른 사람이 값을 바꿨으면 지우지 않고, 까닭을 말하고, 바뀐 값을 보인다.
 * - 값을 고치다 바로 [삭제]를 눌러도 한 번에 지워진다(자기가 방금 저장한 값은 충돌이 아니다).
 * - 그사이 다른 연도로 옮겨진 지표, 이미 지워진 지표도 까닭을 말하고 목록을 새로 읽는다.
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass.
 */
import { test, expect, type Page } from '@playwright/test';
import { FAKE_2027, login } from './fix3-w3c-cycle-helpers';

interface Metric {
  id: number;
  metricKey: string;
  value: string | null;
  rowVersion: number;
}

async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const res = await page.request.fetch(path, { method, data });
  expect(res.status(), `${method} ${path}: ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as T;
}
const find = async (page: Page, id: number): Promise<Metric | undefined> =>
  (await api<{ metrics: Metric[] }>(page, 'GET', '/api/org')).metrics.find((m) => m.id === id);

/** 지표를 하나 만들고 기관 정보를 연다. 끝나면 남은 지표를 지운다 */
async function withMetric(page: Page, key: string, run: (id: number) => Promise<void>): Promise<void> {
  const label = `시험 ${key}`;
  const { id } = await api<Metric>(page, 'POST', '/api/org/metrics', { metricKey: key, label, valueType: 'number', value: 10 });
  try {
    await page.goto('/org');
    await expect(rowOf(page, key)).toBeVisible();
    await run(id);
  } finally {
    const org = await api<{ cycle: { id: number }; metrics: Metric[] }>(page, 'GET', '/api/org');
    const left = org.metrics.find((m) => m.id === id);
    if (left) await api(page, 'DELETE', `/api/org/metrics/${id}`, { rowVersion: left.rowVersion, cycleId: org.cycle.id });
  }
}
const rowOf = (page: Page, key: string) => page.locator('.simple-table tbody tr', { hasText: `시험 ${key}` });
const valueOf = (page: Page, key: string) => rowOf(page, key).getByRole('textbox');
const notice = (page: Page) => page.locator('.notice-inline');

/** [삭제]를 누르고 뜨는 확인 창을 모두 받아들인다. 확인 창 수를 돌려준다 */
async function clickDelete(page: Page, key: string): Promise<() => number> {
  let asked = 0;
  page.on('dialog', (d) => {
    asked += 1;
    void d.accept();
  });
  await rowOf(page, key).getByRole('button', { name: '삭제' }).click();
  return () => asked;
}

test('목록을 연 뒤 다른 사람이 값을 바꾼 지표는 지우지 않고, 바뀐 값을 보인 뒤에 다시 지울 수 있다 (R3-10)', async ({ page }) => {
  await login(page);
  await withMetric(page, 'w4c_changed', async (id) => {
    const seen = (await find(page, id))!;
    await api(page, 'PATCH', `/api/org/metrics/${id}`, { rowVersion: seen.rowVersion, value: 77 }); // 다른 사람
    await clickDelete(page, 'w4c_changed');
    await expect(notice(page)).toContainText('그사이 다른 사용자가 수정해 삭제하지 않았습니다');
    await expect(valueOf(page, 'w4c_changed')).toHaveValue('77');
    expect((await find(page, id))?.value).toBe('77');
    // 바뀐 값을 본 뒤에는 지워진다
    await rowOf(page, 'w4c_changed').getByRole('button', { name: '삭제' }).click();
    await expect(rowOf(page, 'w4c_changed')).toHaveCount(0);
    expect(await find(page, id)).toBeUndefined();
  });
});

test('값을 고치다 바로 [삭제]를 누르면 한 번에 지워진다: 자기가 방금 저장한 값은 충돌이 아니다 (R3-10)', async ({ page }) => {
  await login(page);
  await withMetric(page, 'w4c_typing', async (id) => {
    // 저장은 서버에 닿았는데 응답이 늦는 상황: 삭제는 그 결과(새 버전)를 기다려 보낸다
    await page.route(`**/api/org/metrics/${id}`, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await page.waitForTimeout(200);
        return route.continue();
      }
      const response = await route.fetch();
      await page.waitForTimeout(400);
      await route.fulfill({ response });
    });
    await valueOf(page, 'w4c_typing').fill('55');
    const asked = await clickDelete(page, 'w4c_typing');
    await expect(rowOf(page, 'w4c_typing')).toHaveCount(0);
    expect(asked()).toBe(1);
    await expect(notice(page)).toHaveCount(0);
    expect(await find(page, id)).toBeUndefined();
  });
});

test('그사이 다른 연도로 옮겨졌거나 이미 지워진 지표는 까닭을 말하고 목록을 새로 읽는다 (R3-10)', async ({ page }) => {
  await login(page);
  await withMetric(page, 'w4c_moved', async (id) => {
    // 가져오기가 지표를 옮긴 상황은 서버 응답을 흉내 낸다(실제 이동은 서버 시험에서 확인)
    let sent: unknown = null;
    await page.route(`**/api/org/metrics/${id}`, async (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      sent = route.request().postDataJSON();
      await route.fulfill({ status: 409, json: { error: 'conflict', server: { id, cycle: FAKE_2027 } } });
    });
    const seen = (await find(page, id))!;
    const org = await api<{ cycle: { id: number } }>(page, 'GET', '/api/org');
    const reloaded = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/org');
    await clickDelete(page, 'w4c_moved');
    await reloaded;
    await expect(notice(page)).toContainText("그사이 '2027년 심사'의 지표로 옮겨져 삭제하지 않았습니다");
    expect(sent).toEqual({ rowVersion: seen.rowVersion, cycleId: org.cycle.id });
    await page.unroute(`**/api/org/metrics/${id}`);

    // 다른 사람이 먼저 지운 지표
    await expect(rowOf(page, 'w4c_moved')).toBeVisible();
    await api(page, 'DELETE', `/api/org/metrics/${id}`, { rowVersion: seen.rowVersion, cycleId: org.cycle.id });
    await rowOf(page, 'w4c_moved').getByRole('button', { name: '삭제' }).click();
    await expect(notice(page)).toContainText('이미 삭제되어 있습니다');
    await expect(rowOf(page, 'w4c_moved')).toHaveCount(0);
  });
});
