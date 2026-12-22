/**
 * 자유양식 근거문서 편집기 (설계서 §2 rich_doc, §4 #8)
 * - Tiptap 3: StarterKit + Table(Kit) + Image + FileHandler(붙여넣기/드롭 → 서버 업로드 → URL 노드).
 * - content_json(ProseMirror) 저장 + content_plain(editor.getText()) 투영. 자동저장(디바운스 1.2s, 409 처리).
 *   저장은 문항 화면과 같은 줄(saveQueue.ts)로 하나씩 보낸다: 로그아웃이나 탭 닫기는 기다리던 저장부터 보내고, 저장이 확인되지
 *   않은 채 화면을 떠난 내용은 탭 보관함(unsavedRichDocs.ts)에 남아 다시 열 때 되살아난다.
 * - 이미지는 내용주소 첨부(POST /api/attachments)로 업로드 — base64 금지.
 * - 연결된 문항 목록 표시. viewer 는 읽기 전용.
 * 경로: /rich/:id?question=:qid (편집. question 은 이 화면을 연 문항: 그 문항의 연도 근거를 고친다),
 *       /rich/new?question=:qid (즉시 생성 후 리다이렉트).
 */
import { FileHandler } from '@tiptap/extension-file-handler';
import { TableKit } from '@tiptap/extension-table';
import { EditorContent, useEditor, type Editor, type JSONContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ConflictError } from '../api';
import {
  createRichDoc,
  deleteRichDoc,
  linkedYearLabel,
  uploadAttachment,
  type RichDocFull,
  type RichDocLinkedQuestion,
  type RichDocSplit,
} from '../api-rich';
import { useAuth } from '../auth';
import {
  countExternalImagesInHtml,
  externalImagesNote,
  InternalImage,
  withoutExternalImages,
} from '../components/RichEditor/images';
import MenuBar from '../components/RichEditor/MenuBar';
import { openLinkSafely, sanitizeRichContent, stripPastedLinkAttrs } from '../components/RichEditor/sanitize';
import { cutOffByLeaving, enqueueSave, onFlushSaves } from '../saveQueue';
import { unsavedReasonOf } from '../unsavedDrafts';
import {
  dropUnsavedDoc,
  isStoredRichDoc,
  listUnsavedDocs,
  markUnsavedDoc,
  putUnsavedDoc,
  readRichDoc,
  sendRichDoc,
  settleUnsavedDoc,
  takeUnsavedDoc,
  usesDoc,
  type UnsavedRichDoc,
} from '../unsavedRichDocs';
import { errorMessage } from '../util';

const ALLOWED_IMAGE_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };
const AUTOSAVE_MS = 1200;

/** 문서 하나를 편집하는 동안의 저장 상태. 화면을 떠난 뒤 끝나는 저장은 제 문서의 판만 쓰고 지금 화면은 건드리지 않는다 */
interface DocSession {
  docId: number;
  /** 이 화면을 연 문항(?question=). 되살린 내용이면 그 내용을 고치던 연도의 문항 */
  questionId: number | null;
  /** 마지막으로 본 문서를 고치던 연도의 문항이 쓰고 있었는가 */
  linked: boolean;
  /** 다음 저장이 기준으로 삼을 판 */
  rowVersion: number;
}

/** 저장 줄의 이름: 같은 문서의 저장은 마지막 것이 앞 것을 대신한다 */
const saveSlot = (docId: number): string => `rich:${docId}`;

