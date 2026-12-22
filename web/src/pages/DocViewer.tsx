/**
 * 문서 뷰어 /docs/:id (설계서 §3.3 역방향 화면, §4 #7)
 * - 현재 판본 뷰어(mode='view') + 우측 레일(페이지순 앵커 색인 — 클릭 시 펄스)
 * - 판본 드롭다운(과거 판본을 당시 앵커 그대로 열람) + ?hl=anchorId 딥링크 + ?v= ?page=
 * - 매핑 모드 토글 M: 문항 퀵피커로 대상 지정 → 드래그 매핑(현재 판본에서만)
 * - 배지 [열기] → /q/:id 네비게이션 (Phase 2 에서 인라인 교체로 대체 가능하도록
 *   onBadgeOpenQuestion 콜백으로 구현)
 * - 판본 원본 형식(fileKind)마다 뷰어가 다르다(DocPane: PDF 는 PdfViewerPane, Word, Excel 등은
 *   OfficeViewerPane, 그림은 ImageViewerPane). ?q= 는 Office 뷰어가 처음 열 때 찾아 깜빡일 검색어(통합 검색, 근거 추천에서 옴).
 * - 그림 버전은 글자가 없어 근거 연결 모드에서 드래그 대신 [이 그림 연결]로 그림 전체를 잇는다.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ApiError,
  docDisplayTitle,
  fetchDoc,
  fetchDocs,
  fetchVersionAnchors,
  versionDownloadUrl,
  type AnchorInfo,
  type DocDetailResponse,
} from '../api';
import { docSourceFileUrl, uploadDocSourceFile } from '../api-phase2';
import { useAuth } from '../auth';
import { errorMessage, truthy } from '../util';
import DocPane from '../office/DocPane';
import { orderLinkedQuestions, questionYearLabel } from '../office/linkedQuestions';
import { FILE_KIND_LABEL, pageRefLabel } from '../office/pageLabel';
import type { MapTargetQuestion, RelocateTarget } from '../pdf/PdfViewerPane';
import QuestionPicker from '../pdf/QuestionPicker';

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable;
}

function snip(s: string | null | undefined, n: number): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function parsePageParam(sp: URLSearchParams): number | undefined {
  const p = Number(sp.get('page'));
  return Number.isFinite(p) && p >= 1 ? p : undefined;
}

/** ?q= 검색어 (앞뒤 공백 제거, 비면 없음) */
function parseQueryParam(sp: URLSearchParams): string | undefined {
  const q = sp.get('q')?.trim();
  return q ? q : undefined;
}

/** ?hl= 앵커 id (양수가 아니면 없음) */
function parseHlParam(sp: URLSearchParams): number | null {
  const hl = Number(sp.get('hl'));
  return Number.isFinite(hl) && hl > 0 ? hl : null;
}

/** 편집용 원본으로 받는 형식 (서버 routes/docs.ts SOURCE_EXT 와 같다) */
const SOURCE_ACCEPT = '.hwp,.hwpx,.doc,.docx,.xls,.xlsx,.ppt,.pptx';

/** 서버가 준 이유 문장(409 도 서버 문장을 쓴다) */
function apiDetailText(e: unknown): string {
  if (e instanceof ApiError && typeof e.body?.details === 'string') return e.body.details;
  return errorMessage(e);
}

function anchorStatusChip(status: string): { label: string; cls: string } | null {
  if (status === 'needs_review') return { label: '확인 필요', cls: 'badge-recheck' };
  if (status === 'unresolved') return { label: '위치 못 찾음', cls: 'badge-recheck' };
  if (status === 'resolved_fuzzy') return { label: '확인 필요', cls: 'badge-mod' };
  return null;
}

