/**
 * 인쇄 뷰 `/print/:categoryId` (범위 `?q=`) — 종이 바인더 대체 (설계서 §6.4, §4 #11)
 *
 * 구성: 표지 → 목차(집계·문항 목록) → 문항별 블록(번호·유형·본문·배점·선택·점수 →
 *   답변(있을 때만) → 근거[인용문 + 출처행 "제목 v라벨, p.N", 첨부, 링크] → 지적/권장사항 → 자유형식 문서).
 *   화면에선 [인쇄] 버튼(window.print()), 인쇄 시 @media print(print.css)로 페이지 분할·바닥글.
 *
 * 데이터: 기존 API만 조립 — bootstrap(설정·주기·분야 집계) + categories/:id/questions(목록) +
 *   questions/:id(답변 평문, 답변이 있는 문항만) + questions/:id/evidence(근거) + questions/:id/files(첨부, 링크).
 *   `?q=`는 클라이언트에서 문항번호·본문·지적사항 부분일치로 범위를 좁힌다(별도 검색 API 미사용).
 *   조회에 실패한 칸은 '없음'이 아니라 '불러오지 못함'으로 찍는다(종이에도 남는다). 툴바가 실패 수를 알리고 다시 불러온다.
 *   근거 그림이 오지 않은 것도 조회 실패와 같이 다룬다.
 *   현재 버전에서 위치가 확정되지 않은 근거(이전 버전 인용 등)는 '확인 필요'로 표시하고 현재 버전 라벨만 붙이지 않는다.
 *
 * v1 한계: 자유형식 문서(richdoc)는 현재 근거 목록에 제목·메모만 제공되는 API여서 전문(표·이미지)은
 *   출력하지 않는다. 발췌 하이라이트 크롭 이미지도 v1 생략(인용문+출처행으로 대체).
 * 그림 파일 근거(글자를 읽지 않아 그림 전체가 근거다)는 인용문 대신 그 그림을 싣는다.
 */
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  fetchBootstrap,
  fetchCategoryQuestions,
  fetchQuestion,
  fetchQuestionEvidence,
  versionMediaUrl,
  type AnswerChoice,
  type AppSettings,
  type CategorySummary,
  type EvidenceItem,
  type EvidencePassageItem,
  type QuestionListItem,
} from '../api';
import { fetchQuestionFiles, type QuestionFilesResponse } from '../api-phase2';
import { countedInTotals, isGraded, isNotApplicable, scoreLabel } from '../status';
import { errorMessage, fixBullets, fmtNum, percentOf, truthy, withParen } from '../util';
import QuestionBody from '../components/QuestionBody';
import { pageRefLabel } from '../office/pageLabel';
import { newPictureMark, usePictureMark } from '../pictureMark';
import '../print.css';

// ── 표시 규약(상세 화면과 동일) ───────────────────────────────────────────────
const TYPE_META: Record<'core' | 'required' | 'basic', { cls: string; symbol: string; label: string }> = {
  core: { cls: 'badge-core', symbol: 'C', label: '핵심' },
  required: { cls: 'badge-required', symbol: 'R', label: '필요' },
  basic: { cls: 'badge-basic', symbol: 'B', label: '기본' },
};

function choiceLabel(c: AnswerChoice | null): string {
  switch (c) {
    case 'yes':
      return '예';
    case 'no':
      return '아니오';
    case 'na':
      return '해당없음';
    default:
      return '미채점';
  }
}

function isPassage(it: EvidenceItem): it is EvidencePassageItem {
  return it.type === 'passage';
}

/**
 * 현재 버전에서 위치가 확정된 근거인가. 엑셀 내보내기(server export/data.ts)와 같은 규칙: 앵커가 있고 상태가
 * resolved, resolved_auto 일 때만. 재앵커링의 확인 필요(이전 버전 인용), 위치 못 찾음, 앵커 없음은 확정이 아니다.
 */
