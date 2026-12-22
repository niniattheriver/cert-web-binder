/**
 * 운영 점검(/admin) 화면(g6 수정 확인: OB-4, OB-5, PRE-28, SR-03, UI-06).
 * - 원본이 빠지거나 손상된 전체 백업, 새벽 자동 백업 실패가 '최근 백업' 칸에 따로 보인다.
 * - 불완전한 전체 백업을 만든 직후 '완료'가 아니라 '불완전'으로 알린다.
 * - 자료 점검이 저장된 파일 내용(SHA-256)까지 대조한다.
 * - 화면이 다른 화면처럼 가운데 정렬되고 여백이 있다(page 클래스).
 * - 전날 체크리스트의 백업 단계가 '전체 백업 완료'인지(불완전이 아닌지) 확인하라고 안내한다.
 * 상태와 불완전 응답은 응답을 가로채 흉내 낸다. 완전한 전체 백업은 실제로 하나 만든다(data/backups 에 ZIP 하나).
 */
import { test, expect, type Page } from '@playwright/test';

async function login(page: Page): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
}

test('운영 점검: 다른 화면처럼 가운데 정렬되고 왼쪽 여백이 있다', async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/users');
  const usersLeft = (await page.locator('h1').first().boundingBox())!.x;
  await page.goto('/admin');
  await expect(page.locator('h1', { hasText: '운영 점검' })).toBeVisible();
  const adminLeft = (await page.locator('h1', { hasText: '운영 점검' }).boundingBox())!.x;
  expect(adminLeft).toBeGreaterThan(100);
  expect(Math.abs(adminLeft - usersLeft)).toBeLessThan(80);
});

test('운영 점검: 불완전한 전체 백업과 새벽 자동 백업 실패를 최근 백업 칸에 따로 알린다', async ({ page }) => {
  await login(page);
  const now = new Date().toISOString();
  await page.route('**/api/admin/status', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { backups: Record<string, unknown> };
    body.backups = {
      count: 3,
      latest: 'full-backup-20261221-051121-incomplete.zip',
      latestBytes: 278992,
      latestAt: now,
      latestIncomplete: true,
      latestDb: { file: 'backup-20261220-090000.zip', bytes: 120000, at: now },
      latestFull: {
        file: 'full-backup-20261221-051121-incomplete.zip',
        bytes: 278992,
        at: now,
        complete: false,
        missingCount: 1,
        corruptCount: 2,
      },
      latestCompleteFull: { file: 'full-backup-20261201-090000.zip', bytes: 270000, at: '2026-12-01T00:00:00.000Z' },
      lastDailyFailure: { at: now, details: '저장 공간이 부족해 백업을 만들지 못했습니다. 오래된 백업을 정리하거나 저장 공간을 확보해 주세요.' },
    };
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/admin');
  const card = page.locator('.card', { has: page.locator('h2', { hasText: '백업' }) }).first();
  await expect(card.locator('.adminops-backup-latest')).toContainText('full-backup-20261221-051121-incomplete.zip');
  await expect(card.locator('.adminops-backup-latest .adminops-fail')).toContainText('불완전');
  await expect(card.locator('.adminops-backup-full .adminops-fail')).toContainText('원본 없음 1개');
  await expect(card.locator('.adminops-backup-full .adminops-fail')).toContainText('내용 손상 2개');
  await expect(card).toContainText('마지막 완전한 전체 백업: full-backup-20261201-090000.zip');
  await expect(card.locator('.adminops-backup-failure')).toContainText('새벽 자동 백업 실패');
  await expect(card.locator('.adminops-backup-failure')).toContainText('저장 공간이 부족해 백업을 만들지 못했습니다');
});

test('운영 점검: 불완전한 전체 백업을 만들면 완료가 아니라 불완전으로 알린다', async ({ page }) => {
  await login(page);
  await page.route('**/api/admin/backup/full', (route) =>
    route.fulfill({
      json: {
        ok: false,
        complete: false,
        zipFile: 'full-backup-20261221-051121-incomplete.zip',
        zipPath: 'data/backups/full-backup-20261221-051121-incomplete.zip',
        zipBytes: 278992,
        snapshotBytes: 200000,
        fileCount: 7,
        missingCount: 1,
        corruptCount: 1,
        corrupt: [],
        manifest: { fileCount: 9, totalBytes: 100000, missingCount: 1 },
        createdAt: new Date().toISOString(),
      },
    }),
  );
  await page.goto('/admin');
  await page.getByRole('button', { name: '전체 백업(원본 파일 포함)' }).click();
  const alert = page.locator('.adminops-backup-result');
  await expect(alert).toContainText('전체 백업을 만들었지만 불완전합니다');
  await expect(alert).toContainText('원본이 없는 파일 1개');
  await expect(alert).toContainText('파일 1개는 손상된 그대로 담겼습니다');
  await expect(page.getByText('✓ 전체 백업 완료')).toHaveCount(0);
});

test('운영 점검: 완전한 전체 백업은 완료로 알리고 전체 백업 칸에 그 파일이 잡힌다', async ({ page }) => {
  await login(page);
  await page.goto('/admin');
  await page.getByRole('button', { name: '전체 백업(원본 파일 포함)' }).click();
  await expect(page.getByText('✓ 전체 백업 완료')).toBeVisible({ timeout: 60_000 });
  const file = (await page.locator('.adminops-backup-result strong').first().textContent())!.trim();
  expect(file).toMatch(/^full-backup-\d{8}-\d{6}(-\d+)?\.zip$/);
  await expect(page.locator('.adminops-backup-full')).toContainText(file);
  await expect(page.locator('.adminops-backup-full .adminops-fail')).toHaveCount(0);
});

test('운영 점검: [지금 점검 실행]이 저장된 파일 내용(SHA-256)까지 대조한 항목을 보인다', async ({ page }) => {
  await login(page);
  await page.goto('/admin');
  await page.getByRole('button', { name: '지금 점검 실행' }).click();
  const row = page.locator('.adminops-table tr', { hasText: '저장된 파일 내용이 올릴 때와 같음(SHA-256 대조)' });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await expect(row).toContainText('통과');
});

test('운영 점검: 전날 체크리스트의 백업 단계가 불완전(원본 없음, 손상)이 아닌지 확인하라고 안내한다', async ({ page }) => {
  await login(page);
  await page.goto('/admin');
  const first = page.locator('.adminops-checklist li').first();
  await expect(first).toContainText('전체 백업 완료');
  await expect(first).toContainText('불완전');
});