function nowHM(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 연결 문항이 둘 이상의 연도에 걸쳐 있으면 그 연도들(최근 연도 먼저) */
function linkedCycles(questions: RichDocLinkedQuestion[]): { cycleId: number; label: string; year: number | null }[] {
  const byId = new Map<number, { cycleId: number; label: string; year: number | null }>();
  for (const q of questions) {
    if (!byId.has(q.cycleId)) byId.set(q.cycleId, { cycleId: q.cycleId, label: linkedYearLabel(q), year: q.year });
  }
  return [...byId.values()].sort((a, b) => (b.year ?? -1) - (a.year ?? -1) || b.cycleId - a.cycleId);
}

/**
 * 고칠 연도(주기 id): 바라는 연도(이 화면을 연 문항의 연도, 또는 지금 고른 연도)의 문항이 이 문서를 쓰면 그 연도,
 * 아니면 서버 기본값(현재 연도, 없으면 연결된 가장 최근 연도)
 */
function editCycleFor(d: RichDocFull, preferred: number | null | undefined): number | null {
  return preferred != null && d.questions.some((q) => q.cycleId === preferred) ? preferred : (d.editCycleId ?? null);
}

const yearsOf = (qs: RichDocLinkedQuestion[]): string => linkedCycles(qs).map((c) => c.label).join(', ');

/** 저장이나 삭제가 '고른 연도의 문항이 이 문서를 더는 쓰지 않음'(409 reason edit_year_not_linked, R2-05)으로 거절된 상태 */
interface YearGone {
  note: string;
  /** 그 연도 문항이 지금 쓰는 근거를 보러 가는 링크 */
  links: SaveNotice['links'];
}

/**
 * 409 가 고른 연도의 연결이 사라진 것이면 그 안내, 보통의 충돌이면 null. seen 은 화면이 마지막으로 본 문서, questionId 는 그 연도
 * 문항이 거기 없을 때(되살린 내용) 열 문항
 */
function yearGoneOf(
  e: ConflictError,
  seen: RichDocFull | null,
  cycleId: number | null,
  action: 'update' | 'delete',
  questionId: number | null,
): YearGone | null {
  if (e.body?.reason !== 'edit_year_not_linked') return null;
  const questions = (seen?.questions ?? []).filter((q) => q.cycleId === cycleId);
  const first = questions[0];
  // 화면이 그 연도 문항을 본 적이 없으면 서버 문장을 그대로 쓴다
  const why = first
    ? `${linkedYearLabel(first)} 문항은 이제 이 문서를 근거로 쓰지 않습니다(그사이 다른 연도로 저장되어 문서가 나뉘었거나 연결이 풀렸습니다). ` +
      `다른 연도의 근거가 바뀌지 않도록 ${action === 'delete' ? '지우지' : '저장하지'} 않았습니다.`
    : typeof e.body.details === 'string'
      ? e.body.details
      : e.message;
  return {
    note: action === 'delete' ? why : `${why} 적은 내용이 필요하면 복사해 두고, 문항에서 지금 쓰는 문서를 열어 붙여 넣으세요.`,
    links: first || questionId == null ? questionLinks(questions) : [{ to: `/q/${questionId}`, label: '문항 열기' }],
  };
}

/** 저장은 했지만 알아야 할 일. 닫을 때까지 보인다 */
interface SaveNotice {
  text: string;
  links: { to: string; label: string }[];
}

/**
 * 저장 뒤에 알릴 일. 보이는 문항이 이 문서를 더는 쓰지 않거나, 이번 저장으로 다른 연도의 근거가 사본으로 나뉘었으면 그 안내
 * (어느 연도에 고치기 전 내용이 남았는지와 사본을 여는 링크), 없으면 null. before 는 저장하기 전에 화면이 본 연결 문항,
 * questionId 는 고치던 문항
 */
function noticeAfterSave(
  before: RichDocLinkedQuestion[],
  res: RichDocFull & { split?: RichDocSplit | null },
  questionId: number | null,
): SaveNotice | null {
  const moved = res.split?.questions ?? [];
  if (res.questions.length === 0) {
    const last = before.length > 0 ? before : moved;
    if (last.length === 0) return null; // 처음부터 어느 문항에도 연결하지 않은 문서
    return {
      text:
        '그사이 이 문서의 문항 연결이 모두 풀렸습니다. 적은 내용은 이 문서에 저장되지만 어느 문항에도 보이지 않습니다. ' +
        '계속 쓰려면 내용을 복사해 문항에서 새 자유형식 문서를 만들어 붙여 넣으세요.',
      links: questionLinks(last),
    };
  }
  const mine = before.find((q) => q.questionId === questionId);
  if (mine && !res.questions.some((q) => q.questionId === questionId)) {
    return {
      text:
        `그사이 ${mine.questionNo} 문항의 연결이 풀려, 적은 내용은 이 문서를 아직 쓰는 ${res.questions.map((q) => q.questionNo).join(', ')} ` +
        `문항의 근거에만 저장됐습니다. ${mine.questionNo} 문항에도 필요하면 내용을 복사해 그 문항에서 지금 쓰는 문서에 붙여 넣으세요.`,
      links: questionLinks([mine]),
    };
  }
  if (!res.split || moved.length === 0) return null;
  const kept = yearsOf(moved);
  return {
    text: `고친 내용은 ${yearsOf(res.questions)} 문항에만 적용했습니다. ${kept} 문항의 근거에는 고치기 전 내용이 사본으로 남았습니다.`,
    links: [{ to: `/rich/${res.split.copyId}?question=${moved[0]!.questionId}`, label: `${kept} 사본 열기` }],
  };
}

/** 문항 화면으로 가는 링크 (안내에서는 새 탭으로 연다: 이 화면의 글을 그대로 둔다) */
function questionLinks(qs: RichDocLinkedQuestion[]): SaveNotice['links'] {
  return qs.slice(0, 5).map((q) => ({ to: `/q/${q.questionId}`, label: `${linkedYearLabel(q)} ${q.questionNo} 열기` }));
}

function NoticeLinks({ links }: { links: SaveNotice['links'] }) {
  return links.map((l) => (
    <Fragment key={l.to}>
      {' '}
      <Link to={l.to} target="_blank" rel="noopener noreferrer">
        {l.label}
      </Link>
    </Fragment>
  ));
}

function parseContent(json: string): JSONContent {
  try {
    const parsed = JSON.parse(json) as JSONContent;
    if (parsed && typeof parsed === 'object' && parsed.type) return parsed;
  } catch {
    /* 손상 → 빈 문서 */
  }
  return EMPTY_DOC;
}

/** 서버 업로드 후 편집기에 URL 이미지 노드 삽입 (pos 지정 시 그 위치, 아니면 현재 선택) */
async function insertUploadedImage(
  editor: Editor,
  file: File,
  pos: number | null,
  onError: (m: string) => void,
): Promise<void> {
  if (!ALLOWED_IMAGE_MIME.includes(file.type)) {
    onError('PNG, JPEG, GIF, WebP 그림만 넣을 수 있습니다.');
    return;
  }
  try {
    const info = await uploadAttachment(file);
    if (pos != null) {
      editor.chain().insertContentAt(pos, { type: 'image', attrs: { src: info.url } }).focus().run();
    } else {
      editor.chain().focus().setImage({ src: info.url }).run();
    }
  } catch (e) {
    onError(errorMessage(e));
  }
}

export default function RichEditor() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const canEdit = user != null && user.role !== 'viewer';
  const isNew = id === 'new' || id == null;
  /** 이 화면을 연 문항(?question=). 이 문항의 연도 근거를 고친다(V6-VIEWER-01) */
  const questionParam = Number(search.get('question'));
  const originQid = Number.isInteger(questionParam) && questionParam > 0 ? questionParam : null;

  const [doc, setDoc] = useState<RichDocFull | null>(null);
  const [title, setTitle] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [imgError, setImgError] = useState<string | null>(null);
  /** 예전에 저장된 바깥 주소 그림을 빼고 열었다는 안내 */
  const [blockedNote, setBlockedNote] = useState<string | null>(null);
  const [conflict, setConflict] = useState<RichDocFull | null>(null);
  /** 충돌이 '고른 연도의 연결이 사라짐'이면 그 안내. 덮어쓰면 다른 연도의 근거가 바뀌므로 덮어쓰기를 내놓지 않는다(R2-05) */
  const [yearGone, setYearGone] = useState<YearGone | null>(null);
  const [notice, setNotice] = useState<SaveNotice | null>(null);
  /**
   * 이 화면을 연 문항이 이 문서를 더는 쓰지 않는다(그 문항 화면을 연 뒤 문서가 연도별로 나뉘었거나 연결이 풀렸다).
   * 남은 연도의 근거를 모르고 고치지 않게, 이 문서를 고치겠다고 고를 때까지 읽기 전용으로 둔다
   */
  const [originGone, setOriginGone] = useState(false);
  const editable = canEdit && !originGone;
  const [deleting, setDeleting] = useState(false);
  /**
   * 여러 연도 문항이 함께 쓰는 문서에서 고치거나 지울 연도(주기 id). 저장하면 다른 연도의 연결은 고치기 전 내용의
   * 사본으로 옮겨져 그 연도 근거는 바뀌지 않는다(서버 richdocs/service.ts splitOtherCycles)
   */
  const [editCycleId, setEditCycleId] = useState<number | null>(null);
  const editCycleRef = useRef<number | null>(null);
  editCycleRef.current = editCycleId;
  const docRef = useRef<RichDocFull | null>(null);
  docRef.current = doc;

  /** 편집기에 내용을 넣은 문서. 불러오는 중이면 null */
  const sessionRef = useRef<DocSession | null>(null);
  /** 저장이 확인되지 않은 고침이 있다 */
  const dirtyRef = useRef(false);
  /** 고칠 때마다 1 씩 는다: 저장이 끝났을 때 그 뒤에 더 고쳤는지 안다 */
  const editSeqRef = useRef(0);
  /** 불러왔지만 아직 편집기에 넣지 않은 문서. draft: 저장하지 못하고 보관해 둔 내용(서버의 내용 대신 넣고 다시 저장한다) */
  const loadedRef = useRef<{ session: DocSession; draft: UnsavedRichDoc | null } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const creatingRef = useRef(false); // /rich/new 중복 생성 방지(StrictMode)
  const imgErrRef = useRef<(m: string) => void>(() => {});
  const titleRef = useRef('');
  const conflictRef = useRef(false);
  imgErrRef.current = setImgError;
  titleRef.current = title;

  // ── Tiptap 편집기 (1회 생성) ──────────────────────────────────────────────
  const editor = useEditor({
    editable: false, // 로드 후 canEdit 로 갱신
    extensions: [
      // 링크는 openLinkSafely 가 noopener 로 연다(Tiptap 기본 열기는 새 창에 이 창을 넘긴다: AS-09)
      StarterKit.configure({ link: { openOnClick: false } }),
      TableKit.configure({ table: { resizable: true } }),
      InternalImage.configure({ inline: false, allowBase64: false }),
      FileHandler.configure({
        allowedMimeTypes: ALLOWED_IMAGE_MIME,
        onDrop: (currentEditor, files, pos) => {
          for (const f of files) void insertUploadedImage(currentEditor as Editor, f, pos, imgErrRef.current);
        },
        onPaste: (currentEditor, files) => {
          for (const f of files) void insertUploadedImage(currentEditor as Editor, f, null, imgErrRef.current);
        },
      }),
    ],
    editorProps: {
      // 웹 문서를 붙여 넣으면 바깥 주소 그림은 InternalImage 가 버린다: 몇 개를 넣지 않았는지 알린다.
      // 딸려 온 링크의 rel, class, target 은 지워 편집기 기본값으로 둔다(AS-09)
      transformPastedHTML: (html) => {
        const n = countExternalImagesInHtml(html);
        if (n > 0) imgErrRef.current(`바깥 주소의 그림 ${n}개는 넣지 않았습니다. 그림 파일을 내려받아 끌어다 놓아 주세요.`);
        return stripPastedLinkAttrs(html);
      },
      handleClick: (view, _pos, event) => openLinkSafely(view, event),
    },
    onUpdate: () => scheduleSave(),
  });

  /** 저장된 문서를 편집기에 넣는다. 예전에 들어간 바깥 주소 그림은 빼고 알린다 */
  const loadIntoEditor = useCallback(
    (json: string) => {
      if (!editor) return;
      const { doc: content, removed } = withoutExternalImages(sanitizeRichContent(parseContent(json)));
      editor.commands.setContent(content, { emitUpdate: false });
      setBlockedNote(removed > 0 ? externalImagesNote(removed, canEdit) : null);
    },
    [editor, canEdit],
  );

  // ── 자동저장 스케줄/실행 ───────────────────────────────────────────────────
  /** 지금 편집기에 있는 내용 */
  const draftOf = useCallback(
    (s: DocSession): UnsavedRichDoc | null => {
      if (!editor || !user) return null;
      const cycleId = editCycleRef.current;
      const ofYear = (docRef.current?.questions ?? []).filter((q) => q.cycleId === cycleId);
      return {
        userId: user.id,
        docId: s.docId,
        questionId: (ofYear.find((q) => q.questionId === s.questionId) ?? ofYear[0])?.questionId ?? s.questionId,
        title: titleRef.current.trim() || '제목 없음',
        contentJson: editor.getJSON(),
        contentPlain: editor.getText(),
        cycleId,
        linked: s.linked,
        rowVersion: s.rowVersion,
        reason: 'pending',
      };
    },
    [editor, user],
  );

  /** 저장 줄에서 차례가 온 저장 한 건. seq 는 내용을 뜰 때의 editSeqRef. 저장했는지를 돌려준다 */
  const sendDraft = useCallback(async (s: DocSession, d: UnsavedRichDoc, seq: number): Promise<boolean> => {
    const onScreen = () => sessionRef.current === s;
    // 앞 저장이 충돌했다: 안내에서 고를 때까지 보내지 않는다. 내용은 편집기에 있고, 화면을 떠나면 보관함으로 간다
    if (onScreen() && conflictRef.current) return false;
    try {
      const res = await sendRichDoc(d, s.rowVersion);
      s.rowVersion = res.rowVersion;
      if (!onScreen()) {
        settleUnsavedDoc(d, res);
        return true;
      }
      dropUnsavedDoc(d);
      s.linked = d.cycleId != null && usesDoc(res, d.cycleId); // 연결이 풀렸으면 아래에서 알린다
      const note = noticeAfterSave(docRef.current?.questions ?? [], res, d.questionId);
      if (note) setNotice(note); // 이미 보이는 안내는 닫을 때까지 둔다
      docRef.current = res;
      setDoc(res);
      if (editSeqRef.current !== seq) return true; // 그 뒤에 더 고쳤다: 저장됨은 그 저장이 적는다
      dirtyRef.current = false;
      setSaveStatus(`저장됨 ${nowHM()}`);
      setSaveError(null); // 앞 저장이 줄을 선 이 저장보다 늦게 실패했어도, 지금 내용은 저장됐다
      return true;
    } catch (e) {
      if (cutOffByLeaving(e)) return false; // 탭을 떠나느라 답을 듣지 못했다: 보관함에 있다
      if (!onScreen()) {
        // 떠난 뒤 거절됐다: 떠날 때 보관한 내용에 까닭을 적으면 알림이 뜬다. 그 뒤 편집기가 꺼내 갔으면 그 화면의 저장이 알린다
        markUnsavedDoc(d, unsavedReasonOf(e), s.rowVersion);
      } else if (e instanceof ConflictError) {
        conflictRef.current = true;
        setConflict(e.server as RichDocFull);
        setYearGone(yearGoneOf(e, docRef.current, d.cycleId, 'update', d.questionId));
        setSaveStatus('충돌: 확인이 필요합니다');
      } else {
        setSaveError(errorMessage(e));
        setSaveStatus(null);
      }
      return false;
    }
  }, []);

  /** 지금 내용을 저장 줄에 넣고, 저장했는지를 돌려준다. 내용은 여기서 떠 둔다: 화면이 사라진 뒤 차례가 와도 보낼 수 있다 */
  const saveNow = useCallback((): Promise<boolean> => {
    const s = sessionRef.current;
    const d = s && editable && !conflictRef.current ? draftOf(s) : null;
    if (!s || !d) return Promise.resolve(false);
    const seq = editSeqRef.current;
    setSaveStatus('저장 중…');
    setSaveError(null);
    return new Promise((resolve) => {
      enqueueSave(saveSlot(s.docId), async () => resolve(await sendDraft(s, d, seq)));
    });
  }, [editable, draftOf, sendDraft]);

  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  const scheduleSave = useCallback(() => {
    if (!editable || sessionRef.current == null) return;
    dirtyRef.current = true;
    editSeqRef.current += 1;
    if (conflictRef.current) return; // 충돌 안내에서 고른 뒤에 저장한다
    setSaveStatus('편집 중…');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void saveNowRef.current(), AUTOSAVE_MS);
  }, [editable]);

  /** 입력이 멈추길 기다리던 저장을 바로 줄에 넣는다 */
  const flush = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (dirtyRef.current) void saveNowRef.current();
  }, []);

  /** 저장이 확인되지 않은 내용을 보관함에 둔다. 저장되면 거둔다(sendDraft) */
  const park = useCallback(() => {
    const s = sessionRef.current;
    const d = s && dirtyRef.current ? draftOf(s) : null;
    if (d) putUnsavedDoc({ ...d, reason: conflictRef.current ? 'conflict' : 'pending' });
  }, [draftOf]);
  const parkRef = useRef(park);
  parkRef.current = park;

  // 로그아웃과 탭 닫기는 기다리던 저장을 저장 줄이 먼저 보낸다. 탭을 닫거나 새로 고칠 때는 답을 듣지 못하므로 보관함에도 둔다
  useEffect(() => {
    const onPageHide = () => parkRef.current();
    // 뒤로 가기 캐시에서 되살아난 화면: 내용이 그대로 있으니 보관분을 거두고, 끊겼을 수 있는 저장을 다시 보낸다
    const onPageShow = (e: PageTransitionEvent) => {
      const s = sessionRef.current;
      const d = e.persisted && s ? draftOf(s) : null;
      if (d) dropUnsavedDoc(d);
      if (e.persisted) flush();
    };
    const offFlush = onFlushSaves(flush);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      offFlush();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [flush, draftOf]);

  // ── /rich/new — 즉시 생성 후 리다이렉트 ────────────────────────────────────
  useEffect(() => {
    if (!isNew) return;
    if (!canEdit) {
      setLoadError('자유형식 문서를 만들 권한이 없습니다.');
      return;
    }
    if (creatingRef.current) return;
    creatingRef.current = true;
    createRichDoc({
      title: '제목 없음',
      contentJson: EMPTY_DOC,
      contentPlain: '',
      ...(originQid != null ? { questionId: originQid } : {}),
    })
      .then((res) => navigate(`/rich/${res.id}${originQid != null ? `?question=${originQid}` : ''}`, { replace: true }))
      .catch((e) => setLoadError(errorMessage(e)));
  }, [isNew, canEdit, originQid, navigate]);

  // ── 편집 문서 로드 ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (isNew) return;
    const docId = Number(id);
    if (!Number.isInteger(docId)) {
      setLoadError('문서 주소가 올바르지 않습니다.');
      return;
    }
    let alive = true;
    setLoadError(null);
    setDoc(null);
    conflictRef.current = false;
    dirtyRef.current = false;
    setConflict(null);
    setYearGone(null);
    setNotice(null);
    setOriginGone(false);
    readRichDoc(docId)
      .then((d) => {
        if (!alive) return;
        const origin = d.questions.find((q) => q.questionId === originQid);
        const unlinked = originQid != null && !origin;
        // 저장하지 못하고 보관해 둔 내용이 있으면 되살려 다시 저장한다. 서버의 문서가 이미 그 내용이면(답만 받지 못한 저장) 지금 판으로
        // 보낸다: 바뀌는 것은 없고, 아직 닿지 않은 앞 저장이 뒤늦게 이 내용을 덮지 못하게 된다
        const parked = canEdit && user ? takeUnsavedDoc(user.id, d.id) : null;
        const stored = parked != null && isStoredRichDoc(d, parked);
        const draft = stored && unlinked ? null : parked;
        const session = {
          docId: d.id,
          questionId: draft?.questionId ?? originQid,
          linked: draft?.linked ?? d.questions.length > 0,
          rowVersion: draft && !stored ? draft.rowVersion : d.rowVersion,
        };
        loadedRef.current = { session, draft };
        setDoc(d);
        setEditCycleId(draft ? draft.cycleId : editCycleFor(d, origin?.cycleId));
        // 되살릴 내용이 있으면 막지 않고 저장을 시도한다: 그 연도가 이 문서를 더는 쓰지 않으면 서버가 거절하고 까닭을 알린다
        setOriginGone(unlinked && !draft);
        setTitle(draft?.title ?? d.title);
        titleRef.current = draft?.title ?? d.title;
      })
      .catch((e) => {
        if (alive) setLoadError(errorMessage(e));
      });
    return () => {
      alive = false;
      // 화면을 떠나거나 다른 문서로 옮긴다(로그아웃 포함): 저장이 확인되지 않은 내용은 보관함에 두고 마저 보낸다
      parkRef.current();
      flush();
      sessionRef.current = null;
      if (loadedRef.current?.draft) putUnsavedDoc(loadedRef.current.draft); // 편집기에 넣기 전에 떠났다
      loadedRef.current = null;
    };
    // 계정과 권한은 이 화면이 열려 있는 동안 바뀌지 않는다(바뀌면 RequireAuth 가 화면을 치운다)
  }, [id, isNew, originQid, flush]);

  // ── 편집기에 내용 주입 (doc + editor 준비 시 1회) ───────────────────────────
  useEffect(() => {
    const loaded = loadedRef.current;
    if (!editor || !doc || !loaded) return;
    loadedRef.current = null;
    const { session, draft } = loaded;
    loadIntoEditor(draft ? JSON.stringify(draft.contentJson) : doc.contentJson);
    editor.setEditable(editable, false);
    sessionRef.current = session;
    dirtyRef.current = draft != null;
    if (draft) void saveNowRef.current(); // 그사이 다른 사용자가 고쳤으면 409 로 충돌 안내가 뜬다
  }, [editor, doc, editable, loadIntoEditor]);

  // 편집 가능 상태 동기화(권한 변경, 읽기 전용으로 연 문서를 고치기로 함). update 이벤트는 내지 않는다: 내면 고친 것이
  // 없어도 자동 저장이 걸린다
  useEffect(() => {
    if (editor) editor.setEditable(editable, false);
  }, [editor, editable]);

  // ── 충돌 처리 ───────────────────────────────────────────────────────────────
  const conflictLoadServer = useCallback(() => {
    const s = sessionRef.current;
    if (!editor || !conflict || !s) return;
    loadIntoEditor(conflict.contentJson);
    setTitle(conflict.title);
    titleRef.current = conflict.title;
    s.rowVersion = conflict.rowVersion;
    s.linked = conflict.questions.length > 0;
    setDoc(conflict);
    setEditCycleId(editCycleFor(conflict, editCycleRef.current));
    conflictRef.current = false;
    dirtyRef.current = false;
    setConflict(null);
    setYearGone(null);
    setSaveStatus('다른 사용자가 저장한 내용을 불러왔습니다');
  }, [editor, conflict, loadIntoEditor]);

  const conflictOverwrite = useCallback(() => {
    const s = sessionRef.current;
    if (!conflict || yearGone || !s) return;
    s.rowVersion = conflict.rowVersion;
    conflictRef.current = false;
    dirtyRef.current = true;
    setConflict(null);
    void saveNowRef.current();
  }, [conflict, yearGone]);

  // ── 제목 변경 ───────────────────────────────────────────────────────────────
  const onTitleChange = (v: string) => {
    setTitle(v);
    titleRef.current = v;
    scheduleSave();
  };

  // ── 삭제 ────────────────────────────────────────────────────────────────────
  // 화면이 본 rowVersion 과 연결 문항 목록, 지울 연도를 함께 보낸다. 그사이 다른 사용자가 제목, 내용, 연결을 바꿨으면 서버가 409 로
  // 거절하고(ANC-07), 화면은 최신 제목과 연결 문항을 보인 뒤 다시 묻는다
  const onDelete = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    // 남은 편집을 먼저 저장해 화면과 서버를 맞춘다. 저장하지 못했으면 지우지 않는다: 지우면 고친 내용까지 잃는다
    const saved = !dirtyRef.current || (await saveNowRef.current());
    if (sessionRef.current !== s) return; // 저장하는 사이 화면을 떠났거나 다른 문서를 열었다
    if (!saved) {
      if (conflictRef.current) setSaveStatus('삭제하지 않았습니다: 충돌을 먼저 정리해 주세요');
      else setSaveError((why) => `삭제하지 않았습니다: 고친 내용을 먼저 저장하지 못했습니다. ${why ?? ''}`);
      return;
    }
    const cur = docRef.current;
    if (!cur || conflictRef.current) return;
    const cycles = linkedCycles(cur.questions);
    const shared = cycles.length > 1;
    const target = editCycleRef.current ?? cur.editCycleId ?? null; // 어느 문항에도 이어지지 않은 문서는 null
    const affected = shared ? cur.questions.filter((q) => q.cycleId === target) : cur.questions;
    const kept = shared ? cur.questions.filter((q) => q.cycleId !== target) : [];
    const list = (qs: RichDocLinkedQuestion[]) =>
      qs
        .slice(0, 10)
        .map((q) => `${linkedYearLabel(q)} ${q.questionNo}`)
        .join(', ') + (qs.length > 10 ? ` 외 ${qs.length - 10}개` : '');
    const lines = [`자유형식 문서 「${cur.title}」을(를) 삭제할까요?`];
    lines.push(affected.length > 0 ? `연결된 문항 ${affected.length}개의 근거에서 제거됩니다: ${list(affected)}` : '연결된 문항은 없습니다.');
    if (kept.length > 0) lines.push(`다른 연도 문항 ${kept.length}개(${list(kept)})의 근거에는 지금 내용이 사본으로 남습니다.`);
    if (!window.confirm(lines.join('\n'))) return;
    setDeleting(true);
    try {
      await deleteRichDoc(cur.id, {
        rowVersion: s.rowVersion,
        questionIds: cur.questions.map((q) => q.questionId),
        cycleId: target,
      });
      sessionRef.current = null; // 지운 문서에는 더 저장하지 않는다(보관도 하지 않는다)
      const firstQ = affected[0] ?? cur.questions[0];
      navigate(firstQ ? `/q/${firstQ.questionId}` : '/', { replace: true });
    } catch (e) {
      setDeleting(false);
      if (e instanceof ConflictError && e.server) {
        const server = e.server as RichDocFull;
        const gone = yearGoneOf(e, docRef.current, target, 'delete', s.questionId);
        if (gone || server.rowVersion !== s.rowVersion) {
          // 다른 사용자가 내용이나 제목을 고쳤다: 저장 충돌과 같은 안내로 최신본을 고르게 한다
          conflictRef.current = true;
          setConflict(server);
          setYearGone(gone);
          setSaveStatus('충돌: 확인이 필요합니다');
        } else {
          setDoc(server);
          setEditCycleId(editCycleFor(server, target));
        }
        setSaveError(
          '삭제하지 않았습니다: 그사이 다른 사용자가 문서 제목, 내용 또는 연결된 문항을 바꿨습니다. 바뀐 내용을 확인한 뒤 다시 삭제하세요.',
        );
        return;
      }
      setSaveError(`삭제하지 못했습니다: ${errorMessage(e)}`);
    }
  }, [navigate]);

  const onManualSave = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    void saveNowRef.current();
  }, []);

  // ── 렌더 ────────────────────────────────────────────────────────────────────
  if (loadError) {
    // 문서가 그사이 지워졌으면 되살릴 곳이 없다: 저장하지 못한 글을 보여 주어 복사할 수 있게 한다
    const left = user ? listUnsavedDocs(user.id).find((d) => d.docId === Number(id)) : undefined;
    return (
      <div className="re-page">
        <p className="page-status is-error">{loadError}</p>
        {left && (
          <div className="card">
            <h2 className="card-title">저장하지 못한 내용: {left.title}</h2>
            <p className="dim">이 문서를 열 수 없어 되살리지 못했습니다. 필요하면 복사해 두세요.</p>
            <div className="prose">{left.contentPlain}</div>
          </div>
        )}
        <button type="button" className="btn" onClick={() => navigate(-1)}>
          ← 돌아가기
        </button>
      </div>
    );
  }
  if (isNew) {
    return <div className="re-page"><p className="page-status">새 자유형식 문서 만드는 중…</p></div>;
  }

  return (
    <div className="re-page">
      <div className="re-head">
        <button type="button" className="btn btn-ghost re-back" onClick={() => navigate(-1)}>
          ← 돌아가기
        </button>
        <input
          className="re-title-input"
          type="text"
          value={title}
          placeholder="문서 제목"
          disabled={!editable}
          onChange={(e) => onTitleChange(e.target.value)}
          aria-label="문서 제목"
        />
        <span className={'save-status' + (saveError ? ' is-error' : '')}>
          {saveError ?? saveStatus ?? (editable ? '자동 저장' : '읽기 전용')}
        </span>
        {canEdit && (
          <>
            <button type="button" className="btn re-save-btn" onClick={onManualSave} disabled={!!conflict || originGone}>
              저장
            </button>
            <button
              type="button"
              className="btn btn-ghost re-del-btn"
              onClick={() => void onDelete()}
              disabled={deleting || doc == null || originGone}
            >
              삭제…
            </button>
          </>
        )}
      </div>

      {imgError && (
        <div className="re-banner is-error" role="alert">
          그림 삽입 실패: {imgError}
          <button type="button" className="btn btn-ghost re-banner-x" onClick={() => setImgError(null)}>
            닫기
          </button>
        </div>
      )}

      {blockedNote && (
        <div className="re-banner is-warn" role="status">
          {blockedNote}
          <button type="button" className="btn btn-ghost re-banner-x" onClick={() => setBlockedNote(null)}>
            닫기
          </button>
        </div>
      )}

      {originGone && canEdit && doc && (
        <div className="re-banner is-warn re-origin-gone" role="alert">
          <span>
            이 화면을 연 문항은 이제 이 문서를 근거로 쓰지 않습니다(그사이 다른 연도로 저장되어 문서가 나뉘었거나 연결이 풀렸습니다).
            그 문항의 근거를 고치려면 문항을 다시 열어 지금 쓰는 문서를 여세요.
          </span>
          <Link className="btn re-banner-btn" to={`/q/${originQid}`}>
            문항 다시 열기
          </Link>
          <button type="button" className="btn re-banner-btn" onClick={() => setOriginGone(false)}>
            이 문서 고치기({doc.questions.length > 0 ? `${yearsOf(doc.questions)} 문항의 문서` : '연결된 문항 없음'})
          </button>
        </div>
      )}

      {conflict && (
        <div className="re-banner is-warn re-conflict" role="alert">
          {yearGone ? (
            <span>
              {yearGone.note}
              <NoticeLinks links={yearGone.links} />
            </span>
          ) : (
            <span>
              다른 사용자가 먼저 저장했습니다
              {conflict.updatedByName ? `(${conflict.updatedByName})` : ''}. 어떻게 할까요?
            </span>
          )}
          <button type="button" className="btn re-banner-btn" onClick={conflictLoadServer}>
            다른 사용자가 저장한 내용 불러오기
            {yearGone && conflict.questions.length > 0
              ? `(${yearsOf(conflict.questions)} 문항의 문서)`
              : ''}
          </button>
          {!yearGone && (
            <button type="button" className="btn re-banner-btn" onClick={conflictOverwrite}>
              내 내용으로 덮어쓰기
            </button>
          )}
        </div>
      )}

      {doc && editable && !conflict && linkedCycles(doc.questions).length > 1 && (
        <div className="re-banner is-warn re-shared-years" role="status">
          <span>
            이 문서는 {yearsOf(doc.questions)} 문항이 함께 씁니다. 고치거나 지우면{' '}
          </span>
          <select
            className="re-year-select"
            aria-label="고칠 연도"
            value={editCycleId ?? doc.editCycleId ?? ''}
            onChange={(e) => setEditCycleId(Number(e.target.value))}
          >
            {linkedCycles(doc.questions).map((c) => (
              <option key={c.cycleId} value={c.cycleId}>
                {c.label}
              </option>
            ))}
          </select>
          <span> 문항에만 적용되고, 다른 연도 문항의 근거에는 지금 내용이 사본으로 남습니다.</span>
        </div>
      )}

      {canEdit && editor && (
        <MenuBar
          editor={editor}
          disabled={!!conflict || originGone}
          onInsertImageFile={(f) => void insertUploadedImage(editor, f, null, setImgError)}
        />
      )}

      <div className={'re-editor-wrap' + (editable ? '' : ' is-readonly')}>
        <EditorContent editor={editor} className="re-editor" />
      </div>

      {doc && (
        <div className="re-linked">
          <h2 className="card-title">연결된 문항({doc.questions.length})</h2>
          {doc.questions.length === 0 ? (
            <p className="dim">
              아직 연결된 문항이 없습니다.
            </p>
          ) : (
            <ul className="re-linked-list">
              {doc.questions.map((q) => (
                <li key={q.questionId}>
                  <Link to={`/q/${q.questionId}`} className="re-linked-item">
                    <span className="badge re-linked-year">{linkedYearLabel(q)}</span>
                    <span className="re-linked-no">{q.questionNo}</span>
                    <span className="dim">{q.categoryCode}</span>
                    {q.note ? <span className="re-linked-note">{q.note}</span> : null}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 저장 뒤 안내: 글을 쓰는 자리가 밀리지 않게 화면 아래에 띄우고, 닫을 때까지 둔다 */}
      {notice && (
        <div className="re-notice" role="status">
          <span>
            {notice.text}
            <NoticeLinks links={notice.links} />
          </span>
          <button type="button" className="btn btn-ghost re-banner-x" onClick={() => setNotice(null)}>
            닫기
          </button>
        </div>
      )}
    </div>
  );
}
