/**
 * 운영 점검(/admin) (1.7.2, w3g-ops-auth)
 *  - V7-OPS-02 자료 점검의 이상 항목 아래에 어느 파일이고 어디에 쓰이는지(근거자료 제목, 문항 번호) 20건까지 보인다
 *  - V7-OPS-01 [원본 다시 올리기]로 없는 파일, 손상된 파일을 되살리고 바로 다시 점검한다. 안내 문장도 그 단추를 가리킨다
 *  - V9-CLOCK2027-01 서버가 쓰는 시간대와 지금 시각을 보인다
 *  - R2-01 만든 뒤 손상된 전체 백업과 생성 기록이 없는 전체 백업을 완전한 백업과 구분한다
 * 점검 결과는 응답을 가로채 흉내 낸다(이 시험은 서버의 저장 폴더를 건드리지 않는다). 내용이 다른 파일의 거절은 실제 서버 응답이다.
 */
import { test, expect, type Page } from '@playwright/test';

async function login(page: Page): Promise<void> {
  const r = await page.request.post('/api/auth/login', { data: { username: 'admin', password: 'day1pass' } });
  expect(r.ok()).toBeTruthy();
}

const HASH_CHECK = '저장된 파일 내용이 올릴 때와 같음(SHA-256 대조)';
const EXIST_CHECK = '첨부, 원본, 편집기 그림 파일이 디스크에 있음';

function corruptOffenders(n: number): unknown[] {
  return Array.from({ length: n }, (_, i) => ({
    sha256: String(i).padStart(64, '0'),
    fileName: `가상 기록 ${i + 1}.txt`,
    relPath: `attachments/00/${String(i).padStart(62, '0')}`,
    reason: '내용이 올릴 때와 다름',
    usedIn: [{ label: `2026년 문항 50.010.${String(i + 1).padStart(3, '0')} 첨부`, questionId: i + 1 }],
  }));
}

function failing(): unknown {
  return {
    checkedAt: new Date().toISOString(),
    ok: false,
    checks: [
      { name: '문서마다 현재 버전이 하나씩 있음', ok: true, offenderCount: 0, offenders: [] },
      {
        name: '단순 채점의 선택과 점수가 맞음',
        ok: false,
        offenderCount: 1,
        offenders: [{ questionId: 3, questionNo: '50.010.030', reason: '점수가 0.5 간격이 아님' }],
      },
      {
        name: EXIST_CHECK,
        ok: false,
        offenderCount: 2,
        offenders: [
          {
            sha256: 'a'.repeat(64),
            fileName: '구성도.png',
            relPath: `attachments/aa/${'a'.repeat(62)}`,
            reason: '파일이 없음',
            usedIn: [{ label: "자유형식 문서 '가상 회의록'의 그림", richDocId: 1 }],
          },
          { sha256: 'b'.repeat(64), fileName: '안 쓰는 그림.png', relPath: `attachments/bb/${'b'.repeat(62)}`, reason: '파일이 없음', usedIn: [] },
        ],
      },
      { name: HASH_CHECK, ok: false, offenderCount: 60, offenders: corruptOffenders(50) },
    ],
  };
}

const PASSED = {
  checkedAt: new Date().toISOString(),
  ok: true,
  checks: [
    { name: EXIST_CHECK, ok: true, offenderCount: 0, offenders: [] },
    { name: HASH_CHECK, ok: true, offenderCount: 0, offenders: [] },
  ],
};

test('V7-OPS-02: 이상 항목 아래에 파일 이름, 이유, 쓰는 곳(링크), 저장 위치를 20건까지 보인다', async ({ page }) => {
  await login(page);
  await page.route('**/api/admin/integrity', (route) => route.fulfill({ json: failing() }));
  await page.goto('/admin');
  const list = (check: string) => page.locator('.adminops-table tr', { hasText: check }).locator('xpath=following-sibling::tr[1]');

  const missing = list(EXIST_CHECK);
  await expect(missing).toContainText('구성도.png');
  await expect(missing).toContainText('파일이 없음');
  await expect(missing.getByRole('link', { name: "자유형식 문서 '가상 회의록'의 그림" })).toHaveAttribute('href', '/rich/1');
  await expect(missing).toContainText('지금 쓰는 곳 없음');

  const corrupt = list(HASH_CHECK);
  await expect(corrupt.locator('li')).toHaveCount(20);
  await expect(corrupt.locator('li').first()).toContainText('가상 기록 1.txt');
  await expect(corrupt.locator('li').first()).toContainText('내용이 올릴 때와 다름');
  await expect(corrupt.locator('li').first()).toContainText(`attachments/00/${'0'.repeat(62)}`);
  await expect(corrupt.getByRole('link', { name: '2026년 문항 50.010.001 첨부' })).toHaveAttribute('href', '/q/1');
  await expect(corrupt).toContainText('외 40건');

  const scoring = list('단순 채점의 선택과 점수가 맞음');
  await expect(scoring.getByRole('link', { name: '문항 50.010.030' })).toHaveAttribute('href', '/q/3');
  await expect(scoring).toContainText('점수가 0.5 간격이 아님');
});

