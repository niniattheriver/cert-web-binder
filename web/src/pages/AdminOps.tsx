/**
 * 운영 점검 (admin 전용) — 설계서 §7
 * 비개발자 담당자가 백업·무결성·저장 공간을 버튼 클릭만으로 다루는 화면.
 * 인증심사(실사) 전날 체크리스트를 화면 안에서 순서대로 안내한다(체크 상태는 이 PC에 저장).
 */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  fetchAdminStatus,
  fetchIntegrity,
  restoreStoredFile,
  runAdminBackup,
  runAdminFullBackup,
  runIntegrity,
  type AdminStatus,
  type BackupBundleResult,
  type FileUse,
  type FullBackupInfo,
  type FullBackupResult,
  type IntegrityOffender,
  type IntegrityResult,
} from '../api';
import { useAuth } from '../auth';
import { errorMessage } from '../util';

/** 서버 자작 안내(details — 예: '이미 전체 백업이 진행 중입니다')를 일반 409 문구보다 우선 노출 */
function apiMessage(e: unknown): string {
  if (e instanceof ApiError && typeof e.body?.details === 'string') return e.body.details;
  return errorMessage(e);
}

function fmtBytes(n: number | null | undefined): string {
  if (n == null) return '-';
  if (n === 0) return '0';
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

/** 백업이 없거나 이 시간(ms)보다 오래되면 경고 */
const BACKUP_STALE_MS = 48 * 60 * 60 * 1000;

function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('ko-KR', { hour12: false });
}

/** 불완전한 전체 백업의 이유: ", 원본 없음 N개, 내용 손상 M개" (기록이 없으면 빈 문자열) */
function incompleteReason(missing: number | null | undefined, corrupt: number | null | undefined): string {
  const parts: string[] = [];
  if (missing != null && missing > 0) parts.push(`원본 없음 ${missing}개`);
  if (corrupt != null && corrupt > 0) parts.push(`내용 손상 ${corrupt}개`);
  return parts.length ? `, ${parts.join(', ')}` : '';
}

/** 점검 항목 하나 아래에 보이는 이상 목록의 최대 줄 수. 나머지는 '외 N건'(V7-OPS-02) */
const OFFENDER_ROWS = 20;
/** 파일 하나가 쓰이는 곳을 적는 최대 수. 나머지는 '외 N곳' */
const USE_ROWS = 5;

/** 저장 파일(원본, 첨부, 그림)이 없거나 손상된 것인가: [원본 다시 올리기]로 되살릴 수 있다 */
function isFileOffender(o: IntegrityOffender): boolean {
  return typeof o.sha256 === 'string';
}

function pathOfUse(u: FileUse): string | null {
  if (u.questionId != null) return `/q/${u.questionId}`;
  if (u.richDocId != null) return `/rich/${u.richDocId}`;
  if (u.documentId != null) return `/docs/${u.documentId}${u.versionId != null ? `?v=${u.versionId}` : ''}`;
  return null;
}

function MaybeLink({ to, children }: { to: string | null; children: string }) {
  return to ? <Link to={to}>{children}</Link> : <span>{children}</span>;
}

