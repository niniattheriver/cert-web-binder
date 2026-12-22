/**
 * 문항 상세: 3분할 핵심 화면 (설계서 §4 #4, #5, §3.3, §5)
 *
 *  A: 접이식 문항 레일(같은 분야, j/k 이동, ●◐○+✓ 상태)
 *  B: 문항(배점·개정 배지) + 채점 위젯(자동 저장 600ms) + 답변/지적(자동 저장 1.5s, 409 비교 다이얼로그)
 *     + 근거 카드(EvidenceCards — 칩 ①②③=숫자키, 드래그 재정렬, 메모, 연결 해제)
 *  C: 교체형 문서 뷰어(DocPane: PDF 는 PdfViewerPane, Word, Excel 등은 OfficeViewerPane):
 *     열람 시 근거 ① 자동 로드+펄스, 칩/카드 클릭 시 교체+펄스,
 *     근거 추천은 고른 쪽을 연다. 열람자는 읽기만 하고, 편집자는 직접 글을 골라 이 문항에 연결한다.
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
  type ChoiceValue,
  type DocSearchHit,
  type DocSummary,
  type EvidenceItem,
  type EvidencePassageItem,
  type FileKind,
  type QuestionFull,
  type QuestionListItem,
  type QuestionPatch,
  type QuestionType,
  type SeenScore,
  type SentChoice,
  type SentText,
  versionDownloadUrl,
  versionFileUrl,
} from '../api';
import { patchQuestionEvidenceItems } from '../api-day2-extra';
import { patchScoringMode, type ScoringInfo, type ScoringMode } from '../api-phase3';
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
import ScoringPanel, { type ScoringPanelHandle } from '../components/ScoringPanel';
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
import { cancelSaves, cutOffByLeaving, enqueueSave, isSaveWaiting, onFlushSaves, savesSettled } from '../saveQueue';
import {
  choiceBasePatch,
  dropUnsaved,
  isTextField,
  putUnsaved,
  takeUnsaved,
  textSavePatch,
  UNSAVED_REASON_TEXT,
  unsavedReasonOf,
  type UnsavedChoiceField,
  type UnsavedDraft,
  type UnsavedField,
  type UnsavedReason,
} from '../unsavedDrafts';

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
interface PaneDocument {
  versionId: number;
  documentId: number;
  docTitle: string;
  fileKind?: FileKind | null;
}

type PaneState =
  | { kind: 'none' }
  | (PaneDocument & {
      kind: 'anchor';
      anchorId: number;
      versionLabel: string | null;
    })
  | (PaneDocument & {
      kind: 'doc' | 'map';
      questionId: number;
      /** 본문 검색이나 근거 추천에서 고른 쪽과 검색어 */
      page?: number;
      query?: string;
    })
  | { kind: 'rich'; richDocId: number; title: string }; // 자유형식 문서 읽기전용 대형 표시 (Phase 2)

interface StackEntry {
  qid: number;
  pane: PaneState;
  activeKey: string | null;
}

type SaveField = 'score' | 'answer' | 'findings';

type ConflictField = 'answerPlain' | 'findingsText';

const TEXT_FIELDS: readonly ConflictField[] = ['findingsText', 'answerPlain'];

/** 글 칸 → 저장 대기열 이름 */
function saveFieldOf(f: ConflictField): SaveField {
  return f === 'findingsText' ? 'findings' : 'answer';
}

const CHOICE_FIELDS: readonly UnsavedChoiceField[] = ['score', 'reviewed'];

/** 답을 받지 못한 저장을 이만큼만 들고 간다(연결이 끊긴 채 계속 고칠 때 요청이 커지지 않게) */
const MAX_SENT = 3;

/** null 과 빈 글은 같은 값으로 본다(칸은 null 을 빈 칸으로 보여 준다) */
function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? '') === (b ?? '');
}

/** 문항이나 저장 본문에서 점수 칸 또는 검토완료의 값만 꺼낸다 */
function choiceOf(
  f: UnsavedChoiceField,
  v: Omit<ChoiceValue, 'reviewed'> & { reviewed?: QuestionFull['reviewed'] },
): ChoiceValue {
  return f === 'score'
    ? { answerChoice: v.answerChoice, score: v.score, scoreAutofilled: v.scoreAutofilled === true }
    : { reviewed: truthy(v.reviewed) };
}

/** 확정 여부를 뺀 값이 같은가 */
function sameScore(a: ChoiceValue, b: ChoiceValue): boolean {
  return a.answerChoice === b.answerChoice && a.score === b.score && a.reviewed === b.reviewed;
}

function sameChoice(a: ChoiceValue, b: ChoiceValue): boolean {
  return sameScore(a, b) && (a.scoreAutofilled === true) === (b.scoreAutofilled === true);
}

/** 고른 점수나 검토완료 하나 */
interface PickedChoice {
  fields: Omit<QuestionPatch, 'rowVersion'>;
  /** pending: 저장을 기다리거나 보내는 중. 그 밖은 저장하지 못한 까닭(칸 옆에 오류를 보였다) */
  reason: UnsavedReason;
  /** 고를 때 화면에 보이던 문항의 확인값. 언제 보내든 그 문항에만 저장된다(G2-3) */
  questionHash: string;
  /** 검토완료를 켤 때 화면에 보이던 점수 */
  seen?: SeenScore;
}

/**
 * 화면에 연 문항 하나의 편집 기준(문항을 열 때마다 새로 만든다, v1.7.2).
 * 자동 저장은 입력할 때의 세션을 붙잡고 가서 그 문항에만 쓰고, 응답도 그 세션에만 반영한다. 문항을 옮긴 뒤에 끝나는
 * 저장이 새 문항 화면(칸, 상태줄, 비교 창)을 건드리지 않게 하려는 것이다(CS-02, EDIT-01, EDIT-02).
 */
interface EditSession {
  qid: number;
  questionNo: string;
  /** 이 문항에 대해 마지막으로 받은 서버 판(rowVersion) */
  rowVersion: number;
  /** 마지막으로 받은 서버본(화면을 떠난 세션도) */
  server: QuestionFull;
  /** 지금 칸의 초안이 기준으로 삼은 서버 값. 글은 내 저장 성공, 충돌 해결, 손대지 않은 칸 맞추기 때만 바뀐다(CS-01) */
  base: Record<ConflictField, string | null> & Record<UnsavedChoiceField, ChoiceValue>;
  /** 보냈지만 답을 받지 못한 값(보내는 중, 연결 끊김). 다음 저장에 함께 실어, 들어갔으면 그 값이 기준값이 되게 한다(V1-EDIT-02) */
  sent: Record<ConflictField, SentText[]> & Record<UnsavedChoiceField, SentChoice[]>;
  /** 저장하지 못한 채 칸에 남은 글과 그 까닭. 문항을 떠날 때 탭 보관함으로 옮긴다(CS-07) */
  unsaved: Partial<Record<ConflictField, UnsavedReason>>;
  /** 고른 점수, 검토완료 가운데 저장이 확인되지 않은 것. 문항을 떠날 때 탭 보관함으로 옮긴다 */
  picked: Partial<Record<UnsavedChoiceField, PickedChoice>>;
  /** 다른 사람의 점수, 채점 방식 변경을 받아들일 때마다 는다. 그 전에 고른 것은 보내지 않는다 */
  scoreEpoch: number;
}

/** 저장 줄에서 쓰는 칸 이름. 점수와 검토완료는 다른 칸이다(탭을 떠날 때 칸마다 마지막 것만 보낸다) */
const saveSlot = (qid: number, field: SaveField | 'reviewed' | 'mode') => `${qid}:${field}`;

const SCORING_MODE_LABEL: Record<ScoringMode, string> = {
  simple: '단순(예/아니오)',
  composite: '합산(세부항목)',
  auto: '자동(기관 지표)',
};

/** 글을 먼저 저장한 사람과 때(409 의 textSavedBy). 문항의 최종 수정자는 점수만 바꾼 사람일 수 있어 서버가 따로 알려 준다 */
interface TextSaver {
  id: number | null;
  name: string | null;
  at: string;
}

const textSaverOf = (e: ConflictError): TextSaver | null =>
  (e.body?.textSavedBy as TextSaver | null | undefined) ?? null;

