/**
 * 웹 바인더 서버 진입점 (설계서 §1)
 * 단일 Node 프로세스가 JSON API와 (프로덕션에서) 정적 SPA를 한 포트로 서빙한다.
 * 기동 순서: DB 열기+마이그레이션(db/index) → 부트스트랩 시드 → 미들웨어/라우터 → listen.
 * 서버 시간대와 로그 줄 앞의 시각(log-time-install)은 다른 모듈의 날짜 계산과 기동 로그보다 먼저 정하도록 맨 먼저 불러온다.
 */
import './log-time-install.js';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, dataDir, rootDir } from './config.js';
import { ensureBootstrapData, initialAdminPasswordFile, needsSetup } from './db/bootstrap.js';
import { sweepTmpDir } from './files/upload-util.js';
import { db, dbPath, fresh } from './db/index.js';
import { ensurePracticeData } from './db/practice.js';
import { backfillReplacedSources } from './docs/source-history.js';
import { removeInProgressBackupTemps, startBackupScheduler, sweepStaleBackupTemps } from './jobs/backup.js';
import { startIntegrityScheduler } from './jobs/integrity.js';
import { applyTrustProxy, noStoreApiResponses, rejectCrossOriginWrites, rejectStaleTabWrites, trustProxyWarning } from './middleware/api-guards.js';
import { requireAdmin, requireEditor } from './middleware/auth.js';
import { jsonBody, jsonErrorHandler } from './middleware/json-body.js';
import { createSessionMiddleware } from './middleware/session.js';
import { createAdminRouter } from './routes/admin.js';
import { createUsersRouter } from './routes/users.js';
import { createAnchorsRouter } from './routes/anchors.js';
import { createAuthRouter, createMeHandler } from './routes/auth.js';
import { createDocsRouter } from './routes/docs.js';
import { createExportRouter } from './routes/export.js';
import importRouter from './routes/import.js';
import { createOrgRouter } from './routes/org.js';
import { createPracticeRouter } from './routes/practice.js';
import { createQuestionFilesRouter } from './routes/question-files.js';
import { createQuestionsRouter } from './routes/questions.js';
import { createReadinessRouter } from './routes/readiness.js';
import { createScoringRouter } from './routes/scoring.js';
import { createReviewRouter } from './routes/review.js';
import { createRichDocsRouter } from './routes/richdocs.js';
import { createSearchRouter } from './routes/search.js';
import { createSummaryRouter } from './routes/summary.js';
import { installShutdownHandlers } from './shutdown.js';
import { setupCodeFile } from './setup-code.js';
import { startBannerLines } from './start-banner.js';
import { timeZoneLogLine } from './timezone.js';

const pkg = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const filesDir = path.join(dataDir, 'files');
const backupsDir = path.join(dataDir, 'backups');

export const app = express();

// HTTPS 종단 프록시(Nginx/Caddy 등) 뒤 구동 지원 — X-Forwarded-* 를 신뢰해야
// req.secure 판정과 secure 세션 쿠키가 동작한다. 무조건 신뢰하지 않도록 설정값으로만 켠다.
if (config.trustProxy !== undefined && config.trustProxy !== false) {
  const problem = applyTrustProxy(app, config.trustProxy);
  if (problem) {
    console.error(`[기동 실패] ${problem}`);
    process.exit(1);
  }
  const warning = trustProxyWarning(config.trustProxy);
  if (warning) console.warn(`[설정 경고] ${warning}`);
}

// 설정 검사를 마친 뒤 첫 실행 기본값과 연습용 예시를 준비한다.
ensureBootstrapData(db, dataDir);
await ensurePracticeData(db, filesDir, fresh);

// 공통 보안 헤더 (내부망 전제라도 기본 방어선은 유지)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
// API 응답은 브라우저 캐시에 저장하지 않는다(공용 PC 에서 로그아웃 뒤에도 문서 내용이 열리지 않게). 다른 출처에서 보낸
// 변경 요청(CSRF)은 본문을 읽기 전에 거부한다 (middleware/api-guards.ts)
app.use('/api', noStoreApiResponses());
app.use('/api', rejectCrossOriginWrites());

