/**
 * 문항 상세: 3분할 핵심 화면 (설계서 §4 #4, #5, §3.3, §5)
 *
 *  A: 접이식 문항 레일(같은 분야, j/k 이동, ●◐○+✓ 상태)
 *  B: 문항(배점·개정 배지) + 채점 위젯(자동 저장 600ms) + 답변/지적(자동 저장 1.5s, 409 비교 다이얼로그)
 *     + 근거 카드(EvidenceCards — 칩 ①②③=숫자키, 드래그 재정렬, 메모, 연결 해제)
 *  C: 교체형 문서 뷰어(DocPane: PDF 는 PdfViewerPane, Word, Excel 등은 OfficeViewerPane):
 *     열람 시 근거 ① 자동 로드+펄스, 칩/카드 클릭 시 교체+펄스,
 *     뷰어 배지 팝오버 [열기] → B를 그 문항으로 상태 교체(라우팅 아님), Backspace 복귀(스택),
 *     H → 문서 선택(최근순·타이핑 필터) → 매핑 모드(연속 매핑).
 *  단축키: j/k·1–9·E·H·Backspace·Esc·? (keyboard.ts — 입력창 포커스 중 비활성)
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ApiError,
  categoryLabel,
  ConflictError,
  fetchCategoryQuestions,
  fetchDocs,
  fetchQuestion,
  fetchQuestionEvidence,
  patchQuestion,
  removePassageLink,
  searchDocsFulltext,
  type AnswerChoice,
  type DocSearchHit,
  type DocSummary,
  type EvidenceItem,
  type EvidencePassageItem,
  type FileKind,
  type QuestionFull,
  type QuestionListItem,
  type QuestionPatch,
  type QuestionType,
  versionDownloadUrl,
  versionFileUrl,
} from '../api';
import { patchQuestionEvidenceItems } from '../api-day2-extra';
import { patchScoringMode, type ScoringMode } from '../api-phase3';
import { createRichDoc, unlinkRichDoc } from '../api-rich';
import { useAuth } from '../auth';
import AttachmentsPanel, { type AttachmentsPanelHandle } from '../components/AttachmentsPanel';
import ConflictDialog, { type ConflictInfo } from '../components/ConflictDialog';
import EvidenceCards, { evidenceItemKey, isPassageItem } from '../components/EvidenceCards';
import EvidenceSuggest from '../components/EvidenceSuggest';
import QuestionBody from '../components/QuestionBody';
import RichDocPane from '../components/RichDocPane';
import { chapterLabel } from './CategoryList';
import ScoreWidget from '../components/ScoreWidget';
import ScoringPanel from '../components/ScoringPanel';
import ShortcutOverlay from '../components/ShortcutOverlay';
import StatusGlyph from '../components/StatusGlyph';
import { deriveStatus } from '../status';
import { useShortcuts } from '../keyboard';
import DocPane from '../office/DocPane';
import {
  DETACHED_KEY,
  isPaneMessage,
  PANE_CHANNEL_NAME,
  PANE_MAP_HINT,
  PANE_WINDOW_PATH,
  paneChannelSupported,
  paneOwnerId,
  renewPaneOwnerId,
  type DetachedPane,
  type PaneMessage,
  type PaneSnapshot,
} from '../office/paneChannel';
import { FILE_KIND_LABEL, pageRefLabel, pageUnit } from '../office/pageLabel';
import { errorMessage, fmtDate, fmtNum, revisionNoteLabel, truthy } from '../util';
import Icon from '../components/Icon';

// ── 문항 유형 배지 (핵심=빨강 C · 필요=주황 R · 기본=회색 B) ──────────────────
const TYPE_BADGE: Record<QuestionType, { cls: string; symbol: string; label: string }> = {
  core: { cls: 'badge-core', symbol: 'C', label: '핵심' },
  required: { cls: 'badge-required', symbol: 'R', label: '필요' },
  basic: { cls: 'badge-basic', symbol: 'B', label: '기본' },
};

/** 유형 칩. 미분류(null)면 렌더하지 않는다. */
function TypeBadge({
  type,
  symbol,
}: {
  type?: QuestionType | null;
  symbol?: string | null;
}) {
  if (!type) return null;
  const b = TYPE_BADGE[type];
  return (
    <span
      className={`badge badge-type ${b.cls}`}
      title={`${b.label}(${b.symbol}) 문항: 인증 문항집에 표시된 문항 유형입니다.`}
    >
      {symbol ?? b.symbol} {b.label}
    </span>
  );
}

// ── 페인/스택 타입 ───────────────────────────────────────────────────────────

// 문서 페인(anchor, doc, map)은 판본 원본 형식(fileKind)을 함께 들고 다닌다: 형식마다 뷰어가 다르다
// (DocPane). 값이 없으면 pdf 로 본다.
type PaneState =
  | { kind: 'none' }
  | {
      kind: 'anchor';
      versionId: number;
      anchorId: number;
      documentId: number;
      docTitle: string;
      versionLabel: string | null;
      fileKind?: FileKind | null;
    }
  | {
      kind: 'doc';
      versionId: number;
      documentId: number;
      docTitle: string;
      fileKind?: FileKind | null;
    }
  | {
      kind: 'map';
      versionId: number;
      documentId: number;
      docTitle: string;
      fileKind?: FileKind | null;
      /** 본문 검색 히트로 진입 시 처음 펼칠 페이지 (⑤) */
      page?: number;
      /** 본문 검색 히트로 진입 시 그 검색어: Office 뷰어가 찾아 깜빡인다 (PDF 뷰어는 쓰지 않음) */
      query?: string;
    }
  | { kind: 'rich'; richDocId: number; title: string }; // 자유형식 문서 읽기전용 대형 표시 (Phase 2)

interface StackEntry {
  qid: number;
  pane: PaneState;
  activeKey: string | null;
}

type SaveField = 'score' | 'answer' | 'findings';

type ConflictField = 'answerPlain' | 'findingsText';

interface ConflictState {
  field: ConflictField;
  mine: string;
  server: QuestionFull;
}

// ── 소소한 헬퍼 ──────────────────────────────────────────────────────────────

