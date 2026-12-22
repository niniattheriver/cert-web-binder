/**
 * 브라우저 안내와 구형 브라우저 대응 E2E (설계서 §7 '브라우저 안내', 1.7.1)
 *
 * 전제: 데모 시드가 들어간 서버 하나(E2E_BASE_URL), admin/day1pass. 시드 자료는 읽기만 한다.
 *
 * - 정상 브라우저에서는 index.html의 확인 스크립트가 끼어들지 않는다.
 * - 화면 코드(진입 모듈)를 실행하지 못하면 하얀 화면 대신 '이 브라우저에서는 화면을 열지 못했습니다' 안내가 뜬다.
 *   버전이 낮은 브라우저는 진입 모듈을 구문 오류로 바꾸거나 요청을 끊어 흉내 낸다.
 * - Internet Explorer는 document.documentMode가 있고 모듈을 실행하지 않는 상황으로 흉내 낸다.
 *   실제 IE 엔진(MSHTML) 확인은 이 시험 밖에서 한다(설계서 §10 '브라우저 안내' 표).
 * - Promise.withResolvers가 없는 브라우저(Chrome, Edge 118 이하): 화면과 pdf.js worker 양쪽에서 지운 뒤에도
 *   보충 코드(web/src/polyfills.ts)가 다시 채워 PDF가 열린다. worker 쪽은 빌드한 서버에서만 확인한다
 *   (개발 서버의 worker는 import가 먼저 실행되어 맨 앞에 붙인 줄이 보충 코드보다 늦게 돈다).
 *
 * 실행 예(빌드한 서버, 설치된 Chrome):
 *   E2E_BASE_URL=http://localhost:8095 E2E_CHANNEL=chrome npx playwright test e2e/browser-support.spec.ts --workers=1
 */
import { test, expect as baseExpect, type Page } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 15_000 });

const USER = 'admin';
const PASS = 'day1pass';
const SEED_PDF = '가상기관 개인정보 처리지침';
const OLD_NOTICE = '이 브라우저에서는 화면을 열지 못했습니다';
const IE_NOTICE = 'Internet Explorer에서는 열리지 않습니다';

/** index.html이 부르는 진입 모듈: 빌드본은 /assets/index-*.js, 개발 서버는 /src/main.tsx */
const ENTRY = /\/(assets\/index-[^/?]+\.js|src\/main\.tsx)(\?.*)?$/;
/** pdf.js worker 진입 파일: 빌드본은 /assets/pdf-worker-*.js, 개발 서버는 /src/pdf/pdf-worker.ts */
const WORKER = /\/(assets\/pdf-worker-[^/?]+\.js|src\/pdf\/pdf-worker\.ts)(\?.*)?$/;

async function login(page: Page): Promise<void> {
  await page.goto('/');
  const idField = page.locator('label', { hasText: '아이디' }).locator('input');
  const yearCard = page.locator('.year-card.is-current');
  await expect(idField.or(yearCard).first()).toBeVisible({ timeout: 30_000 });
  if (await idField.isVisible()) {
    await idField.fill(USER);
    await page.locator('label', { hasText: '비밀번호' }).locator('input').fill(PASS);
    await page.getByRole('button', { name: /로그인/ }).click();
  }
  await expect(yearCard).toBeVisible({ timeout: 30_000 });
}

const rootText = async (page: Page) => (await page.locator('#root').innerText()).trim();

test('정상 브라우저: 안내문이 끼어들지 않고 로그인 화면이 그대로 있다', async ({ page }) => {
  await page.goto('/login');
  await expect(page.locator('label', { hasText: '아이디' })).toBeVisible();
  await page.waitForTimeout(2_500); // 확인 스크립트는 load 1초 뒤에 본다
  expect(await page.evaluate(() => (window as Window & { __binderBooted?: boolean }).__binderBooted)).toBe(true);
  await expect(page.getByText(OLD_NOTICE)).toHaveCount(0);
  await expect(page.locator('label', { hasText: '아이디' })).toBeVisible();
});

test('화면 코드를 실행하지 못하면(구문 오류) 안내문, 주소, 버전 확인 방법이 보인다', async ({ page, baseURL }) => {
  await page.route(ENTRY, (route) =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export const x = ;' }),
  );
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: OLD_NOTICE })).toBeVisible();
  const text = await rootText(page);
  expect(text).toContain('버전 100 이상');
  expect(text).toContain('chrome://version');
  // Aside와 ego lite도 Chrome으로 자신을 알리므로 제품을 구분할 수 없을 때는 Chromium 버전을 안내한다.
  const ua = await page.evaluate(() => navigator.userAgent);
  const edge = /Edg\/(\d+)/.exec(ua);
  const chromium = /Chrome\/(\d+)/.exec(ua);
  const name = edge ? `Microsoft Edge ${edge[1]}` : `Chromium ${chromium![1]} 기반 브라우저`;
  expect(text).toContain(`지금 브라우저: ${name}`);
  expect(text).toContain(new URL(baseURL!).origin + '/');
});

