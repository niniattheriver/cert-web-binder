/**
 * 무결성 점검기 (설계서 §2 무결성 불변식, §7 관리 대시보드 표시)
 * 기동 시 1회 + 주간 전수 점검. 결과는 app_setting('integrity:last')에 JSON으로 보존해
 * GET /api/admin/integrity 로 노출하고 재기동 후에도 유지한다.
 *
 * 점검 불변식(§2):
 *  1) 문서당 is_current=1 판본은 정확히 1개(활성 판본이 있는데 0개거나, 2개 이상이면 위반).
 *  2) 모든 판본의 sha256 파일이 디스크에 존재(주간 전수 검사).
 *  3) 채점 정합: no→score=0 / na→score IS NULL & allow_na=1 /
 *     yes→score IS NULL(미채점 허용) 또는 0..max_score & 0.5 간격. 배점이 없으면 0점만(남은 점수는 위반).
 *  4) question_passage·question_richdoc 조인이 soft-delete된 행을 참조하지 않음.
 *  5) 문항이 연결한 비-obsolete passage는 그 문서의 현재 판본에 앵커 행 존재(상태 불문).
 *  6) 첨부 저장소 파일(문항 첨부·지침서 원본·에디터 이미지)의 sha256 파일이 디스크에 존재.
 *  7) 채점 정합(composite/auto): composite → score==Σ리프 criterion.score,
 *     max_score==Σ리프 criterion.max_score(파서 오추출 감지망) / auto →
 *     score==auto_score_state.computed_score (score_overridden=1 은 제외). 두 방식 모두, 그리고 직접 넣은
 *     점수까지 점수는 배점 안에 있어야 한다: 새 문항 PDF 로 배점이 줄거나 없어진 뒤 남은 점수를 잡는다.
 *  8) PDF 외 판본(Word, Excel 등)은 렌더 모델(document_render) 행이 있다.
 *  9) 디스크에 있는 저장 파일(판본 원본, 첨부 저장소)의 내용이 이름(내용주소 SHA-256)과 같다. 바이트가 바뀌거나
 *     잘린 파일을 잡는다. 전부 읽어야 하므로 비동기 스트리밍으로 돌고(요청을 막지 않는다) runIntegrityCheckFull
 *     에만 들어 있다. 기동, 주간, [지금 점검 실행] 모두 이 전체 점검을 쓴다. 대상 목록은 전체 백업과 같은
 *     buildFileManifest 다.
 *
 * (읽기 전용 SQL: 도메인 데이터를 변경하지 않는다. 하드삭제, 수정 없음. 손상을 찾아도 표시만 한다.)
 */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { contentPath, contentRelPath, extForKind } from '../docs/store.js';
import { scoreWithinMax } from '../domain/scoring.js';
import { attachmentFileUses, documentFileUses, versionUse, type FileUse, type VersionUseRow } from '../files/file-uses.js';
import { sha256OfFile } from '../files/upload-util.js';
import { attachmentPath } from '../richdocs/service.js';
import { buildFileManifest } from './backup.js';

const SETTING_KEY = 'integrity:last';
const MAX_OFFENDERS = 50; // 결과 저장 시 위반 표본 상한(대량 위반 시 폭주 방지)
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface IntegrityCheck {
  name: string;
  ok: boolean;
  offenderCount: number;
  offenders: unknown[];
}

/** 파일 점검(2, 6, 9)의 위반 한 건: 어느 파일이고 어디에 쓰이는지(V7-OPS-02) */
export interface FileOffender {
  sha256: string;
  fileName: string | null;
  /** data/files 기준 저장 위치 */
  relPath: string;
  reason: string;
  usedIn: FileUse[];
}

const MISSING_REASON = '파일이 없음';

export interface IntegrityResult {
  checkedAt: string;
  ok: boolean;
  checks: IntegrityCheck[];
}