/** 다른 사람의 저장이 먼저 들어가, 고른 점수 대신 최신 값을 보일 때의 안내 */
const SCORE_OVERTAKEN = '다른 사용자가 먼저 저장해서 최신 값을 불러왔습니다.';
/** 고르던 사이 정정본이 문항을 바꿨을 때의 안내 */
const QUESTION_MOVED = '그 사이 문항 내용이나 배점이 바뀌어 저장하지 않았습니다. 바뀐 문항을 확인한 뒤 다시 고르세요.';
/** 내 글이 저장된 뒤 답을 받기 전에 다른 사람이 그 글을 고쳤을 때의 안내 */
const TEXT_OVERTAKEN = '저장한 뒤 다른 사용자가 고쳐서 최신 내용을 불러왔습니다.';

interface ConflictState {
  /** 거절된 저장의 문항(늘 지금 화면의 문항: 다른 문항의 거절은 비교 창 대신 보관함과 알림으로 간다) */
  session: EditSession;
  field: ConflictField;
  server: QuestionFull;
  /** 그 글을 먼저 저장한 사람 */
  savedBy: TextSaver | null;
  /** 내 글 가운데 서버가 거절하며 기록에 남긴 것. 지금 칸의 글과 다르면 그 뒤에 이어 쓴 글이 있다(R2-17) */
  recorded: string;
  /** 고른 것을 처리하는 중: 창의 버튼과 칸을 잠근다 */
  busy?: boolean;
  /** 최신 내용을 불러오지 못한 까닭 */
  error?: string;
}

/**
 * 버리는 글을 서버의 변경 기록에 남기고 최신본을 받는다. 기준값을 그 글 자신으로 보내므로 서버의 글은 바뀌지 않는다: 서버의
 * 글이 다르면 409 로 거절하며 기록하고, 같으면 바꿀 것이 없다
 */
async function recordDiscarded(s: EditSession, field: ConflictField, text: string): Promise<QuestionFull> {
  try {
    return await patchQuestion(s.qid, { rowVersion: s.rowVersion, ...textSavePatch(field, text, text, []) });
  } catch (e) {
    if (e instanceof ConflictError) return e.server as QuestionFull;
    throw e;
  }
}

