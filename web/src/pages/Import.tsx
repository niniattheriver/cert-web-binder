/**
 * 인증문항: 연도별 문항 PDF 가져오기와 선택 삭제(설계서 §4 #10, §6.2)
 * 흐름: 연도 선택 + 다중 PDF 선택 → 미리보기 업로드 → 파일별 아코디언 미리보기 → 모드 선택
 *   → 가져오기 실행 → 결과 요약.
 * 연도별 관리: '가져올 연도'를 골라 그 해의 심사로 인입한다. 다만 PDF 에 개정판 연도("2027 년 개정판")가
 *   적혀 있으면 서버가 그 연도를 따르고, 분야도 파일 이름이 아니라 PDF 표지의 분야명으로 맞춘다(미리보기에 표시).
 *   새 연도를 처음 시작할 때는 지난 연도의 근거 연결과 첨부(예전 자료에 답변이 있으면 그것도)를 물려받을 수 있다
 *   (예/아니오 선택, 점수는 새로 시작).
 *   연도와 이월 여부는 미리보기 업로드 시점에 확정된다. 물려받기는 미리보기에서도 켜고 끌 수 있다(미리보기를 다시 만듦).
 * 실행하지 않은 미리보기는 [처음부터 다시], 물려받기 전환, 화면 떠남 때 서버에서 지운다(읽어 둔 문항 전문).
 * 미리보기를 만든 뒤 다른 가져오기가 같은 분야를 바꿨으면 실행이 거부되고, [미리보기 다시 만들기]로 새로 비교한다.
 * 코드나 파일 이름만 맞고 이름이 표지와 다른 분야는 두 이름을 보이고 같은 분야인지 묻는다. 확인하기 전에는 그 분야로
 *   가져오거나 그 분야에서 물려받지 않는다. 확인하면 미리보기를 다시 만든다(미리보기에 보인 그대로 실행하기 위해).
 * viewer 역할은 접근 차단 안내.
 * 파일 고르기: 점선 칸에 끌어다 놓거나 [PDF 파일 선택]. 고를 때마다 목록에 더하고(같은 이름이면 새 파일로),
 *   줄마다 [빼기]. 파일 선택 창에서 하나씩 골라도 된다.
 */
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent as ReactDragEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ApiError,
  commitQuestionPdfImport,
  discardQuestionPdfPreview,
  discardQuestionPdfPreviewOnExit,
  fetchBootstrap,
  importQuestionPdfsDryRun,
  type ActiveCycle,
  type BootstrapResponse,
  type ImportCommitResponse,
  type ImportDryRunResponse,
  type ImportFilePreview,
  type ImportMode,
  type ImportProtectedDiff,
} from '../api';
import { setActiveCycle } from '../api-phase1';
import { useAuth } from '../auth';
import { rememberActiveCycleYear, withScope } from '../cycleScope';
import { errorMessage, fmtNum, truthy } from '../util';
import Icon from '../components/Icon';
import QuestionPdfTable from '../components/QuestionPdfTable';

const PREVIEW_ROWS = 10;
const YEAR_FROM = 2026;
const YEAR_TO = 2050;

/** 저장된 문항과 비교한 결과의 항목 이름 (서버의 필드 이름 → 화면 이름) */
const FIELD_LABEL: Record<string, string> = {
  body: '문항 설명',
  topic: '질문 문장',
  chapterMajor: '대목차',
  chapterMinor: '소목차',
  sortKey: '순서',
  autoCandidate: '자동배점 후보',
  revision: '개정 표시',
  maxScore: '배점',
  allowNa: '해당없음 허용',
  questionType: '유형',
  gradeSymbol: '유형 기호',
};
const TYPE_LABEL: Record<string, string> = { core: '핵심', required: '필요', basic: '기본' };

/** 배점, 유형 차이의 값 표시: 해당없음 허용은 가능/불가, 유형은 우리말, 빈 값은 '없음' */
function diffValue(field: string, v: unknown): string {
  if (v == null || v === '') return '없음';
  if (field === 'allowNa') return v === true || v === 1 ? '가능' : '불가';
  if (field === 'questionType') return TYPE_LABEL[String(v)] ?? String(v);
  return String(v);
}

/** 가져오기 오류 문구: 서버가 사유를 글로 주면(오래된 미리보기 409 등) 그대로 보인다 */
function importErrorMessage(e: unknown): string {
  if (e instanceof ApiError && typeof e.body?.details === 'string' && e.body.details.trim() !== '') {
    return e.body.details;
  }
  return errorMessage(e);
}

/** 세부항목표 예고: 고른 실행 방식의 값(예전 서버 응답이면 '문항 설명만 새로 반영' 기준 값) */
function criteriaFor(f: ImportFilePreview, mode: ImportMode) {
  return (
    f.diff.criteriaByMode?.[mode] ?? {
      eligible: f.diff.criteriaEligible,
      manual: f.diff.criteriaManual,
      violations: f.diff.criteriaViolations,
    }
  );
}

/** 저장된 문항과 비교한 수: 고른 실행 방식의 값(예전 서버 응답이면 '문항 설명만 새로 반영' 기준 값) */
function countsFor(f: ImportFilePreview, mode: ImportMode) {
  return f.diff.countsByMode?.[mode] ?? { update: f.diff.update, unchanged: f.diff.unchanged };
}

/** 저장된 문항과 다른 항목과 그 문항 수. 전부 바꾸기는 배점과 유형도 바꾸므로 함께 센다 */
function changedFields(f: ImportFilePreview, mode: ImportMode): Array<[string, number]> {
  const n = { ...f.diff.fieldChanges };
  if (mode === 'overwrite') for (const p of f.diff.protectedDiffs) n[p.field] = (n[p.field] ?? 0) + 1;
  return Object.entries(n);
}