test('사용 안내에서 Aside와 ego lite의 확인된 버전을 볼 수 있다', async ({ page }) => {
  await login(page);
  await page.goto('/guide');
  const guide = page.getByRole('article');
  await expect(guide).toContainText('Aside 2.0.2651.161(Chromium 159)');
  await expect(guide).toContainText('ego lite 0.6.5.39(Chromium 158)');
});

test('창 분리: Chromium만 알리거나 Ctrl을 누르면 팝업 대신 새 탭을 요청한다', async ({ page }) => {
  await login(page);
  await page.goto('/q/8');
  const detach = page.getByRole('button', { name: '창 분리', exact: true });
  await expect(detach).toBeVisible();
  // 실제 팝업을 띄우지 않고 창 크기, 위치 지정을 요청했는지 확인한다.
  const requests = await page.evaluateHandle(() => {
    const features: string[] = [];
    window.open = (_url, _target, options) => {
      features.push(options ?? '');
      return null;
    };
    return features;
  });
  for (const brands of [['Chromium'], ['Chromium', 'Google Chrome'], ['Chromium', 'Microsoft Edge'], null]) {
    await page.evaluate((brands) => {
      Object.defineProperty(navigator, 'userAgentData', {
        configurable: true,
        value: brands ? { brands: brands.map((brand) => ({ brand })) } : undefined,
      });
    }, brands);
    await detach.click({ modifiers: brands ? [] : ['Control'] });
  }
  const popup = expect.stringContaining('popup=yes');
  expect(await requests.jsonValue()).toEqual(['', popup, popup, '']);
});

test('진입 모듈 요청이 끊겨도 안내문이 보인다', async ({ page }) => {
  await page.route(ENTRY, (route) => route.abort('connectionrefused'));
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: OLD_NOTICE })).toBeVisible();
});

test('Internet Explorer(문서 모드가 있고 모듈은 실행하지 않음): IE 안내가 보이고 구형 안내로 바뀌지 않는다', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, 'documentMode', { value: 11, configurable: true });
  });
  await page.route(ENTRY, (route) => route.abort('blockedbyclient'));
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: IE_NOTICE })).toBeVisible();
  await page.waitForTimeout(2_500);
  await expect(page.getByRole('heading', { name: IE_NOTICE })).toBeVisible();
  await expect(page.getByText(OLD_NOTICE)).toHaveCount(0);
  expect(await rootText(page)).toContain('PC의 기본 브라우저는 바꾸지 않아도 됩니다');
});

test('Promise.withResolvers가 없는 브라우저(화면, worker 모두)에서도 PDF가 열린다', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => {
    // pdf.js worker가 문서를 읽는 중에 화면을 옮기면 가끔 내는 종료 알림(viewer-tools.spec과 같은 예외)
    if (e.message !== 'Worker was terminated') errors.push(e.message);
  });
  // 화면: 앱 코드보다 먼저 지운다
  await page.addInitScript(() => {
    delete (Promise as unknown as { withResolvers?: unknown }).withResolvers;
  });
  // worker: 진입 파일 맨 앞에 지우는 줄을 붙인다. 그 뒤의 보충 코드가 다시 채워야 PDF가 열린다
  let workerPatched = 0;
  let devWorker = false;
  await page.context().route(WORKER, async (route) => {
    if (route.request().url().includes('/src/')) {
      devWorker = true;
      return route.continue();
    }
    const res = await route.fetch();
    workerPatched++;
    await route.fulfill({ response: res, body: 'delete Promise.withResolvers;\n' + (await res.text()) });
  });
  await login(page);
  // 보충 코드가 채운 함수인지(브라우저 내장 함수가 아님) 확인
  expect(
    await page.evaluate(() => String((Promise as unknown as { withResolvers?: unknown }).withResolvers)),
  ).not.toContain('[native code]');
  const { docs } = (await (await page.request.get('/api/docs')).json()) as { docs: Array<{ id: number; title: string }> };
  const doc = docs.find((d) => d.title === SEED_PDF);
  expect(doc, `시드 PDF '${SEED_PDF}'`).toBeTruthy();
  await page.goto(`/docs/${doc!.id}`);
  await expect(page.locator('.textLayer span').first()).toBeAttached({ timeout: 30_000 });
  if (!devWorker) expect(workerPatched).toBeGreaterThan(0);
  expect(await page.locator('#root').evaluate((el) => el.childElementCount)).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