test('V7-OPS-01: [원본 다시 올리기]로 고른 파일마다 결과를 알리고 바로 다시 점검한다', async ({ page }) => {
  await login(page);
  let runs = 0;
  await page.route('**/api/admin/integrity', (route) => route.fulfill({ json: runs > 0 ? PASSED : failing() }));
  await page.route('**/api/admin/integrity/run', (route) => {
    runs += 1;
    return route.fulfill({ json: PASSED });
  });
  // 첫 파일은 되살린 응답을 흉내 내고, 둘째 파일은 실제 서버가 거절한다(저장한 적 없는 내용)
  let posts = 0;
  await page.route('**/api/admin/files/restore', (route) => {
    posts += 1;
    return posts === 1 ? route.fulfill({ json: { ok: true, fileName: '구성도.png', restored: 1, intact: 0 } }) : route.fallback();
  });
  await page.goto('/admin');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '원본 다시 올리기' }).click(),
  ]);
  await chooser.setFiles([
    { name: '구성도.png', mimeType: 'image/png', buffer: Buffer.from('가상 그림') },
    { name: '고친 문서.pdf', mimeType: 'application/pdf', buffer: Buffer.from(`저장한 적 없는 내용 ${Date.now()}`) },
  ]);
  const result = page.locator('.adminops-restore-result');
  await expect(result).toContainText("되살림: '구성도.png'");
  await expect(result).toContainText("'고친 문서.pdf'은(는) 저장된 파일 가운데 내용이 같은 것이 없어 받지 않았습니다");
  await expect.poll(() => runs).toBe(1);
  await expect(page.locator('.adminops-table tr', { hasText: HASH_CHECK })).toContainText('통과');
  // 이상이 사라지면 단추도 사라지지만 결과 안내는 남는다
  await expect(page.getByRole('button', { name: '원본 다시 올리기' })).toHaveCount(0);
  await expect(result).toBeVisible();
});

test('V7-OPS-01: 불완전한 전체 백업 안내가 [원본 다시 올리기]를 가리킨다', async ({ page }) => {
  await login(page);
  await page.route('**/api/admin/backup/full', (route) =>
    route.fulfill({
      json: {
        ok: false, complete: false, zipFile: 'full-backup-20261221-051121-incomplete.zip',
        zipPath: 'data/backups/full-backup-20261221-051121-incomplete.zip', zipBytes: 278992, snapshotBytes: 200000,
        fileCount: 7, missingCount: 1, corruptCount: 1, corrupt: [],
        manifest: { fileCount: 9, totalBytes: 100000, missingCount: 1 }, createdAt: new Date().toISOString(),
      },
    }),
  );
  await page.goto('/admin');
  await page.getByRole('button', { name: '전체 백업(원본 파일 포함)' }).click();
  await expect(page.locator('.adminops-backup-result')).toContainText('[원본 다시 올리기]로 같은 파일을 올린 뒤 전체 백업을 다시 만드세요');
});

test('V9-CLOCK2027-01: 서버 시각과 시간대를 보인다', async ({ page }) => {
  await login(page);
  await page.goto('/admin');
  const card = page.locator('.card', { hasText: '서버 시각' });
  const status = await (await page.request.get('/api/admin/status')).json();
  expect(status.timeZone.now).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  await expect(card).toContainText(`${status.timeZone.zone}, ${status.timeZone.offset}`);
  await expect(card).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
});

test('R2-01: 만든 뒤 손상된 전체 백업은 손상으로, 생성 기록이 없는 것은 확인 전으로 보인다', async ({ page }) => {
  await login(page);
  const now = new Date().toISOString();
  let problem = 'size_changed';
  await page.route('**/api/admin/status', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { backups: Record<string, unknown> };
    body.backups = {
      ...body.backups,
      count: 2,
      latest: 'full-backup-20261221-051121.zip',
      latestBytes: 1024,
      latestAt: now,
      latestIncomplete: problem !== 'no_record',
      latestFull: { file: 'full-backup-20261221-051121.zip', bytes: 1024, at: now, complete: false, missingCount: 0, corruptCount: 0, problem },
      latestCompleteFull: { file: 'full-backup-20261201-090000.zip', bytes: 5 * 1024 * 1024, at: '2026-12-01T00:00:00.000Z' },
    };
    await route.fulfill({ response: res, json: body });
  });
  const card = page.locator('.card', { has: page.locator('h2', { hasText: '백업' }) }).first();
  const line = card.locator('.adminops-backup-full');

  await page.goto('/admin');
  await expect(line.locator('.adminops-fail')).toContainText('만든 뒤 크기가 바뀜');
  await expect(line).toContainText('full-backup-20261221-051121.zip');
  await expect(card).toContainText('마지막 완전한 전체 백업: full-backup-20261201-090000.zip');
  await expect(card).toContainText('5.0MB'); // 마지막 완전한 백업의 크기
  await expect(card).toContainText('전체 백업을 다시 만드세요');
  await expect(card).not.toContainText('원본 다시 올리기'); // 원본의 문제가 아니다

  problem = 'not_zip';
  await page.reload();
  await expect(line.locator('.adminops-fail')).toContainText('ZIP을 읽을 수 없음');

  problem = 'no_record';
  await page.reload();
  await expect(line).toContainText('확인 전');
  await expect(line).toContainText('생성 기록이 없어');
  await expect(line.locator('.adminops-fail')).toHaveCount(0);
  await expect(card.locator('.adminops-backup-latest .adminops-fail')).toHaveCount(0);
});