function isConfirmed(it: EvidencePassageItem): boolean {
  const anchorId = it.anchorId as number | null;
  return anchorId != null && (it.status === 'resolved' || it.status === 'resolved_auto');
}

/** 그림을 싣는 근거인가. 확정되지 않은 그림 근거에 현재 버전의 그림을 근거처럼 싣지 않는다 */
function isPicture(it: EvidenceItem): it is EvidencePassageItem & { versionId: number } {
  return isPassage(it) && isConfirmed(it) && it.fileKind === 'image' && it.versionId != null;
}

/** 발췌 출처행 "제목 v라벨, p.N" (엑셀은 "시트 이름", 슬라이드는 "슬라이드 N" 등: pageRefLabel).
 *  확정되지 않은 근거는 현재 버전 라벨을 그 인용의 출처처럼 붙이지 않는다(그 버전에 없는 문장일 수 있다) */
function sourceLine(it: EvidencePassageItem): string {
  if (!isConfirmed(it)) {
    if ((it.anchorId as number | null) == null) return `${it.docTitle}: 현재 버전에 위치 정보 없음`;
    const ver = it.versionLabel ? ` v${it.versionLabel}` : '';
    return `${it.docTitle}: 이전 버전 인용, 현재 버전${ver}에서 위치 확인 전`;
  }
  let s = it.docTitle;
  if (it.versionLabel) s += ` v${it.versionLabel}`;
  const loc = pageRefLabel(it.fileKind, it.pageStart, it.pageLabel);
  if (loc) s += `, ${loc}`;
  return s;
}

/**
 * 점수 칸 글자: 분야 목록, 결과 요약과 같은 글자(status.ts scoreLabel). 점수를 넣지 않은 문항은 0점이 아니라
 * '미채점'으로 찍는다(0점은 감점으로 읽힌다). 종이에서는 해당없음에 배점을 붙이지 않는다: 만점에서 빠진 문항이다.
 */
function scoreText(it: QuestionListItem): string {
  return isNotApplicable(it) ? '해당없음' : scoreLabel(it);
}