/** 이상 한 건. 파일이면 이름, 이유, 쓰는 곳, 저장 위치. 그 밖의 점검은 문항이나 자료와 이유, 모르는 모양이면 실린 값 그대로 */
function OffenderItem({ o }: { o: IntegrityOffender }) {
  const reason = o.reason ? `: ${o.reason}` : '';
  if (isFileOffender(o)) {
    const uses = o.usedIn ?? [];
    return (
      <li>
        <b>{o.fileName || '이름 없는 파일'}</b>
        {reason}
        {o.usedIn && (
          <div>
            쓰는 곳:{' '}
            {uses.length === 0
              ? '지금 쓰는 곳 없음'
              : uses.slice(0, USE_ROWS).map((u, i) => (
                  <span key={i}>
                    {i > 0 && ', '}
                    <MaybeLink to={pathOfUse(u)}>{u.label}</MaybeLink>
                  </span>
                ))}
            {uses.length > USE_ROWS && ` 외 ${uses.length - USE_ROWS}곳`}
          </div>
        )}
        {o.relPath && <div className="dim adminops-offender-path">저장 위치: {o.relPath}</div>}
      </li>
    );
  }
  if (o.questionNo) {
    return (
      <li>
        <MaybeLink to={o.questionId != null ? `/q/${o.questionId}` : null}>{`문항 ${o.questionNo}`}</MaybeLink>
        {reason}
      </li>
    );
  }
  if (o.title || o.fileName) {
    return (
      <li>
        <MaybeLink to={pathOfUse({ label: '', documentId: o.documentId, versionId: o.versionId })}>
          {`근거자료 '${o.title || o.fileName}'`}
        </MaybeLink>
        {reason}
      </li>
    );
  }
  return (
    <li>
      {Object.entries(o)
        .map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
        .join(', ')}
    </li>
  );
}

/** [원본 다시 올리기] 결과(파일 이름) */
interface RestoreResult {
  restored: string[];
  intact: string[];
  /** 받지 않은 파일의 이유 */
  refused: string[];
}

const CHECKLIST_KEY = 'd1-checklist-v1';

const CHECKLIST: { key: string; label: string }[] = [
  {
    key: 'backup',
    label:
      '위의 [전체 백업(원본 파일 포함)]을 눌러 백업 파일을 만들고, 결과가 "전체 백업 완료"인지(불완전: 원본 없음, 내용 손상이 아닌지) 확인합니다.',
  },
  { key: 'copy', label: '만들어진 전체 백업 ZIP (또는 data 폴더 전체)을 USB 같은 다른 장치에 복사해 둡니다.' },
  { key: 'integrity', label: '위의 [지금 점검 실행]을 눌러 모든 항목이 "통과"인지 확인합니다.' },
  { key: 'viewer', label: '사용자 계정 관리에서 심사위원용 열람 계정을 만들고 만료일을 정합니다.' },
  { key: 'lookup', label: '위쪽 검색창에 문항 번호를 넣고 3초 안에 그 문항을 여는 연습을 합니다.' },
  { key: 'export', label: '분야 화면에서 [엑셀 내보내기]와 인쇄가 되는지 확인합니다.' },
  { key: 'restart', label: '상시 운영 설정을 했다면, 서버 PC를 다시 켠 뒤에도 접속되는지 확인합니다.' },
];

function loadChecklist(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(CHECKLIST_KEY) ?? '{}') as Record<string, boolean>;
  } catch {
    return {};
  }
}