app.use(jsonBody()); // 압축 본문은 풀지 않는다(middleware/json-body.ts)
app.use(createSessionMiddleware(db, dataDir));
// 다른 탭에서 계정이 바뀐 뒤 이전 탭이 보낸 변경 요청은 새 계정 이름으로 기록하지 않고 거부한다
app.use('/api', rejectStaleTabWrites());

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, version: pkg.version });
});

// 라우터 마운트 (계약: /api/auth만 공개, GET류 viewer 가능, 변경류 editor 이상)
// 초기 비밀번호 파일 자동 삭제는 실서버에서만 켠다(opt-in) — admin 비밀번호 변경·재설정 시 삭제
const initialPwFile = initialAdminPasswordFile(dataDir);
app.use('/api/auth', createAuthRouter(db, { initialPwFile, setupCodeFile: setupCodeFile(dataDir) }));
app.get('/api/me', createMeHandler(db)); // 공개 — 미로그인 시 user:null + 설정 반환
app.use('/api/search', createSearchRouter(db));
app.use('/api/docs', createDocsRouter(db)); // 업로드 파이프라인·라이브러리·판본 파일/페이지텍스트/앵커·전문검색
app.use('/api/import', requireEditor(db), importRouter);
app.use('/api', createQuestionsRouter(db));
app.use('/api', createAnchorsRouter(db)); // /api/anchors · /api/passages · /api/docs/versions/:vid/anchors
app.use('/api', createExportRouter(db)); // /api/export/all.xlsx · /category/:id.xlsx · /template.xlsx (editor↑)
app.use('/api', createRichDocsRouter(db)); // /api/richdocs(CRUD·링크) · /api/attachments(내용주소 이미지)
app.use('/api', createSummaryRouter(db)); // /api/summary — 결과 요약 (v1.5 Phase 1)
app.use('/api', createOrgRouter(db)); // /api/org — 기관 설정·지표 (v1.5 Phase 1)
app.use('/api/practice', createPracticeRouter(db));
app.use('/api', createReviewRouter(db)); // /api/review/summary — 검수 큐 집계 (v1.5 Phase 1)
app.use('/api', createQuestionFilesRouter(db, { filesDir })); // 문항 첨부·링크 (v1.5 Phase 2)
app.use('/api', createScoringRouter(db)); // 합산/자동 채점 (v1.5 Phase 3a)
app.use('/api', createReadinessRouter(db)); // 준비도 진단 C-2 (v1.5 Phase 3a)
app.use('/api/admin/users', requireAdmin(db), createUsersRouter(db, { initialPwFile })); // 사용자 계정 관리(admin) — 더 구체적 경로 먼저
app.use('/api/admin', requireAdmin(db), createAdminRouter(db, { dataDir, filesDir, backupsDir })); // 백업·무결성·상태(admin)

// API 404 (알 수 없는 /api 경로)
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'not_found' });
});