/** CSS 문자열로 적는다: 이름에 따옴표, 역슬래시, 줄바꿈이 있어도 규칙이 깨지지 않게 */
function cssString(s: string): string {
  return `"${s.replace(/["\\\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;
}

/**
 * 바닥글: 분야와 쪽 번호 n / N (설계서 §6.4). 쪽마다 아래 여백 상자(@page margin box)에 찍어 본문 글자를 덮지 않는다.
 * 본문 안 고정 위치에 두면 쪽을 꽉 채운 표의 마지막 행 위에 겹쳤다(V10-WALKTHROUGH-07).
 * 여백 상자는 Chromium 133, Chrome 159 에서 확인했다. 이를 모르는 예전 버전은 규칙을 건너뛰어 바닥글 없이 인쇄한다.
 */
function footerCss(text: string): string {
  const look = 'font: 8.5pt var(--sans); color: #55606c;';
  return `@page {
  @bottom-center { content: ${cssString(text)}; ${look} }
  @bottom-right { content: counter(page) " / " counter(pages); ${look} }
}`;
}

/** 자유형식 근거 항목(현재 API는 제목·메모만 노출) */
interface RichdocView {
  richDocId?: number;
  title?: string;
  note?: string | null;
}

function truncate(s: string, n: number): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 채점 집계: 채점 완료는 서버 채점 상태가 끝(done)인 문항 수로 대시보드의 답변 수와 같다(status.ts isGraded).
 * 배점이 없는 문항의 예는 세고, 일부만 채점한 합산이나 배점을 벗어난 점수는 세지 않는다.
 * 취득과 만점은 bootstrap 분야 합계, 엑셀 합계 행과 같은 정의(status.ts countedInTotals).
 */
function computeTotals(items: QuestionListItem[]): {
  obtained: number;
  max: number;
  graded: number;
  total: number;
  /** 달성률(%). 만점이 0이면 null: '달성률 없음'(엑셀 합계 행과 같다) */
  rate: number | null;
  /** 배점을 벗어나 취득에서 뺀 점수가 있는 문항 수: 표지와 목차에 적는다 */
  excluded: number;
} {
  let obtained = 0;
  let max = 0;
  let graded = 0;
  let excluded = 0;
  for (const q of items) {
    if (isGraded(q)) graded += 1;
    const counted = countedInTotals(q);
    obtained += counted.score;
    max += counted.max;
    if (counted.excluded) excluded += 1;
  }
  return { obtained, max, graded, total: items.length, rate: percentOf(obtained, max, 1), excluded };
}

/** 동시 실행 상한을 둔 map — 대분야(문항 100+)에서 요청 폭주 방지 */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

interface PrintQuestion {
  item: QuestionListItem;
  answerPlain: string | null;
  evidence: EvidenceItem[];
  /** 첨부, 링크(없으면 null: 목록 수가 0 이라 부르지 않았거나 조회 실패) */
  files: QuestionFilesResponse | null;
  /** 조회 실패한 칸: 빈 값과 구별해 '불러오지 못함'으로 찍는다 */
  answerError: boolean;
  evidenceError: boolean;
  filesError: boolean;
}

/** 한 번 실패하면 한 번 더 시도한다(서버 재시작, 순간 끊김 같은 일시 장애 대부분이 여기서 풀린다) */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    await new Promise((r) => setTimeout(r, 300));
    return fn();
  }
}

/** 문항 하나의 답변(있을 때만), 근거, 첨부와 링크(있을 때만)를 불러온다. 실패는 칸별로 표시한다 */
async function loadPrintQuestion(it: QuestionListItem): Promise<PrintQuestion> {
  const pq: PrintQuestion = {
    item: it,
    answerPlain: null,
    evidence: [],
    files: null,
    answerError: false,
    evidenceError: false,
    filesError: false,
  };
  const tasks: Promise<void>[] = [];
  // 답변 입력칸은 화면에서 빠졌다. 예전 자료처럼 답변이 있는 문항만 부른다
  if (truthy(it.hasAnswer)) {
    tasks.push(
      withRetry(() => fetchQuestion(it.id)).then(
        (full) => {
          pq.answerPlain = full.answerPlain;
        },
        () => {
          pq.answerError = true;
        },
      ),
    );
  }
  tasks.push(
    withRetry(() => fetchQuestionEvidence(it.id)).then(
      (ev) => {
        pq.evidence = ev.items;
      },
      () => {
        pq.evidenceError = true;
      },
    ),
  );
  // 첨부, 링크 수를 목록이 주면 0 일 때 부르지 않는다(수를 모르면 부른다)
  if ((it.attachmentCount ?? 1) + (it.linkCount ?? 1) > 0) {
    tasks.push(
      withRetry(() => fetchQuestionFiles(it.id)).then(
        (files) => {
          pq.files = files;
        },
        () => {
          pq.filesError = true;
        },
      ),
    );
  }
  await Promise.all(tasks);
  return pq;
}

function hasLoadError(pq: PrintQuestion): boolean {
  return pq.answerError || pq.evidenceError || pq.filesError;
}

interface CategoryRef {
  id: number;
  code: string;
  name: string;
}

export default function Print() {
  const { categoryId } = useParams<{ categoryId: string }>();
  const [search] = useSearchParams();
  const q = search.get('q') ?? '';

  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [cycleName, setCycleName] = useState<string | null>(null);
  const [category, setCategory] = useState<CategoryRef | null>(null);
  const [summary, setSummary] = useState<CategorySummary | null>(null);
  const [questions, setQuestions] = useState<PrintQuestion[]>([]);
  const [retrying, setRetrying] = useState(false);
  const pictureMark = usePictureMark();
  /** 브라우저가 받지 못한 근거 그림의 주소. 다시 불러올 때 그 그림만 새 표지를 붙인 주소로 바꾼다 */
  const [brokenPictures, setBrokenPictures] = useState<ReadonlySet<string>>(new Set());
  const [retryMarks, setRetryMarks] = useState<ReadonlyMap<number, string>>(new Map());
  const pictureSrc = (versionId: number) => versionMediaUrl(versionId, 0, retryMarks.get(versionId) ?? pictureMark);
  const isBroken = (it: EvidenceItem) => isPicture(it) && brokenPictures.has(pictureSrc(it.versionId));

  useEffect(() => {
    let alive = true;
    setPhase('loading');
    setError(null);

    (async () => {
      const catList = await fetchCategoryQuestions(categoryId!);
      // 분야가 속한 주기(연도) 기준으로 집계를 가져온다 — 다른 연도의 분야도
      // 주기명·분야 요약이 올바르게 나온다 (활성 주기 고정이면 다른 연도에서 어긋남)
      const boot = await fetchBootstrap(catList.cycle?.id);
      if (!alive) return;

      setSettings(boot.settings);
      setCycleName(catList.cycle?.name ?? boot.activeCycle?.name ?? null);
      setCategory(catList.category);
      setSummary(boot.categories.find((c) => c.id === catList.category.id) ?? null);

      // ?q= 범위: 문항번호·본문·지적사항 부분일치(대소문자 무시)
      const needle = q.trim().toLowerCase();
      const filtered = needle
        ? catList.questions.filter(
            (it) =>
              it.questionNo.toLowerCase().includes(needle) ||
              it.body.toLowerCase().includes(needle) ||
              (it.findingsText ?? '').toLowerCase().includes(needle),
          )
        : catList.questions;

      // 문항별 답변(있을 때만), 근거, 첨부와 링크 로드(동시 8). 실패는 빈 값이 아니라 실패로 남긴다
      const loaded = await mapLimit(filtered, 8, (it) => loadPrintQuestion(it));
      if (!alive) return;

      setQuestions(loaded);
      setPhase('ready');
    })().catch((e: unknown) => {
      if (!alive) return;
      setError(errorMessage(e));
      setPhase('error');
    });

    return () => {
      alive = false;
    };
  }, [categoryId, q]);

  if (phase === 'loading') {
    return (
      <div className="pr-root">
        <p className="pr-status">인쇄본을 준비하는 중입니다…</p>
      </div>
    );
  }
  if (phase === 'error' || !category || !settings) {
    return (
      <div className="pr-root">
        <p className="pr-status is-error">인쇄본을 불러오지 못했습니다. {error ?? ''}</p>
        <p className="pr-status">
          <Link to="/">연도별 인증심사로 돌아가기</Link>
        </p>
      </div>
    );
  }

  const totals = computeTotals(questions.map((pq) => pq.item));
  const failedCount = questions.filter((pq) => hasLoadError(pq) || pq.evidence.some(isBroken)).length;

  // 실패한 문항과 그림만 다시 불러온다
  const retryFailed = async () => {
    setRetrying(true);
    const marks = new Map(retryMarks);
    for (const it of questions.flatMap((pq) => pq.evidence)) {
      if (isPicture(it) && isBroken(it)) marks.set(it.versionId, newPictureMark());
    }
    setRetryMarks(marks);
    try {
      const next = await mapLimit(questions, 8, (pq) => (hasLoadError(pq) ? loadPrintQuestion(pq.item) : Promise.resolve(pq)));
      setQuestions(next);
    } finally {
      setRetrying(false);
    }
  };

  const onPrint = () => {
    if (
      failedCount > 0 &&
      !window.confirm(
        `답변이나 근거를 불러오지 못한 문항이 ${failedCount}개 있습니다. 그 문항에는 '불러오지 못함'이 인쇄됩니다. 그래도 인쇄할까요?`,
      )
    ) {
      return;
    }
    const coming = [...document.querySelectorAll<HTMLImageElement>('.pr-img')].filter((img) => !img.complete).length;
    if (coming > 0 && !window.confirm(`근거 그림 ${coming}장을 아직 받는 중이라 지금 인쇄하면 빠질 수 있습니다. 그래도 인쇄할까요?`)) return;
    window.print();
  };

  return (
    <div className="pr-root">
      {/* ── 화면 전용 툴바 ── */}
      <div className="print-toolbar no-print">
        <span className="pr-tb-title">
          인쇄 보기: {category.name}
          <span className="pr-cover-code"> ({category.code})</span>
        </span>
        <Link className="pr-tb-back" to={`/c/${category.id}`}>
          ← 분야 목록으로
        </Link>
        <span className="pr-tb-spacer" />
        <span className="pr-tb-hint">
          {q ? `범위: “${q}”, ` : ''}
          {questions.length}문항, Ctrl/⌘+P로도 인쇄
        </span>
        <button type="button" className="pr-print-btn" onClick={onPrint}>
          인쇄
        </button>
      </div>
      {failedCount > 0 && (
        <div className="pr-load-error no-print" role="alert">
          <span>
            {failedCount}개 문항의 답변이나 근거를 불러오지 못했습니다. 그 문항에는 '불러오지 못함'이 표시되고 그대로
            인쇄됩니다.
          </span>
          <button type="button" className="pr-retry-btn" onClick={() => void retryFailed()} disabled={retrying}>
            {retrying ? '다시 불러오는 중…' : '다시 불러오기'}
          </button>
        </div>
      )}

      <div className="pr-paper">
        {/* ── 표지 ── */}
        <section className="pr-cover">
          {settings.orgName && <div className="pr-cover-org">{settings.orgName}</div>}
          <h1 className="pr-cover-title">{settings.systemName} 인쇄본</h1>
          <div className="pr-cover-cat">
            {category.name}
            <span className="pr-cover-code">({category.code})</span>
          </div>
          <dl className="pr-cover-meta">
            <div>
              <dt>인증 주기</dt>
              <dd>{cycleName ?? '없음'}</dd>
            </div>
            <div>
              <dt>문항 수</dt>
              <dd>{totals.total}문항</dd>
            </div>
            <div>
              <dt>채점 완료</dt>
              <dd>
                {totals.graded} / {totals.total}
              </dd>
            </div>
            <div>
              <dt>취득 / 만점</dt>
              <dd>
                {fmtNum(totals.obtained)} / {fmtNum(totals.max)} (
                {totals.rate != null ? `${totals.rate}%` : '달성률 없음'})
              </dd>
            </div>
            {q && (
              <div>
                <dt>인쇄 범위</dt>
                <dd>“{q}” 검색</dd>
              </div>
            )}
            <div>
              <dt>생성일</dt>
              <dd>{todayStr()}</dd>
            </div>
          </dl>
          {totals.excluded > 0 && (
            <p className="pr-cover-note">배점을 벗어난 점수 {totals.excluded}문항은 합계에서 제외했습니다.</p>
          )}
        </section>

        {/* ── 목차 ── */}
        <section className="pr-toc">
          <h2 className="pr-h2">목차</h2>
          {questions.length === 0 ? (
            <p className="pr-empty">
              {q ? '검색 범위에 해당하는 문항이 없습니다.' : '이 분야에 등록된 문항이 없습니다.'}
            </p>
          ) : (
            <>
              <p className="pr-toc-summary">
                총 <b>{totals.total}</b>문항, 채점 <b>{totals.graded}</b>문항, 취득{' '}
                <b>{fmtNum(totals.obtained)}</b> / 만점 <b>{fmtNum(totals.max)}</b> (달성률{' '}
                <b>{totals.rate != null ? `${totals.rate}%` : '없음'}</b>)
                {totals.excluded > 0 && `, 배점을 벗어난 점수 ${totals.excluded}문항 제외`}
                {summary && summary.questionCount !== totals.total
                  ? `, 분야 전체 ${summary.questionCount}문항 중 일부`
                  : ''}
              </p>
              <table className="pr-toc-table">
                <thead>
                  <tr>
                    <th className="pr-toc-no">번호</th>
                    <th>문항</th>
                    <th className="pr-toc-choice">선택</th>
                    <th className="pr-toc-score">점수</th>
                  </tr>
                </thead>
                <tbody>
                  {questions.map((pq) => {
                    const it = pq.item;
                    // 선택 칸: 합산/자동 모드는 '선택'이 없으므로 채점방식을 표기(상세 블록과 동일)
                    const choiceCell =
                      it.scoringMode === 'composite'
                        ? '합산'
                        : it.scoringMode === 'auto'
                          ? '자동'
                          : choiceLabel(it.answerChoice);
                    return (
                      <tr key={it.id}>
                        <td className="pr-toc-no">{it.questionNo}</td>
                        <td>{truncate(fixBullets(it.body), 64)}</td>
                        <td className="pr-toc-choice">{choiceCell}</td>
                        <td className="pr-toc-score">{scoreText(it)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
        </section>

        {/* ── 문항 본문 ── */}
        {questions.length > 0 && (
          <section className="pr-body">
            {questions.map((pq) => (
              <QuestionBlock
                key={pq.item.id}
                pq={pq}
                pictureSrc={pictureSrc}
                brokenPictures={brokenPictures}
                onPictureError={(src) => setBrokenPictures((prev) => new Set(prev).add(src))}
              />
            ))}
          </section>
        )}
      </div>

      <style>{footerCss(`${category.name}, ${settings.systemName} 인쇄본`)}</style>
    </div>
  );
}

// ── 문항 블록 ─────────────────────────────────────────────────────────────────
function QuestionBlock({
  pq,
  pictureSrc,
  brokenPictures,
  onPictureError,
}: {
  pq: PrintQuestion;
  pictureSrc: (versionId: number) => string;
  brokenPictures: ReadonlySet<string>;
  onPictureError: (src: string) => void;
}) {
  const { item, answerPlain, evidence, files } = pq;
  const type = item.questionType ? TYPE_META[item.questionType] : null;
  const hasAnswerText = !!answerPlain && answerPlain.trim() !== '';
  const attachments = files?.attachments ?? [];
  const links = files?.links ?? [];
  const nothingLinked =
    evidence.length === 0 && attachments.length === 0 && links.length === 0 && !pq.evidenceError && !pq.filesError;

  return (
    <article className="pr-q">
      <header className="pr-q-head">
        <div className="pr-q-no">
          {type && (
            <span className={`badge badge-type ${type.cls}`} title={type.label}>
              {item.gradeSymbol ?? type.symbol}
            </span>
          )}
          <span className="pr-q-num">{item.questionNo}</span>
        </div>
        <div className="pr-q-badges">
          {item.revisionStatus === 'new' && <span className="badge badge-new">신규</span>}
          {item.revisionStatus === 'modified' && <span className="badge badge-mod">변경</span>}
          {truthy(item.needsRecheck) && <span className="badge badge-recheck">재확인</span>}
          <span className="pr-q-score">{item.maxScore != null ? `배점 ${fmtNum(item.maxScore)}점` : '배점 없음'}</span>
        </div>
      </header>

      <div className="pr-q-body">
        <QuestionBody text={item.body} />
      </div>

      <div className="pr-grade">
        {item.scoringMode === 'composite' || item.scoringMode === 'auto' ? (
          <span>
            채점: <b>{item.scoringMode === 'composite' ? '합산(세부항목)' : '자동(기관 지표)'}</b>
          </span>
        ) : (
          <span>
            선택: <b>{choiceLabel(item.answerChoice)}</b>
          </span>
        )}
        <span>
          점수: <b>{scoreText(item)}</b>
        </span>
        {truthy(item.allowNa) && <span className="pr-na">해당없음 선택 가능</span>}
      </div>

      {/* 답변 입력칸은 화면에서 빠졌다. 답변이 있는 문항(예전 자료)만 싣는다. 빈 '작성된 답변 없음'을 문항마다 찍지 않는다 */}
      {(hasAnswerText || pq.answerError) && (
        <div className="pr-field pr-field-answer">
          <h3 className="pr-h3">답변</h3>
          {pq.answerError ? (
            <p className="pr-load-failed">답변을 불러오지 못했습니다. 화면에서 [다시 불러오기]를 누른 뒤 인쇄하세요.</p>
          ) : (
            <div className="pr-prose">{answerPlain}</div>
          )}
        </div>
      )}

      <div className="pr-field pr-field-evidence">
        <h3 className="pr-h3">근거</h3>
        {pq.evidenceError && (
          <p className="pr-load-failed">근거 목록을 불러오지 못했습니다. 화면에서 [다시 불러오기]를 누른 뒤 인쇄하세요.</p>
        )}
        {pq.filesError && (
          <p className="pr-load-failed">첨부와 링크를 불러오지 못했습니다. 화면에서 [다시 불러오기]를 누른 뒤 인쇄하세요.</p>
        )}
        {nothingLinked ? (
          <p className="pr-empty">연결된 근거 없음</p>
        ) : (
          <ol className="pr-evidence">
            {evidence.map((it, i) => {
              if (isPassage(it)) {
                const confirmed = isConfirmed(it);
                const picture = isPicture(it) ? pictureSrc(it.versionId) : null;
                return (
                  <li className="pr-ev" key={`p${it.passageId}`}>
                    {!confirmed && <span className="badge badge-recheck pr-ev-recheck">확인 필요</span>}
                    {picture != null && brokenPictures.has(picture) ? (
                      <p className="pr-load-failed">
                        근거 그림을 불러오지 못했습니다. 화면에서 [다시 불러오기]를 누른 뒤 인쇄하세요.
                      </p>
                    ) : picture != null ? (
                      <img
                        className="pr-img"
                        src={picture}
                        alt={`근거 그림: ${it.docTitle}`}
                        onError={() => onPictureError(picture)}
                      />
                    ) : it.quote ? (
                      <blockquote className="pr-quote">{it.quote}</blockquote>
                    ) : (
                      <p className="pr-empty">인용문 없음(근거 위치 확인 필요)</p>
                    )}
                    <div className="pr-source">{sourceLine(it)}</div>
                    {it.note && <div className="pr-note">메모: {it.note}</div>}
                  </li>
                );
              }
              const rd = it as unknown as RichdocView;
              return (
                <li className="pr-ev pr-ev-rich" key={`r${rd.richDocId ?? i}`}>
                  <div className="pr-source">자유형식: {rd.title ?? '제목 없음'}</div>
                  {rd.note && <div className="pr-note">메모: {rd.note}</div>}
                </li>
              );
            })}
            {attachments.map((a) => (
              <li className="pr-ev pr-ev-file" key={`a${a.id}`}>
                <div className="pr-source">첨부: {a.origName}</div>
              </li>
            ))}
            {links.map((l) => (
              <li className="pr-ev pr-ev-link" key={`l${l.id}`}>
                <div className="pr-source">
                  링크: {l.label && l.label.trim() ? withParen(l.label.trim(), l.url) : l.url}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>

      {item.findingsText && item.findingsText.trim() && (
        <div className="pr-field">
          <h3 className="pr-h3">지적/권장사항</h3>
          <div className="pr-prose">{item.findingsText}</div>
        </div>
      )}
    </article>
  );
}