export default function AdminOps() {
  const { user } = useAuth();
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [integrity, setIntegrity] = useState<IntegrityResult | null>(null);
  const [backupResult, setBackupResult] = useState<BackupBundleResult | null>(null);
  const [fullResult, setFullResult] = useState<FullBackupResult | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreResult | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState<'backup' | 'fullBackup' | 'integrity' | 'restore' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>(loadChecklist);

  const reload = useCallback(async () => {
    try {
      const [s, i] = await Promise.all([fetchAdminStatus(), fetchIntegrity()]);
      setStatus(s);
      setIntegrity(i);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  // 관리자가 아니면 부르지 않는다(아래에서 '관리자 전용' 안내만 보인다. 부르면 403 이 콘솔에 찍힌다)
  const isAdmin = user?.role === 'admin';
  useEffect(() => {
    if (!isAdmin) return;
    void reload();
  }, [reload, isAdmin]);

  const toggleCheck = (key: string) => {
    const next = { ...checked, [key]: !checked[key] };
    setChecked(next);
    localStorage.setItem(CHECKLIST_KEY, JSON.stringify(next));
  };

  const onBackup = async () => {
    setBusy('backup');
    setError(null);
    setBackupResult(null); // 이전 성공 메시지가 새 실행 결과처럼 남지 않게
    setFullResult(null);
    try {
      const r = await runAdminBackup();
      setBackupResult(r);
      await reload();
    } catch (err) {
      setError(apiMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const onFullBackup = async () => {
    setBusy('fullBackup');
    setError(null);
    setBackupResult(null);
    setFullResult(null);
    try {
      const r = await runAdminFullBackup();
      setFullResult(r);
      await reload();
    } catch (err) {
      setError(apiMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const onIntegrity = async () => {
    setBusy('integrity');
    setError(null);
    try {
      setIntegrity(await runIntegrity());
      await reload();
    } catch (err) {
      setError(apiMessage(err));
    } finally {
      setBusy(null);
    }
  };

  /** 고른 파일을 하나씩 올려 되살리고, 맞는 파일이 하나라도 있었으면 바로 다시 점검한다 */
  const onRestore = async (list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (files.length === 0) return;
    setBusy('restore');
    setError(null);
    const out: RestoreResult = { restored: [], intact: [], refused: [] };
    for (const f of files) {
      try {
        const r = await restoreStoredFile(f);
        (r.restored > 0 ? out.restored : out.intact).push(f.name);
      } catch (err) {
        const notStored = err instanceof ApiError && err.body?.error === 'not_stored';
        out.refused.push(notStored ? apiMessage(err) : `'${f.name}': ${apiMessage(err)}`);
      }
      setRestoreResult({ ...out });
    }
    if (restoreInputRef.current) restoreInputRef.current.value = '';
    if (out.restored.length + out.intact.length > 0) await onIntegrity();
    else setBusy(null);
  };

  if (user && user.role !== 'admin') {
    return (
      <div className="page page-narrow">
        <h1>운영 점검</h1>
        <p className="dim">관리자 전용 화면입니다.</p>
      </div>
    );
  }

  const doneCount = CHECKLIST.filter((c) => checked[c.key]).length;
  const backupStale =
    status != null &&
    (status.backups.latestAt == null ||
      Date.now() - new Date(status.backups.latestAt).getTime() > BACKUP_STALE_MS);
  const latestFull: FullBackupInfo | null = status?.backups.latestFull ?? null;
  const dailyFailure = status?.backups.lastDailyFailure ?? null;
  // 방금 만든 전체 백업이 불완전한가(원본 누락, 내용 손상). 예전 서버 응답(complete 없음)은 누락 수로 판단
  const fullIncomplete =
    fullResult != null &&
    (fullResult.complete === false || fullResult.missingCount > 0 || (fullResult.corruptCount ?? 0) > 0);
  const fileTrouble = integrity != null && integrity.checks.some((c) => !c.ok && c.offenders.some(isFileOffender));
  const quoted = (names: string[]): string => names.map((n) => `'${n}'`).join(', ');

  return (
    <div className="page page-narrow adminops-page">
      <h1>운영 점검</h1>
      <p className="dim">
        백업과 자료 점검을 버튼 한 번으로 실행합니다. 인증심사(실사) 전날에는 아래 체크리스트를
        위에서부터 차례로 따라 하면 됩니다.
      </p>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}

      <div className="card">
        <h2 className="card-title">백업</h2>
        <p className="dim">
          두 가지 백업을 만들 수 있습니다. <b>빠른 백업</b>은 문항, 답변, 채점, 근거 연결이 담긴{' '}
          <b>데이터베이스의 사본만</b> ZIP으로 만듭니다. 업로드한 원본 파일(근거자료, 첨부)은 들어가지
          않고 몇 초면 끝납니다. <b>전체 백업</b>은 데이터베이스와{' '}
          <b>업로드한 원본 파일(근거자료, 첨부)까지 전부</b> 한 ZIP에 담습니다(파일이 많으면 몇 분). 둘 다 서버의 백업 폴더(<code>data</code> 폴더 안{' '}
          <code>backups</code>)에 저장되며, 매일 새벽 3시의 자동 백업과는 따로 만들어집니다. 이 ZIP은
          자동으로 지워지지 않으니 오래된 것은 가끔 직접 지워 주세요.
        </p>
        <p className="adminops-backup-latest">
          최근 백업:{' '}
          {backupStale ? (
            <strong className="adminops-fail">
              {status?.backups.latest
                ? `오래됨: ${status.backups.latest} (${fmtWhen(status.backups.latestAt)})`
                : '아직 없음'}
            </strong>
          ) : (
            <strong>{status?.backups.latest ?? '확인 중…'}</strong>
          )}
          {!backupStale && status?.backups.latestBytes != null && ` (${fmtBytes(status.backups.latestBytes)})`}
          {status?.backups.latestIncomplete && (
            <strong className="adminops-fail"> 불완전하거나 손상된 전체 백업입니다(아래 전체 백업 줄 참고)</strong>
          )}
          {status != null && `, 보관 중 ${status.backups.count}개`}
        </p>
        {dailyFailure && (
          <p className="adminops-backup-failure" role="alert">
            <strong className="adminops-fail">
              새벽 자동 백업 실패({fmtWhen(dailyFailure.at)}): {dailyFailure.details}
            </strong>
          </p>
        )}
        {status != null && (
          <p className="adminops-backup-full">
            전체 백업(원본 파일 포함):{' '}
            {latestFull == null ? (
              <span className="dim">아직 없음</span>
            ) : latestFull.complete ? (
              <>
                <strong>{latestFull.file}</strong> ({fmtWhen(latestFull.at)}, {fmtBytes(latestFull.bytes)})
              </>
            ) : latestFull.problem === 'no_record' ? (
              <>
                <span className="adminops-unverified">확인 전</span> <strong>{latestFull.file}</strong> (
                {fmtWhen(latestFull.at)}, {fmtBytes(latestFull.bytes)}). 생성 기록이 없어 이 서버가 만든 완전한 백업인지 알 수
                없습니다.
              </>
            ) : latestFull.problem ? (
              <strong className="adminops-fail">
                손상 의심: {latestFull.file} ({fmtWhen(latestFull.at)}, {fmtBytes(latestFull.bytes)},{' '}
                {latestFull.problem === 'size_changed' ? '만든 뒤 크기가 바뀜' : 'ZIP을 읽을 수 없음'})
              </strong>
            ) : (
              <strong className="adminops-fail">
                불완전: {latestFull.file} ({fmtWhen(latestFull.at)}
                {incompleteReason(latestFull.missingCount, latestFull.corruptCount)})
              </strong>
            )}
          </p>
        )}
        {latestFull != null && !latestFull.complete && (
          <p className="dim">
            {status?.backups.latestCompleteFull
              ? `마지막 완전한 전체 백업: ${status.backups.latestCompleteFull.file} (${fmtWhen(status.backups.latestCompleteFull.at)}, ${fmtBytes(status.backups.latestCompleteFull.bytes)}). `
              : '완전한 전체 백업이 없습니다. '}
            {!latestFull.problem &&
              '아래 [지금 점검 실행]으로 빠지거나 손상된 파일을 확인하고, 점검 결과 아래 [원본 다시 올리기]로 같은 파일을 올린 뒤 '}
            전체 백업을 다시 만드세요.
          </p>
        )}
        {backupStale && (
          <p className="dim">
            새벽 3시에 서버가 꺼져 있었는지 확인하고 아래 버튼으로 지금 하나 만들어 두세요.
          </p>
        )}
        <div className="btn-row">
          <button type="button" className="btn btn-primary" onClick={() => void onBackup()} disabled={busy !== null}>
            {busy === 'backup' ? '백업 만드는 중…' : '빠른 백업(DB만)'}
          </button>
          <button type="button" className="btn" onClick={() => void onFullBackup()} disabled={busy !== null}>
            {busy === 'fullBackup' ? '전체 백업 만드는 중…(파일이 많으면 몇 분 걸립니다)' : '전체 백업(원본 파일 포함)'}
          </button>
        </div>
        {backupResult && (
          <p className="adminops-ok" role="status">
            ✓ 빠른 백업 완료: <strong>{backupResult.zipFile}</strong> (
            {fmtBytes(backupResult.zipBytes)})이 서버 PC의 <code>{backupResult.zipPath}</code>에
            저장됐습니다. 업로드한 원본 파일(근거자료, 첨부)까지 보관하려면 [전체 백업(원본 파일 포함)]을
            쓰세요.
          </p>
        )}
        {fullResult && !fullIncomplete && (
          <p className="adminops-ok adminops-backup-result" role="status">
            ✓ 전체 백업 완료: <strong>{fullResult.zipFile}</strong> ({fmtBytes(fullResult.zipBytes)}
            , 담긴 파일 {fullResult.fileCount}개)이 서버 PC의 <code>{fullResult.zipPath}</code>에
            저장됐습니다. 이 ZIP을 USB 같은 다른 장치에 복사해 두면 안전하게 보관할 수 있습니다.
          </p>
        )}
        {fullResult && fullIncomplete && (
          <p className="adminops-backup-result" role="alert">
            <strong className="adminops-fail">전체 백업을 만들었지만 불완전합니다:</strong>{' '}
            <strong>{fullResult.zipFile}</strong> ({fmtBytes(fullResult.zipBytes)}, 담긴 파일 {fullResult.fileCount}
            개, 서버 PC의 <code>{fullResult.zipPath}</code>).
            {fullResult.missingCount > 0 && (
              <strong className="adminops-fail"> 원본이 없는 파일 {fullResult.missingCount}개는 담지 못했습니다.</strong>
            )}
            {(fullResult.corruptCount ?? 0) > 0 && (
              <strong className="adminops-fail">
                {' '}
                내용이 저장할 때와 다른(손상된) 파일 {fullResult.corruptCount}개는 손상된 그대로 담겼습니다.
              </strong>
            )}{' '}
            아래 [지금 점검 실행]으로 어느 파일인지 확인하고, 점검 결과 아래 [원본 다시 올리기]로 같은 파일을 올린 뒤 전체
            백업을 다시 만드세요.
          </p>
        )}
      </div>

      <div className="card">
        <h2 className="card-title">자료 점검</h2>
        <p className="dim">
          저장된 자료에 깨지거나 어긋난 곳이 없는지 검사합니다. 올린 파일은 있는지뿐 아니라 내용이 올릴 때와
          같은지(SHA-256)까지 대조하므로 파일이 많으면 몇십 초 걸릴 수 있습니다. 서버를 켤 때와 매주 한 번
          자동으로 실행됩니다. 심사 전날에는 직접 한 번 실행해 모든 항목이 통과하는지 확인하세요.
        </p>
        <p>
          마지막 점검:{' '}
          {integrity ? (
            <>
              <strong className={integrity.ok ? 'adminops-pass' : 'adminops-fail'}>
                {integrity.ok ? '전 항목 통과' : '이상 있음'}
              </strong>
              <span className="dim">({fmtWhen(integrity.checkedAt)})</span>
            </>
          ) : (
            '불러오는 중…'
          )}
        </p>
        <div className="btn-row">
          <button type="button" className="btn" onClick={() => void onIntegrity()} disabled={busy !== null}>
            {busy === 'integrity' ? '점검 중…(파일 내용까지 대조합니다)' : '지금 점검 실행'}
          </button>
        </div>
        {integrity && (
          <table className="simple-table adminops-table">
            <thead>
              <tr>
                <th>점검 항목</th>
                <th className="col-center">결과</th>
              </tr>
            </thead>
            <tbody>
              {integrity.checks.map((c) => (
                <Fragment key={c.name}>
                  <tr>
                    <td>{c.name}</td>
                    <td className="col-center">
                      {c.ok ? (
                        <span className="adminops-pass">통과</span>
                      ) : (
                        <span className="adminops-fail">이상 {c.offenderCount}건</span>
                      )}
                    </td>
                  </tr>
                  {!c.ok && c.offenders.length > 0 && (
                    <tr className="adminops-offenders">
                      <td colSpan={2}>
                        <ul>
                          {c.offenders.slice(0, OFFENDER_ROWS).map((o, i) => (
                            <OffenderItem key={i} o={o} />
                          ))}
                        </ul>
                        {c.offenderCount > OFFENDER_ROWS && (
                          <p className="dim">외 {c.offenderCount - OFFENDER_ROWS}건</p>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
        {fileTrouble && (
          <div className="adminops-restore">
            <p>
              없거나 손상된 파일은 같은 원본을 다시 올리면 제자리에 되살아납니다. 위에 적힌 파일을 찾아 [원본 다시
              올리기]로 고르세요(여러 개를 한 번에 골라도 됩니다). 저장할 때와 내용이 똑같은 파일만 받습니다. 원본을 찾지
              못하면 이상이 없던 때의 전체 백업 ZIP을 풀어 <code>data/files</code> 폴더의 같은 저장 위치에 있는 파일을
              고르세요.
            </p>
            <input
              ref={restoreInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => void onRestore(e.target.files)}
            />
            <button type="button" className="btn" onClick={() => restoreInputRef.current?.click()} disabled={busy !== null}>
              {busy === 'restore' ? '원본 올리는 중…' : '원본 다시 올리기'}
            </button>
          </div>
        )}
        {restoreResult && (
          <div className="adminops-restore-result" role="status">
            {restoreResult.restored.length > 0 && <p className="adminops-ok">✓ 되살림: {quoted(restoreResult.restored)}</p>}
            {restoreResult.intact.length > 0 && (
              <p>저장된 파일이 이미 멀쩡해 그대로 두었습니다: {quoted(restoreResult.intact)}</p>
            )}
            {restoreResult.refused.map((m, i) => (
              <p key={i} className="adminops-fail">
                {m}
              </p>
            ))}
          </div>
        )}
        {integrity && !integrity.ok && (
          <p className="dim">
            이상 항목은 자동으로 고쳐지지 않습니다. 직접 해결하지 못한 항목은 화면을 캡처해 시스템 담당자(또는 설치를
            도운 분)에게 보내 주세요.
          </p>
        )}
      </div>

      <div className="card">
        <h2 className="card-title">저장 공간</h2>
        {status?.disk ? (
          <p>
            디스크 사용 {status.disk.usedPct}%, 남은 공간 <strong>{fmtBytes(status.disk.freeBytes)}</strong>
            {status.disk.usedPct >= 90 && (
              <span className="adminops-fail"> 공간이 부족합니다. 오래된 백업 파일을 정리해 주세요.</span>
            )}
          </p>
        ) : (
          <p className="dim">디스크 정보를 가져올 수 없는 환경입니다.</p>
        )}
        <p className="dim">
          자료 위치: <code>{status?.config.dataDir ?? '…'}</code>
        </p>
      </div>

      {status?.timeZone && (
        <div className="card">
          <h2 className="card-title">서버 시각</h2>
          <p>
            <strong>{status.timeZone.now}</strong> ({status.timeZone.zone}, {status.timeZone.offset})
          </p>
          <p className="dim">
            새벽 3시 자동 백업, 백업과 내보내기 파일 이름의 날짜, 엑셀에 적히는 시각은 이 시각을 따릅니다. 실제 시각과 다르면
            서버 PC의 시계와 시간대를 확인하세요.
          </p>
        </div>
      )}

      <div className="card">
        <h2 className="card-title">
          인증심사(실사) 전날 체크리스트{' '}
          <span className="dim">
            {doneCount}/{CHECKLIST.length}
          </span>
        </h2>
        <p className="dim">
          체크 표시는 이 PC의 브라우저에만 저장됩니다. 위에서부터 차례로 진행하세요.
        </p>
        <ul className="adminops-checklist">
          {CHECKLIST.map((c) => (
            <li key={c.key}>
              <label>
                <input type="checkbox" checked={!!checked[c.key]} onChange={() => toggleCheck(c.key)} />
                <span className={checked[c.key] ? 'is-done' : ''}>{c.label}</span>
              </label>
              {c.key === 'viewer' && (
                <Link className="adminops-link" to="/users">
                  사용자 계정 관리 열기 →
                </Link>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