// 프로덕션: 빌드된 SPA 정적 서빙 + SPA 폴백 (API 경로 제외)
if (process.env.NODE_ENV === 'production') {
  const webDist = path.join(rootDir, 'web', 'dist');
  app.use(express.static(webDist));
  app.get(/^\/(?!api\/).*/, (_req, res) => {
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

// JSON 에러 핸들러 (라우터에서 next(err)로 넘어온 예외 포함, middleware/json-body.ts)
app.use(jsonErrorHandler);

/** 내부망 IPv4 주소 열거 — 다른 PC에서 접속할 주소 안내용 */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

const server = app.listen(config.port, () => {
  const userVersion = db.pragma('user_version', { simple: true }) as number;
  // 접속 주소 안내(Linux 서버는 브라우저 없이 쓰므로 내부망 주소부터, start-banner.ts)
  const setup = needsSetup(db);
  for (const line of startBannerLines({ version: pkg.version, port: config.port, lan: lanAddresses(), platform: process.platform, needsSetup: setup })) {
    console.log(line);
  }
  console.log(`[db] ${dbPath} 연결됨 (WAL, foreign_keys=ON, user_version=${userVersion})`);
  console.log(timeZoneLogLine());
  // 이전 버전의 초기 비밀번호 파일이 남아 있으면 매번 위치를 안내한다.
  if (!setup && fs.existsSync(initialPwFile)) {
    console.log(`[안내] 관리자(admin) 초기 비밀번호는 ${initialPwFile} 파일에 있습니다. 로그인해 비밀번호를 바꾸면 이 파일은 자동으로 지워집니다.`);
  }

  // 백업(매일 03:00)·무결성(기동+주간) 잡 등록 — process 로컬 타이머, cron 불요.
  // 테스트 환경에서는 타이머를 걸지 않는다.
  if (process.env.NODE_ENV !== 'test') {
    // 1.7.2 전에 바꾼 편집용 원본을 백업과 점검의 파일 목록에 넣는다(기동 점검보다 먼저, docs/source-history.ts)
    try {
      const { added, missing } = backfillReplacedSources(db, filesDir);
      if (added > 0) console.log(`[정리] 예전에 바꾼 편집용 원본 ${added}개를 전체 백업과 자료 점검 목록에 넣었습니다`);
      if (missing.length > 0) {
        const names = missing.slice(0, 10).join(', ') + (missing.length > 10 ? ` 외 ${missing.length - 10}개` : '');
        console.warn(`[정리] 예전에 바꾼 편집용 원본 ${missing.length}개는 파일이 이미 없습니다: ${names}`);
      }
    } catch (err) {
      console.error('[정리] 예전에 바꾼 편집용 원본을 목록에 넣지 못했습니다:', err);
    }
    startBackupScheduler(db, backupsDir);
    startIntegrityScheduler(db, filesDir);
    // 업로드 임시 파일 고아 스윕 — 프로세스 비정상 종료 잔존분 (Phase 2)
    const swept = sweepTmpDir(filesDir);
    if (swept > 0) console.log(`[정리] 업로드 임시 파일 ${swept}건 삭제 (files/tmp)`);
    // 백업, 내용주소 저장 도중 꺼진 지난 실행이 남긴 임시 파일 정리
    const sweptBackup = sweepStaleBackupTemps(backupsDir, filesDir);
    if (sweptBackup > 0) console.log(`[정리] 백업, 파일 저장 도중 남은 임시 파일 ${sweptBackup}건 삭제(backups, files)`);
  }
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[기동 실패] ${config.port}번 포트가 이미 사용 중입니다. config.json의 port를 바꾸거나 그 포트를 쓰는 다른 프로그램을 종료하세요.`);
    process.exit(1);
  }
  // Windows 는 Hyper-V, WSL, Docker 가 예약한 포트 범위나 IIS (HTTP.SYS)가 쓰는 포트에서 EADDRINUSE 대신 EACCES 를 준다
  if (err.code === 'EACCES') {
    const why =
      process.platform === 'win32'
        ? 'Windows 가 예약했거나 다른 프로그램이 혼자 쓰는 포트입니다.'
        : '이 계정에 그 포트를 열 권한이 없습니다(1024보다 작은 포트는 관리자 권한이 필요합니다).';
    console.error(`[기동 실패] ${config.port}번 포트를 열 수 없습니다(EACCES). ${why} config.json의 port를 다른 번호(예: 8090)로 바꾸세요.`);
    process.exit(1);
  }
  throw err;
});

// 종료 신호(Ctrl+C, 서비스 중지, Windows 실행 창 닫기, Ctrl+Break): 진행 중 백업의 임시 파일을 지우고,
// 새 연결을 닫고 DB를 정리한 뒤 종료(WAL 체크포인트 유실 방지, shutdown.ts)
installShutdownHandlers({ server, db, cleanup: removeInProgressBackupTemps });