export default function DocViewer() {
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const canEdit = user != null && user.role !== 'viewer';
  const isAdmin = user?.role === 'admin';

  const [detail, setDetail] = useState<DocDetailResponse | null>(null);
  const [currentVid, setCurrentVid] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selVid, setSelVid] = useState<number | null>(null);

  const [railAnchors, setRailAnchors] = useState<AnchorInfo[] | null>(null);
  const [railError, setRailError] = useState<string | null>(null);

  const [mapMode, setMapMode] = useState(false);
  const [mapTarget, setMapTarget] = useState<MapTargetQuestion | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  /** 확인 필요 근거의 새 위치 지정 중인 근거 (ANC-02). 연결 모드와 함께 켜지지 않는다 */
  const [relocate, setRelocate] = useState<RelocateTarget | null>(null);

  const [focusId, setFocusId] = useState<number | null>(null);
  /** ?hl= 을 이미 적용한 이동(location). 같은 주소로 다시 와도 이동마다 새 값이라 다시 적용된다 */
  const hlAppliedRef = useRef<unknown>(null);
  /** 지금 화면의 문서와 버전: 늦게 온 응답이 다른 문서나 버전의 화면을 덮지 않게 비교한다 */
  const docIdRef = useRef(id);
  docIdRef.current = id;
  const selVidRef = useRef(selVid);
  selVidRef.current = selVid;
  const railSeqRef = useRef(0);
  /** 편집용 원본 첨부, 교체 (현재 PDF 버전만. 교체는 관리자: 설계서 §5 '판본 교체') */
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceMsg, setSourceMsg] = useState<{ text: string; error: boolean } | null>(null);
  /** ?page= 이동 상태: epoch 이 바뀌면 뷰어를 다시 열어 그 페이지로 이동한다.
   *  query 는 ?q= 검색어: Office 뷰어가 열 때 찾아 깜빡인다(PDF 뷰어는 쓰지 않음). */
  const [pageNav, setPageNav] = useState<{
    page: number | undefined;
    query: string | undefined;
    epoch: number;
  }>(() => ({
    page: parsePageParam(searchParams),
    query: parseQueryParam(searchParams),
    epoch: 0,
  }));
  const lastPageParamRef = useRef<number | undefined>(pageNav.page);
  const lastQueryParamRef = useRef<string | undefined>(pageNav.query);

  // ── 문서 상세 + 현재판본 판별 (docs 목록의 currentVersion 이 1차 근거) ─────
  useEffect(() => {
    if (!id) return;
    let alive = true;
    setDetail(null);
    setLoadError(null);
    setSelVid(null);
    setCurrentVid(null);
    // 앞 문서 레일에서 고른 앵커는 새 문서와 무관하다(새 문서의 ?hl= 은 레일을 받은 뒤 아래에서 적용)
    setFocusId(null);
    Promise.all([fetchDoc(id), fetchDocs().catch(() => null)])
      .then(([det, docsRes]) => {
        if (!alive) return;
        setDetail(det);
        const fromList = docsRes?.docs.find((d) => d.id === det.doc.id)?.currentVersion?.id;
        const fromDetail =
          det.doc.currentVersionId ??
          det.versions.find((v) => truthy(v.isCurrent as 0 | 1 | undefined) || v.status === 'current')
            ?.id;
        const cur = fromList ?? fromDetail ?? det.versions[0]?.id ?? null;
        setCurrentVid(cur);
        // ?v= 딥링크가 유효하면 그 판본, 아니면 현재 판본
        const vParam = Number(searchParams.get('v'));
        const validV =
          Number.isFinite(vParam) && det.versions.some((v) => v.id === vParam) ? vParam : null;
        setSelVid(validV ?? cur);
      })
      .catch((e) => {
        if (alive) setLoadError(errorMessage(e));
      });
    return () => {
      alive = false;
    };
    // searchParams 는 초기 딥링크만 사용 — id 변경 시에만 재실행
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // ── URL 파라미터 변화에 반응 (이미 열려 있는 문서로의 재이동 — 통합 검색 등) ──
  // 같은 문서가 열린 채 ?page= 가 새 값으로 바뀌면 뷰어를 그 페이지로 다시 연다.
  // ?q= 도 같다: 새 검색어가 오면 뷰어를 다시 열어 그 검색어를 찾게 한다.
  // 값이 지워지기만 했으면 다시 열지는 않고 기억만 지운다: 뒤에 뷰어를 새로 열 때(다른 문서로 옮기거나
  // URL 로 판본이 바뀔 때) 옛 쪽과 검색어가 따라가지 않게 한다.
  // ?v= 가 유효한 다른 판본으로 바뀌면 판본을 전환한다(판본 전환과 같은 재마운트 경로).
  useEffect(() => {
    const p = parsePageParam(searchParams);
    const qv = parseQueryParam(searchParams);
    const pageChanged = p !== lastPageParamRef.current;
    const queryChanged = qv !== lastQueryParamRef.current;
    if (pageChanged || queryChanged) {
      lastPageParamRef.current = p;
      lastQueryParamRef.current = qv;
      const reopen = (pageChanged && p != null) || (queryChanged && qv != null);
      setPageNav((prev) => ({ page: p, query: qv, epoch: reopen ? prev.epoch + 1 : prev.epoch }));
      // 레일에서 고른 앵커(focusId)가 남아 있으면 다시 연 뷰어가 그 앵커로 먼저 가서 새 쪽 이동과
      // 검색어 위치를 덮는다. 새 URL 이 ?hl= 로 앵커를 직접 가리킬 때만 그 앵커를 따르고, 아니면 비운다.
      if (reopen) setFocusId(parseHlParam(searchParams));
    }
    if (detail) {
      const vParam = Number(searchParams.get('v'));
      if (Number.isFinite(vParam) && detail.versions.some((v) => v.id === vParam)) {
        setSelVid((cur) => (cur === vParam ? cur : vParam));
      }
    }
  }, [searchParams, detail]);

  // ── 우측 레일 앵커 색인 ────────────────────────────────────────────────────
  const reloadRail = useCallback(() => {
    // 앞 버전의 뷰어가 저장을 마치고 늦게 부른 갱신은 지금 버전의 목록과 무관하다
    if (selVid == null || selVidRef.current !== selVid) return;
    setRailError(null);
    const seq = ++railSeqRef.current;
    const isLatest = () => selVidRef.current === selVid && railSeqRef.current === seq;
    fetchVersionAnchors(selVid)
      .then((r) => {
        if (isLatest()) setRailAnchors(r.anchors ?? []);
      })
      .catch((e) => {
        if (isLatest()) setRailError(errorMessage(e));
      });
  }, [selVid]);

  useEffect(() => {
    setRailAnchors(null);
    reloadRail();
  }, [reloadRail]);

  // 새 위치 지정은 시작한 문서와 버전의 것이다. 통합 검색이나 주소로 다른 문서, 버전으로 옮기면 끝낸다
  useEffect(() => {
    setRelocate(null);
  }, [id, selVid]);

  const sortedRail = useMemo(() => {
    if (!railAnchors) return null;
    return [...railAnchors].sort(
      (a, b) => (a.pageStart ?? Number.MAX_SAFE_INTEGER) - (b.pageStart ?? Number.MAX_SAFE_INTEGER),
    );
  }, [railAnchors]);
  /** 이 버전의 근거에 여러 연도의 문항이 걸려 있으면 레일의 문항 번호에 연도를 붙인다(이월된 문항은 번호가 같다) */
  const railMultiYear = useMemo(() => {
    const cycles = new Set<string>();
    for (const a of railAnchors ?? []) for (const q of a.questions) cycles.add(String(q.cycleId ?? q.year ?? ''));
    return cycles.size > 1;
  }, [railAnchors]);

  // ── ?hl= 딥링크: 이동할 때마다 1회 포커스 (처음 열 때, 열린 문서에서 통합 검색으로 다른 발췌를 고를 때, 레일 클릭) ──
  // 그 앵커가 아직 목록에 없으면(다른 버전으로 옮기는 중) 새 목록이 온 뒤 적용한다
  useEffect(() => {
    if (hlAppliedRef.current === location || !sortedRail) return;
    const hl = parseHlParam(searchParams);
    if (hl == null || !sortedRail.some((a) => a.anchorId === hl)) return;
    hlAppliedRef.current = location;
    // 같은 앵커를 다시 골라도 다시 펄스되도록 null → id 2단계 갱신
    setFocusId(null);
    window.requestAnimationFrame(() => setFocusId(hl));
  }, [sortedRail, location, searchParams]);

  const jumpTo = useCallback(
    (anchorId: number) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('hl', String(anchorId));
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // ── 매핑 모드 (M 토글 · Esc 종료) ─────────────────────────────────────────
  const isCurrentSelected = selVid != null && selVid === currentVid;

  const toggleMapMode = useCallback(() => {
    if (!canEdit || !isCurrentSelected) return;
    if (mapMode) {
      setMapMode(false);
      return;
    }
    setRelocate(null);
    if (mapTarget) setMapMode(true);
    else setPickerOpen(true);
  }, [canEdit, isCurrentSelected, mapMode, mapTarget]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleMapMode();
      } else if (e.key === 'Escape') {
        // 페인이 선택/팝오버를 소비하면(캡처 stopPropagation) 여기 도달하지 않음
        if (pickerOpen) setPickerOpen(false);
        else if (mapMode) setMapMode(false);
        else if (relocate) setRelocate(null);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [toggleMapMode, pickerOpen, mapMode, relocate]);

  const changeVersion = (vid: number) => {
    setSelVid(vid);
    setSourceMsg(null);
    setRelocate(null);
    setMapMode(false);
    setFocusId(null);
    // 판본을 바꾸면 이전의 페이지 이동 지정과 검색어는 잊는다 (새 판본을 첫 페이지부터)
    setPageNav((prev) => ({ page: undefined, query: undefined, epoch: prev.epoch }));
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('v', String(vid));
        next.delete('hl');
        next.delete('page');
        next.delete('q');
        return next;
      },
      { replace: true },
    );
  };

  // ── 렌더 ──────────────────────────────────────────────────────────────────
  if (loadError) {
    return (
      <div className="error-card">
        <p>{loadError}</p>
        <Link className="btn" to="/docs">
          근거자료 라이브러리로
        </Link>
      </div>
    );
  }
  if (!detail || selVid == null) {
    return <div className="page-status">문서 불러오는 중…</div>;
  }

  const selVersion = detail.versions.find((v) => v.id === selVid);

  /** 새 위치 지정을 마쳤다: 레일과 '위치 확인 필요 N건' 배지를 다시 받는다 */
  const onRelocated = () => {
    // 저장을 기다리는 사이 다른 근거의 지정을 시작했으면 그것은 그대로 둔다
    setRelocate((cur) => (cur === relocate ? null : cur));
    if (id && docIdRef.current === id) {
      fetchDoc(id)
        .then((det) => {
          if (docIdRef.current === id) setDetail(det);
        })
        .catch(() => {
          // 배지 숫자만 늦게 바뀐다(레일은 onLinked 로 이미 다시 받았다)
        });
    }
  };

  /** 현재 PDF 버전에 편집용 원본을 붙이거나(편집자) 바꾼다(관리자). 바꿀 때는 화면이 본 원본을 함께 보낸다 */
  const onSourcePicked = async (picked: File | null) => {
    if (!picked || !selVersion || sourceBusy) return;
    const replacing = !!selVersion.sourceName;
    if (
      replacing &&
      !window.confirm(
        `이 버전의 편집용 원본 '${selVersion.sourceName}'을(를) '${picked.name}'(으)로 바꿀까요?\n이전 원본은 변경 이력과 백업에 남습니다.`,
      )
    ) {
      if (sourceInputRef.current) sourceInputRef.current.value = '';
      return;
    }
    setSourceBusy(true);
    setSourceMsg(null);
    try {
      await uploadDocSourceFile(
        selVersion.id,
        picked,
        replacing ? { replace: true, expectedSha256: selVersion.sourceSha256 ?? null } : {},
      );
      setSourceMsg({
        text: replacing ? `편집용 원본을 '${picked.name}'(으)로 바꿨습니다.` : `편집용 원본 '${picked.name}'을(를) 붙였습니다.`,
        error: false,
      });
      if (id) {
        const det = await fetchDoc(id);
        if (docIdRef.current === id) setDetail(det);
      }
    } catch (e) {
      setSourceMsg({ text: `원본 ${replacing ? '교체' : '첨부'} 실패: ${apiDetailText(e)}`, error: true });
    } finally {
      setSourceBusy(false);
      if (sourceInputRef.current) sourceInputRef.current.value = '';
    }
  };
  const paneMode: 'view' | 'map' = mapMode && mapTarget && isCurrentSelected ? 'map' : 'view';
  /** 선택 판본의 원본 형식 (없으면 pdf 로 본다: 구 서버 응답) */
  const fileKind = selVersion?.fileKind;
  const isPdfKind = fileKind == null || fileKind === 'pdf';
  const isImageKind = fileKind === 'image';
  /** PDF 가 아닌 판본의 추출 안내 문구(서버 textWarning 문자열, 없으면 null) */
  const nonPdfTextWarning =
    typeof selVersion?.textWarning === 'string' && selVersion.textWarning.trim() !== ''
      ? selVersion.textWarning.trim()
      : null;

  return (
    <div className="docv-page">
      <div className="docv-head">
        <div className="docv-head-main">
          <span className="q-crumb">
            <Link to="/docs">근거자료</Link>
            <span className="crumb-sep">›</span>
          </span>
          <h1 className="docv-title">{docDisplayTitle(detail.doc)}</h1>
          <select
            className="docv-version"
            value={selVid}
            onChange={(e) => changeVersion(Number(e.target.value))}
            aria-label="버전 선택"
          >
            {detail.versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.versionLabel}
                {v.year != null ? `, ${v.year}년` : ''}
                {/* 한글 뒤 괄호는 붙이고, 연도 없이 'v1' 같은 이름 뒤에서는 한 칸 띄운다 */}
                {v.id === currentVid ? (v.year != null || /[가-힣]$/.test(v.versionLabel) ? '(현재)' : ' (현재)') : ''}
              </option>
            ))}
          </select>
          <span className="badge badge-basic" title="이 버전의 원본 파일 형식">
            {FILE_KIND_LABEL[fileKind ?? 'pdf']}
          </span>
          {!isCurrentSelected && <span className="badge badge-mod">이전 버전(보기만 가능)</span>}
          {isPdfKind &&
            truthy(
              typeof selVersion?.textWarning === 'string'
                ? 1
                : (selVersion?.textWarning as 0 | 1 | undefined),
            ) && <span className="badge badge-mod">스캔으로 추정되는 쪽 있음</span>}
          {/* PDF 가 아닌 판본: 서버가 남긴 추출 안내(글자를 못 찾음, 상한에 걸려 앞부분만 색인) 원문을 배지 풀이(title)로 */}
          {!isPdfKind && nonPdfTextWarning && (
            <span className="badge badge-mod" title={nonPdfTextWarning}>
              글자 추출 안내
            </span>
          )}
          {detail.needsReviewCount > 0 && (
            <span className="badge badge-recheck">위치 확인 필요 {detail.needsReviewCount}건</span>
          )}
        </div>
        <div className="docv-head-actions">
          {selVersion && !isPdfKind ? (
            // PDF 외 판본은 올린 파일 자체가 원본이다: 늘 내려받기를 보인다(서버는 PDF 가 아닌 원본을 내려받기로만 보낸다)
            <a
              className="btn"
              href={versionDownloadUrl(selVersion.id)}
              title={`원본 ${FILE_KIND_LABEL[fileKind]} 파일 내려받기${
                selVersion.fileName ? `: ${selVersion.fileName}` : ''
              }`}
            >
              원본 내려받기
            </a>
          ) : (
            selVersion?.sourceName && (
              <a
                className="btn"
                href={docSourceFileUrl(selVersion.id)}
                title={`원본 파일 내려받기: ${selVersion.sourceName}. 근거 연결은 PDF 사본에서, 편집은 원본으로 합니다.`}
              >
                원본 내려받기
              </a>
            )
          )}
          {!detail.doc.isPractice && isPdfKind && isCurrentSelected && selVersion && (selVersion.sourceName ? isAdmin : canEdit) && (
            <>
              <input
                ref={sourceInputRef}
                type="file"
                accept={SOURCE_ACCEPT}
                hidden
                onChange={(e) => void onSourcePicked(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className="btn docv-source-btn"
                disabled={sourceBusy}
                onClick={() => sourceInputRef.current?.click()}
                title={
                  selVersion.sourceName
                    ? '이 버전의 편집용 원본(hwp, docx 등)을 다른 파일로 바꿉니다. 관리자만 할 수 있고, 이전 원본은 변경 이력과 백업에 남습니다.'
                    : '이 버전에 편집용 원본(hwp, docx 등)을 붙입니다. 근거 연결은 PDF에서, 편집과 내려받기는 원본으로 합니다.'
                }
              >
                {selVersion.sourceName ? '원본 교체…' : '원본 첨부…'}
              </button>
            </>
          )}
          {sourceMsg && (
            <span className={'save-status docv-source-msg' + (sourceMsg.error ? ' is-error' : '')} role="status">
              {sourceMsg.text}
            </span>
          )}
          {relocate && (
            <button type="button" className="btn btn-primary docv-relocate-end" onClick={() => setRelocate(null)}>
              새 위치 지정 끝내기(Esc)
            </button>
          )}
          {canEdit && isCurrentSelected && (
            <>
              {mapMode && mapTarget && (
                <button type="button" className="btn" onClick={() => setPickerOpen(true)}>
                  연결할 문항 바꾸기(「{mapTarget.questionNo}」)
                </button>
              )}
              <button
                type="button"
                className={'btn' + (mapMode ? ' btn-primary' : '')}
                onClick={toggleMapMode}
                title="단축키 M"
              >
                {mapMode ? '근거 연결 끝내기(Esc)' : '근거 연결 모드(M)'}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="docv-body">
        <div className="docv-viewer">
          <DocPane
            key={`${selVid}:${pageNav.epoch}`}
            versionId={selVid}
            fileKind={fileKind}
            mode={paneMode}
            mapTargetQuestion={mapTarget ?? undefined}
            relocateTarget={isCurrentSelected ? relocate : null}
            onRelocated={onRelocated}
            focusAnchorId={focusId}
            onLinked={reloadRail}
            onBadgeOpenQuestion={(qid) => navigate(`/q/${qid}`)}
            initialPage={pageNav.page}
            initialQuery={pageNav.query}
            mapHint="끝내려면 Esc"
          />
        </div>

        <aside className="docv-rail">
          <div className="docv-rail-head">
            연결된 근거{sortedRail ? `(${sortedRail.length})` : ''}
          </div>
          {railError ? (
            <div className="docv-rail-msg">
              {railError}{' '}
              <button type="button" className="btn pvp-btn-sm" onClick={reloadRail}>
                다시 시도
              </button>
            </div>
          ) : sortedRail === null ? (
            <div className="docv-rail-msg">불러오는 중…</div>
          ) : sortedRail.length === 0 ? (
            <div className="docv-rail-msg">
              아직 연결된 근거가 없습니다.
              {canEdit &&
                isCurrentSelected &&
                (isImageKind
                  ? ' 근거 연결 모드(M)에서 [이 그림 연결]을 누르면 그림 전체가 근거가 됩니다.'
                  : ' 근거 연결 모드(M)에서 필요한 부분을 드래그하세요.')}
            </div>
          ) : (
            <ul className="docv-rail-list">
              {sortedRail.map((a) => {
                const chip = anchorStatusChip(a.status);
                // PDF 는 화면 좌표(rects)로, 그 밖의 형식은 정본 오프셋으로 위치를 찾는다. 그림은 그림 한 장이라
                // 확인 필요 근거도 눌러서 그림 아래 확인 목록으로 갈 수 있다
                const clickable = isImageKind
                  ? true
                  : isPdfKind
                    ? a.rects != null && a.rects.length > 0
                    : String(a.status ?? '').startsWith('resolved') && a.startOffset != null;
                // 위치가 없는 앵커(확인 필요, 미해결)는 형식과 상관없이 말로 적는다
                const pageLoc =
                  a.pageStart != null ? pageRefLabel(fileKind, a.pageStart, a.pageLabel) : '위치 확인 필요';
                return (
                  <li key={a.anchorId}>
                    <button
                      type="button"
                      className="docv-rail-item"
                      disabled={!clickable}
                      onClick={() => jumpTo(a.anchorId)}
                      title={clickable ? '누르면 그 위치로 이동합니다' : '위치를 다시 확인해야 하는 근거'}
                    >
                      <span className="docv-rail-top">
                        {/* 엑셀 시트 이름은 길 수 있어 레일 폭에서 말줄임 (전체는 title) */}
                        <span
                          className="docv-rail-page"
                          style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                          title={isPdfKind ? undefined : pageLoc}
                        >
                          {pageLoc}
                        </span>
                        {chip && <span className={`badge ${chip.cls}`}>{chip.label}</span>}
                        <span className="docv-rail-nos">
                          {orderLinkedQuestions(a.questions)
                            .map((q) =>
                              (railMultiYear || q.year == null) && questionYearLabel(q) ? `${q.questionNo}(${questionYearLabel(q)})` : q.questionNo,
                            )
                            .join(', ') || '문항 없음'}
                        </span>
                      </span>
                      <span className="docv-rail-quote">
                        {isImageKind && !(a.label || a.quote) ? '그림 전체' : snip(a.label || a.quote, 72)}
                      </span>
                    </button>
                    {/* 확인 필요 근거: 현재 버전에서 새 위치를 고르면 같은 근거(문항 연결 그대로)가 그 위치로 확정된다(ANC-02).
                        그림은 그림 아래 [이 그림으로 확인]으로 한다 */}
                    {canEdit &&
                      isCurrentSelected &&
                      !isImageKind &&
                      (a.status === 'needs_review' || a.status === 'unresolved') && (
                        <button
                          type="button"
                          className={'btn pvp-btn-sm docv-rail-relocate' + (relocate?.anchorId === a.anchorId ? ' btn-primary' : '')}
                          onClick={() => {
                            setMapMode(false);
                            setRelocate({ anchorId: a.anchorId, quote: a.quote, questions: a.questions });
                          }}
                          title="문서에서 이 근거의 새 위치를 드래그해 고릅니다. 이 근거를 쓰는 문항의 연결은 그대로 이어집니다."
                        >
                          새 위치 지정
                        </button>
                      )}
                  </li>
                );
              })}
            </ul>
          )}
        </aside>
      </div>

      {pickerOpen && (
        <QuestionPicker
          title="근거를 연결할 문항 고르기"
          onPick={(q) => {
            setMapTarget(q);
            setMapMode(true);
            setPickerOpen(false);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