/** 점수 저장 내용을 알림에 보일 말로 */
function describeScorePatch(fields: Omit<QuestionPatch, 'rowVersion'>): string {
  if ('reviewed' in fields) return fields.reviewed ? '검토완료 표시' : '검토완료 해제';
  const choice = fields.answerChoice ?? null;
  return choice === 'yes' && fields.score != null
    ? `${choiceLabel(choice)} ${fmtNum(fields.score)}점`
    : choiceLabel(choice);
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
  onPick: (doc: PaneDocument, page?: number, query?: string) => void;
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

  const pick = (d: DocSummary | undefined, page?: number, query?: string) => {
    if (!d) return;
    if (!d.currentVersion) return; // 판본 없는 문서는 매핑 불가
    onPick({
      versionId: d.currentVersion.id,
      documentId: d.id,
      docTitle: d.title,
      fileKind: d.currentVersion.fileKind,
    }, page, query);
  };

  /** 본문 히트 선택 — 검색은 현재 판본만 대상이므로 versionId=현재 판본으로 문서를 찾는다 */
  const pickHit = (h: DocSearchHit | undefined) => {
    if (!h) return;
    const doc = docs?.find((d) => d.currentVersion?.id === h.versionId);
    if (!doc || !doc.currentVersion) {
      setError('해당 자료를 목록에서 찾지 못했습니다. 창을 닫고 다시 열어 주세요.');
      return;
    }
    pick(doc, h.pageNo, hitsQueryRef.current || undefined);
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
                  onMouseMove={() => setActiveIndex(i)}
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
                    onMouseMove={() => setActiveIndex(idx)}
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
  /** 지금 화면 문항의 편집 기준(EditSession). 새 문항을 받으면 새로 만든다 */
  const sessionRef = useRef<EditSession | null>(null);
  /** 이 화면이 떠 있는가(떠난 뒤 끝난 저장의 결과는 보관함과 알림으로 보낸다) */
  const mountedRef = useRef(false);
  // 보관함에 적을 사용자. 로그아웃으로 user 가 비어도 떠나며 보관하는 글은 그 사용자 것으로 남긴다
  const userIdRef = useRef<number | null>(null);
  if (user) userIdRef.current = user.id;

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

  const [openedPane, setPane] = useState<PaneState>({ kind: 'none' });
  // 문항과 근거 목록은 따로 온다. 어느 쪽이 먼저 와도 앞 문항에서 고른 글을 다음 문항에 잇지 않는다.
  const pane = (openedPane.kind === 'map' || openedPane.kind === 'doc') &&
    (openedPane.questionId !== viewQid || openedPane.questionId !== q?.id)
    ? { kind: 'none' as const }
    : openedPane;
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
  // 글 칸의 지금 값. 저장 콜백이 렌더를 기다리지 않고 읽는다(setTextDraft 로만 바꾼다)
  const findingsTextRef = useRef('');
  const answerTextRef = useRef('');
  const setTextDraft = useCallback((f: ConflictField, v: string) => {
    if (f === 'findingsText') {
      findingsTextRef.current = v;
      setFindingsText(v);
    } else {
      answerTextRef.current = v;
      setAnswerText(v);
    }
  }, []);
  const liveDraft = useCallback(
    (f: ConflictField) => (f === 'findingsText' ? findingsTextRef.current : answerTextRef.current),
    [],
  );

  const [conflict, setConflictState] = useState<ConflictState | null>(null);
  // 저장 대기열이 바로 읽도록 상태와 함께 바꾼다(렌더 뒤 effect 로 옮기면 그 사이 저장이 창을 못 본다)
  const conflictRef = useRef<ConflictState | null>(null);
  const setConflict = useCallback((c: ConflictState | null) => {
    conflictRef.current = c;
    setConflictState(c);
  }, []);
  // 레일을 언마운트/가리는 상태 변화(문항 이동·모달 오픈)에는 정지된 포인터에
  // mouseleave 가 안 오므로(React) 떠 있던 목차 툴팁을 확실히 내린다.
  useEffect(() => {
    setLabelTip(null);
  }, [viewQid, shortcutsOpen, docPickerOpen, conflict]);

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
        grading: updated.grading, // 레일 상태 글리프: 목록과 같은 채점 상태(CS-09)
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
  // 저장마다 입력할 때의 편집 세션(문항, 판, 글 칸 기준값)을 붙잡고 간다. 응답은 그 세션에만 반영하고, 그 문항이 지금
  // 화면일 때만 칸, 상태줄, 비교 창을 바꾼다. 화면을 떠난 문항의 거절과 오류는 탭 보관함과 전역 알림으로 보낸다(v1.7.2)

  /** 이 세션의 문항이 지금 화면의 문항인가(문항을 옮기는 중이거나 화면을 떠났으면 아니다) */
  const isOnScreen = useCallback(
    (s: EditSession) =>
      mountedRef.current && sessionRef.current === s && viewQidRef.current === s.qid,
    [],
  );

  /** 저장하지 못한 입력을 탭 보관함에 둔다: 전역 알림이 보여 주고, 그 문항을 다시 열면 이어서 저장한다(CS-07) */
  const parkUnsaved = useCallback(
    (s: EditSession, field: UnsavedField, text: string, reason: UnsavedReason, choice?: UnsavedDraft['choice']) => {
      const userId = userIdRef.current;
      if (userId == null) return;
      putUnsaved({
        userId,
        qid: s.qid,
        questionNo: s.questionNo,
        field,
        text,
        base: isTextField(field) ? s.base[field] : null,
        // 이 글도 곧 보내거나 이미 보냈을 수 있다: 실제로 들어갔는지는 다시 저장할 때 서버가 가린다
        sent: isTextField(field) ? [...s.sent[field], { text, rowVersion: s.rowVersion }] : [],
        choice,
        rowVersion: s.rowVersion,
        reason,
        at: new Date().toISOString(),
      });
    },
    [],
  );

  /** 저장이 확인되지 않은 점수나 검토완료를 보관함에 둔다. 글처럼 기준값과 답을 받지 못한 값도 함께 둔다 */
  const parkChoice = useCallback(
    (s: EditSession, f: UnsavedChoiceField, reason: UnsavedReason) => {
      const p = s.picked[f];
      if (!p) return;
      const sent = [...s.sent[f], { ...choiceOf(f, p.fields), rowVersion: s.rowVersion }];
      const { fields, questionHash, seen } = p;
      parkUnsaved(s, f, describeScorePatch(fields), reason, { fields, base: s.base[f], sent, questionHash, seen });
    },
    [parkUnsaved],
  );

  /**
   * 지금 화면의 문항을 떠난다: 비교 창이 떠 있거나 저장하지 못한 채 남은 글, 점수를 보관함으로 옮긴다. 아직 저장이 확인되지
   * 않은 것도 함께 둔다(저장되면 거둔다): 그 저장의 답을 받기 전에 탭을 새로 고쳐도 이어서 저장할 수 있게(V1-EDIT-02).
   * 원래대로 되돌린 글도 앞 저장의 답을 받지 못했으면 둔다: 그 저장이 뒤늦게 들어가면 지운 글이 되살아난다
   */
  const parkScreen = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    for (const f of TEXT_FIELDS) {
      const text = liveDraft(f);
      const reason = s.unsaved[f] ?? (sameText(text, s.base[f]) && s.sent[f].length === 0 ? null : 'pending');
      if (reason) parkUnsaved(s, f, text, reason);
    }
    for (const f of CHOICE_FIELDS) parkChoice(s, f, s.picked[f]?.reason ?? 'pending');
  }, [parkUnsaved, parkChoice, liveDraft]);

  /** 이 칸의 보내지 않은 저장을 버린다: 입력이 멈추길 기다리던 것과 줄에서 차례를 기다리던 것 */
  const cancelPending = useCallback((s: EditSession, field: SaveField) => {
    const t = timersRef.current;
    const existing = t[field];
    if (existing != null) window.clearTimeout(existing);
    t[field] = undefined;
    pendingRef.current[field] = undefined;
    cancelSaves(saveSlot(s.qid, field));
  }, []);

  /** 화면의 글 칸이 서버에서 받은 그대로인가: 보낼 저장도, 답을 받지 못한 저장도, 저장하지 못한 글도 없다 */
  const isSettled = useCallback(
    (s: EditSession, f: ConflictField) =>
      pendingRef.current[saveFieldOf(f)] == null &&
      !isSaveWaiting(saveSlot(s.qid, saveFieldOf(f))) &&
      s.sent[f].length === 0 &&
      !s.unsaved[f] &&
      sameText(liveDraft(f), s.base[f]),
    [liveDraft],
  );

  /** 이 문항을 떠났다 돌아와 새 세션이 화면에 있는가. 저장하지 못한 입력은 그 화면이 보관분을 되살려 다시 보낸다(claimUnsaved) */
  const isReopened = useCallback(
    (s: EditSession) => {
      const cur = sessionRef.current;
      return cur != null && cur !== s && cur.qid === s.qid && isOnScreen(cur);
    },
    [isOnScreen],
  );

  /** 다른 사람이 먼저 저장해, 옛 값을 보고 고른 점수와 검토완료를 버린다. 화면에는 까닭(why)을 알리고, 떠난 문항의 것은 알림에 남긴다 */
  const dropPicks = useCallback(
    (s: EditSession, why = SCORE_OVERTAKEN) => {
      const onScreen = isOnScreen(s);
      for (const f of CHOICE_FIELDS) {
        if (onScreen && userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, f);
        else if (!onScreen && !isReopened(s)) parkChoice(s, f, 'conflict');
      }
      s.picked = {};
      if (!onScreen) return;
      cancelPending(s, 'score');
      setScoreError(why);
      setScoreStatus(null);
    },
    [isOnScreen, isReopened, parkChoice, cancelPending],
  );

  /**
   * 같은 문항의 더 새 서버본을 받아들인다(저장 성공, 409, 채점 패널 변경 뒤 다시 읽기, 충돌 해결 뒤).
   * - 점수 칸: 다른 사람이 바꾼 선택, 점수가 들어오면 아직 보내지 않았거나 저장하지 못한 점수는 옛 값을 보고 고른 것이라 버리고
   *   알린다. 화면을 떠난 세션도 센다: 줄에 남은 점수 저장이 새 판을 달고 나가 그 점수를 덮지 않게(V1-EDIT-01).
   * - 글 칸: 손대지 않은 칸(isSettled)만 서버 값으로 바꾸고 기준도 옮긴다. 손댔거나 저장이 줄에 있거나 가는 중인 칸은 글도 기준도
   *   그대로 둔다: 그 글을 저장하면 서버가 기준값이 다르다며 409 를 돌려 비교 창이 뜬다(CS-01, PRE-11).
   * loadText 를 주면 그 글 칸은 손댔어도 서버 값으로 바꾼다([최신 내용 불러오기]).
   */
  const adoptServer = useCallback(
    (s: EditSession, d: QuestionFull, loadText?: ConflictField) => {
      if (d.id !== s.qid || d.rowVersion < s.rowVersion) return;
      // 문항 내용이나 배점이 바뀌었으면 고르던 점수는 옛 문항의 점수다: 다시 고르게 한다
      const questionMoved = s.server.questionHash !== d.questionHash;
      let scoreMoved = questionMoved || s.server.scoringMode !== d.scoringMode;
      let landed = false;
      for (const f of CHOICE_FIELDS) {
        const now = choiceOf(f, d);
        if (!sameChoice(now, s.base[f])) {
          // 답을 받지 못한 내 앞 저장이 들어간 것이면 그 뒤에 보낸 것만 남긴다. 아니면 다른 사람이 바꾼 것이다
          const i = s.sent[f].findIndex((x) => sameChoice(x, now));
          if (f === 'score' && i < 0) scoreMoved = true;
          s.sent[f] = i < 0 ? [] : s.sent[f].slice(i + 1);
          s.base[f] = now;
        }
        // 저장하지 못했다고 알린 값이 서버에 있으면 들어간 것이다(답만 받지 못했다)
        const p = s.picked[f];
        if (p && p.reason !== 'pending' && sameChoice(p.fields, now)) {
          landed = true;
          delete s.picked[f];
          if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, f);
        }
      }
      s.rowVersion = d.rowVersion;
      s.server = d;
      if (scoreMoved) s.scoreEpoch += 1;
      if (!isOnScreen(s)) return;
      if (landed && !s.picked.score && !s.picked.reviewed) setScoreError(null);
      const unsent =
        pendingRef.current.score != null ||
        (s.picked.score && s.picked.score.reason !== 'pending') ||
        (['score', 'reviewed', 'mode'] as const).some((f) => isSaveWaiting(saveSlot(s.qid, f)));
      if (scoreMoved && unsent) dropPicks(s, questionMoved ? QUESTION_MOVED : undefined);
      serverRef.current = d;
      setQ(d);
      syncRail(d);
      if (!s.picked.score) {
        setDraftChoice(d.answerChoice);
        setDraftScore(d.score);
        setDraftAutofilled(d.scoreAutofilled === true);
      }
      for (const f of TEXT_FIELDS) {
        // [최신 내용 불러오기]면 기다리던 그 칸의 저장(옛 글)도 버린다: 불러온 글을 곧바로 옛 글로 덮지 않게
        if (f === loadText) cancelPending(s, saveFieldOf(f));
        else if (!isSettled(s, f)) continue;
        setTextDraft(f, d[f] ?? '');
        s.base[f] = d[f];
        s.sent[f] = [];
        delete s.unsaved[f];
      }
    },
    [isOnScreen, dropPicks, cancelPending, isSettled, syncRail, setTextDraft],
  );

  /** 저장의 답을 그 문항의 세션에 반영한다. 떠났다 돌아와 새 세션이 있으면 그쪽의 손대지 않은 칸도 맞춘다 */
  const adoptSaved = useCallback(
    (s: EditSession, updated: QuestionFull) => {
      const newest = updated.rowVersion < s.rowVersion ? s.server : updated; // 더 새 판을 이미 받았으면 그것으로 맞춘다
      adoptServer(s, newest);
      if (newest.rowVersion >= s.rowVersion) syncRail(newest);
      const cur = sessionRef.current;
      if (cur && cur !== s && cur.qid === s.qid) adoptServer(cur, updated);
    },
    [adoptServer, syncRail],
  );

  /** 글 칸의 자동 저장 한 건. s 는 입력할 때의 세션이다(문항을 옮긴 뒤 보내도 그 문항에 쓴다, EDIT-01) */
  const saveText = useCallback(
    (s: EditSession, f: ConflictField, text: string) => {
      const field = saveFieldOf(f);
      const slot = saveSlot(s.qid, field);
      if (isOnScreen(s)) {
        setFieldStatus(field, '저장 중…');
        setFieldError(field, null);
      }
      // 줄에서 기다리던 이 칸의 앞 글은 보내지 않는다: 이 글로 바뀌었다. 보내면 원래대로 되돌린 글이 끊겼을 때 되살아난다(G2-7)
      cancelSaves(slot);
      enqueueSave(slot, async () => {
        // 이 칸이 비교 창으로 대기 중이면 보내지 않는다(조용한 덮어쓰기 금지). 칸의 글은 비교 창의 '내 내용'에 그대로 있다
        const cf = conflictRef.current;
        if (cf && cf.session === s && cf.field === f) {
          if (isOnScreen(s)) setFieldStatus(field, '충돌 해결 대기 중');
          return;
        }
        if (s.sent[f].length === 0 && sameText(text, s.base[f])) {
          // 보내기 전에 원래대로 되돌렸다: 저장할 것이 없으니 보내지 않고, 그사이 받은 최신 글을 보인다
          delete s.unsaved[f];
          if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, f, text);
          adoptServer(s, s.server);
          if (isOnScreen(s) && isSettled(s, f)) setFieldStatus(field, null);
          return;
        }
        const sending: SentText = { text, rowVersion: s.rowVersion };
        // 초안의 기준값을 함께 보낸다: 판만 최신이 된 화면이 다른 사람의 글을 덮지 않게 서버가 확인한다(CS-01)
        const body: QuestionPatch = { rowVersion: s.rowVersion, ...textSavePatch(f, text, s.base[f], s.sent[f]) };
        s.sent[f] = [...s.sent[f], sending].slice(-MAX_SENT);
        try {
          const updated = await patchQuestion(s.qid, body, { keepalive: true });
          if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, f, text);
          const i = s.sent[f].indexOf(sending);
          if (i >= 0) {
            // 보낸 글까지는 들어갔다(더 뒤에 보낸 글의 답을 먼저 받았으면 이미 목록에서 빠져 있다). 서버의 글이 그 뒤 또
            // 바뀌었으면 아래 adoptSaved 가 손대지 않은 칸만 맞추고, 이어 쓴 글은 다음 저장 때 서버가 비교한다
            s.base[f] = text;
            s.sent[f] = s.sent[f].slice(i + 1);
            delete s.unsaved[f];
          }
          // 글 저장은 그사이 다른 사람이 바꾼 점수, 검토완료가 있어도 받아들여지므로 그 값도 함께 받는다(V1-EDIT-01)
          adoptSaved(s, updated);
          // 저장됨은 칸에 보이는 글이 저장됐을 때만 적는다: 이어 쓴 글이 있으면 그 저장이 알린다
          if (isOnScreen(s) && isSettled(s, f)) {
            const overtaken = i >= 0 && !sameText(updated[f], text); // 들어간 뒤 다른 사람이 고쳐 그 글을 보인다
            if (overtaken && f === 'findingsText') setFindingsOpen(true); // 지웠어도 안내가 보이게
            setFieldError(field, overtaken ? TEXT_OVERTAKEN : null);
            setFieldStatus(field, sameText(liveDraft(f), text) ? `저장됨 ${nowHM()}` : null);
          }
        } catch (e) {
          if (e instanceof ApiError && e.status > 0 && e.status < 500) {
            s.sent[f] = s.sent[f].filter((x) => x !== sending); // 거절됐다: 들어가지 않은 것이 분명하다
          }
          // 탭을 떠나는 중에 끊긴 요청은 서버에 들어갔을 수 있다: 실패로 적지 않는다(글은 '보내는 중'으로 보관돼 있다)
          if (cutOffByLeaving(e)) return;
          const onScreen = isOnScreen(s);
          // 떠났다 돌아온 화면은 글을 되살려 이미 다시 보내고 있다: 충돌과 오류는 그 저장이 알린다. 떠난 문항의 같은 칸에 더
          // 나중 저장이 줄에 있어도 그 저장이 알린다(더 새 글을 옛 글로 바꿔 보관하지 않게)
          if (isReopened(s) || (!onScreen && isSaveWaiting(slot))) return;
          const reason = unsavedReasonOf(e);
          s.unsaved[f] = reason;
          if (!onScreen) {
            // 다른 문항을 보고 있으면 비교 창이나 오류를 그 화면에 띄우지 않는다: 보관하고 알린다(CS-02, EDIT-02)
            parkUnsaved(s, f, text, reason);
          } else if (e instanceof ConflictError) {
            const server = e.server as QuestionFull;
            setConflict({ session: s, field: f, server, savedBy: textSaverOf(e), recorded: text });
            setFieldStatus(field, '충돌 해결 대기 중');
            adoptServer(s, server); // 창을 닫고 글을 되돌리면 이 최신 글을 보인다. 이 칸은 저장하지 못한 글이라 그대로 있다
          } else {
            setFieldError(field, apiErrorText(e));
            setFieldStatus(field, null);
            // 로그인이 풀리면 곧 로그인 화면으로 넘어간다: 칸의 글을 지금 보관한다
            if (reason === 'auth') parkUnsaved(s, f, liveDraft(f), reason);
          }
        }
      });
    },
    [
      isOnScreen,
      isReopened,
      isSettled,
      setFieldStatus,
      setFieldError,
      adoptServer,
      adoptSaved,
      liveDraft,
      setConflict,
      parkUnsaved,
    ],
  );

  /**
   * 고른 점수나 검토완료(s.picked)를 저장한다. 검토완료는 저장이 확인되지 않은 점수가 있으면 그 점수와 한 번에 보낸다: 화면의
   * 점수가 서버에 없는데 검토완료만 저장되지 않게. 거절되거나 실패하면 둘 다 저장되지 않은 것이다.
   */
  const saveChoice = useCallback(
    (s: EditSession, field: UnsavedChoiceField) => {
      const pick = s.picked[field];
      if (!pick) return; // 검토완료와 함께 이미 저장됐다
      const epoch = s.scoreEpoch;
      if (isOnScreen(s)) {
        setFieldStatus('score', '저장 중…');
        setFieldError('score', null);
      }
      enqueueSave(saveSlot(s.qid, field), async (leaving) => {
        if (s.picked[field] !== pick) return; // 그사이 저장됐거나, 다시 골랐거나(그 저장이 따로 간다), 버렸다
        if (epoch !== s.scoreEpoch) {
          dropPicks(s); // 떠난 문항: 줄을 선 사이 다른 사람의 점수를 받아들였다
          return;
        }
        const fields = field === 'reviewed' && s.picked.score ? CHOICE_FIELDS : [field];
        if (fields.some((f) => s.picked[f]!.questionHash !== pick.questionHash)) {
          // 저장하지 못한 점수는 정정되기 전 문항의 것이다: 지금 문항의 검토완료에 실어 보내지 않는다(G2-3)
          if (leaving) return; // 화면이 사라지는 중이면 알릴 수 없다. 보관함에 남겨 두면 다음 화면이 알린다
          dropPicks(s, QUESTION_MOVED);
          adoptServer(s, s.server);
          return;
        }
        // 앞 저장의 답(새 판)을 받지 못했으면 판으로는 견줄 수 없다: 고를 때 본 값과 답을 받지 못한 값을 기준값으로 싣는다
        const byBase = leaving || fields.length > 1 || s.sent[field].length > 0;
        const body: QuestionPatch = { rowVersion: s.rowVersion, questionHash: pick.questionHash, ...pick.seen };
        const sending = fields.map((f) => {
          const p = s.picked[f]!;
          Object.assign(body, p.fields, byBase ? choiceBasePatch(f, s.base[f], s.sent[f]) : {});
          p.reason = 'pending';
          const value: SentChoice = { ...choiceOf(f, p.fields), rowVersion: s.rowVersion };
          s.sent[f] = [...s.sent[f], value].slice(-MAX_SENT);
          return { f, p, value };
        });
        try {
          const updated = await patchQuestion(s.qid, body, { keepalive: true });
          const kept = sending.every(({ f, p }) => s.picked[f] === p); // 그사이 다시 고르지도, 버리지도 않았다
          for (const { f, p, value } of sending) {
            if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, f, describeScorePatch(p.fields));
            const i = s.sent[f].indexOf(value);
            if (i >= 0) {
              s.base[f] = value;
              s.sent[f] = s.sent[f].slice(i + 1);
            }
            if (s.picked[f] === p) delete s.picked[f];
          }
          adoptSaved(s, updated);
          // 그 뒤 고른 것이 있으면 저장됨은 그 저장이 적는다
          if (isOnScreen(s) && kept && !s.picked.score && s.picked.reviewed?.reason !== 'pending') {
            const shown = sending.every(({ f, value }) => sameScore(value, s.base[f]));
            setFieldError('score', shown ? null : SCORE_OVERTAKEN); // 들어간 뒤 다른 사람이 바꿨다
            setFieldStatus('score', shown ? `저장됨 ${nowHM()}` : null);
          }
        } catch (e) {
          if (e instanceof ApiError && e.status > 0 && e.status < 500) {
            for (const { f, value } of sending) s.sent[f] = s.sent[f].filter((x) => x !== value);
          }
          if (cutOffByLeaving(e) || isReopened(s)) return; // 글 저장과 같다(saveText)
          if (e instanceof ConflictError) {
            // 채점, 검토완료 충돌은 서버본 채택 + 안내(§5: 텍스트 비교가 무의미)
            const server = e.server as QuestionFull;
            dropPicks(s, server.questionHash !== pick.questionHash ? QUESTION_MOVED : undefined);
            adoptServer(s, server);
            return;
          }
          const failed = sending.filter(({ f, p }) => s.picked[f] === p); // 다시 고른 칸은 그 저장이 알린다
          const reason = unsavedReasonOf(e);
          for (const { f, p } of failed) {
            p.reason = reason;
            // 떠난 문항의 것은 알림에 남긴다. 로그인이 풀리면 곧 로그인 화면으로 넘어간다: 지금 보관한다
            if (!isOnScreen(s) || reason === 'auth') parkChoice(s, f, reason);
          }
          if (isOnScreen(s) && failed.length > 0) {
            setFieldError('score', apiErrorText(e));
            setFieldStatus('score', null);
          }
        }
      });
    },
    [isOnScreen, isReopened, setFieldStatus, setFieldError, dropPicks, adoptServer, adoptSaved, parkChoice],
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

  // 화면이 떠 있는 동안만 응답을 화면에 반영한다. 떠날 때: 저장하지 못한 글은 보관함으로, 기다리던 저장은 바로 보낸다
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      parkScreen();
      mountedRef.current = false;
      flushPending();
    };
  }, [parkScreen, flushPending]);

  // 탭을 닫거나 새로 고치거나 다른 탭으로 옮길 때: 기다리던 자동 저장을 바로 보내고(keepalive 라 탭이 닫혀도 끝까지 간다),
  // 저장이 확인되지 않은 글은 탭 보관함에도 둔다. 같은 탭에서 그 문항을 다시 열면 서버 값과 견주어 이어서 저장한다.
  // 닫거나 새로 고칠 때(pagehide) 보내는 일은 저장 줄(saveQueue)이 한다: 줄에서 앞 저장의 답을 기다리던 것까지 보낸다
  useEffect(() => {
    const stash = () => {
      flushPending();
      const s = sessionRef.current;
      if (s && isOnScreen(s)) parkScreen();
    };
    // 탭으로 돌아오면(또는 뒤로 가기 캐시에서 되살아나면) 화면의 글이 그대로 있으니 방금 둔 보관분을 거둔다
    const unstash = () => {
      const s = sessionRef.current;
      const userId = userIdRef.current;
      if (!s || userId == null || !isOnScreen(s)) return;
      for (const f of TEXT_FIELDS) dropUnsaved(userId, s.qid, f, liveDraft(f));
      for (const f of CHOICE_FIELDS) dropUnsaved(userId, s.qid, f);
    };
    // 뒤로 가기 캐시에서 되살아난 화면: 떠나며 보낸 저장이 끊겼을 수 있으니 확인되지 않은 것을 다시 보낸다(들어갔으면 그대로다)
    const onPageShow = (e: PageTransitionEvent) => {
      unstash();
      const s = sessionRef.current;
      if (!e.persisted || !s || !isOnScreen(s)) return;
      for (const f of TEXT_FIELDS) {
        const text = liveDraft(f);
        if (!s.unsaved[f] && (!sameText(text, s.base[f]) || s.sent[f].length > 0)) saveText(s, f, text);
      }
      for (const f of CHOICE_FIELDS) if (s.picked[f]?.reason === 'pending') saveChoice(s, f);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stash();
      else unstash();
    };
    const offFlush = onFlushSaves(flushPending);
    window.addEventListener('pagehide', stash);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      offFlush();
      window.removeEventListener('pagehide', stash);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [flushPending, isOnScreen, liveDraft, parkScreen, saveText, saveChoice]);

  /**
   * 이 문항에 보관해 둔 입력을 가져온다. 글은 칸에 되살려 그때의 기준값과 함께 다시 저장한다(그사이 바뀌었으면 409 로 비교 창).
   * 점수와 검토완료는 답을 받지 못한 것만 그렇게 하고, 저장하지 못했다고 알린 것은 다시 고르게 한다
   */
  const claimUnsaved = useCallback(
    (s: EditSession, d: QuestionFull) => {
      const userId = userIdRef.current;
      if (userId == null) return;
      const parked = takeUnsaved(userId, s.qid);
      // 하나라도 다시 골라야 하면 모두 다시 고르게 한다: 저장되지 않은 점수에 검토완료만 저장하지 않게. 합산, 자동으로 바뀐 문항에는
      // 고른 점수를 되살릴 칸이 없다
      const simple = (d.scoringMode ?? 'simple') === 'simple';
      const repick = parked.some(
        (r) => !isTextField(r.field) && (r.reason !== 'pending' || (r.field === 'score' && !simple)),
      );
      for (const r of parked) {
        if (!isTextField(r.field)) {
          if (r.field !== 'mode' && r.choice) {
            const { fields, base, sent, questionHash, seen } = r.choice;
            // 답을 받지 못한 다른 값이 아직 오고 있지 않으면, 이미 저장돼 있는 것이다
            const arriving = r.reason === 'pending' && sent.some((x) => !sameChoice(x, fields));
            if (!arriving && sameChoice(fields, s.base[r.field])) continue;
            if (!repick) {
              s.base[r.field] = base;
              s.sent[r.field] = sent;
              s.picked[r.field] = { fields, reason: 'pending', questionHash, seen };
              if (r.field === 'score') {
                setDraftChoice(fields.answerChoice ?? null);
                setDraftScore(fields.score ?? null);
                setDraftAutofilled(fields.scoreAutofilled === true);
              }
              saveChoice(s, r.field);
              continue;
            }
          }
          const failed = `앞서 고른 「${r.text}」을(를) 저장하지 못했습니다: ${UNSAVED_REASON_TEXT[r.reason]} 다시 골라 주세요.`;
          setScoreError((prev) => (prev ? `${prev} ${failed}` : failed));
          continue;
        }
        const settled = r.sent.every((x) => sameText(x.text, r.text)); // 답을 받지 못한 다른 글이 아직 오고 있지 않다
        if (settled && sameText(r.text, d[r.field])) continue; // 이미 저장돼 있다
        s.base[r.field] = r.base;
        s.sent[r.field] = r.sent;
        setTextDraft(r.field, r.text);
        if (r.field === 'findingsText') setFindingsOpen(true);
        saveText(s, r.field, r.text);
      }
    },
    [setTextDraft, saveText, saveChoice],
  );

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
    // 떠나는 문항: 비교 창이 떠 있거나 저장하지 못한 글은 보관함으로 옮기고(알림에 남는다), 기다리던 저장은 바로 보낸다
    // (저장마다 제 문항의 세션을 붙잡고 있어 새 문항 화면을 건드리지 않는다)
    parkScreen();
    flushPending();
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
        const s: EditSession = {
          qid: d.id,
          questionNo: d.questionNo,
          rowVersion: d.rowVersion,
          server: d,
          base: {
            findingsText: d.findingsText,
            answerPlain: d.answerPlain,
            score: choiceOf('score', d),
            reviewed: choiceOf('reviewed', d),
          },
          sent: { findingsText: [], answerPlain: [], score: [], reviewed: [] },
          unsaved: {},
          picked: {},
          scoreEpoch: 0,
        };
        sessionRef.current = s;
        serverRef.current = d;
        setQ(d);
        setDraftChoice(d.answerChoice);
        setDraftScore(d.score);
        setDraftAutofilled(d.scoreAutofilled === true);
        setTextDraft('answerPlain', d.answerPlain ?? '');
        setTextDraft('findingsText', d.findingsText ?? '');
        setFindingsOpen(false); // 내용 존재 여부에서 파생 — 빈 문항은 '+추가' 버튼만
        claimUnsaved(s, d); // 이 문항에서 저장하지 못하고 보관해 둔 글이 있으면 되살려 다시 저장
      })
      .catch((e) => {
        if (alive) setQError(errorMessage(e));
      });

    setEvidenceOf(null);
    // 자유형식 편집기에서 막 돌아왔으면 그 저장이 먼저 닿은 뒤에 읽는다: 카드에 옛 제목과 글이 남았다
    savesSettled(3000)
      .then(() => fetchQuestionEvidence(viewQid))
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
  }, [
    viewQid,
    autoOpenFirst,
    flushPending,
    setEvidence,
    parkScreen,
    setConflict,
    setTextDraft,
    claimUnsaved,
  ]);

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
      // 순번(sort)은 보내지 않는다: 이 화면이 연 뒤 다른 편집자가 바꾼 순서를 옛 순번으로 되돌리지 않게(CS-08)
      const item = isPassageItem(it)
        ? { type: 'passage' as const, passageId: it.passageId, note: trimmed }
        : {
            type: 'richdoc' as const,
            richDocId: Number((it as Record<string, unknown>).richDocId),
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
          await removePassageLink(it.passageId, viewQid, false, it.versionId);
        } catch (e) {
          if (e instanceof ApiError && e.status === 409 && e.body?.error === 'last_link') {
            const ok = window.confirm(
              '이 하이라이트를 근거로 쓰는 문항은 이 문항뿐입니다. 연결을 해제하면 문서의 하이라이트도 함께 지워집니다. 계속할까요?',
            );
            if (!ok) return;
            await removePassageLink(it.passageId, viewQid, true, it.versionId);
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
        if (e instanceof ApiError && e.body?.error === 'version_not_current') {
          // 이 카드를 본 뒤 문서에 새 버전이 올라왔다: 새 버전의 근거를 다시 불러와 열고, 보고 나서 다시 정하게 한다(ANC-03)
          const fresh = (await reloadEvidence())?.find((x) => evidenceItemKey(x) === evidenceItemKey(it));
          if (fresh) autoOpenFirst([fresh]);
          setEvdStatus('그사이 이 문서에 새 버전이 올라와 연결을 해제하지 않았습니다. 새 버전의 근거를 확인한 뒤 다시 해제하세요.');
        } else {
          setEvdStatus(`연결 해제 실패: ${apiErrorText(e)}`);
        }
      } finally {
        setEvdBusy(false);
      }
    },
    [evidence, viewQid, q, activeKey, reloadEvidence, autoOpenFirst],
  );

  // ── 자유형식 근거 (설계서 §4 #8) ──────────────────────────────────────────
  const openRichDoc = useCallback(
    (richDocId: number) => {
      // 이 문항에서 열었다고 알린다: 여러 연도가 함께 쓰는 문서면 이 문항의 연도 근거를 고친다(V6-VIEWER-01)
      if (Number.isInteger(richDocId)) navigate(`/rich/${richDocId}?question=${viewQid}`);
    },
    [navigate, viewQid],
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
      navigate(`/rich/${doc.id}?question=${viewQid}`);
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

  const onPickDoc = useCallback((doc: PaneDocument, page?: number, query?: string) => {
    if (viewQid == null || q?.id !== viewQid) return;
    setDocPickerOpen(false);
    setActiveKey(null);
    setFocusId(null);
    // 검색이나 추천에서 같은 쪽을 다시 골라도 그 자리로 돌아간다.
    if (page != null) setPaneEpoch((n) => n + 1);
    setPane({
      kind: editable ? 'map' : 'doc',
      questionId: viewQid,
      versionId: doc.versionId,
      documentId: doc.documentId,
      docTitle: doc.docTitle,
      fileKind: doc.fileKind,
      page,
      query: page != null ? query : undefined,
    });
  }, [editable, q?.id, viewQid]);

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
        ...(pane.kind !== 'anchor' ? { page: pane.page, query: pane.query } : {}),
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
    linked: () => {
      void reloadEvidence();
      window.dispatchEvent(new Event('review:changed')); // 떼어 낸 창에서 확인하거나 해제한 근거도 이 창의 배지에 (V10-WALKTHROUGH-03)
    },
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

  const detachPane = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (!canDetach) return;
    // Aside는 크기나 위치를 지정한 팝업을 열 때 종료될 수 있다. Chrome, Edge로 표시되지 않는
    // Chromium은 새 탭으로 연다. 내부망 HTTP 주소에서 제품 정보가 없을 때는 Ctrl로 새 탭을 고를 수 있다.
    const info = (navigator as Navigator & { userAgentData?: { brands: { brand: string }[] } }).userAgentData;
    const brands = info?.brands.map((b) => b.brand);
    const useTab =
      event.ctrlKey ||
      (brands?.includes('Chromium') && !brands.includes('Google Chrome') && !brands.includes('Microsoft Edge'));
    const w = 1000;
    const h = Math.max(600, window.outerHeight);
    // 지금 창 오른쪽 옆에 띄운다(듀얼 모니터면 보통 오른쪽 화면). 브라우저가 다른 화면에 못 띄우면 끌어서 옮기면 된다
    const left = window.screenX + window.outerWidth;
    const top = window.screenY;
    const win = window.open(
      `${PANE_WINDOW_PATH}?owner=${encodeURIComponent(paneOwner)}`,
      `cwb-pane-${paneOwner}`,
      useTab ? '' : `popup=yes,width=${w},height=${h},left=${left},top=${top}`,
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
  // ScoringPanel 의 변경은 question.rowVersion 을 올린다: 서버본을 다시 받아 들인다. 손대지 않은 글 칸만 맞추고
  // 편집 중인 글 칸은 그대로 둔다(adoptServer). qid 는 그 채점 패널의 문항이다
  const refreshQuestionMeta = useCallback(
    (qid: number | null, rowVersion?: number) => {
      const s = sessionRef.current;
      if (qid == null || !s || s.qid !== qid) return;
      // 채점 응답의 최신 판을 바로 반영해, 기다리던 자동 저장이 자기 변경에 409 를 맞지 않게 한다. 글 칸은 기준값을
      // 함께 보내므로, 그사이 다른 사람이 글을 바꿨으면 판이 맞아도 서버가 409 로 막는다(CS-01)
      if (rowVersion != null && rowVersion > s.rowVersion) s.rowVersion = rowVersion;
      if (!isOnScreen(s)) return;
      fetchQuestion(qid)
        .then((d) => adoptServer(s, d))
        .catch(() => {
          if (isOnScreen(s)) setScoreError('바뀐 내용을 다시 불러오지 못했습니다. 새로고침해 주세요.');
        });
    },
    [isOnScreen, adoptServer],
  );
  const panelRef = useRef<ScoringPanelHandle | null>(null);
  const scoringQid = q?.id ?? null;
  const onScoringChanged = useCallback(
    (info: ScoringInfo, mine: boolean) => {
      const s = sessionRef.current;
      if (mine) {
        setScoreError(null); // 채점 패널에서 이어서 채점했다: 앞서 거절된 채점 방식 바꾸기의 안내는 지운다
        // 내가 매긴 총점이다: 문항을 다시 읽었을 때 다른 사람이 바꾼 점수로 여기지 않게
        if (s && s.qid === scoringQid && info.rowVersion > s.rowVersion) {
          s.base.score = { answerChoice: null, score: info.score };
        }
      }
      refreshQuestionMeta(scoringQid, info.rowVersion);
    },
    [scoringQid, refreshQuestionMeta],
  );

  const onModeChange = useCallback(
    (mode: ScoringMode) => {
      const s = sessionRef.current;
      if (viewQid == null || !serverRef.current || !s || s.qid !== viewQid) return;
      if (mode === (serverRef.current.scoringMode ?? 'simple')) return;
      if (
        !window.confirm(
          '채점 방식을 바꾸면 지금의 선택과 점수가 지워집니다. 지운 값은 화면에서 되살릴 수 없습니다. 필요하면 먼저 적어 두세요. 계속할까요?',
        )
      )
        return;
      const shown = panelRef.current?.shown(); // 확인 창을 띄울 때 채점 패널이 보이던 점수
      setScoreError(null); // 앞서 409 로 안내한 오류는 다시 보내면 지운다(성공한 뒤에도 남아 있지 않게)
      // 화면이 본 버전(이 문항 세션이 마지막으로 받은 판)으로 보낸다: 그 사이 다른 사람이 채점했으면 409,
      // 최신본을 다시 불러온다(CS-05). 응답, 재조회는 이 문항의 세션에만 반영한다(refreshQuestionMeta, EDIT-01).
      // 방금 고른 점수 등 기다리던 저장을 먼저 보내고 줄을 선다: 내 앞 저장 때문에 거절되지 않게
      const epoch = s.scoreEpoch;
      const giveUp = (reason: UnsavedReason) => parkUnsaved(s, 'mode', SCORING_MODE_LABEL[mode], reason);
      flushPending();
      enqueueSave(saveSlot(s.qid, 'mode'), async () => {
        if (epoch !== s.scoreEpoch) {
          // 줄을 선 사이 다른 사람의 채점을 받아들였다: 확인 창에서 본 점수가 아니므로 지우지 않는다
          if (!isOnScreen(s)) giveUp('conflict');
          return;
        }
        try {
          const seenScoring = (await shown)?.scoringHash ?? s.server.scoringHash;
          const info = await patchScoringMode(s.qid, mode, s.rowVersion, { questionHash: s.server.questionHash, seenScoring });
          if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, 'mode');
          // 저장하지 못한 채 남은 점수도 확인 창에서 알린 대로 지워졌다
          if (s.picked.score && s.picked.score.reason !== 'pending') delete s.picked.score;
          refreshQuestionMeta(s.qid, info.rowVersion);
        } catch (e) {
          if (cutOffByLeaving(e)) return;
          const reason = unsavedReasonOf(e);
          const onScreen = isOnScreen(s);
          // 다른 문항으로 옮겼으면 그 화면의 점수 칸이 아니라 문항 번호를 적은 알림으로 알린다(R2-18). 로그인이 풀리거나 계정이
          // 바뀌었으면 이 화면도 곧 사라지므로 남겨 두고, 고른 사람이 다시 로그인하면 알린다(V1-EDIT-05)
          if (!onScreen || reason === 'auth' || reason === 'switched') giveUp(reason);
          if (!onScreen) return;
          if (e instanceof ConflictError) refreshQuestionMeta(s.qid);
          setScoreError(`채점 방식을 바꾸지 못했습니다: ${apiErrorText(e)}`);
        }
      });
    },
    [viewQid, refreshQuestionMeta, flushPending, isOnScreen, parkUnsaved],
  );

  // ── 편집 핸들러 ───────────────────────────────────────────────────────────
  // 입력은 지금 화면 문항의 세션에 묶는다. 문항을 옮기는 중(새 문항을 아직 받지 못해 이전 문항이 보이는 동안)의 입력은
  // 받지 않는다: 그 입력이 새 문항에 저장되지 않게(EDIT-01)
  const onScoreChange = useCallback(
    (choice: AnswerChoice | null, score: number | null, autofilled: boolean) => {
      if (!editable) return;
      const s = sessionRef.current;
      if (!s || !isOnScreen(s)) return;
      setDraftChoice(choice);
      setDraftScore(score);
      setDraftAutofilled(autofilled);
      setScoreError(null);
      setScoreStatus('저장 대기…');
      s.picked.score = {
        fields: { answerChoice: choice, score, scoreAutofilled: autofilled },
        reason: 'pending',
        questionHash: s.server.questionHash,
      };
      scheduleSave('score', 600, () => saveChoice(s, 'score'));
    },
    [editable, isOnScreen, scheduleSave, saveChoice],
  );

  const onReviewedToggle = useCallback(async () => {
    const s = sessionRef.current;
    const cur = serverRef.current;
    if (!s || !cur || !isOnScreen(s)) return;
    const reviewed = !truthy(cur.reviewed);
    const { questionHash } = s.server;
    let seen: SeenScore | undefined;
    if (reviewed) {
      // 검토완료는 지금 화면에 보이는 점수에 대한 것이다: 본 점수를 함께 보내, 저장된 점수가 다르면 켜지 않게 한다(G2-2, G2-8)
      if ((cur.scoringMode ?? 'simple') === 'simple') {
        const { answerChoice = null, score = null } = s.picked.score?.fields ?? s.server;
        seen = { seenScore: { answerChoice, score } };
      } else {
        const shown = await panelRef.current?.shown();
        if (!shown || shown.problem) {
          if (isOnScreen(s)) setScoreError(`검토완료를 표시하지 않았습니다. ${shown?.problem ?? ''}`);
          return;
        }
        seen = { seenScoring: shown.scoringHash };
        // 항목 점수의 저장을 기다리는 사이 다음 문항으로 갔으면, 그 저장으로 오른 판을 아직 받지 못했다
        if (shown.rowVersion != null && shown.rowVersion > s.rowVersion) s.rowVersion = shown.rowVersion;
      }
    }
    flushField('score'); // 방금 고른 점수를 먼저 보낸다: 검토완료는 그 점수에 대한 것이다
    s.picked.reviewed = { fields: { reviewed }, reason: 'pending', questionHash, seen };
    saveChoice(s, 'reviewed');
  }, [isOnScreen, flushField, saveChoice]);

  const onFindingsChange = useCallback(
    (v: string) => {
      const s = sessionRef.current;
      if (!s || !isOnScreen(s)) return;
      setTextDraft('findingsText', v);
      // 편집 중 전체 삭제로 값이 ''가 돼도 textarea가 언마운트되지 않게 열림 고정 —
      // 접힘은 onBlur('비운 채 이탈')에서만
      if (v === '') setFindingsOpen(true);
      if (!editable) return;
      setFindingsError(null);
      setFindingsStatus('저장 대기…');
      scheduleSave('findings', 1500, () => saveText(s, 'findingsText', v));
    },
    [editable, isOnScreen, setTextDraft, scheduleSave, saveText],
  );

  // ── 충돌 다이얼로그 액션 (§5) ─────────────────────────────────────────────
  // 비교 창은 늘 지금 화면 문항의 것이다(다른 문항의 거절은 보관함과 알림으로 간다). '내 내용'은 지금 칸의 글이다:
  // 창이 떠 있는 동안 칸은 readOnly 라 창이 보여 준 글과 보내는 글이 같다(CS-06)
  const conflictLoadServer = useCallback(() => {
    const c = conflict;
    if (!c) return;
    const s = c.session;
    const mine = liveDraft(c.field);
    const apply = (d: QuestionFull) => {
      setConflict(null);
      adoptServer(s, d, c.field);
      if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, c.field);
      if (isOnScreen(s)) setFieldStatus(saveFieldOf(c.field), '최신 내용을 불러왔습니다');
    };
    const allRecorded = mine === c.recorded;
    if (allRecorded && c.server.rowVersion >= s.rowVersion) {
      apply(c.server);
      return;
    }
    // 서버에 다녀와야 한다: 거절된 뒤 이어 쓴 글을 기록에 남기거나(R2-17), 창이 뜬 뒤 이 화면이 더 새 판을 알게 돼(다른 칸의
    // 저장 등) 지금 서버본을 다시 받는다. 끝날 때까지 창과 칸을 잠가 둔다: 그사이 쓴 글이 불러온 글에 덮이지 않게(R2-13)
    const loading: ConflictState = { ...c, busy: true, error: undefined };
    setConflict(loading);
    (allRecorded ? fetchQuestion(s.qid) : recordDiscarded(s, c.field, mine))
      .then((d) => {
        if (conflictRef.current === loading) apply(d); // 그사이 다른 문항으로 옮겼으면 글은 보관함에 있다
      })
      .catch((e) => {
        if (conflictRef.current !== loading) return;
        setConflict({ ...c, error: `최신 내용을 불러오지 못했습니다: ${apiErrorText(e)}` });
      });
  }, [conflict, liveDraft, setConflict, adoptServer, isOnScreen, setFieldStatus]);

  const conflictOverwrite = useCallback(() => {
    const c = conflict;
    if (!c) return;
    const s = c.session;
    const field = saveFieldOf(c.field);
    const mine = liveDraft(c.field);
    cancelPending(s, field); // 지금 칸의 글을 바로 보낸다
    setConflict({ ...c, busy: true, error: undefined });
    // 창에 보인 서버 글을 기준값으로 보낸다: 창을 보는 사이 또 바뀌었으면 다시 409 로 새 내용을 비교한다
    const body: QuestionPatch = {
      rowVersion: Math.max(c.server.rowVersion, s.rowVersion),
      [c.field]: mine === '' ? null : mine,
      ...(c.field === 'findingsText'
        ? { baseFindingsText: c.server.findingsText }
        : { baseAnswerPlain: c.server.answerPlain }),
    };
    patchQuestion(s.qid, body, { keepalive: true })
      .then((updated) => {
        s.base[c.field] = updated[c.field];
        s.sent[c.field] = [];
        delete s.unsaved[c.field];
        if (userIdRef.current != null) dropUnsaved(userIdRef.current, s.qid, c.field, updated[c.field]);
        if (conflictRef.current?.session === s) setConflict(null);
        adoptSaved(s, updated);
        if (isOnScreen(s)) setFieldStatus(field, sameText(liveDraft(c.field), mine) ? `내 내용으로 저장됨 ${nowHM()}` : null);
      })
      .catch((e) => {
        if (!isOnScreen(s)) {
          parkUnsaved(s, c.field, mine, unsavedReasonOf(e));
        } else if (e instanceof ConflictError) {
          // 그 사이 또 저장됨 — 서버본 갱신해 다시 비교
          setConflict({ ...c, server: e.server as QuestionFull, savedBy: textSaverOf(e), recorded: mine, error: undefined });
        } else {
          setConflict(null);
          s.unsaved[c.field] = unsavedReasonOf(e);
          if (s.unsaved[c.field] === 'auth') parkUnsaved(s, c.field, mine, 'auth');
          setFieldError(field, apiErrorText(e));
        }
      });
  }, [
    conflict,
    liveDraft,
    cancelPending,
    setConflict,
    adoptSaved,
    isOnScreen,
    setFieldStatus,
    setFieldError,
    parkUnsaved,
  ]);

  const conflictClose = useCallback(() => {
    const c = conflict;
    setConflict(null);
    if (!c) return;
    // 칸의 글과 기준값은 그대로다: 고치면 다시 저장해 서버가 다시 비교 창을 띄우고, 문항을 떠나면 보관함으로 간다.
    // 창이 떠 있던 사이에 걸린 저장은 버린다(닫자마자 창이 다시 뜨지 않게)
    cancelPending(c.session, saveFieldOf(c.field));
    setFieldStatus(
      saveFieldOf(c.field),
      '저장 안 됨: 충돌을 아직 해결하지 않았습니다. 내용을 고치면 다시 저장합니다.',
    );
  }, [conflict, setConflict, cancelPending, setFieldStatus]);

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
      }
    },
    ...chipKeyHandlers,
    // 비교 창이 떠 있는 동안은 화면 단축키를 끈다: 창 뒤에서 문항이 바뀌거나(j/k) 칩이 열리지 않게(CS-06, CS-07).
    // 창의 Esc 는 창이 직접 받는다
  }, conflict == null);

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
  // 다른 문항으로 옮기는 중: 새 문항을 받기 전까지 이전 문항이 보인다. 그동안 점수, 글 입력은 받지 않는다(EDIT-01)
  const switching = viewQid != null && q.id !== viewQid;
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
      title="근거자료를 새 창으로 떼어 냅니다. Ctrl을 누른 채 클릭하면 새 탭으로 엽니다."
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
                    onClick={onReviewedToggle}
                    disabled={switching}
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
                    title="지난 연도에서 근거 연결과 첨부를 물려받은 문항입니다. 지난 연도 문항을 열어 비교할 수 있습니다."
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
                    title="채점 방식: 바꾸면 선택과 점수가 지워지고, 화면에서 되살릴 수 없습니다"
                  >
                    {(['simple', 'composite', 'auto'] as const).map((m) => (
                      <option key={m} value={m}>
                        {SCORING_MODE_LABEL[m]}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {/* 단순 방식의 오류는 아래 점수 칸이 보인다. 합산, 자동에서도 채점 방식, 검토완료가 거절된 까닭을 보인다(V2-SCORING-04) */}
              {scoringMode !== 'simple' && scoreError && (
                <div className="score-status-row">
                  <span className="save-status is-error">{scoreError}</span>
                </div>
              )}
              {scoringMode !== 'simple' ? (
                <ScoringPanel
                  key={`${q.id}:${scoringMode}`}
                  ref={panelRef}
                  question={q}
                  canEdit={canEdit}
                  onQuestionChanged={onScoringChanged}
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
                  disabled={switching}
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
                  {draftChoice === 'na' && (truthy(q.allowNa) ? ', 합계에서 빠짐' : ', 이 문항에서는 고를 수 없음(다시 채점 필요)')}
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
                  {viewQid != null && !switching && (
                    <EvidenceSuggest
                      key={viewQid}
                      questionId={viewQid}
                      pane={pane}
                      onPick={onPickDoc}
                    />
                  )}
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
                    // 칸은 문항마다 새로 만든다. 같은 칸을 이어 쓰면, 포커스를 둔 채 옮길 때(뒤로 가기) 조합 중이던 한글의 마지막
                    // 음절이 새 문항의 글에 들어간다(V1-EDIT-03). 그 음절까지의 글은 이미 쓰던 문항의 초안에 있다
                    key={viewQid}
                    className="qd3-textarea"
                    rows={4}
                    value={findingsText}
                    // 비교 창이 떠 있는 동안은 고칠 수 없다: 창이 보여 준 '내 내용'과 덮어쓸 글이 같도록(CS-06)
                    readOnly={switching || conflict?.field === 'findingsText'}
                    autoFocus={!switching && findingsOpen && findingsText === ''}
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
                  to={`/rich/${pane.richDocId}?question=${q.id}`}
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
                  initialPage={pane.kind !== 'anchor' ? pane.page : undefined}
                  initialQuery={pane.kind !== 'anchor' ? pane.query : undefined}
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
              questionNo: conflict.session.questionNo,
              // 지금 칸의 글(창이 떠 있는 동안 칸은 고칠 수 없다). [덮어쓰기]가 보내는 글과 같다
              mine: conflict.field === 'answerPlain' ? answerText : findingsText,
              server:
                (conflict.field === 'answerPlain'
                  ? conflict.server.answerPlain
                  : conflict.server.findingsText) ?? '',
              serverMeta: `${
                (conflict.savedBy ? conflict.savedBy.name : conflict.server.updatedByName) ?? '다른 사용자'
              }, ${fmtDate(conflict.savedBy?.at ?? conflict.server.updatedAt)}`,
              sameAccount: user != null && conflict.savedBy?.id === user.id,
              serverChanged: !sameText(conflict.server[conflict.field], conflict.session.base[conflict.field]),
            } satisfies ConflictInfo
          }
          busy={conflict.busy}
          error={conflict.error}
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