/** 배점, 유형 차이를 문항별로 묶는다: 한 문항에 여러 항목이 달라도 한 문항으로 센다 */
function byQuestion<T extends ImportProtectedDiff & { fileName?: string }>(diffs: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const d of diffs) {
    const key = `${d.fileName ?? ''}|${d.questionNo}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  return [...groups.values()];
}

/** '2건', 한 문항에 여러 항목이 다르면 '1건(항목 4개)' */
function diffCount(diffs: ImportProtectedDiff[]): string {
  const n = byQuestion(diffs).length;
  return diffs.length > n ? `${n}건(항목 ${diffs.length}개)` : `${n}건`;
}

/** 배점이나 유형이 저장된 값과 다른 문항을 고른 실행 방식이 어떻게 다루는지 */
const PROTECTED_NOTE: Record<ImportMode, string> = {
  keep_existing: '저장된 값을 그대로 둡니다.',
  overwrite: '파일에 적힌 값으로 바꿉니다.',
  reingest:
    "덮어쓰지 않고 '재확인' 표시를 붙입니다(전에 반영한 PDF에서 이미 알린 차이면 다시 붙이지 않습니다).",
};

/** 넣지 않은 세부항목표의 문항 번호와 까닭(없으면 빈 글) */
function violationList(violations: Array<{ questionNo: string; reason: string }>, rows: number): string {
  if (violations.length === 0) return '';
  const shown = violations.slice(0, rows).map((v) => `${v.questionNo}(${v.reason})`);
  return `: ${shown.join(', ')}${violations.length > rows ? ' …' : ''}`;
}

/** 끌어다 놓는 것이 파일인가 (글자, 링크를 끌 때는 반응하지 않는다) */
function dragHasFiles(e: { dataTransfer: DataTransfer | null }): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

/** 문항 PDF 로 받을 파일인가 (이름 끝이 .pdf 이거나 형식이 PDF) */
function isPdfFile(f: File): boolean {
  return /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
}

/** 미리보기 머리: 가져올 연도를 어디서 정했는지. PDF 연도가 고른 연도와 다르면 굵게 알린다 */
function yearNote(d: ImportDryRunResponse) {
  if (d.targetYear == null) return null;
  if (d.yearSource === 'pdf') {
    const changed = d.requestedYear != null && d.requestedYear !== d.targetYear;
    return (
      <p className={'import-year-note' + (changed ? ' is-changed' : '')}>
        {changed
          ? `PDF에 적힌 개정판 연도가 ${d.targetYear}년이라서, 고른 ${d.requestedYear}년이 아니라 ${d.targetYear}년으로 가져옵니다.`
          : `PDF에 적힌 개정판 연도(${d.targetYear}년)로 가져옵니다.`}
      </p>
    );
  }
  if (d.yearSource === 'selected') {
    return (
      <p className="import-year-note is-changed">
        PDF에서 개정판 연도를 읽지 못해 고른 {d.targetYear}년으로 가져옵니다. 연도가 맞는지 확인하세요.
      </p>
    );
  }
  return null;
}

/** 파일 줄: 분야를 무엇으로 맞췄는지 (표지 분야명, 파일 이름, 새 분야) */
function matchLabel(f: ImportFilePreview): string {
  const m = f.categoryMatch;
  if (!m) return '';
  if (m.by === 'coverName') {
    return m.matchedYear != null ? `, 표지 분야명으로 ${m.matchedYear}년 분야와 맞춤` : ', 표지 분야명으로 맞춤';
  }
  if (m.by === 'code') return ', 코드로 맞춤(이름 다름)';
  if (m.by === 'fileName') return ', 파일 이름으로 맞춤';
  if (m.by === 'new') return ', 새 분야';
  return '';
}

/** 완료 화면에 펼쳐 보이는 건너뛴 항목 수(나머지는 '외 N건') */
const DONE_LIST_ROWS = 20;

/** 주기의 연도 표시: '2027년' (연도가 없는 주기는 주기 이름) */
const yearName = (c: ActiveCycle): string => (c.year != null ? `${c.year}년` : c.name);

/** 완료 화면: 들인 연도가 현재 연도가 아니면 알리고, 관리자는 여기서 바꾼다(연도 화면의 단추와 같은 동작) */
function DoneYearNote(props: {
  active: ActiveCycle;
  cycleId: number;
  year: number;
  isAdmin: boolean;
  onChanged: (active: ActiveCycle) => void;
}) {
  const { active, cycleId, year, isAdmin, onChanged } = props;
  const [switching, setSwitching] = useState(false);
  const [switched, setSwitched] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (switched) {
    return (
      <div className="notice-inline import-done-year" role="status">
        {year}년을 현재 연도로 지정했습니다.
      </div>
    );
  }
  if (active.id === cycleId) return null;

  const makeCurrent = () => {
    const ok = window.confirm(
      `${year}년을 현재 연도로 지정할까요?\n` +
        '검색, 결과 요약, 확인 필요, 기관 정보, 가져오기의 기본 연도가 바뀝니다. 언제든 다시 바꿀 수 있습니다.',
    );
    if (!ok) return;
    setSwitching(true);
    setError(null);
    setActiveCycle(cycleId)
      .then((r) => {
        rememberActiveCycleYear(r.activeCycle.year);
        window.dispatchEvent(new Event('review:changed')); // 상단 배지도 새 현재 연도로
        setSwitched(true);
        onChanged(r.activeCycle);
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setSwitching(false));
  };
  return (
    <div className="notice-inline import-done-year" role="note">
      현재 연도는 <b>{yearName(active)}</b>입니다. 검색, 결과 요약, 확인 필요는 현재 연도로 열립니다.{' '}
      {isAdmin ? (
        <button type="button" className="btn btn-sm" onClick={makeCurrent} disabled={switching}>
          {switching ? '바꾸는 중…' : '이 연도를 현재 연도로 지정'}
        </button>
      ) : (
        '현재 연도를 바꾸려면 관리자에게 요청하세요.'
      )}
      {error && <div className="error-inline">{error}</div>}
    </div>
  );
}

export default function ImportPage() {
  const { user } = useAuth();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [search, setSearch] = useSearchParams();

  // ?year= (연도 대시보드에서 진입) — 유효 범위 밖이면 무시
  const urlYearRaw = Number(search.get('year'));
  const urlYear =
    Number.isInteger(urlYearRaw) && urlYearRaw >= 2000 && urlYearRaw <= 2100 ? urlYearRaw : null;

  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [bootFailed, setBootFailed] = useState(false);
  const [carryChecked, setCarryChecked] = useState(true);
  /** 이름이 달라도 같은 분야가 맞다고 확인한 것(nameConflict.key). 지금 보이는 미리보기에서 한 확인만 남긴다 */
  const [confirmed, setConfirmed] = useState<string[]>([]);

  const [files, setFiles] = useState<File[]>([]);
  const [dryRun, setDryRun] = useState<ImportDryRunResponse | null>(null);
  const [mode, setMode] = useState<ImportMode>('keep_existing');
  const [result, setResult] = useState<ImportCommitResponse | null>(null);
  const importedYear = result && result.created + result.updated + result.unchanged > 0 ? dryRun?.targetYear : null;
  // 목록과 상단 배지는 실제로 가져온 연도를 따른다. 실행 중 화면을 떠났다면 주소를 바꾸지 않는다.
  useEffect(() => {
    if (importedYear != null && importedYear !== urlYear) setSearch({ year: String(importedYear) }, { replace: true });
  }, [importedYear, urlYear, setSearch]);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const busy = importing || deleting;
  const [error, setError] = useState<string | null>(null);
  /** 실행이 거부된 미리보기(그 뒤 다른 가져오기가 같은 분야를 바꿨거나, 취소, 만료됨): 다시 만들어야 한다 */
  const [previewOutdated, setPreviewOutdated] = useState(false);
  /** PDF 가 아니라 목록에 넣지 않은 파일 이름(마지막으로 고르거나 놓은 묶음) */
  const [skipped, setSkipped] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  /** 서버에 남아 있는, 아직 실행하지 않은 미리보기 배치 번호(취소, 다시 만들기, 화면 떠남 때 지운다) */
  const pendingBatch = useRef<number | null>(null);

  // 연도 기본값·이월 판단용 주기 리스트 — 불러오기 전에는 미리보기를 시작하지 않는다
  // (연도 기본값·물려받기 판단이 항상 실제 연도 목록을 본 상태에서 확정되도록)
  const loadBoot = () => {
    setBootFailed(false);
    fetchBootstrap()
      .then(setBoot)
      .catch(() => setBootFailed(true));
  };
  useEffect(() => {
    loadBoot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 끌어다 놓기: 칸 밖에 떨어뜨린 파일을 브라우저가 열어 이 화면을 떠나지 않게 기본 동작을 막는다
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (dragHasFiles(e)) e.preventDefault();
    };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => {
      window.removeEventListener('dragover', stop);
      window.removeEventListener('drop', stop);
    };
  }, []);

  // 화면을 떠나면(앱 안의 다른 화면, 탭 닫기) 실행하지 않은 미리보기를 지운다. 못 지워도 하루가 지나면 서버가 지운다
  useEffect(() => {
    const leave = () => {
      const id = pendingBatch.current;
      pendingBatch.current = null;
      if (id != null) discardQuestionPdfPreviewOnExit(id);
    };
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);

  // viewer 접근 차단 (서버도 403으로 거부하지만 화면에서 먼저 안내)
  if (user?.role === 'viewer') {
    return (
      <div className="page page-narrow">
        <div className="card">
          <h1 className="card-title">인증문항</h1>
          <p>열람자 계정은 문항 PDF를 가져올 수 없습니다. 편집자나 관리자에게 요청하세요.</p>
          <Link to="/" className="btn">
            연도별 인증심사로
          </Link>
        </div>
      </div>
    );
  }

  const year = importedYear ?? urlYear ?? boot?.activeCycle?.year ?? new Date().getFullYear();
  const fileYear = search.get('year') === 'practice' && !result ? 'practice' : year;
  const cycles = boot?.cycles ?? [];
  const years = new Set([year]);
  for (let y = YEAR_FROM; y <= YEAR_TO; y += 1) years.add(y);
  for (const c of cycles) if (c.year != null) years.add(c.year);
  const yearOptions = [...years].sort((a, b) => a - b);
  // 물려받기 체크박스: 문항이 있는 연도가 하나라도 있으면 보여 준다. 가져올 연도는 PDF 개정판 연도로 정해져
  // 고른 연도와 다를 수 있으므로 고른 연도로 숨기지 않는다. 고른 값은 숨었을 때도 그대로 보내고, 물려받을
  // 연도가 없으면 서버가 건너뛴다. 미리보기에서 물려받을 연도를 보여 주고 다시 켜고 끌 수 있다.
  const showCarry = cycles.some((c) => c.questionCount > 0);
  const carry = carryChecked;

  /** 고르거나 끌어다 놓은 파일을 목록에 더한다. PDF 만 받고, 같은 이름이면 새로 고른 파일로 바꾼다 */
  const addFiles = (list: ArrayLike<File>) => {
    const incoming = Array.from(list);
    const pdfs = incoming.filter(isPdfFile);
    setSkipped(incoming.filter((f) => !isPdfFile(f)).map((f) => f.name));
    if (pdfs.length > 0) {
      setFiles((prev) => [...prev.filter((p) => !pdfs.some((n) => n.name === p.name)), ...pdfs]);
    }
    setError(null);
  };

  const onFilesChange = (e: ChangeEvent<HTMLInputElement>) => {
    addFiles(e.target.files ?? []);
    e.target.value = ''; // 같은 파일을 다시 골라도 바뀜이 알려지게
  };

  const removeFile = (name: string) => {
    setFiles((prev) => prev.filter((f) => f.name !== name));
  };

  const onDropEnter = (e: ReactDragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragOver(true);
  };
  const onDropOver = (e: ReactDragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
  };
  const onDropLeave = (e: ReactDragEvent) => {
    if (!dragHasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  };
  const onDropFiles = (e: ReactDragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    if (busy) return;
    addFiles(e.dataTransfer.files);
  };

  /** 실행하지 않은 미리보기를 서버에서 지운다(기다리지 않는다. 실패해도 하루가 지나면 서버가 지운다) */
  const discardPending = () => {
    const id = pendingBatch.current;
    pendingBatch.current = null;
    if (id != null) discardQuestionPdfPreview(id).catch(() => {});
  };

  const reset = () => {
    discardPending();
    setPreviewOutdated(false);
    setFiles([]);
    setSkipped([]);
    setDryRun(null);
    setResult(null);
    setError(null);
    setMode('keep_existing');
    setConfirmed([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  /**
   * 미리보기를 만든다. carryNext(물려받기)나 confirmNext(같은 분야라고 확인한 것)를 주면 그 값으로 바꿔 다시 만든다
   * (이전 미리보기는 지움)
   */
  const runDryRun = async (carryNext?: boolean, confirmNext?: string[]) => {
    if (files.length === 0) {
      setError('업로드할 문항 PDF를 선택하세요.');
      return;
    }
    // 미리보기 카드에서 바꾼 물려받기는 바로 체크 표시에 보이고, 다시 만들지 못하면 되돌린다
    const carryBefore = carryChecked;
    if (carryNext != null) setCarryChecked(carryNext);
    if (confirmNext != null) setConfirmed(confirmNext);
    setImporting(true);
    setError(null);
    try {
      const r = await importQuestionPdfsDryRun(files, {
        year,
        carry: carryNext ?? carry,
        confirm: confirmNext ?? confirmed,
      });
      discardPending();
      pendingBatch.current = r.batchId;
      setPreviewOutdated(false);
      setDryRun(r);
      // 보이는 선택은 언제나 서버가 만든 미리보기의 선택이다: 실행은 그 값으로 한다. 물려받기를 바꾸는 등으로 물을
      // 것이 달라졌으면 앞서 한 확인은 지워지고 새로 묻는다
      setCarryChecked(r.carry === true);
      setConfirmed(r.files.flatMap((f) => (f.nameConflict?.confirmed ? [f.nameConflict.key] : [])));
    } catch (e) {
      if (carryNext != null) setCarryChecked(carryBefore);
      if (confirmNext != null) setConfirmed(confirmed);
      setError(importErrorMessage(e));
    } finally {
      setImporting(false);
    }
  };

  const runCommit = async () => {
    if (!dryRun) return;
    setImporting(true);
    setError(null);
    pendingBatch.current = null; // 실행을 눌렀으면 화면을 떠나도 취소로 알리지 않는다(실행한 배치는 기록으로 남긴다)
    try {
      const r = await commitQuestionPdfImport(dryRun.batchId, mode);
      setResult(r);
      loadBoot(); // 연도 목록과 현재 연도가 바뀌었을 수 있다(첫 연도는 가져오기가 현재 연도로 정한다)
    } catch (e) {
      pendingBatch.current = dryRun.batchId; // 실행하지 못했으면 아직 남아 있는 미리보기다
      setError(importErrorMessage(e));
      const code = e instanceof ApiError ? e.body?.error : undefined;
      if (code === 'stale_preview' || code === 'preview_discarded') setPreviewOutdated(true);
    } finally {
      setImporting(false);
    }
  };

  const fileTable = (
    <QuestionPdfTable
      key={fileYear}
      year={fileYear}
      busy={busy}
      setBusy={setDeleting}
      onDeleted={() => {
        if (result) reset();
        loadBoot();
      }}
    />
  );

  // ── 3단계: 완료 ──
  if (result) {
    const doneYear = dryRun?.targetYear ?? year;
    // 들인 문항이 없으면 서버가 연도를 만들지 않는다: 없는 연도로 가는 버튼을 보이지 않는다
    const nothingImported = result.created + result.updated + result.unchanged === 0;
    return (
      <div className="page page-narrow">
        <h1>가져오기 완료</h1>
        <div className="card">
          <div className="result-grid">
            <div className="result-cell">
              <div className="result-num">{result.created}</div>
              <div className="result-label">생성</div>
            </div>
            <div className="result-cell">
              <div className="result-num">{result.updated}</div>
              <div className="result-label">갱신</div>
            </div>
            <div className="result-cell">
              <div className="result-num">{result.unchanged}</div>
              <div className="result-label">변동 없음</div>
            </div>
            <div className="result-cell">
              <div className="result-num">{result.categoriesCreated}</div>
              <div className="result-label">분야 생성</div>
            </div>
          </div>
          {(result.carriedQuestions ?? 0) > 0 && (
            <p className="dim">
              물려받음: 답변 {result.carriedAnswers ?? 0}건, 근거 연결{' '}
              {result.carriedEvidence ?? 0}건
            </p>
          )}
          {(result.carrySkippedNew?.length ?? 0) > 0 && (
            <p className="dim">
              개정표에서 신규인 문항 {result.carrySkippedNew!.length}건은 지난 연도의 같은 번호 문항을
              물려받지 않았습니다:{' '}
              {result.carrySkippedNew!
                .slice(0, DONE_LIST_ROWS)
                .map((d) => d.questionNo)
                .join(', ')}
              {result.carrySkippedNew!.length > DONE_LIST_ROWS && ' …'}
            </p>
          )}
          {(result.skipped?.length ?? 0) > 0 && (
            <div className="warn-list import-done-skipped">
              가져오지 않은 항목 {result.skipped!.length}건:
              <ul>
                {result.skipped!.slice(0, DONE_LIST_ROWS).map((s, i) => (
                  <li key={i}>
                    {s.fileName}
                    {s.questionNo !== '-' ? ` ${s.questionNo}` : ''}: {s.reason}
                  </li>
                ))}
              </ul>
              {result.skipped!.length > DONE_LIST_ROWS && (
                <span>… 외 {result.skipped!.length - DONE_LIST_ROWS}건</span>
              )}
            </div>
          )}
          {(result.revisionDeleted?.length ?? 0) > 0 && (
            <p className="dim">
              개정표에서 삭제로 표시된 문항 {result.revisionDeleted!.length}건은 지우지 않고 그대로
              두었습니다:{' '}
              {result.revisionDeleted!
                .slice(0, DONE_LIST_ROWS)
                .map((d) => d.questionNo)
                .join(', ')}
              {result.revisionDeleted!.length > DONE_LIST_ROWS && ' …'}
            </p>
          )}
          {result.protectedDiffs?.length > 0 && (
            <p className="dim">
              배점이나 유형이 저장된 값과 다른 문항 {diffCount(result.protectedDiffs)}은 덮어쓰지 않았습니다.
            </p>
          )}
          {(result.criteriaApplied > 0 ||
            result.criteriaManual?.length > 0 ||
            result.criteriaViolations?.length > 0) && (
            <p className="dim">
              세부항목표: 자동 등록 {result.criteriaApplied ?? 0}건, 직접 전환 필요{' '}
              {(result.criteriaManual?.length ?? 0) - (result.criteriaDiffer?.length ?? 0)}건, 저장된
              세부항목과 달라 그대로 둠 {result.criteriaDiffer?.length ?? 0}건, 배점이 맞지 않아 넣지 않음{' '}
              {result.criteriaViolations?.length ?? 0}건
              {violationList(result.criteriaViolations ?? [], DONE_LIST_ROWS)}
            </p>
          )}
          {(result.rechecked?.length ?? 0) > 0 && (
            <div className="warn-list import-done-recheck">
              '재확인' 표시를 새로 붙인 문항 {result.rechecked!.length}건:{' '}
              {result.rechecked!
                .slice(0, DONE_LIST_ROWS)
                .map((d) => d.questionNo)
                .join(', ')}
              {result.rechecked!.length > DONE_LIST_ROWS && ' …'}{' '}
              <Link to={withScope('/review', { year: doneYear })}>{doneYear}년 확인 필요 보기</Link>
            </div>
          )}
          {result.autoCandidates?.length > 0 && (
            <p className="dim">
              자동배점 구간표 후보 {result.autoCandidates.length}건: 문항의 채점 카드에서 기관 지표를
              연결하면 쓸 수 있습니다.
            </p>
          )}
          {nothingImported && (
            <p className="import-done-nothing">
              가져온 문항이 없어 저장된 내용은 바뀌지 않았습니다. 글자를 읽을 수 있는 문항 PDF인지 확인한 뒤 다시
              가져오세요.
            </p>
          )}
          {result.currentMoved ? (
            <div className="notice-inline import-done-year" role="status">
              문항이 없던 {yearName(result.currentMoved.from)} 대신 {doneYear}년을 현재 연도로 정했
              {result.currentMoved.metrics > 0
                ? `고, 먼저 넣은 기관 지표 ${result.currentMoved.metrics}개도 ${doneYear}년으로 옮겼습니다.`
                : '습니다.'}
            </div>
          ) : (
            boot?.activeCycle &&
            (result.cycleId ?? 0) > 0 && (
              <DoneYearNote
                active={boot.activeCycle}
                cycleId={result.cycleId!}
                year={doneYear}
                isAdmin={user?.role === 'admin'}
                onChanged={(activeCycle) => setBoot((b) => b && { ...b, activeCycle })}
              />
            )
          )}
          <div className="btn-row">
            {!nothingImported && (
              <Link to={`/y/${doneYear}`} className="btn btn-primary">
                {doneYear}년 심사로 이동
              </Link>
            )}
            <button type="button" className={nothingImported ? 'btn btn-primary' : 'btn'} onClick={reset} disabled={busy}>
              추가로 가져오기
            </button>
          </div>
        </div>
        {fileTable}
      </div>
    );
  }

  // ── 2단계: 미리보기(드라이런 결과) ──
  if (dryRun) {
    const totalQuestions = dryRun.files.reduce((s, f) => s + f.questionCount, 0);
    const totalWarnings = dryRun.files.reduce((s, f) => s + f.warnings.length, 0);
    const showCarryCard =
      dryRun.carry === true &&
      dryRun.carrySourceCycleId != null &&
      typeof dryRun.carryMatched === 'number';
    // 물려받을 수 있는 지난 연도가 있으면(물려받기를 껐어도) 카드를 보이고 여기서 켜고 끌 수 있게 한다
    const carryAvailable = dryRun.carryAvailable ?? showCarryCard;
    const carryFromLabel = dryRun.carrySourceYear != null ? `${dryRun.carrySourceYear}년` : '지난 연도';
    // 카드에서 물려받기를 바꿔 미리보기를 다시 만드는 중
    const carryRerunning = busy && carryChecked !== (dryRun.carry === true);
    // 표지와 이름이 다른 분야: 가져올 분야가 그렇다면 확인하기 전에는 실행할 수 없다
    const conflicts = dryRun.files.flatMap((f) =>
      f.nameConflict ? [{ file: f.fileName, byFileName: f.categoryMatch?.by === 'fileName', c: f.nameConflict }] : [],
    );
    const mustConfirm = conflicts.some(({ c }) => c.target != null && !c.confirmed);
    return (
      <div className="page page-narrow">
        <h1>가져오기 미리보기</h1>
        <p className="dim">
          {dryRun.targetYear != null ? `${dryRun.targetYear}년 심사, ` : ''}파일{' '}
          {dryRun.files.length}개, 문항 {totalQuestions}개
          {totalWarnings > 0 ? `, 경고 ${totalWarnings}건` : ''}. 아직 저장하지 않았습니다. 내용을
          확인한 뒤 [가져오기 실행]을 누르세요.
        </p>
        {yearNote(dryRun)}

        {carryAvailable && (
          <div className="card import-carry">
            <h2 className="card-title">지난 연도에서 물려받기</h2>
            <label className="radio-row">
              <input
                type="checkbox"
                checked={carryChecked}
                disabled={busy}
                onChange={(e) => void runDryRun(e.target.checked)}
              />
              <span>
                {carryFromLabel}의 근거 연결과 첨부 물려받기
                <span className="dim">(바꾸면 미리보기를 다시 만듭니다)</span>
              </span>
            </label>
            {carryRerunning && <p className="dim">미리보기를 다시 만드는 중…</p>}
            {!carryRerunning && !showCarryCard && (
              <p className="dim import-carry-off">
                물려받지 않습니다. 새로 만드는 문항은 근거 연결과 첨부 없이 시작합니다.
              </p>
            )}
            {!carryRerunning && showCarryCard && (
              <>
                <p>
                  지난 연도와 같은 문항 {dryRun.carryMatched ?? 0}건을 찾았습니다. 이 중 답변이 있는
                  문항 {dryRun.carryWithAnswer ?? 0}건, 근거 연결이 있는 문항{' '}
                  {dryRun.carryWithEvidence ?? 0}건의 내용이 새 연도로 복사됩니다. 점수와 검토 표시는
                  새로 시작합니다.
                </p>
                {(dryRun.carryRecheck ?? 0) > 0 && (
                  <p>
                    물려받는 문항 중 내용이 바뀐 {dryRun.carryRecheck}건(개정표의 수정 문항, 또는 지난
                    연도와 본문이 다른 문항)에는 '재확인' 표시를 붙입니다.
                  </p>
                )}
                {(dryRun.carryNewCollisions ?? 0) > 0 && (
                  <p className="warn-list import-carry-new">
                    개정표에서 신규인 문항 {dryRun.carryNewCollisions}건은 지난 연도에 같은 번호가 있어도
                    다른 문항이라 물려받지 않습니다.
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {conflicts.length > 0 && (
          <div className="card import-conflict">
            <h2 className="card-title">분야가 맞는지 확인해 주세요</h2>
            {conflicts.map(({ file, byFileName, c }) => (
              <div key={c.code} className="import-conflict-item">
                <p>
                  <strong>{file}</strong>: PDF 표지의 분야명은 <b>'{c.cover}'</b>입니다.
                </p>
                <ul className="warn-list">
                  {c.target && (
                    <li>
                      {byFileName ? (
                        <>
                          표지로는 분야를 찾지 못해, 파일 이름만 보고 가져올{' '}
                          {c.target.year != null ? `${c.target.year}년` : '연도'}의 <b>'{c.target.name}'</b> 분야에
                          맞췄습니다. 확인하기 전에는 실행할 수 없습니다. 다른 분야라면 [처음부터 다시]를 누르고 파일
                          이름을 바꿔 올리세요.
                        </>
                      ) : (
                        <>
                          가져올 {c.target.year != null ? `${c.target.year}년` : '연도'}에는 이름이 같은 분야가 없고,
                          코드({c.code})만 같은 <b>'{c.target.name}'</b> 분야가 있습니다. 확인하기 전에는 실행할 수
                          없습니다. 다른 분야라면 [처음부터 다시]를 눌러 파일을 확인하세요.
                        </>
                      )}{' '}
                      '{c.target.name}' 분야에서 이미 입력한 내용이 있는 문항 중 {c.target.changed}건은 본문이 이 파일과
                      다릅니다('지금 그대로 두기'가 아니면 파일 내용으로 바꾸고 '재확인' 표시를 붙입니다).
                    </li>
                  )}
                  {c.carry && (
                    <li>
                      물려받을 {c.carry.year != null ? `${c.carry.year}년` : '지난 연도'}의 같은 코드({c.code})
                      분야는 이름이 <b>'{c.carry.name}'</b>입니다. 확인하기 전에는 이 분야의 답변과 근거 연결을
                      물려받지 않습니다(번호가 같은 문항 {c.carry.matched}건 중 답변 {c.carry.withAnswer}건, 근거
                      연결 {c.carry.withEvidence}건).
                    </li>
                  )}
                </ul>
                <label className="radio-row">
                  <input
                    type="checkbox"
                    checked={confirmed.includes(c.key)}
                    disabled={busy}
                    onChange={(e) =>
                      void runDryRun(
                        undefined,
                        e.target.checked ? [...confirmed, c.key] : confirmed.filter((x) => x !== c.key),
                      )
                    }
                  />
                  <span>
                    이름만 다르고 같은 분야가 맞습니다
                    <span className="dim">(바꾸면 미리보기를 다시 만듭니다)</span>
                  </span>
                </label>
              </div>
            ))}
          </div>
        )}

        {dryRun.files.map((f, idx) => (
          <details key={`${f.fileName}-${idx}`} className="card import-file" open={idx === 0}>
            <summary className="import-summary">
              <strong>{f.fileName}</strong>
              <span className="import-summary-meta">
                {f.categoryMatch?.by === 'none' ? (
                  <span className="warn-count">문항을 읽지 못해 가져오지 않음</span>
                ) : (
                  <>
                    분야 {f.categoryCode} {f.categoryName}
                    {matchLabel(f)}
                  </>
                )}
                , 문항 {f.questionCount}개, 개정표 {f.revisionRows}행
                {showCarryCard ? `, 물려받을 문항 ${f.carryMatched ?? 0}건` : ''}
                {f.warnings.length > 0 && (
                  <span className="warn-count">, 경고 {f.warnings.length}건</span>
                )}
              </span>
            </summary>
            {f.warnings.length > 0 && (
              <ul className="warn-list">
                {f.warnings.map((w, i) => (
                  <li key={i}>
                    <Icon name="warn" size={14} /> {w}
                  </li>
                ))}
              </ul>
            )}
            {(f.carryNewCollisions?.length ?? 0) > 0 && (
              <p className="dim">
                개정표 신규라 물려받지 않는 번호: {f.carryNewCollisions!.slice(0, 8).join(', ')}
                {f.carryNewCollisions!.length > 8 && ' …'}
              </p>
            )}
            {f.diff && (
              <div className="import-diff">
                <strong>저장된 문항과 비교(고른 방식 기준):</strong> 신규 {f.diff.create}, 갱신{' '}
                {countsFor(f, mode).update}, 변동 없음 {countsFor(f, mode).unchanged}
                {!!f.diff.deletedCount && (
                  <div className="warn-list">
                    전에 삭제한 문항이 {f.diff.deletedCount}개 있습니다.{' '}
                    {mode === 'keep_existing'
                      ? '지금 그대로 두면 삭제한 문항은 돌아오지 않습니다. 다시 보려면 아래에서 다른 방식을 고르세요.'
                      : '가져오면 이 문항과 저장해 둔 점수, 근거 연결, 첨부파일이 다시 보입니다.'}
                  </div>
                )}
                {changedFields(f, mode).length > 0 && (
                  <>
                    {' '}
                    <span className="dim">
                      ({mode === 'keep_existing' ? '파일과 다르지만 그대로 두는 항목' : '바뀐 항목'}:{' '}
                      {changedFields(f, mode)
                        .map(([k, v]) => `${FIELD_LABEL[k] ?? k} ${v}건`)
                        .join(', ')}
                      )
                    </span>
                  </>
                )}
                {f.diff.missingInPdf.length > 0 && (
                  <div className="dim">
                    PDF에 없는 기존 문항 {f.diff.missingInPdf.length}건(지우지 않음):{' '}
                    {f.diff.missingInPdf.slice(0, 8).join(', ')}
                    {f.diff.missingInPdf.length > 8 && ' …'}
                  </div>
                )}
                {f.diff.protectedDiffs.length > 0 && (
                  <div className="warn-list">
                    배점이나 유형이 저장된 값과 다른 문항 {diffCount(f.diff.protectedDiffs)}: {PROTECTED_NOTE[mode]}{' '}
                    {byQuestion(f.diff.protectedDiffs)
                      .slice(0, 6)
                      .map((ds) => {
                        const each = ds.map(
                          (p) =>
                            `${FIELD_LABEL[p.field] ?? p.field}: ${diffValue(p.field, p.current)}→${diffValue(p.field, p.parsed)}`,
                        );
                        return `${ds[0]!.questionNo}(${each.join(', ')})`;
                      })
                      .join(', ')}
                    {byQuestion(f.diff.protectedDiffs).length > 6 && ' …'}
                  </div>
                )}
                {(() => {
                  // 아래에서 고른 실행 방식에 따라 바뀐다(방식마다 합계를 대조하는 배점이 다르다)
                  const c = criteriaFor(f, mode);
                  const differ = f.diff.criteriaDifferByMode?.[mode].length ?? 0;
                  if (c.eligible === 0 && c.manual.length === 0 && c.violations.length === 0) return null;
                  return (
                    <div className="dim import-criteria">
                      세부항목표(고른 방식 기준): 자동 등록 예정 {c.eligible}, 직접 전환 필요{' '}
                      {c.manual.length - differ}, 저장된 세부항목과 달라 그대로 둠 {differ}, 배점이 맞지 않아 넣지
                      않음 {c.violations.length}
                      {violationList(c.violations, 8)}
                    </div>
                  );
                })()}
                {(f.diff.recheckByMode?.[mode].length ?? 0) > 0 && (
                  <div className="dim import-recheck">
                    '재확인' 표시를 새로 붙일 문항(새 문항 포함, 고른 방식 기준) {f.diff.recheckByMode![mode].length}건:{' '}
                    {f.diff.recheckByMode![mode].slice(0, 8).join(', ')}
                    {f.diff.recheckByMode![mode].length > 8 && ' …'}
                  </div>
                )}
                {f.diff.autoCandidates.length > 0 && (
                  <div className="dim">
                    자동배점 후보 {f.diff.autoCandidates.length}건(각 문항에서 직접 켭니다):{' '}
                    {f.diff.autoCandidates.slice(0, 8).join(', ')}
                    {f.diff.autoCandidates.length > 8 && ' …'}
                  </div>
                )}
                {f.diff.chapterMissing > 0 && (
                  <div className="warn-list">
                    목차 제목을 찾지 못한 문항 {f.diff.chapterMissing}건: 목록에서는 문항 번호
                    묶음으로 대신 보여 줍니다.
                  </div>
                )}
              </div>
            )}
            <div className="mini-table-wrap">
              <table className="mini-table">
                <thead>
                  <tr>
                    <th>번호</th>
                    <th>문항</th>
                    <th className="col-right">배점</th>
                    <th className="col-center">해당없음</th>
                  </tr>
                </thead>
                <tbody>
                  {f.questions.slice(0, PREVIEW_ROWS).map((qq) => (
                    <tr key={qq.questionNo}>
                      <td className="q-no">{qq.questionNo}</td>
                      <td className="cell-ellipsis" title={qq.body}>
                        {qq.body}
                      </td>
                      <td className="col-right">{fmtNum(qq.maxScore)}</td>
                      <td className="col-center">{truthy(qq.allowNa) ? '가능' : '불가'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {f.questions.length > PREVIEW_ROWS && (
              <p className="dim">… 외 {f.questions.length - PREVIEW_ROWS}문항</p>
            )}
          </details>
        ))}

        <div className="card">
          <h2 className="card-title">이미 등록된 문항과 번호가 같으면</h2>
          <p className="page-desc">
            올린 파일의 문항 번호가 이미 등록된 문항과 같을 때 어떻게 할지 고릅니다. 어느 방식을
            골라도 <strong>이미 입력한 채점, 답변, 근거 연결은 지워지지 않습니다.</strong> 점수, 답변, 검토완료가
            있는 문항의 설명이 파일 내용으로 바뀌면 '재확인' 표시를 붙입니다.
          </p>
          <label className="radio-row">
            <input
              type="radio"
              name="mode"
              checked={mode === 'keep_existing'}
              onChange={() => setMode('keep_existing')}
            />
            <span>
              지금 그대로 두기{' '}
              <span className="dim">
                이미 등록된 문항과 분야 이름은 그대로 두고 파일에만 있는 새 문항만 추가합니다. 같은 파일을
                실수로 다시 올려도 안전합니다.
              </span>
            </span>
          </label>
          <label className="radio-row">
            <input
              type="radio"
              name="mode"
              checked={mode === 'overwrite'}
              onChange={() => setMode('overwrite')}
            />
            <span>
              파일 내용으로 전부 바꾸기{' '}
              <span className="dim">
                문항 설명, 배점, 유형을 모두 파일에 적힌 값으로 바꿉니다. 배점이 바뀌면 이미 매긴
                점수와 어긋날 수 있으니 채점을 시작하기 전에만 쓰세요. 0점보다 큰 점수를 준 문항의 배점이 바뀌면 '재확인'
                표시를 붙입니다.
              </span>
            </span>
          </label>
          <label className="radio-row">
            <input
              type="radio"
              name="mode"
              checked={mode === 'reingest'}
              onChange={() => setMode('reingest')}
            />
            <span>
              문항 설명만 새로 반영(같은 연도에 고친 PDF를 다시 올릴 때 권장){' '}
              <span className="dim">
                문항 설명과 목차만 파일 내용으로 바꿉니다. 배점이나 유형이 파일과 다르면 바꾸지 않고
                '재확인' 표시만 붙입니다. 이미 해 둔 채점, 답변, 근거는 그대로 둡니다.
              </span>
            </span>
          </label>
          <p className="dim">겹치는 문항이 없는 첫 등록에서는 세 방식의 결과가 같습니다.</p>
          {error && <div className="form-error" role="alert">{error}</div>}
          {totalQuestions === 0 && (
            <p className="warn-list import-nothing">
              가져올 문항이 없습니다. 실행해도 저장된 내용은 바뀌지 않습니다. 글자를 읽을 수 있는 문항 PDF인지
              확인하세요(스캔한 PDF는 읽지 못합니다).
            </p>
          )}
          {mustConfirm && !previewOutdated && (
            <p className="warn-list import-must-confirm">
              표지와 이름이 다른 분야로 가져오는 파일이 있습니다. 위의 '분야가 맞는지 확인해 주세요'에서 같은
              분야가 맞는지 확인해야 실행할 수 있습니다.
            </p>
          )}
          <div className="btn-row">
            {previewOutdated && (
              <button type="button" className="btn btn-primary" onClick={() => void runDryRun()} disabled={busy}>
                미리보기 다시 만들기
              </button>
            )}
            <button
              type="button"
              className={previewOutdated ? 'btn' : 'btn btn-primary'}
              onClick={runCommit}
              disabled={busy || previewOutdated || mustConfirm}
            >
              {busy ? '가져오는 중…' : '가져오기 실행'}
            </button>
            <button type="button" className="btn" onClick={reset} disabled={busy}>
              처음부터 다시
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── 1단계: 연도·파일 선택 ──
  return (
    <div className="page page-narrow">
      <div className="page-head">
        <h1>인증문항</h1>
        <label className="import-year-row">
          <span className="import-year-label">심사 연도</span>
          <select
            value={fileYear}
            onChange={(e) => setSearch({ year: e.target.value }, { replace: true })}
            disabled={busy}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}년
              </option>
            ))}
            {(boot?.hasPracticePdfs || fileYear === 'practice') && <option value="practice">연습용 예시</option>}
          </select>
        </label>
      </div>
      {fileYear === 'practice' ? (
        <p className="dim">연습 문항은 실제 심사에 반영되지 않습니다. 새 문항을 올리려면 심사 연도를 골라 주세요.</p>
      ) : <section>
        <h2>문항 PDF 가져오기</h2>
        <p className="dim">
          인증기관에서 받은 분야별 문항 PDF를 올리세요. PDF의 개정판 연도와 표지의 분야명을 먼저 확인하고,
          연도를 읽지 못하면 위에서 고른 연도를 씁니다. 미리보기에서 [가져오기 실행]을 눌러야 등록됩니다.
        </p>
        {/* 끌어다 놓기 칸: 탐색기에서 PDF 를 놓거나 [PDF 파일 선택]으로 고른다. 둘 다 아래 목록에 더한다 */}
        <div
          className={'import-drop' + (dragOver ? ' is-over' : '') + (busy ? ' is-busy' : '')}
          onDragEnter={onDropEnter}
          onDragOver={onDropOver}
          onDragLeave={onDropLeave}
          onDrop={onDropFiles}
          role="region"
          aria-label="문항 PDF 끌어다 놓기"
        >
          <p className="import-drop-title">
            {dragOver ? '놓으면 아래 목록에 더해집니다' : '문항 PDF를 여기에 끌어다 놓으세요'}
          </p>
          <p className="import-drop-sub">
            여러 파일을 한 번에 놓을 수 있습니다. [PDF 파일 선택]으로 하나씩 골라도 목록에 더해집니다.
          </p>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            PDF 파일 선택
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="application/pdf,.pdf"
            onChange={onFilesChange}
            hidden
          />
        </div>
        {skipped.length > 0 && (
          <p className="dim import-skipped">
            PDF가 아니라 목록에 넣지 않은 파일: {skipped.map((n) => `'${n}'`).join(', ')}
          </p>
        )}
        {files.length === 0 ? (
          <p className="dim">선택한 파일 없음</p>
        ) : (
          <ul className="file-list">
            {files.map((f) => (
              <li key={f.name}>
                {f.name} <span className="dim">({Math.round(f.size / 1024)} KB)</span>{' '}
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => removeFile(f.name)}
                  aria-label={`${f.name} 목록에서 빼기`}
                >
                  빼기
                </button>
              </li>
            ))}
          </ul>
        )}
        {showCarry && (
          <label className="radio-row">
            <input
              type="checkbox"
              checked={carryChecked}
              disabled={busy}
              onChange={(e) => setCarryChecked(e.target.checked)}
            />
            <span>지난 연도의 근거 연결과 첨부 물려받기(예/아니오 선택과 점수는 새로 시작)</span>
          </label>
        )}
        {bootFailed && (
          <div className="form-error" role="alert">
            연도 정보를 불러오지 못해 미리보기를 시작할 수 없습니다.{' '}
            <button type="button" className="btn btn-sm" onClick={loadBoot}>
              다시 시도
            </button>
          </div>
        )}
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runDryRun()}
            disabled={busy || files.length === 0 || boot == null}
          >
            {importing
              ? '업로드 중…'
              : boot == null && !bootFailed
                ? '연도 정보 불러오는 중…'
                : '업로드하고 미리보기'}
          </button>
        </div>
      </section>}
      {boot && fileTable}
    </div>
  );
}