function nowHM(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 서버 400 검증 메시지(details 문자열) 우선 표시 */
function apiErrorText(e: unknown): string {
  if (e instanceof ApiError && e.body && typeof e.body.details === 'string') {
    return e.body.details;
  }
  return errorMessage(e);
}

function openableItem(it: EvidenceItem): it is EvidencePassageItem {
  return isPassageItem(it) && it.anchorId != null && it.versionId != null;
}


function choiceLabel(choice: AnswerChoice | null): string {
  switch (choice) {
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

// ── 문서 선택 오버레이 (H — 최근순·타이핑 필터 + 본문 검색 ⑤) ────────────────

function DocPicker({
  onPick,
  onPickLocal,
  onClose,
}: {
  /** page 지정 시 그 페이지를 펼친 채 매핑 시작 (본문 검색 히트). query 는 그 히트를 낸 검색어 */
  onPick: (doc: DocSummary, page?: number, query?: string) => void;
  /** [내 PC에서 선택]: 아직 올리지 않은 PC 파일(여러 개)을 이 문항에 첨부한다. 없으면 단추를 숨긴다(열람 계정) */
  onPickLocal?: () => void;
  onClose: () => void;
}) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLUListElement | null>(null);

  // 본문 검색 (⑤) — 2자 이상 입력 시 300ms 디바운스로 현재 판본 전문 검색
  const [hits, setHits] = useState<DocSearchHit[] | null>(null);
  const [hitsLoading, setHitsLoading] = useState(false);
  const hitSeqRef = useRef(0);
  /** 지금 보이는 본문 히트를 낸 검색어 (입력이 그 뒤에 바뀌었어도 히트와 짝이 맞는 값) */
  const hitsQueryRef = useRef('');

  useEffect(() => {
    let alive = true;
    fetchDocs()
      .then((r) => {
        if (!alive) return;
        const sorted = [...r.docs].sort((a, b) => {
          const ta = a.currentVersion?.uploadedAt ?? '';
          const tb = b.currentVersion?.uploadedAt ?? '';
          return tb.localeCompare(ta); // 최근 업로드 우선
        });
        setDocs(sorted);
      })
      .catch((e) => {
        if (alive) setError(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const f = filter.trim();
    if (f.length < 2) {
      hitSeqRef.current += 1; // 진행 중 요청 무효화
      setHits(null);
      setHitsLoading(false);
      return;
    }
    setHitsLoading(true);
    const seq = ++hitSeqRef.current;
    const timer = window.setTimeout(() => {
      searchDocsFulltext(f)
        .then((r) => {
          if (hitSeqRef.current !== seq) return;
          hitsQueryRef.current = f;
          setHits(r.hits ?? []);
        })
        .catch(() => {
          if (hitSeqRef.current !== seq) return;
          setHits([]); // 본문 검색 실패는 소절만 생략 — 제목 필터는 계속 동작
        })
        .finally(() => {
          if (hitSeqRef.current === seq) setHitsLoading(false);
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filter]);

  const shown = useMemo(() => {
    if (!docs) return [];
    const f = filter.trim().toLowerCase();
    if (!f) return docs;
    return docs.filter(
      (d) =>
        d.title.toLowerCase().includes(f) || (d.code ?? '').toLowerCase().includes(f),
    );
  }, [docs, filter]);

  const shownHits = filter.trim().length >= 2 ? (hits ?? []) : [];
  const total = shown.length + shownHits.length;
  const showHitSection = filter.trim().length >= 2 && (hitsLoading || shownHits.length > 0);

  useEffect(() => {
    setActiveIndex(0);
  }, [filter]);

  useEffect(() => {
    // 소절 헤더가 끼어 있어 children 인덱스 대신 data-idx 로 탐색
    const el = listRef.current?.querySelector(`[data-idx="${activeIndex}"]`);
    if (el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, shown.length, shownHits.length]);

  const pick = (d: DocSummary | undefined) => {
    if (!d) return;
    if (!d.currentVersion) return; // 판본 없는 문서는 매핑 불가
    onPick(d);
  };

  /** 본문 히트 선택 — 검색은 현재 판본만 대상이므로 versionId=현재 판본으로 문서를 찾는다 */
  const pickHit = (h: DocSearchHit | undefined) => {
    if (!h) return;
    const doc = docs?.find((d) => d.currentVersion?.id === h.versionId);
    if (!doc || !doc.currentVersion) {
      setError('해당 자료를 목록에서 찾지 못했습니다. 창을 닫고 다시 열어 주세요.');
      return;
    }
    onPick(doc, h.pageNo, hitsQueryRef.current || undefined);
  };

  const pickAt = (i: number) => {
    if (i < shown.length) pick(shown[i]);
    else pickHit(shownHits[i - shown.length]);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, Math.max(total - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      pickAt(activeIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      className="qpick-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="연결할 근거자료 선택"
    >
      <div className="qpick-panel">
        <div className="qpick-head">
          <div className="qpick-title">연결할 근거자료 선택(업로드한 자료)</div>
          {onPickLocal && (
            <button
              type="button"
              className="btn qpick-local"
              onClick={onPickLocal}
              title="아직 올리지 않은 내 PC의 파일을 이 문항에 첨부합니다. 여러 파일을 한 번에 고를 수 있습니다."
            >
              내 PC에서 선택
            </button>
          )}
        </div>
        <input
          className="omni-input"
          type="text"
          value={filter}
          placeholder="제목, 코드, 본문으로 검색"
          autoFocus
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={onKeyDown}
          aria-label="근거자료 검색"
        />
        <div className="omni-body">
          {error && <div className="omni-msg omni-error">{error}</div>}
          {!error && docs === null && <div className="omni-msg">문서 목록 불러오는 중…</div>}
          {!error && docs !== null && shown.length === 0 && !showHitSection && (
            <div className="omni-msg">
              {docs.length === 0
                ? '아직 올린 근거자료가 없습니다. 근거자료 메뉴에서 올리거나 [내 PC에서 선택]으로 파일을 바로 첨부하세요.'
                : '찾는 자료가 없습니다.'}
            </div>
          )}
          {(shown.length > 0 || showHitSection) && (
            <ul className="omni-list" ref={listRef} role="listbox">
              {shown.map((d, i) => (
                <li
                  key={d.id}
                  role="option"
                  aria-selected={i === activeIndex}
                  data-idx={i}
                  className={
                    'omni-item' +
                    (i === activeIndex ? ' is-active' : '') +
                    (d.currentVersion ? '' : ' is-dead')
                  }
                  onMouseEnter={() => setActiveIndex(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(d)}
                >
                  <span className="docpick-title">{d.title}</span>
                  {d.currentVersion?.fileKind && d.currentVersion.fileKind !== 'pdf' && (
                    <span className="kind-chip">{FILE_KIND_LABEL[d.currentVersion.fileKind]}</span>
                  )}
                  <span className="omni-snippet">
                    {d.currentVersion
                      ? `${d.currentVersion.versionLabel}, ${d.currentVersion.pageCount}${pageUnit(
                          d.currentVersion.fileKind,
                          d.currentVersion.firstPageLabel,
                        )}, 연결 문항 ${d.mappedQuestionCount}`
                      : '버전 없음'}
                  </span>
                </li>
              ))}
              {showHitSection && (
                <li className="omni-group-head" aria-hidden="true">
                  본문 일치
                </li>
              )}
              {showHitSection && hitsLoading && shownHits.length === 0 && (
                <li className="docpick-loading dim" aria-hidden="true">
                  본문 검색 중…
                </li>
              )}
              {shownHits.map((h, j) => {
                const idx = shown.length + j;
                return (
                  <li
                    key={`hit-${h.versionId}-${h.pageNo}-${j}`}
                    role="option"
                    aria-selected={idx === activeIndex}
                    data-idx={idx}
                    className={'omni-item' + (idx === activeIndex ? ' is-active' : '')}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pickHit(h)}
                  >
                    <span className="omni-passage">
                      <span className="omni-passage-meta">
                        {h.docTitle}, {pageRefLabel(h.fileKind, h.pageNo, h.pageLabel)}
                        {h.year != null && <span className="year-chip">{h.year}</span>}
                      </span>
                      {/* 스니펫은 평문 렌더(문서 내용 XSS 방지) */}
                      <span className="omni-snippet">{h.snippet}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="omni-footer">↑↓ 이동, Enter 선택, Esc 닫기</div>
      </div>
    </div>
  );
}

// ── 본체 ─────────────────────────────────────────────────────────────────────

export default function QuestionDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const canEdit = user != null && user.role !== 'viewer';

  // B에 표시 중인 문항 (라우트와 분리 — 배지 [열기]는 상태 교체)
  const [viewQid, setViewQid] = useState<number | null>(null);
  const [stack, setStack] = useState<StackEntry[]>([]);
  const restoreRef = useRef<StackEntry | null>(null);

  const [q, setQ] = useState<QuestionFull | null>(null);
  const [qError, setQError] = useState<string | null>(null);
  const serverRef = useRef<QuestionFull | null>(null);

  const [siblings, setSiblings] = useState<{ catId: number; list: QuestionListItem[] } | null>(
    null,
  );
  const [railOpen, setRailOpen] = useState(true);

  // A(레일) 폭 — 경계 드래그로 조절, 더블클릭 시 기본 폭 복원, localStorage 지속 (요청)
  // B↔C 리사이저와 동일 패턴. 대분류·소분류를 함께 표기하면서 목차 라벨이 길어져 폭 조절이 필요.
  const railRef = useRef<HTMLElement>(null);
  const [railWidth, setRailWidth] = useState<number | null>(() => {
    const v = Number(localStorage.getItem('qd3-rail-w'));
    return Number.isFinite(v) && v >= 160 ? v : null;
  });
  const onRailResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = railRef.current?.getBoundingClientRect().width ?? railWidth ?? 220;
      const clamp = (w: number) => Math.min(480, Math.max(160, w));
      const move = (ev: PointerEvent) => setRailWidth(clamp(startW + (ev.clientX - startX)));
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        document.body.style.userSelect = '';
        localStorage.setItem('qd3-rail-w', String(Math.round(clamp(startW + (ev.clientX - startX)))));
      };
      document.body.style.userSelect = 'none';
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    },
    [railWidth],
  );
  const resetRailWidth = useCallback(() => {
    setRailWidth(null);
    localStorage.removeItem('qd3-rail-w');
  }, []);

  // 잘린 목차 라벨 위 호버 툴팁 (요청) — 오버플로 클리핑과 무관하게 body 포털로 즉시 표시.
  // 실제로 잘린(scrollWidth>clientWidth) 라벨에만 뜬다.
  const [labelTip, setLabelTip] = useState<
    { text: string; left: number; top: number; bottom?: undefined }
    | { text: string; left: number; bottom: number; top?: undefined }
    | null
  >(null);
  const showLabelTip = useCallback((e: React.MouseEvent<HTMLElement>, text: string) => {
    const el = e.currentTarget;
    if (el.scrollWidth <= el.clientWidth + 1) return; // 안 잘렸으면 툴팁 없음
    const r = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - 372));
    // 아래 공간이 부족하면 위로 띄운다 — 뷰포트 하단 잘림 방지(툴팁은 여러 줄일 수 있음)
    if (window.innerHeight - r.bottom < 120) {
      setLabelTip({ text, left, bottom: Math.round(window.innerHeight - r.top + 4) });
    } else {
      setLabelTip({ text, left, top: Math.round(r.bottom + 4) });
    }
  }, []);
  const hideLabelTip = useCallback(() => setLabelTip(null), []);

  // B(문항)↔C(근거) 분할 폭 — 경계 드래그로 조절, localStorage 지속 (설계서 §4)
  const mainRef = useRef<HTMLElement>(null);
  const [mainWidth, setMainWidth] = useState<number | null>(() => {
    const v = Number(localStorage.getItem('qd3-main-w'));
    return Number.isFinite(v) && v >= 380 ? v : null;
  });
  const onResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = mainRef.current?.getBoundingClientRect().width ?? mainWidth ?? 560;
      const clamp = (w: number) => Math.min(1000, Math.max(380, w));
      const move = (ev: PointerEvent) => setMainWidth(clamp(startW + (ev.clientX - startX)));
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        document.body.style.userSelect = '';
        localStorage.setItem('qd3-main-w', String(Math.round(clamp(startW + (ev.clientX - startX)))));
      };
      document.body.style.userSelect = 'none';
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    },
    [mainWidth],
  );

  // 근거 목록은 그 목록이 속한 문항 id 와 함께 둔다. 문항 상세와 근거를 따로 받으므로 문항을 옮기면 응답 순서가
  // 뒤바뀔 수 있다: 지금 보는 문항(viewQidRef)의 응답만 받고, 화면에는 viewQid 의 목록만 보인다.
  const viewQidRef = useRef<number | null>(null);
  const [evidenceOf, setEvidenceOf] = useState<{ qid: number; items: EvidenceItem[] } | null>(null);
  const evidence = evidenceOf != null && evidenceOf.qid === viewQid ? evidenceOf.items : null;
  const setEvidence = useCallback((qid: number, items: EvidenceItem[]) => {
    if (qid === viewQidRef.current) setEvidenceOf({ qid, items });
  }, []);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [evdStatus, setEvdStatus] = useState<string | null>(null);
  const [evdBusy, setEvdBusy] = useState(false);
  // 첨부파일+링크 개수 (근거 카드 빈 상태 문구용 — AttachmentsPanel 이 로드/변경 시 알려줌).
  // 레일 행에 쓰는 개수는 어느 문항의 것인지(qid)와 함께 받는다
  const [auxCount, setAuxCount] = useState(0);
  const [auxParts, setAuxParts] = useState<{ qid: number; files: number; links: number } | null>(null);
  const onAuxCounts = useCallback((files: number, links: number, qid: number) => {
    setAuxCount(files + links);
    setAuxParts({ qid, files, links });
  }, []);

  const [pane, setPane] = useState<PaneState>({ kind: 'none' });
  const [focusId, setFocusId] = useState<number | null>(null);
  const [paneEpoch, setPaneEpoch] = useState(0);

  const [docPickerOpen, setDocPickerOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // 편집 초안 + 저장 상태
  const [draftChoice, setDraftChoice] = useState<AnswerChoice | null>(null);
  const [draftScore, setDraftScore] = useState<number | null>(null);
  const [draftAutofilled, setDraftAutofilled] = useState(false); // 예→만점 자동 채움 미확인 (Phase 2)
  const [scoreStatus, setScoreStatus] = useState<string | null>(null);
  const [scoreError, setScoreError] = useState<string | null>(null);
  const [answerText, setAnswerText] = useState('');
  const [answerStatus, setAnswerStatus] = useState<string | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [findingsText, setFindingsText] = useState('');
  const [findingsOpen, setFindingsOpen] = useState(false); // 내용 파생 + '+추가'로만 펼침 (Phase 2)
  const [findingsStatus, setFindingsStatus] = useState<string | null>(null);
  const [findingsError, setFindingsError] = useState<string | null>(null);

  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const conflictRef = useRef<ConflictState | null>(null);
  useEffect(() => {
    conflictRef.current = conflict;
  }, [conflict]);
  // 레일을 언마운트/가리는 상태 변화(문항 이동·모달 오픈)에는 정지된 포인터에
  // mouseleave 가 안 오므로(React) 떠 있던 목차 툴팁을 확실히 내린다.
  useEffect(() => {
    setLabelTip(null);
  }, [viewQid, shortcutsOpen, docPickerOpen, conflict]);

  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const timersRef = useRef<Partial<Record<SaveField, number>>>({});
  const pendingRef = useRef<Partial<Record<SaveField, () => void>>>({});

  const editable = canEdit;

  // ── 저장 상태 표시 헬퍼 ───────────────────────────────────────────────────
  const setFieldStatus = useCallback((field: SaveField, text: string | null) => {
    if (field === 'score') setScoreStatus(text);
    else if (field === 'answer') setAnswerStatus(text);
    else setFindingsStatus(text);
  }, []);
  const setFieldError = useCallback((field: SaveField, text: string | null) => {
    if (field === 'score') setScoreError(text);
    else if (field === 'answer') setAnswerError(text);
    else setFindingsError(text);
  }, []);

  // ── 레일 동기화 (저장 성공 시 목록 행 로컬 갱신) ─────────────────────────
  // 근거(발췌·자유형식)와 첨부·링크 개수를 레일 행에 반영 — 상태 글리프(●◐○)가 근거 유무를 본다(status.ts).
  // 첨부·링크는 AttachmentsPanel 이 로드된 뒤에만(auxParts != null) 덮어쓴다 — 로드 전 0으로 지우지 않기 위해.
  // 모든 개수가 지금 문항(q)의 것일 때만 쓴다: 문항을 옮긴 직후에는 q 가 아직 이전 문항이고 근거는 새 문항의 것일 수
  // 있다(evidence 는 viewQid 의 것만 보인다). 첨부, 링크 개수는 함께 받은 문항 id 로 가린다.
  useEffect(() => {
    if (!q || evidence == null || q.id !== viewQid) return;
    const qid = q.id;
    const passages = evidence.filter((it) => isPassageItem(it)).length;
    const richdocs = evidence.length - passages;
    setSiblings((prev) => {
      if (!prev) return prev;
      const i = prev.list.findIndex((s) => s.id === qid);
      if (i < 0) return prev;
      const cur = prev.list[i];
      if (!cur) return prev;
      const next: QuestionListItem = {
        ...cur,
        evidencePassages: passages,
        evidenceRichdocs: richdocs,
        ...(auxParts && auxParts.qid === qid ? { attachmentCount: auxParts.files, linkCount: auxParts.links } : {}),
      };
      if (
        next.evidencePassages === cur.evidencePassages &&
        next.evidenceRichdocs === cur.evidenceRichdocs &&
        next.attachmentCount === cur.attachmentCount &&
        next.linkCount === cur.linkCount
      )
        return prev;
      const list = [...prev.list];
      list[i] = next;
      return { ...prev, list };
    });
  }, [q, viewQid, evidence, auxParts]);

  const syncRail = useCallback((updated: QuestionFull) => {
    setSiblings((prev) => {
      if (!prev) return prev;
      const i = prev.list.findIndex((s) => s.id === updated.id);
      if (i < 0) return prev;
      const cur = prev.list[i];
      if (!cur) return prev;
      const nextItem: QuestionListItem = {
        ...cur,
        answerChoice: updated.answerChoice,
        score: updated.score,
        scoringMode: updated.scoringMode,
        reviewed: updated.reviewed,
        needsRecheck: updated.needsRecheck,
        findingsText: updated.findingsText,
        updatedAt: updated.updatedAt,
        updatedByName: updated.updatedByName ?? cur.updatedByName,
        hasAnswer:
          (updated.answerPlain != null && updated.answerPlain.trim() !== '') ||
          updated.answerJson != null,
      };
      const list = [...prev.list];
      list[i] = nextItem;
      return { ...prev, list };
    });
  }, []);

  // ── 직렬화 자동 저장 파이프라인 (낙관적 잠금 §5) ──────────────────────────
  const performSave = useCallback(
    (field: SaveField, fields: Omit<QuestionPatch, 'rowVersion'>) => {
      const target = serverRef.current;
      if (!target) return;
      const targetId = target.id;
      setFieldStatus(field, '저장 중…');
      setFieldError(field, null);
      chainRef.current = chainRef.current.then(async () => {
        // 해당 필드가 충돌 다이얼로그로 대기 중이면 자동 저장 억제(조용한 덮어쓰기 금지)
        const cf = conflictRef.current;
        if (
          cf &&
          ((field === 'answer' && cf.field === 'answerPlain') ||
            (field === 'findings' && cf.field === 'findingsText'))
        ) {
          setFieldStatus(field, '충돌 해결 대기 중');
          return;
        }
        const base =
          serverRef.current && serverRef.current.id === targetId ? serverRef.current : target;
        try {
          const updated = await patchQuestion(targetId, {
            rowVersion: base.rowVersion,
            ...fields,
          });
          if (serverRef.current && serverRef.current.id === targetId) {
            serverRef.current = updated;
            setQ((prev) => (prev && prev.id === targetId ? updated : prev));
            syncRail(updated);
          }
          setFieldStatus(field, `저장됨 ${nowHM()}`);
        } catch (e) {
          if (e instanceof ConflictError) {
            const server = e.server as QuestionFull;
            if (field === 'score') {
              // 채점 충돌은 서버본 채택 + 안내 (§5 — 텍스트 비교가 무의미)
              if (serverRef.current && serverRef.current.id === targetId) {
                serverRef.current = server;
                setQ((prev) => (prev && prev.id === targetId ? server : prev));
                setDraftChoice(server.answerChoice);
                setDraftScore(server.score);
                setDraftAutofilled(server.scoreAutofilled === true);
                syncRail(server);
              }
              setFieldError(
                'score',
                '다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.',
              );
              setFieldStatus('score', null);
            } else {
              const fieldKey: ConflictField =
                field === 'answer' ? 'answerPlain' : 'findingsText';
              const mine =
                fieldKey === 'answerPlain'
                  ? String(fields.answerPlain ?? '')
                  : String(fields.findingsText ?? '');
              setConflict({ field: fieldKey, mine, server });
              setFieldStatus(field, '충돌 해결 대기 중');
            }
          } else {
            setFieldError(field, apiErrorText(e));
            setFieldStatus(field, null);
          }
        }
      });
    },
    [setFieldStatus, setFieldError, syncRail],
  );

  const scheduleSave = useCallback((field: SaveField, delay: number, run: () => void) => {
    const t = timersRef.current;
    const existing = t[field];
    if (existing != null) window.clearTimeout(existing);
    pendingRef.current[field] = run;
    t[field] = window.setTimeout(() => {
      t[field] = undefined;
      pendingRef.current[field] = undefined;
      run();
    }, delay);
  }, []);

  const flushField = useCallback((field: SaveField) => {
    const t = timersRef.current;
    const existing = t[field];
    if (existing != null) {
      window.clearTimeout(existing);
      t[field] = undefined;
    }
    const run = pendingRef.current[field];
    pendingRef.current[field] = undefined;
    run?.();
  }, []);

  const flushPending = useCallback(() => {
    flushField('score');
    flushField('answer');
    flushField('findings');
  }, [flushField]);

  // 언마운트 시 미저장분 즉시 전송
  useEffect(() => () => flushPending(), [flushPending]);

  // ── 라우트 → viewQid 동기화 ───────────────────────────────────────────────
  useEffect(() => {
    const idNum = Number(id);
    if (!Number.isInteger(idNum) || idNum <= 0) return;
    setStack([]);
    restoreRef.current = null;
    setViewQid(idNum);
  }, [id]);

  // ── 근거 자동 로드/열기 — 통합 배열 순서상 첫 '열 수 있는' 항목(근거 ①) 우선 (설계서 §3.3) ──
  const autoOpenFirst = useCallback((items: EvidenceItem[]) => {
    const it = items.find(
      (x) =>
        openableItem(x) ||
        (x.type === 'richdoc' && (x as { richDocId?: unknown }).richDocId != null),
    );
    if (it && openableItem(it)) {
      setActiveKey(evidenceItemKey(it));
      setPane({
        kind: 'anchor',
        versionId: it.versionId,
        anchorId: it.anchorId as number,
        documentId: it.documentId,
        docTitle: it.docTitle,
        versionLabel: it.versionLabel,
        fileKind: it.fileKind ?? null,
      });
      setFocusId(it.anchorId);
      return;
    }
    if (it) {
      // 첫 열람 가능 항목이 자유형식 문서 (Phase 2 — 칩 ① 번호와 자동 로드 일치)
      const richDocId = Number((it as Record<string, unknown>).richDocId);
      setActiveKey(evidenceItemKey(it));
      setPane({
        kind: 'rich',
        richDocId,
        title: String((it as Record<string, unknown>).title ?? '자유형식'),
      });
      setFocusId(null);
      return;
    }
    setActiveKey(null);
    setPane({ kind: 'none' });
    setFocusId(null);
  }, []);

  // ── 문항 + 근거 로드 (viewQid 변경 시) ────────────────────────────────────
  useEffect(() => {
    viewQidRef.current = viewQid; // 이 뒤에 도착하는 이전 문항의 근거 응답은 setEvidence 가 버린다
    if (viewQid == null) return;
    let alive = true;
    flushPending(); // 직전 문항의 미저장분 먼저 전송(대상 id는 큐에 캡처됨)
    setQError(null);
    setConflict(null);
    setScoreError(null);
    setAnswerError(null);
    setFindingsError(null);
    setScoreStatus(null);
    setAnswerStatus(null);
    setFindingsStatus(null);
    setEvdStatus(null);
    setAuxCount(0); // 이전 문항의 첨부·링크 개수가 잠깐 남는 것 방지 — 로드 후 다시 통지됨
    setAuxParts(null);

    fetchQuestion(viewQid)
      .then((d) => {
        if (!alive) return;
        serverRef.current = d;
        setQ(d);
        setDraftChoice(d.answerChoice);
        setDraftScore(d.score);
        setDraftAutofilled(d.scoreAutofilled === true);
        setAnswerText(d.answerPlain ?? '');
        setFindingsText(d.findingsText ?? '');
        setFindingsOpen(false); // 내용 존재 여부에서 파생 — 빈 문항은 '+추가' 버튼만
      })
      .catch((e) => {
        if (alive) setQError(errorMessage(e));
      });

    setEvidenceOf(null);
    fetchQuestionEvidence(viewQid)
      .then((r) => {
        if (!alive) return;
        setEvidence(viewQid, r.items);
        const restore = restoreRef.current;
        if (restore && restore.qid === viewQid) {
          restoreRef.current = null;
          setPane(restore.pane);
          setActiveKey(restore.activeKey);
          if (restore.pane.kind === 'anchor') {
            const aid = restore.pane.anchorId;
            setFocusId(null);
            window.requestAnimationFrame(() => setFocusId(aid));
          } else {
            setFocusId(null);
          }
        } else {
          autoOpenFirst(r.items); // 열람 시 근거 ① 자동 로드 + 펄스 (설계서 §3.3)
        }
      })
      .catch((e) => {
        if (alive) setEvdStatus(errorMessage(e));
      });

    return () => {
      alive = false;
    };
  }, [viewQid, autoOpenFirst, flushPending, setEvidence]);

  // ── 레일 로드 (분야 변경 시) ──────────────────────────────────────────────
  const catId = q?.category.id;
  useEffect(() => {
    if (catId == null) return;
    if (siblings?.catId === catId) return;
    let alive = true;
    fetchCategoryQuestions(catId)
      .then((r) => {
        if (alive) setSiblings({ catId, list: r.questions });
      })
      .catch(() => {
        /* 레일만 비표시 — 치명적 아님 */
      });
    return () => {
      alive = false;
    };
  }, [catId, siblings?.catId]);

  // 레일 활성 항목 가시화
  useEffect(() => {
    if (viewQid == null) return;
    const el = document.getElementById(`rail-q-${viewQid}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [viewQid, siblings]);

  const railIndex = useMemo(() => {
    if (!siblings || viewQid == null) return -1;
    return siblings.list.findIndex((s) => s.id === viewQid);
  }, [siblings, viewQid]);

  const moveRail = useCallback(
    (delta: number) => {
      if (!siblings || railIndex < 0) return;
      const next = siblings.list[railIndex + delta];
      if (!next) return;
      navigate(`/q/${next.id}`);
    },
    [siblings, railIndex, navigate],
  );

  // ── 근거 상호작용 ─────────────────────────────────────────────────────────
  const activeIndex = useMemo(() => {
    if (!evidence || activeKey == null) return null;
    const i = evidence.findIndex((it) => evidenceItemKey(it) === activeKey);
    return i >= 0 ? i : null;
  }, [evidence, activeKey]);

  // 근거 칩 순번 (anchorId → 전체 근거 배열 인덱스) — PDF 배지에 ①②③ 병기 (Phase 2).
  // richdoc 항목도 칩 번호를 차지하므로 반드시 전체 인덱스를 쓴다(카드 칩과 번호 일치).
  const anchorOrdinals = useMemo(() => {
    const m = new Map<number, number>();
    evidence?.forEach((it, i) => {
      if (isPassageItem(it) && it.anchorId != null) m.set(it.anchorId, i);
    });
    return m;
  }, [evidence]);

  const reloadEvidence = useCallback(async (): Promise<EvidenceItem[] | null> => {
    if (viewQid == null) return null;
    const qid = viewQid;
    try {
      const r = await fetchQuestionEvidence(qid);
      // 그사이 다른 문항으로 옮겼으면 버린다(부른 쪽도 이 목록으로 근거를 열지 않게 null)
      if (qid !== viewQidRef.current) return null;
      setEvidence(qid, r.items);
      return r.items;
    } catch (e) {
      setEvdStatus(errorMessage(e));
      return null;
    }
  }, [viewQid, setEvidence]);

  const openChip = useCallback(
    (i: number) => {
      const it = evidence?.[i];
      if (!it) return;
      // 자유형식 문서 칩 → 읽기전용 페인 (Phase 2)
      if (it.type === 'richdoc') {
        const richDocId = Number((it as Record<string, unknown>).richDocId);
        if (!Number.isFinite(richDocId)) return;
        setActiveKey(evidenceItemKey(it));
        setFocusId(null);
        setPane({
          kind: 'rich',
          richDocId,
          title: String((it as Record<string, unknown>).title ?? '자유형식'),
        });
        return;
      }
      if (!openableItem(it)) return;
      const aid = it.anchorId as number;
      setActiveKey(evidenceItemKey(it));
      const sameViewer =
        pane.kind !== 'none' && pane.kind !== 'rich' && pane.versionId === it.versionId;
      setPane({
        kind: 'anchor',
        versionId: it.versionId,
        anchorId: aid,
        documentId: it.documentId,
        docTitle: it.docTitle,
        versionLabel: it.versionLabel,
        fileKind: it.fileKind ?? null,
      });
      if (sameViewer) {
        // 같은 뷰어 안 재클릭에도 다시 펄스 — null → id 2단계 갱신
        setFocusId(null);
        window.requestAnimationFrame(() => setFocusId(aid));
      } else {
        setFocusId(aid);
      }
    },
    [evidence, pane],
  );

  const reorderEvidence = useCallback(
    (from: number, to: number) => {
      if (!evidence || viewQid == null) return;
      const items = [...evidence];
      const moved = items.splice(from, 1)[0];
      if (!moved) return;
      items.splice(to, 0, moved);
      setEvidence(viewQid, items); // 낙관적 갱신
      setEvdStatus('순서 저장 중…');
      const payload = items.map((it, idx) =>
        it.type === 'passage'
          ? { type: 'passage' as const, passageId: it.passageId, sort: idx + 1 }
          : {
              type: 'richdoc' as const,
              richDocId: Number((it as Record<string, unknown>).richDocId),
              sort: idx + 1,
            },
      );
      patchQuestionEvidenceItems(viewQid, payload)
        .then((res) => {
          setEvidence(viewQid, res.items);
          setEvdStatus(`순서 저장됨 ${nowHM()}`);
        })
        .catch((e) => {
          setEvdStatus(`순서 저장 실패: ${apiErrorText(e)}`);
          void reloadEvidence();
        });
    },
    [evidence, viewQid, reloadEvidence, setEvidence],
  );

  const saveNote = useCallback(
    (i: number, note: string) => {
      const it = evidence?.[i];
      if (!it || viewQid == null) return;
      const trimmed = note.trim() === '' ? null : note;
      const item = isPassageItem(it)
        ? { type: 'passage' as const, passageId: it.passageId, sort: it.sort, note: trimmed }
        : {
            type: 'richdoc' as const,
            richDocId: Number((it as Record<string, unknown>).richDocId),
            sort: it.sort,
            note: trimmed,
          };
      setEvdStatus('메모 저장 중…');
      patchQuestionEvidenceItems(viewQid, [item])
        .then((res) => {
          setEvidence(viewQid, res.items);
          setEvdStatus(`메모 저장됨 ${nowHM()}`);
        })
        .catch((e) => setEvdStatus(`메모 저장 실패: ${apiErrorText(e)}`));
    },
    [evidence, viewQid, setEvidence],
  );

  const unlinkEvidence = useCallback(
    async (i: number) => {
      const it = evidence?.[i];
      if (!it || viewQid == null || !q) return;

      // 자유형식 근거 해제 — 문서 자체는 삭제하지 않고 링크만 끊는다
      if (!isPassageItem(it)) {
        const richDocId = Number((it as Record<string, unknown>).richDocId);
        const rTitle = String((it as { title?: unknown }).title ?? '자유형식');
        if (
          !window.confirm(
            `「${q.questionNo}」에서 자유형식 문서 「${rTitle}」 연결을 해제할까요?\n(문서 자체는 삭제되지 않습니다.)`,
          )
        ) {
          return;
        }
        setEvdBusy(true);
        try {
          await unlinkRichDoc(richDocId, viewQid);
          setEvdStatus('연결을 해제했습니다.');
          const items = await reloadEvidence();
          if (
            items &&
            (activeKey == null || !items.some((x) => evidenceItemKey(x) === activeKey))
          ) {
            autoOpenFirst(items);
          }
        } catch (e) {
          setEvdStatus(`연결 해제 실패: ${apiErrorText(e)}`);
        } finally {
          setEvdBusy(false);
        }
        return;
      }

      if (
        !window.confirm(
          `「${q.questionNo}」에서 이 근거 연결을 해제할까요?\n“${(it.quote ?? '').slice(0, 60)}…”`,
        )
      ) {
        return;
      }
      setEvdBusy(true);
      try {
        try {
          await removePassageLink(it.passageId, viewQid);
        } catch (e) {
          if (e instanceof ApiError && e.status === 409 && e.body?.error === 'last_link') {
            const ok = window.confirm(
              '이 하이라이트를 근거로 쓰는 문항은 이 문항뿐입니다. 연결을 해제하면 문서의 하이라이트도 함께 지워집니다. 계속할까요?',
            );
            if (!ok) return;
            await removePassageLink(it.passageId, viewQid, true);
          } else {
            throw e;
          }
        }
        setEvdStatus('연결을 해제했습니다.');
        const items = await reloadEvidence();
        // 뷰어 오버레이 갱신(앵커 변동) — 페인 재마운트
        setPaneEpoch((n) => n + 1);
        if (items && (activeKey == null || !items.some((x) => evidenceItemKey(x) === activeKey))) {
          autoOpenFirst(items);
        }
      } catch (e) {
        setEvdStatus(`연결 해제 실패: ${apiErrorText(e)}`);
      } finally {
        setEvdBusy(false);
      }
    },
    [evidence, viewQid, q, activeKey, reloadEvidence, autoOpenFirst],
  );

  // ── 자유형식 근거 (설계서 §4 #8) ──────────────────────────────────────────
  const openRichDoc = useCallback(
    (richDocId: number) => {
      if (Number.isInteger(richDocId)) navigate(`/rich/${richDocId}`);
    },
    [navigate],
  );

  const addRichDoc = useCallback(async () => {
    if (!editable || viewQid == null) return;
    setEvdStatus('자유형식 문서 만드는 중…');
    try {
      const doc = await createRichDoc({
        title: '제목 없음',
        contentJson: { type: 'doc', content: [{ type: 'paragraph' }] },
        contentPlain: '',
        questionId: viewQid,
      });
      navigate(`/rich/${doc.id}`);
    } catch (e) {
      setEvdStatus(`자유형식 문서 생성 실패: ${apiErrorText(e)}`);
    }
  }, [editable, viewQid, navigate]);

  // [근거자료 연결] 창의 [내 PC에서 선택], [링크 추가]: 근거 카드에 들어 있는 첨부 패널의 입력을 연다 (Phase 2).
  // 파일 선택 창은 사용자가 누른 그 순간(같은 클릭 처리 안)에 열어야 브라우저가 막지 않는다
  const attachRef = useRef<AttachmentsPanelHandle>(null);
  const pickLocalFiles = useCallback(() => {
    setDocPickerOpen(false);
    attachRef.current?.openPicker();
  }, []);
  const onAddLink = useCallback(() => {
    attachRef.current?.openLinkForm();
  }, []);

  // ── 매핑 모드 (H) ─────────────────────────────────────────────────────────
  const startMapping = useCallback(() => {
    if (!editable) return;
    setDocPickerOpen(true);
  }, [editable]);

  const onPickDoc = useCallback((doc: DocSummary, page?: number, query?: string) => {
    setDocPickerOpen(false);
    const vid = doc.currentVersion?.id;
    if (vid == null) return;
    setActiveKey(null);
    setFocusId(null);
    // 본문 히트로 진입 시: 같은 판본이 이미 열려 있어도 그 페이지로 이동하도록 페인 재마운트
    if (page != null) setPaneEpoch((n) => n + 1);
    setPane({
      kind: 'map',
      versionId: vid,
      documentId: doc.id,
      docTitle: doc.title,
      fileKind: doc.currentVersion?.fileKind ?? null,
      page,
      query: page != null ? query : undefined,
    });
  }, []);

  // [자료 닫기]: 오른쪽 칸의 근거자료를 닫는다(연결 중이었으면 연결도 끝난다). 다른 자료는 [+ 근거자료 연결]로 다시 고른다.
  // [연결 끝내기](Esc)는 두지 않는다: 연결 중에는 드래그하면 늘 [연결]이 떠야 한다
  const closePane = useCallback(() => {
    setActiveKey(null);
    setFocusId(null);
    setPane({ kind: 'none' });
  }, []);

  // ── 배지 [열기] — B 상태 교체 + Backspace 스택 ────────────────────────────
  const openQuestionInline = useCallback(
    (qid: number) => {
      if (viewQid == null || qid === viewQid) return;
      setStack((prev) => [...prev, { qid: viewQid, pane, activeKey }]);
      setViewQid(qid);
    },
    [viewQid, pane, activeKey],
  );

  const popStack = useCallback(() => {
    setStack((prev) => {
      const last = prev[prev.length - 1];
      if (!last) return prev;
      restoreRef.current = last;
      setViewQid(last.qid);
      return prev.slice(0, -1);
    });
  }, []);

  // ── 근거자료 칸 창 분리 (듀얼 모니터, office/paneChannel.ts) ──────────────────
  // 떼어 내면 오른쪽 칸(C)을 숨기고 문항 칸(B)이 그 자리를 쓴다. 떼어 낸 창에 보일 것은 여기서 정해 보낸다.
  const [paneOwner, setPaneOwner] = useState(() => paneOwnerId());
  const canDetach = paneChannelSupported();
  const [detached, setDetached] = useState<boolean>(() => {
    try {
      return canDetach && sessionStorage.getItem(DETACHED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const channelRef = useRef<BroadcastChannel | null>(null);
  /** 이 화면에서 연 떼어 낸 창 (새로 고친 뒤에는 모른다: 그때는 창이 닫히며 보내는 closing 으로 안다) */
  const paneWinRef = useRef<Window | null>(null);
  /** 떼어 낸 창이 살아 있다는 대답(hello, alive)을 받았는가 */
  const aliveSeenRef = useRef(false);
  /** 탭 표지 겹침 확인을 마쳤는가. 그 전에는 상태를 보내지 않는다(복제된 탭이 원래 탭의 창을 덮어쓰지 않게) */
  const paneReadyRef = useRef(false);
  const markDetached = useCallback((on: boolean) => {
    setDetached(on);
    try {
      if (on) sessionStorage.setItem(DETACHED_KEY, '1');
      else sessionStorage.removeItem(DETACHED_KEY);
    } catch {
      // 기억하지 못해도 이 화면에서는 그대로 쓴다
    }
  }, []);

  const paneKeyValue =
    pane.kind === 'none'
      ? 'none'
      : pane.kind === 'rich'
        ? `rich:${pane.richDocId}:${paneEpoch}`
        : `${pane.versionId}:${paneEpoch}`;
  const qIdForPane = q?.id ?? null;
  const qNoForPane = q?.questionNo ?? null;
  const paneSnapshot = useMemo<PaneSnapshot>(() => {
    let dp: DetachedPane;
    if (pane.kind === 'none') dp = { kind: 'none' };
    else if (pane.kind === 'rich') dp = { kind: 'rich', richDocId: pane.richDocId, title: pane.title };
    else {
      dp = {
        kind: 'doc',
        mode: pane.kind === 'map' ? 'map' : 'view',
        versionId: pane.versionId,
        documentId: pane.documentId,
        docTitle: pane.docTitle,
        versionLabel: pane.kind === 'anchor' ? pane.versionLabel : null,
        fileKind: pane.fileKind ?? null,
        focusAnchorId: pane.kind === 'anchor' ? focusId : null,
        ...(pane.kind === 'map' ? { page: pane.page, query: pane.query } : {}),
      };
    }
    return {
      pane: dp,
      paneKey: paneKeyValue,
      mapTarget: qIdForPane != null && qNoForPane != null ? { id: qIdForPane, questionNo: qNoForPane } : null,
      chipOrdinals: [...anchorOrdinals.entries()],
      questionNo: qNoForPane,
    };
  }, [pane, paneKeyValue, focusId, qIdForPane, qNoForPane, anchorOrdinals]);
  const snapshotRef = useRef(paneSnapshot);
  snapshotRef.current = paneSnapshot;

  const sendPaneState = useCallback(() => {
    if (!paneReadyRef.current) return; // 확인을 마치면 떼어 낸 창의 대답(alive)을 받고 그때 보낸다
    channelRef.current?.postMessage({ type: 'state', owner: paneOwner, snap: snapshotRef.current } satisfies PaneMessage);
  }, [paneOwner]);

  // 떼어 낸 창에서 온 일을 처리하는 함수 (채널 리스너는 한 번만 걸고 늘 최신 함수를 부른다)
  const paneHandlersRef = useRef<{ linked: () => void; openQuestion: (id: number) => void; closePane: () => void }>({
    linked: () => {},
    openQuestion: () => {},
    closePane: () => {},
  });
  paneHandlersRef.current = {
    linked: () => void reloadEvidence(),
    openQuestion: (id: number) => openQuestionInline(id),
    closePane: () => closePane(),
  };

  useEffect(() => {
    if (!canDetach) return;
    const ch = new BroadcastChannel(PANE_CHANNEL_NAME);
    channelRef.current = ch;
    const nonce = Math.random().toString(36).slice(2, 10);
    /** 표지 겹침 확인을 마쳤다. 그 전에는 떼어 낸 창의 말을 받지도, 상태를 보내지도 않는다(paneReadyRef) */
    let ready = false;
    paneReadyRef.current = false;
    /** 같은 표지를 쓰는 탭이 이미 있었다(탭 복제): 이 표지는 버리고 새로 만든다 */
    let collided = false;
    let aliveTimer = 0;
    ch.onmessage = (ev: MessageEvent<unknown>) => {
      const m = ev.data;
      if (!isPaneMessage(m) || m.owner !== paneOwner) return;
      if (m.type === 'owner-probe') {
        if (ready && m.nonce !== nonce) {
          ch.postMessage({ type: 'owner-taken', owner: paneOwner, nonce: m.nonce } satisfies PaneMessage);
        }
        return;
      }
      if (m.type === 'owner-taken') {
        if (m.nonce === nonce && !ready && !collided) {
          collided = true;
          aliveSeenRef.current = false;
          markDetached(false);
          setPaneOwner(renewPaneOwnerId());
        }
        return;
      }
      if (!ready) return;
      const h = paneHandlersRef.current;
      switch (m.type) {
        case 'hello':
        case 'alive':
          aliveSeenRef.current = true;
          markDetached(true);
          ch.postMessage({ type: 'state', owner: paneOwner, snap: snapshotRef.current } satisfies PaneMessage);
          break;
        case 'linked':
          h.linked();
          break;
        case 'open-question':
          h.openQuestion(m.questionId);
          break;
        case 'close-pane':
          h.closePane();
          break;
        case 'closing':
          aliveSeenRef.current = false;
          markDetached(false);
          break;
        default:
          break;
      }
    };
    // 먼저 같은 표지를 쓰는 탭이 있는지 묻는다. 없으면 이 탭에서 떼어 낸 창이 열려 있는지 묻고(새로 고침, 다른 화면에서
    // 돌아옴), 그 창이 대답하지 않으면 칸을 되돌린다
    ch.postMessage({ type: 'owner-probe', owner: paneOwner, nonce } satisfies PaneMessage);
    const probeTimer = window.setTimeout(() => {
      if (collided) return;
      ready = true;
      paneReadyRef.current = true;
      ch.postMessage({ type: 'main-hello', owner: paneOwner } satisfies PaneMessage);
      aliveTimer = window.setTimeout(() => {
        if (!aliveSeenRef.current) markDetached(false);
      }, 1000);
    }, 200);
    return () => {
      window.clearTimeout(probeTimer);
      window.clearTimeout(aliveTimer);
      paneReadyRef.current = false;
      // 문항 화면을 떠나면 떼어 낸 창은 빈 안내로 둔다. 표지를 버린 경우 그 창은 다른 탭의 것이라 건드리지 않는다
      if (ready && !collided) {
        ch.postMessage({
          type: 'state',
          owner: paneOwner,
          snap: { pane: { kind: 'none' }, paneKey: 'none', mapTarget: null, chipOrdinals: [], questionNo: null },
        } satisfies PaneMessage);
      }
      ch.close();
      if (channelRef.current === ch) channelRef.current = null;
    };
  }, [canDetach, paneOwner, markDetached]);

  // 떼어 낸 동안 보일 것이 바뀌면 보낸다
  useEffect(() => {
    if (detached) sendPaneState();
  }, [detached, paneSnapshot, sendPaneState]);

  // 이 화면에서 연 창이면 닫혔는지 직접 본다(창이 닫히며 보내는 말을 못 받았을 때를 대비)
  useEffect(() => {
    if (!detached) return;
    const t = window.setInterval(() => {
      const w = paneWinRef.current;
      if (w && w.closed) {
        paneWinRef.current = null;
        aliveSeenRef.current = false;
        markDetached(false);
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [detached, markDetached]);

  const detachPane = useCallback(() => {
    if (!canDetach) return;
    const w = 1000;
    const h = Math.max(600, window.outerHeight);
    // 지금 창 오른쪽 옆에 띄운다(듀얼 모니터면 보통 오른쪽 화면). 브라우저가 다른 화면에 못 띄우면 끌어서 옮기면 된다
    const left = window.screenX + window.outerWidth;
    const top = window.screenY;
    const win = window.open(
      `${PANE_WINDOW_PATH}?owner=${encodeURIComponent(paneOwner)}`,
      `cwb-pane-${paneOwner}`,
      `popup=yes,width=${w},height=${h},left=${left},top=${top}`,
    );
    if (!win) {
      setEvdStatus('브라우저가 새 창을 막았습니다. 주소창 오른쪽의 팝업 차단 표시에서 이 사이트의 팝업을 허용해 주세요.');
      return;
    }
    paneWinRef.current = win;
    aliveSeenRef.current = true;
    markDetached(true);
    sendPaneState(); // 이미 열려 있던 창이면 hello 없이도 바로 바뀐다
    win.focus();
  }, [canDetach, paneOwner, markDetached, sendPaneState]);

  const dockPane = useCallback(() => {
    // 새로 고친 뒤라 창을 모르면 말로 닫게 한다
    channelRef.current?.postMessage({ type: 'dock', owner: paneOwner } satisfies PaneMessage);
    paneWinRef.current?.close();
    paneWinRef.current = null;
    aliveSeenRef.current = false;
    markDetached(false);
  }, [paneOwner, markDetached]);

  // ── 통합 채점 (Phase 3a) ──────────────────────────────────────────────────
  // ScoringPanel 의 변경은 question.rowVersion 을 올린다 — 서버본만 재동기화하고
  // 편집 중인 텍스트 초안(answerText/findingsText)은 건드리지 않는다(자동저장 409 방지).
  const refreshQuestionMeta = useCallback(
    (rowVersion?: number) => {
      if (viewQid == null) return;
      // 채점 응답의 최신 rowVersion 을 즉시(동기) 반영 — 대기 중 자동저장이 스테일 버전으로
      // 나가 자기 변경에 409 를 맞는 창을 최소화한다
      if (rowVersion != null && serverRef.current && serverRef.current.id === viewQid) {
        serverRef.current = { ...serverRef.current, rowVersion };
      }
      fetchQuestion(viewQid)
        .then((d) => {
          if (serverRef.current && serverRef.current.id === d.id) {
            serverRef.current = d;
            setQ(d);
            setDraftChoice(d.answerChoice);
            setDraftScore(d.score);
            setDraftAutofilled(d.scoreAutofilled === true);
            syncRail(d);
          }
        })
        .catch(() => {
          setScoreError('바뀐 내용을 다시 불러오지 못했습니다. 새로고침해 주세요.');
        });
    },
    [viewQid, syncRail],
  );

  const onModeChange = useCallback(
    (mode: ScoringMode) => {
      if (viewQid == null || !serverRef.current) return;
      if (mode === (serverRef.current.scoringMode ?? 'simple')) return;
      if (
        !window.confirm(
          '채점 방식을 바꾸면 지금의 선택과 점수가 지워집니다. 이전 값은 변경 이력에 남습니다. 계속할까요?',
        )
      )
        return;
      patchScoringMode(viewQid, mode)
        .then(() => refreshQuestionMeta())
        .catch((e) => setScoreError(apiErrorText(e)));
    },
    [viewQid, refreshQuestionMeta],
  );

  // ── 편집 핸들러 ───────────────────────────────────────────────────────────
  const onScoreChange = useCallback(
    (choice: AnswerChoice | null, score: number | null, autofilled: boolean) => {
      if (!editable) return;
      setDraftChoice(choice);
      setDraftScore(score);
      setDraftAutofilled(autofilled);
      setScoreError(null);
      setScoreStatus('저장 대기…');
      scheduleSave('score', 600, () =>
        performSave('score', { answerChoice: choice, score, scoreAutofilled: autofilled }),
      );
    },
    [editable, scheduleSave, performSave],
  );

  const onFindingsChange = useCallback(
    (v: string) => {
      setFindingsText(v);
      // 편집 중 전체 삭제로 값이 ''가 돼도 textarea가 언마운트되지 않게 열림 고정 —
      // 접힘은 onBlur('비운 채 이탈')에서만
      if (v === '') setFindingsOpen(true);
      if (!editable) return;
      setFindingsError(null);
      setFindingsStatus('저장 대기…');
      scheduleSave('findings', 1500, () =>
        performSave('findings', { findingsText: v === '' ? null : v }),
      );
    },
    [editable, scheduleSave, performSave],
  );

  // ── 충돌 다이얼로그 액션 (§5) ─────────────────────────────────────────────
  const conflictLoadServer = useCallback(() => {
    const c = conflict;
    if (!c) return;
    const s = c.server;
    serverRef.current = s;
    setQ(s);
    setDraftChoice(s.answerChoice);
    setDraftScore(s.score);
    setDraftAutofilled(s.scoreAutofilled === true);
    syncRail(s);
    if (c.field === 'answerPlain') {
      setAnswerText(s.answerPlain ?? '');
      setAnswerStatus('최신 내용을 불러왔습니다');
    } else {
      setFindingsText(s.findingsText ?? '');
      setFindingsStatus('최신 내용을 불러왔습니다');
    }
    setConflict(null);
  }, [conflict, syncRail]);

  const conflictOverwrite = useCallback(() => {
    const c = conflict;
    if (!c) return;
    setConflictBusy(true);
    const fields: Omit<QuestionPatch, 'rowVersion'> =
      c.field === 'answerPlain'
        ? { answerPlain: c.mine === '' ? null : c.mine }
        : { findingsText: c.mine === '' ? null : c.mine };
    patchQuestion(c.server.id, { rowVersion: c.server.rowVersion, ...fields })
      .then((updated) => {
        serverRef.current = updated;
        setQ(updated);
        syncRail(updated);
        setConflict(null);
        const status = `내 내용으로 저장됨 ${nowHM()}`;
        if (c.field === 'answerPlain') setAnswerStatus(status);
        else setFindingsStatus(status);
      })
      .catch((e) => {
        if (e instanceof ConflictError) {
          // 그 사이 또 저장됨 — 서버본 갱신해 다시 비교
          setConflict({ ...c, server: e.server as QuestionFull });
        } else {
          setConflict(null);
          if (c.field === 'answerPlain') setAnswerError(apiErrorText(e));
          else setFindingsError(apiErrorText(e));
        }
      })
      .finally(() => setConflictBusy(false));
  }, [conflict, syncRail]);

  const conflictClose = useCallback(() => {
    const c = conflict;
    setConflict(null);
    if (!c) return;
    const msg = '저장 안 됨: 충돌을 아직 해결하지 않았습니다. 내용을 고치면 다시 저장합니다.';
    if (c.field === 'answerPlain') setAnswerStatus(msg);
    else setFindingsStatus(msg);
  }, [conflict]);

  // ── 단축키 (설계서 §4 전도) ───────────────────────────────────────────────
  const chipKeyHandlers = useMemo(() => {
    const out: Record<string, (e: KeyboardEvent) => void> = {};
    for (let n = 1; n <= 9; n++) {
      out[String(n)] = (e) => {
        e.preventDefault();
        openChip(n - 1);
      };
    }
    return out;
  }, [openChip]);

  useShortcuts({
    j: (e) => {
      e.preventDefault();
      moveRail(1);
    },
    k: (e) => {
      e.preventDefault();
      moveRail(-1);
    },
    h: (e) => {
      if (!editable) return;
      e.preventDefault();
      startMapping();
    },
    '?': (e) => {
      e.preventDefault();
      setShortcutsOpen((v) => !v);
    },
    Backspace: (e) => {
      if (stack.length === 0) return;
      e.preventDefault();
      popStack();
    },
    Escape: (e) => {
      // 뷰어 페인이 캡처 단계에서 소비한 Esc(고른 부분, 팝오버 지우기)는 여기 오지 않는다.
      // 연결 중(map)이어도 Esc 로 연결을 끝내지 않는다: Esc 뒤에도 드래그하면 [연결]이 떠야 한다. 닫기는 [자료 닫기]
      if (shortcutsOpen) {
        e.preventDefault();
        setShortcutsOpen(false);
      } else if (docPickerOpen) {
        e.preventDefault();
        setDocPickerOpen(false);
      } else if (conflict) {
        e.preventDefault();
        conflictClose();
      }
    },
    ...chipKeyHandlers,
  });

  // ── 렌더 ──────────────────────────────────────────────────────────────────
  if (qError) {
    return (
      <div className="page">
        <div className="error-card">
          <p>{qError}</p>
          <Link to="/" className="btn">
            연도별 인증심사로
          </Link>
        </div>
      </div>
    );
  }
  if (!q) return <div className="page-status">불러오는 중…</div>;

  const mapTarget = { id: q.id, questionNo: q.questionNo };
  const scoringMode: ScoringMode = q.scoringMode ?? 'simple';
  const paneKey = paneKeyValue;
  /** 오른쪽 칸 머리의 [자료 닫기]: 연 근거자료를 닫는다. 다른 자료를 연결하려면 닫은 뒤 [+ 근거자료 연결]을 누른다 */
  const closeButton = (
    <button
      type="button"
      className="btn qd3-btn-sm qd3-close-btn"
      onClick={closePane}
      title="이 근거자료를 닫습니다. 다른 자료를 연결하려면 닫은 뒤 [+ 근거자료 연결]을 누르세요."
    >
      자료 닫기
    </button>
  );
  /** 오른쪽 칸 머리의 [창 분리]: 근거자료 뷰어만 새 창으로 */
  const detachButton = canDetach ? (
    <button
      type="button"
      className="btn qd3-btn-sm qd3-detach-btn"
      onClick={detachPane}
      title="근거자료를 새 창으로 떼어 냅니다. 듀얼 모니터면 다른 화면에 두고 볼 수 있습니다."
    >
      창 분리
    </button>
  ) : null;

  return (
    <div className="qd3-page">
      <div className="qd3-body">
        {/* ── A: 문항 레일 ── */}
        {railOpen && (
          <>
          <aside
            className="qd3-rail"
            ref={railRef}
            style={railWidth ? { width: `${railWidth}px` } : undefined}
          >
            <div className="qd3-rail-head">
              <Link to={`/c/${q.category.id}`} className="qd3-rail-cat" title="문항 목록으로">
                {categoryLabel(q.category)}
              </Link>
              <button
                type="button"
                className="btn btn-ghost qd3-btn-sm"
                onClick={() => setRailOpen(false)}
                title="문항 목록 접기"
                aria-label="문항 목록 접기"
              >
                ⟨
              </button>
            </div>
            {!siblings || siblings.catId !== q.category.id ? (
              <div className="qd3-rail-msg dim">목록 불러오는 중…</div>
            ) : (
              <ul className="qd3-rail-list" onScroll={hideLabelTip}>
                {siblings.list.map((s, si) => {
                  const st = deriveStatus(s);
                  // 챕터 구분 헤더 (Phase 3b) — 렌더 전용 삽입: j/k 인덱스는 list 기준 유지
                  const label = chapterLabel(s);
                  const prevLabel = si > 0 ? chapterLabel(siblings.list[si - 1]!) : null;
                  const header =
                    label !== prevLabel ? (
                      <li
                        key={`h:${s.id}`}
                        className="qd3-rail-chapter"
                        onMouseEnter={(e) => showLabelTip(e, label)}
                        onMouseLeave={hideLabelTip}
                      >
                        {label}
                      </li>
                    ) : null;
                  return (
                    <React.Fragment key={s.id}>
                      {header}
                      <li>
                      <button
                        type="button"
                        id={`rail-q-${s.id}`}
                        className={'qd3-rail-item' + (s.id === viewQid ? ' is-active' : '')}
                        onClick={() => navigate(`/q/${s.id}`)}
                        title={s.body}
                      >
                        <StatusGlyph kind={st} />
                        <span className="qd3-rail-no">{s.questionNo}</span>
                        {truthy(s.reviewed) && <span className="status-check">✓</span>}
                        {(s.revisionStatus === 'new' || s.revisionStatus === 'modified') && (
                          <span
                            className={
                              'qd3-rail-rev ' +
                              (s.revisionStatus === 'new' ? 'badge-new' : 'badge-mod')
                            }
                            title={
                              s.revisionStatus === 'new'
                                ? '이번 연도에 새로 생긴 문항입니다.'
                                : '지난 연도 대비 내용이 변경된 문항입니다.'
                            }
                          >
                            {s.revisionStatus === 'new' ? '신' : '변'}
                          </span>
                        )}
                      </button>
                      </li>
                    </React.Fragment>
                  );
                })}
              </ul>
            )}
            <div className="qd3-rail-foot dim">j/k로 이동</div>
          </aside>
          {/* A↔B 폭 조절 리사이저 — 드래그로 조절, 더블클릭 시 기본 폭 복원 (요청) */}
          <div
            className="qd3-resizer qd3-resizer-rail"
            onPointerDown={onRailResizeStart}
            onDoubleClick={resetRailWidth}
            role="separator"
            aria-orientation="vertical"
            aria-label="문항 목록 폭 조절(두 번 누르면 기본 폭)"
            title="끌어서 폭을 조절하고, 두 번 누르면 기본 폭으로 돌아갑니다"
          />
          </>
        )}
        {!railOpen && (
          <button
            type="button"
            className="qd3-rail-collapsed"
            onClick={() => setRailOpen(true)}
            title="문항 목록 펼치기"
            aria-label="문항 목록 펼치기"
          >
            ⟩
          </button>
        )}

        {/* ── B: 문항/점수/근거자료/지적 ── */}
        <section
          className="qd3-main"
          ref={mainRef}
          style={detached ? { flex: '1 1 auto' } : mainWidth ? { flex: `0 0 ${mainWidth}px` } : undefined}
        >
          <div className="qd3-main-scroll">
            <div className="qd3-head">
              <div className="q-crumb">
                {q.cycle?.year != null ? (
                  <Link to={`/y/${q.cycle.year}`} className="crumb">
                    {q.cycle.name}
                  </Link>
                ) : (
                  <Link to="/" className="crumb">
                    연도별 인증심사
                  </Link>
                )}
                <span className="crumb-sep">›</span>
                <Link to={`/c/${q.category.id}`} className="crumb">
                  {categoryLabel(q.category)}
                </Link>
              </div>
              <div className="qd3-title-row">
                <h1 className="q-title">{q.questionNo}</h1>
                {stack.length > 0 && (
                  <button
                    type="button"
                    className="btn qd3-btn-sm"
                    onClick={popStack}
                    title="앞서 보던 문항으로 돌아가기(Backspace)"
                  >
                    ← 돌아가기(⌫)
                  </button>
                )}
                {detached && (
                  <button
                    type="button"
                    className="btn qd3-btn-sm qd3-dock-btn"
                    onClick={dockPane}
                    title="떼어 낸 근거자료 창을 닫고 이 창 오른쪽 칸에 다시 붙입니다"
                  >
                    근거자료 창 합치기
                  </button>
                )}
                <span className="qd3-pager">
                  <button
                    type="button"
                    className="btn qd3-btn-sm"
                    disabled={railIndex <= 0}
                    onClick={() => moveRail(-1)}
                    title="이전 문항(k)"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn qd3-btn-sm"
                    disabled={
                      !siblings || railIndex < 0 || railIndex >= siblings.list.length - 1
                    }
                    onClick={() => moveRail(1)}
                    title="다음 문항(j)"
                  >
                    ↓
                  </button>
                  {railIndex >= 0 && siblings && (
                    <span className="q-pager-pos">
                      {railIndex + 1}/{siblings.list.length}
                    </span>
                  )}
                </span>
              </div>
              <div className="q-meta">
                <TypeBadge type={q.questionType} symbol={q.gradeSymbol} />
                <span className="meta-chip">
                  배점 {q.maxScore != null ? `${fmtNum(q.maxScore)}점` : '없음'}
                </span>
                {truthy(q.allowNa) && <span className="meta-chip">해당없음 선택 가능</span>}
                {q.autoCandidate === true && (
                  <span
                    className="badge badge-autoscore"
                    title="자동배점 문항: 기관이 직접 채점하지 않고, 제출 자료나 기관 지표에 따라 점수가 정해집니다."
                  >
                    자동배점
                  </span>
                )}
                {q.revisionStatus === 'new' && (
                  <span
                    className="badge badge-new"
                    title={revisionNoteLabel(q.revisionNote) ?? '이번 연도에 새로 생긴 문항입니다.'}
                  >
                    신규
                  </span>
                )}
                {q.revisionStatus === 'modified' && (
                  <span
                    className="badge badge-mod"
                    title={revisionNoteLabel(q.revisionNote) ?? '지난 연도 대비 내용이 변경된 문항입니다.'}
                  >
                    변경
                  </span>
                )}
                {truthy(q.needsRecheck) && (
                  <span
                    className="badge badge-recheck"
                    title="문항 개정이나 배점 변경으로 채점을 다시 확인해야 하는 문항입니다. 확인한 뒤 '확인 필요' 메뉴에서 [확인 완료]를 누르세요."
                  >
                    재확인
                  </span>
                )}
                {canEdit ? (
                  <button
                    type="button"
                    className={
                      'meta-chip meta-chip-link' + (truthy(q.reviewed) ? ' meta-ok' : '')
                    }
                    onClick={() => performSave('score', { reviewed: !truthy(q.reviewed) })}
                    title={
                      truthy(q.reviewed)
                        ? '검토완료 표시를 해제합니다.'
                        : '이 문항을 다 확인했다는 표시를 남깁니다. 목록에 ✓로 보이고 검토완료 필터로 모아 볼 수 있습니다.'
                    }
                  >
                    {truthy(q.reviewed) ? '✓ 검토완료' : '검토완료 표시'}
                  </button>
                ) : (
                  truthy(q.reviewed) && (
                    <span
                      className="meta-chip meta-ok"
                      title="담당자가 검토완료 표시를 한 문항입니다."
                    >
                      ✓ 검토완료
                    </span>
                  )
                )}
                {q.carriedFromId != null && (
                  <button
                    type="button"
                    className="meta-chip meta-chip-link"
                    onClick={() => navigate(`/q/${q.carriedFromId}`)}
                    title="지난 연도에서 답변과 근거 연결을 물려받은 문항입니다. 지난 연도 문항을 열어 비교할 수 있습니다."
                  >
                    ← {q.carriedFromYear != null ? `${q.carriedFromYear}년 문항 보기` : '전년도 문항 보기'}
                  </button>
                )}
                {q.carriedToId != null && (
                  <button
                    type="button"
                    className="meta-chip meta-chip-link"
                    onClick={() => navigate(`/q/${q.carriedToId}`)}
                    title="이 문항을 물려받은 새 연도의 문항을 엽니다."
                  >
                    {q.carriedToYear != null ? `${q.carriedToYear}년 문항 보기` : '새 연도 문항 보기'} →
                  </button>
                )}
              </div>
            </div>

            <section className="card qd3-card">
              <h2 className="card-title">문항</h2>
              <QuestionBody text={q.body} />
            </section>

            <section className="card qd3-card">
              <div className="qd3-card-head">
                <h2 className="card-title">점수</h2>
                {editable && (
                  <select
                    className="scoring-mode-select"
                    value={scoringMode}
                    onChange={(e) => onModeChange(e.target.value as ScoringMode)}
                    aria-label="채점 방식"
                    title="채점 방식: 바꾸면 선택과 점수가 지워집니다(이전 값은 변경 이력에 남음)"
                  >
                    <option value="simple">단순(예/아니오)</option>
                    <option value="composite">합산(세부항목)</option>
                    <option value="auto">자동(기관 지표)</option>
                  </select>
                )}
              </div>
              {scoringMode !== 'simple' ? (
                <ScoringPanel
                  key={`${q.id}:${scoringMode}`}
                  questionId={q.id}
                  canEdit={canEdit}
                  onQuestionChanged={refreshQuestionMeta}
                />
              ) : editable ? (
                <ScoreWidget
                  maxScore={q.maxScore}
                  allowNa={truthy(q.allowNa)}
                  choice={draftChoice}
                  score={draftScore}
                  autofilled={draftAutofilled}
                  statusText={scoreStatus}
                  errorText={scoreError}
                  onChange={onScoreChange}
                />
              ) : (
                <div className="qd3-grade-ro">
                  선택: <strong>{choiceLabel(draftChoice)}</strong>
                  {draftChoice === 'yes' && (
                    <>
                      , 점수{' '}
                      <strong>
                        {fmtNum(draftScore)} / {fmtNum(q.maxScore)}
                      </strong>
                    </>
                  )}
                  {draftChoice === 'no' && (
                    <>
                      , 점수 <strong>0 / {fmtNum(q.maxScore)}</strong>
                    </>
                  )}
                  {draftChoice === 'na' && <>, 합계에서 빠짐</>}
                </div>
              )}
            </section>

            <section className="card qd3-card">
              {evidence === null ? (
                <>
                  <h2 className="card-title">근거자료</h2>
                  <p className="dim">근거자료 불러오는 중…</p>
                </>
              ) : (
                <>
                  <EvidenceCards
                    items={evidence}
                    activeIndex={activeIndex}
                    canEdit={canEdit}
                    busy={evdBusy}
                    statusText={evdStatus}
                    onOpen={openChip}
                    onReorder={reorderEvidence}
                    onNoteSave={saveNote}
                    onUnlink={(i) => void unlinkEvidence(i)}
                    onStartMapping={startMapping}
                    onOpenRichDoc={openRichDoc}
                    onAddRichDoc={addRichDoc}
                    onAddLink={onAddLink}
                    auxCount={auxCount}
                  />
                  {/* 첨부·링크 — 근거 자료 카드에 통합 표시 (⑥) */}
                  <AttachmentsPanel
                    ref={attachRef}
                    questionId={q.id}
                    canEdit={canEdit}
                    embedded
                    onCountsChange={onAuxCounts}
                    libraryYear={q.cycle?.year ?? null}
                  />
                  {/* 근거 추천 (C-1) */}
                  {viewQid != null && <EvidenceSuggest questionId={viewQid} />}
                </>
              )}
            </section>

            {/* 지적/권장사항 — 표시는 내용 존재 여부에서 파생 (별도 체크박스·불리언 금지).
                내용이 있으면 무조건 펼침, 없으면 '+추가' 버튼만 — 기존 지적이 있는 행이 숨는 사고 방지.
                비편집(viewer)에서는 내용이 있을 때만 섹션 렌더 */}
            {(findingsText !== '' || editable) && (
              <section className="card qd3-card">
                <div className="qd3-card-head">
                  <h2 className="card-title">지적/권장사항</h2>
                  {editable && (findingsText !== '' || findingsOpen) && (
                    <span className={'save-status' + (findingsError ? ' is-error' : '')}>
                      {findingsError ?? findingsStatus ?? '자동 저장'}
                    </span>
                  )}
                </div>
                {editable && (findingsText !== '' || findingsOpen) ? (
                  <textarea
                    className="qd3-textarea"
                    rows={4}
                    value={findingsText}
                    autoFocus={findingsOpen && findingsText === ''}
                    placeholder="심사 지적/권장사항 메모(입력을 멈추면 자동 저장)"
                    onChange={(e) => onFindingsChange(e.target.value)}
                    onBlur={() => {
                      flushField('findings');
                      if (findingsText === '') setFindingsOpen(false); // 비운 채 이탈 → 접힘
                    }}
                  />
                ) : editable ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setFindingsOpen(true)}
                  >
                    + 지적/권장사항 추가
                  </button>
                ) : findingsText ? (
                  <div className="prose">{findingsText}</div>
                ) : (
                  <p className="dim">기록된 지적/권장사항이 없습니다.</p>
                )}
              </section>
            )}

            <div className="qd3-foot dim">
              <span>
                최종 수정 {fmtDate(q.updatedAt)}
                {q.updatedByName ? `, ${q.updatedByName}` : ''}
              </span>
              <span>
                단축키 안내 <kbd>?</kbd>
              </span>
            </div>
          </div>
        </section>

        {/* 근거자료 칸을 떼어 낸 동안은 B↔C 리사이저와 C 를 그리지 않는다(뷰어는 떼어 낸 창에서 돈다) */}
        {!detached && (
        <>
        {/* B↔C 폭 조절 리사이저 — 더블클릭 시 기본 폭 복원 */}
        <div
          className="qd3-resizer"
          onPointerDown={onResizeStart}
          onDoubleClick={() => {
            setMainWidth(null);
            localStorage.removeItem('qd3-main-w');
          }}
          role="separator"
          aria-orientation="vertical"
          aria-label="문항과 근거자료 폭 조절(두 번 누르면 기본 폭)"
          title="끌어서 폭을 조절하고, 두 번 누르면 기본 폭으로 돌아갑니다"
        />

        {/* ── C: 교체형 뷰어 ── */}
        <section className="qd3-pane">
          {pane.kind === 'none' ? (
            <div className="qd3-pane-empty">
              <p>근거자료를 고르면 여기에 열립니다.</p>
              {editable && (
                <button type="button" className="btn" onClick={startMapping}>
                  + 근거자료 연결
                </button>
              )}
              {detachButton}
            </div>
          ) : pane.kind === 'rich' ? (
            <>
              <div className="qd3-pane-head">
                <span className="qd3-pane-title">
                        <Icon name="note" size={14} /> {pane.title}
                      </span>
                <Link
                  className="qd3-pane-link"
                  to={`/rich/${pane.richDocId}`}
                  title={canEdit ? '편집기에서 열기' : '전체 화면으로 열기'}
                >
                  {canEdit ? '편집기로 열기 ↗' : '전체 화면 ↗'}
                </Link>
                {closeButton}
                {detachButton}
              </div>
              <div className="qd3-pane-viewer">
                <RichDocPane key={paneKey} richDocId={pane.richDocId} />
              </div>
            </>
          ) : (
            <>
              <div className={'qd3-pane-head' + (pane.kind === 'map' ? ' is-map' : '')}>
                {pane.kind === 'map' ? (
                  <>
                    <span className="qd3-pane-title">
                      연결 중: {pane.docTitle} → 「{q.questionNo}」
                    </span>
                  </>
                ) : (
                  <>
                    <span className="qd3-pane-title">
                      {pane.docTitle}
                      {pane.kind === 'anchor' && pane.versionLabel && (
                        <span className="qd3-pane-ver">{pane.versionLabel}</span>
                      )}
                    </span>
                    {pane.fileKind == null || pane.fileKind === 'pdf' ? (
                      /* 원본 보기: 지침서 PDF 실제 파일을 새 탭 브라우저 내장 뷰어로 */
                      <a
                        className="qd3-pane-link"
                        href={versionFileUrl(pane.versionId)}
                        target="_blank"
                        rel="noreferrer"
                        title="근거자료 원본 PDF를 새 탭에서 엽니다(인쇄, 저장 가능)"
                      >
                        원본 보기 ↗
                      </a>
                    ) : (
                      /* PDF 가 아닌 원본은 서버가 언제나 내려받기(attachment)로 보낸다: 새 탭 보기 대신 내려받기 */
                      <a
                        className="qd3-pane-link"
                        href={versionDownloadUrl(pane.versionId)}
                        title={`원본 ${FILE_KIND_LABEL[pane.fileKind]} 파일을 내려받습니다. PDF가 아닌 원본은 새 탭에서 열지 않고 내려받습니다.`}
                      >
                        원본 내려받기
                      </a>
                    )}
                  </>
                )}
                {closeButton}
                {detachButton}
              </div>
              <div className="qd3-pane-viewer">
                <DocPane
                  key={paneKey}
                  versionId={pane.versionId}
                  fileKind={pane.fileKind}
                  mode={pane.kind === 'map' ? 'map' : 'view'}
                  mapTargetQuestion={pane.kind === 'map' ? mapTarget : undefined}
                  focusAnchorId={pane.kind === 'anchor' ? focusId : null}
                  onLinked={() => void reloadEvidence()}
                  onBadgeOpenQuestion={openQuestionInline}
                  chipOrdinals={anchorOrdinals}
                  initialPage={pane.kind === 'map' ? pane.page : undefined}
                  initialQuery={pane.kind === 'map' ? pane.query : undefined}
                  mapHint={PANE_MAP_HINT}
                />
              </div>
            </>
          )}
        </section>
        </>
        )}
      </div>

      {docPickerOpen && (
        <DocPicker
          onPick={onPickDoc}
          onPickLocal={editable ? pickLocalFiles : undefined}
          onClose={() => setDocPickerOpen(false)}
        />
      )}
      {shortcutsOpen && <ShortcutOverlay onClose={() => setShortcutsOpen(false)} />}
      {conflict && (
        <ConflictDialog
          info={
            {
              fieldLabel: conflict.field === 'answerPlain' ? '답변' : '지적/권장사항',
              mine: conflict.mine,
              server:
                (conflict.field === 'answerPlain'
                  ? conflict.server.answerPlain
                  : conflict.server.findingsText) ?? '',
              serverMeta: `${conflict.server.updatedByName ?? '다른 사용자'}, ${fmtDate(
                conflict.server.updatedAt,
              )}`,
            } satisfies ConflictInfo
          }
          busy={conflictBusy}
          onLoadServer={conflictLoadServer}
          onOverwrite={conflictOverwrite}
          onClose={conflictClose}
        />
      )}
      {/* 잘린 목차 라벨 호버 툴팁 — body 포털(오버플로 클리핑 회피) */}
      {labelTip &&
        createPortal(
          <div
            className="qd3-tip"
            style={{
              left: labelTip.left,
              ...(labelTip.bottom != null
                ? { bottom: labelTip.bottom }
                : { top: labelTip.top }),
            }}
          >
            {labelTip.text}
          </div>,
          document.body,
        )}
    </div>
  );
}