function checkIsCurrent(db: Database.Database): IntegrityCheck {
  const rows = db
    .prepare(
      `SELECT d.id AS documentId, d.title AS title,
              (SELECT COUNT(*) FROM document_version v WHERE v.document_id = d.id AND v.is_current = 1) AS current,
              (SELECT COUNT(*) FROM document_version v WHERE v.document_id = d.id
                 AND v.status IN ('active','superseded')) AS liveVersions
       FROM document d WHERE d.deleted_at IS NULL`,
    )
    .all() as { documentId: number; title: string; current: number; liveVersions: number }[];
  const offenders = rows
    .filter((r) => r.current > 1 || (r.liveVersions > 0 && r.current === 0))
    .map((r) => ({
      documentId: r.documentId,
      title: r.title,
      currentCount: r.current,
      reason: r.current > 1 ? 'is_current 버전이 2개 이상' : '활성 버전이 있으나 is_current 없음',
    }));
  return {
    name: '문서마다 현재 버전이 하나씩 있음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

function checkFilesExist(db: Database.Database, filesDir: string): IntegrityCheck {
  const rows = db
    .prepare(
      `SELECT dv.id AS versionId, dv.document_id AS documentId, dv.version_label AS versionLabel, dv.year AS year,
              d.title AS title, d.deleted_at AS docDeletedAt,
              dv.file_sha256 AS sha256, dv.file_name AS fileName, dv.file_kind AS fileKind, dv.extractor AS extractor
       FROM document_version dv JOIN document d ON d.id = dv.document_id`,
    )
    .all() as (VersionUseRow & {
    sha256: string;
    fileName: string;
    fileKind: string;
    /** 그림은 추출기 라벨이 저장 확장자를 정한다 (docs/store.ts extForKind) */
    extractor: string | null;
  })[];
  const offenders = rows
    .filter((r) => !fs.existsSync(contentPath(filesDir, r.sha256, extForKind(r.fileKind, r.extractor))))
    .map((r): FileOffender => ({
      sha256: r.sha256,
      fileName: r.fileName,
      relPath: contentRelPath(r.sha256, extForKind(r.fileKind, r.extractor)),
      reason: MISSING_REASON,
      usedIn: [versionUse(r)],
    }));
  return {
    name: '모든 버전의 원본 파일이 디스크에 있음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

/** 8) PDF 외 판본은 화면이 그릴 렌더 모델이 있어야 한다(없으면 뷰어가 빈 화면) */
function checkRenderModels(db: Database.Database): IntegrityCheck {
  const offenders = db
    .prepare(
      `SELECT dv.id AS versionId, dv.document_id AS documentId, dv.version_label AS versionLabel,
              dv.file_kind AS fileKind, dv.file_name AS fileName
       FROM document_version dv
       LEFT JOIN document_render r ON r.document_version_id = dv.id
       WHERE dv.file_kind <> 'pdf' AND dv.status <> 'failed' AND r.document_version_id IS NULL`,
    )
    .all();
  return {
    name: 'PDF가 아닌 버전의 화면용 데이터가 있음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

/** 재확인 대기 중인 문항이면 그렇다고 덧붙인다: 확인 필요 화면에서 고칠 수 있는 것과 거기에도 없는 것을 가른다 */
function withRecheck(reason: string, needsRecheck: number): string {
  return needsRecheck === 1 ? `${reason}, 재확인 대기` : reason;
}

/** 배점을 벗어난 점수의 사유. 배점 안이거나 점수가 없으면 null (범위 정의는 domain/scoring.ts) */
function outOfRangeReason(q: { score: number | null; maxScore: number | null; needsRecheck: number }): string | null {
  if (scoreWithinMax(q.score, q.maxScore)) return null;
  return withRecheck(
    q.maxScore === null ? `배점이 없는데 점수(${q.score})가 남음` : `점수(${q.score})가 배점(${q.maxScore}) 범위를 벗어남`,
    q.needsRecheck,
  );
}

function checkScoring(db: Database.Database): IntegrityCheck {
  const rows = db
    .prepare(
      `SELECT id, question_no AS questionNo, answer_choice AS answerChoice,
              score, max_score AS maxScore, allow_na AS allowNa, needs_recheck AS needsRecheck
       FROM question
       WHERE deleted_at IS NULL AND answer_choice IS NOT NULL AND scoring_mode = 'simple'`,
    )
    .all() as {
    id: number;
    questionNo: string;
    answerChoice: 'yes' | 'no' | 'na';
    score: number | null;
    maxScore: number | null;
    allowNa: number;
    needsRecheck: number;
  }[];

  const offenders: { questionId: number; questionNo: string; reason: string }[] = [];
  for (const r of rows) {
    let reason: string | null = null;
    if (r.answerChoice === 'no') {
      if (r.score !== 0) reason = "'아니오'인데 score가 0이 아님";
    } else if (r.answerChoice === 'na') {
      if (r.score !== null) reason = "'해당없음'인데 score가 NULL이 아님";
      else if (r.allowNa !== 1) reason = withRecheck("'해당없음'을 고를 수 없는 문항인데 해당없음", r.needsRecheck);
    } else if (r.answerChoice === 'yes') {
      // score NULL = 미채점 — 쓰기 검증(domain/scoring.ts)·채점 위젯이 허용하는 정상 중간 상태
      reason = outOfRangeReason(r);
      if (!reason && r.score !== null && !Number.isInteger(r.score * 2)) reason = '점수가 0.5 간격이 아님';
    }
    if (reason) offenders.push({ questionId: r.id, questionNo: r.questionNo, reason });
  }
  return {
    name: '단순 채점의 선택과 점수가 맞음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

function checkJoinSoftDelete(db: Database.Database): IntegrityCheck {
  const passageOffenders = db
    .prepare(
      `SELECT qp.question_id AS questionId, qp.passage_id AS passageId
       FROM question_passage qp
       JOIN question q ON q.id = qp.question_id
       JOIN passage p ON p.id = qp.passage_id
       WHERE (p.deleted_at IS NULL AND qp.deleted_at IS NOT q.deleted_at)
          OR (p.deleted_at IS NOT NULL AND qp.deleted_at IS NULL)`,
    )
    .all() as { questionId: number; passageId: number }[];
  const richOffenders = db
    .prepare(
      `SELECT qr.question_id AS questionId, qr.rich_doc_id AS richDocId
       FROM question_richdoc qr
       JOIN question q ON q.id = qr.question_id
       JOIN rich_doc r ON r.id = qr.rich_doc_id
       WHERE (r.deleted_at IS NULL AND qr.deleted_at IS NOT q.deleted_at)
          OR (r.deleted_at IS NOT NULL AND qr.deleted_at IS NULL)`,
    )
    .all() as { questionId: number; richDocId: number }[];
  const offenders = [
    ...passageOffenders.map((o) => ({ join: 'question_passage', ...o })),
    ...richOffenders.map((o) => ({ join: 'question_richdoc', ...o })),
  ];
  return {
    name: '지운 근거를 가리키는 연결이 남아 있지 않음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

function checkAnchorsOnCurrent(db: Database.Database): IntegrityCheck {
  // §2 첫 불변식: 문항이 연결한 모든 비-obsolete passage는 그 문서의 현재 판본에
  // 앵커 행이 존재해야 함(상태 불문 — 추적이 핵심). 위반 시 검수 큐·배지에서 조용히 사라진다.
  const offenders = db
    .prepare(
      `SELECT DISTINCT p.id AS passageId, p.document_id AS documentId, d.title AS title
       FROM passage p
       JOIN question_passage qp ON qp.passage_id = p.id
       JOIN question q ON q.id = qp.question_id AND q.deleted_at IS NULL
       JOIN document d ON d.id = p.document_id AND d.deleted_at IS NULL
       JOIN document_version dv ON dv.document_id = p.document_id AND dv.is_current = 1
       WHERE p.deleted_at IS NULL AND p.obsolete = 0
         AND NOT EXISTS (SELECT 1 FROM passage_anchor pa
                         WHERE pa.passage_id = p.id AND pa.document_version_id = dv.id)`,
    )
    .all() as { passageId: number; documentId: number; title: string }[];
  return {
    name: '연결된 하이라이트마다 현재 버전의 위치 정보가 있음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

function checkAttachmentFilesExist(db: Database.Database, filesDir: string): IntegrityCheck {
  // 첨부 저장소(files/attachments/) 참조분 — 백업 매니페스트(jobs/backup.ts)와 동일 대상.
  // soft delete된 문항 첨부도 포함(하드삭제 금지 — 파일은 보존 대상).
  const rows = db
    .prepare(
      `SELECT sha256, MIN(fileName) AS fileName FROM (
         SELECT sha256, orig_name AS fileName FROM question_attachment
         UNION ALL
         SELECT source_sha256, source_name FROM document_version WHERE source_sha256 IS NOT NULL
         UNION ALL
         SELECT sha256, orig_name FROM attachment
       ) GROUP BY sha256`,
    )
    .all() as { sha256: string; fileName: string | null }[];
  const missing = rows.filter((r) => !fs.existsSync(attachmentPath(filesDir, r.sha256)));
  return {
    name: '첨부, 원본, 편집기 그림 파일이 디스크에 있음',
    ok: missing.length === 0,
    offenderCount: missing.length,
    offenders: missing.slice(0, MAX_OFFENDERS).map((r): FileOffender => ({
      sha256: r.sha256,
      fileName: r.fileName,
      relPath: path.relative(filesDir, attachmentPath(filesDir, r.sha256)),
      reason: MISSING_REASON,
      usedIn: attachmentFileUses(db, r.sha256),
    })),
  };
}

function checkModeScoring(db: Database.Database): IntegrityCheck {
  const offenders: { questionId: number; questionNo: string; reason: string }[] = [];
  const eq = (a: number | null, b: number | null): boolean =>
    (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) < 1e-9);

  // composite: score == Σ리프 criterion.score / max_score == Σ리프 max (후자는 파서 오추출 감지망 — A-4)
  const composites = db
    .prepare(
      `SELECT id, question_no AS questionNo, score, max_score AS maxScore, needs_recheck AS needsRecheck
       FROM question WHERE deleted_at IS NULL AND scoring_mode = 'composite'`,
    )
    .all() as {
    id: number;
    questionNo: string;
    score: number | null;
    maxScore: number | null;
    needsRecheck: number;
  }[];
  const critStmt = db.prepare(
    `SELECT id, parent_id AS parentId, max_score AS maxScore, score
     FROM question_criterion WHERE question_id = ? AND deleted_at IS NULL`,
  );
  for (const q of composites) {
    const rows = critStmt.all(q.id) as {
      id: number;
      parentId: number | null;
      maxScore: number;
      score: number | null;
    }[];
    if (rows.length === 0) {
      offenders.push({ questionId: q.id, questionNo: q.questionNo, reason: '합산 문항인데 세부항목 없음' });
      continue;
    }
    const parents = new Set(rows.filter((r) => r.parentId != null).map((r) => r.parentId));
    const leaves = rows.filter((r) => !parents.has(r.id));
    const scored = leaves.filter((l) => l.score != null);
    const sum = scored.length === 0 ? null : scored.reduce((s, l) => s + (l.score as number), 0);
    const maxSum = leaves.reduce((s, l) => s + l.maxScore, 0);
    if (!eq(q.score, sum))
      offenders.push({ questionId: q.id, questionNo: q.questionNo, reason: 'score ≠ Σ세부항목 점수' });
    if (q.maxScore !== null && Math.abs(q.maxScore - maxSum) > 1e-9)
      offenders.push({
        questionId: q.id,
        questionNo: q.questionNo,
        reason: `배점(${q.maxScore}) ≠ Σ세부항목 배점(${maxSum})`,
      });
    const range = outOfRangeReason(q);
    if (range) offenders.push({ questionId: q.id, questionNo: q.questionNo, reason: range });
  }

  // auto: score == auto_score_state.computed_score (직접 넣은 점수는 계산값과 다를 수 있어 비교에서 뺀다).
  // 배점 범위는 직접 넣은 점수도 본다.
  const autos = db
    .prepare(
      `SELECT q.id, q.question_no AS questionNo, q.score, q.max_score AS maxScore,
              q.needs_recheck AS needsRecheck, q.score_overridden AS overridden,
              s.computed_score AS computedScore, s.question_id AS hasState
       FROM question q
       LEFT JOIN auto_score_state s ON s.question_id = q.id
       WHERE q.deleted_at IS NULL AND q.scoring_mode = 'auto'`,
    )
    .all() as {
    id: number;
    questionNo: string;
    score: number | null;
    maxScore: number | null;
    needsRecheck: number;
    overridden: number;
    computedScore: number | null;
    hasState: number | null;
  }[];
  for (const q of autos) {
    const computed = q.hasState == null ? null : q.computedScore;
    if (q.overridden === 0 && !eq(q.score, computed))
      offenders.push({
        questionId: q.id,
        questionNo: q.questionNo,
        reason: 'score ≠ 자동배점 계산값(스냅샷)',
      });
    const range = outOfRangeReason(q);
    if (range) offenders.push({ questionId: q.id, questionNo: q.questionNo, reason: range });
  }

  return {
    name: '합산, 자동 채점의 점수가 계산값과 맞음',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS),
  };
}

/** 전 불변식을 점검해 구조화된 결과를 반환한다(읽기 전용). */
export function runIntegrityCheck(
  db: Database.Database,
  filesDir: string,
  now: Date = new Date(),
): IntegrityResult {
  const checks = [
    checkIsCurrent(db),
    checkFilesExist(db, filesDir),
    checkScoring(db),
    checkJoinSoftDelete(db),
    checkAnchorsOnCurrent(db),
    checkAttachmentFilesExist(db, filesDir),
    checkModeScoring(db),
    checkRenderModels(db),
  ];
  return {
    checkedAt: now.toISOString(),
    ok: checks.every((c) => c.ok),
    checks,
  };
}

/** 9) 저장 파일의 내용이 이름(SHA-256)과 같은가. 없는 파일은 존재 점검(2, 6)이 맡으므로 건너뛴다 */
export async function checkFileHashes(db: Database.Database, filesDir: string): Promise<IntegrityCheck> {
  const manifest = buildFileManifest(db, filesDir);
  const offenders: Omit<FileOffender, 'usedIn'>[] = [];
  const seen = new Set<string>();
  for (const row of manifest.files) {
    if (!row.exists || seen.has(row.relPath)) continue;
    seen.add(row.relPath);
    try {
      const actual = await sha256OfFile(path.join(filesDir, row.relPath));
      if (actual !== row.sha256.toLowerCase()) {
        offenders.push({ sha256: row.sha256, fileName: row.fileName, relPath: row.relPath, reason: '내용이 올릴 때와 다름' });
      }
    } catch {
      offenders.push({ sha256: row.sha256, fileName: row.fileName, relPath: row.relPath, reason: '파일을 읽을 수 없음' });
    }
  }
  return {
    name: '저장된 파일 내용이 올릴 때와 같음(SHA-256 대조)',
    ok: offenders.length === 0,
    offenderCount: offenders.length,
    offenders: offenders.slice(0, MAX_OFFENDERS).map((o): FileOffender => ({
      ...o,
      // 같은 내용이라도 근거자료(files/sha256/)와 첨부(files/attachments/)는 저장 파일이 따로다
      usedIn: o.relPath.startsWith('attachments') ? attachmentFileUses(db, o.sha256) : documentFileUses(db, o.sha256),
    })),
  };
}

/** 전체 점검: 동기 불변식 8종 + 저장 파일 내용 대조(비동기). 화면과 예약 실행이 쓰는 점검 */
export async function runIntegrityCheckFull(
  db: Database.Database,
  filesDir: string,
  now: Date = new Date(),
): Promise<IntegrityResult> {
  const base = runIntegrityCheck(db, filesDir, now);
  const checks = [...base.checks, await checkFileHashes(db, filesDir)];
  return { checkedAt: now.toISOString(), ok: checks.every((c) => c.ok), checks };
}

/** 결과를 app_setting에 보존(재기동 후에도 유지, 백업에도 포함됨) */
export function persistIntegrityResult(db: Database.Database, result: IntegrityResult): void {
  db.prepare('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?, ?)').run(
    SETTING_KEY,
    JSON.stringify(result),
  );
}

export function getLastIntegrityResult(db: Database.Database): IntegrityResult | null {
  const row = db.prepare('SELECT value FROM app_setting WHERE key = ?').get(SETTING_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as IntegrityResult;
  } catch {
    return null;
  }
}

/** 점검 실행 + 보존을 한 번에(동기 불변식만, 파일 내용 대조 없음) */
export function runAndPersist(db: Database.Database, filesDir: string): IntegrityResult {
  const result = runIntegrityCheck(db, filesDir);
  persistIntegrityResult(db, result);
  return result;
}

/** 전체 점검 차례: 기동 점검이 도는 중에 [지금 점검 실행]을 눌러도 파일을 두 번 동시에 읽지 않고 차례로 돈다 */
let fullRunQueue: Promise<unknown> = Promise.resolve();

/** 전체 점검(파일 내용 대조 포함) 실행 + 보존 */
export function runAndPersistFull(db: Database.Database, filesDir: string): Promise<IntegrityResult> {
  const run = fullRunQueue.then(async () => {
    const result = await runIntegrityCheckFull(db, filesDir);
    persistIntegrityResult(db, result);
    return result;
  });
  fullRunQueue = run.catch(() => undefined);
  return run;
}

export interface Scheduler {
  stop(): void;
}

/**
 * 기동 직후 1회 + 주간 무결성 점검을 등록한다(process 로컬 타이머, unref).
 * 기동 점검은 다음 틱으로 미뤄 리슨을 막지 않고, 파일 내용 대조는 비동기라 도는 동안에도 요청을 받는다.
 */
export function startIntegrityScheduler(db: Database.Database, filesDir: string): Scheduler {
  const run = async () => {
    try {
      const result = await runAndPersistFull(db, filesDir);
      const failed = result.checks.filter((c) => !c.ok);
      if (result.ok) console.log('[무결성] 점검 통과');
      else console.warn(`[무결성] 이상 ${failed.length}건: ${failed.map((c) => c.name).join(', ')}`);
    } catch (err) {
      console.error('[무결성] 점검 실패:', (err as Error).message);
    }
  };

  const startTimer = setTimeout(() => void run(), 0);
  startTimer.unref?.();
  const interval = setInterval(() => void run(), WEEK_MS);
  interval.unref?.();

  return {
    stop() {
      clearTimeout(startTimer);
      clearInterval(interval);
    },
  };
}
