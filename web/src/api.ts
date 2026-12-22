/**
 * API 클라이언트: 서버 API 계약 기준.
 * - 모든 요청에 세션 쿠키 동봉.
 * - 401: 로그인 화면으로 리다이렉트(로그인·세션복원 요청은 예외).
 * - 409: ConflictError 로 서버본 전체를 전달(낙관적 잠금 — 설계서 §5).
 * - 응답은 전부 JSON.
 */

import { rememberActiveCycleYear, withContextScope, type CycleScope } from './cycleScope';
import { nextSaveOrder } from './saveOrder';

// ── 계약 타입 ────────────────────────────────────────────────────────────────

export type Role = 'admin' | 'editor' | 'viewer';

export interface User {
  id: number;
  username: string;
  displayName: string;
  role: Role;
}

export interface AppSettings {
  orgName: string;
  systemName: string;
  /** 아직 사용자가 없을 때만 서버 PC에서 연 것인지 함께 알려 준다 */
  needsSetup?: boolean;
  setupLocal?: boolean;
  /** 이전 버전이 만든 초기 관리자 비밀번호 파일이 남아 있음 */
  hasInitialAdminPassword?: boolean;
}

export interface MeResponse {
  user: User | null;
  settings: AppSettings;
}

export interface ActiveCycle {
  id: number;
  name: string;
  status: string;
  /** 주기 연도 (마이그레이션 이전 이름 비정형 주기는 null) */
  year?: number | null;
}

/** 연도(주기) 요약 — 홈 연도 리스트 (bootstrap.cycles) */
export interface CycleSummary {
  id: number;
  name: string;
  status: string;
  year: number | null;
  questionCount: number;
  answeredCount: number;
}

export interface CategorySummary {
  id: number;
  code: string;
  name: string;
  sort: number;
  questionCount: number;
  /** 채점을 끝낸 문항 수 (서버 domain/completion.ts 의 done) */
  answeredCount: number;
  /** 취득점 합: 배점을 벗어난 점수는 넣지 않는다 (같은 파일 countedScoreSql) */
  scoreSum: number;
  /** 배점 합: 지금도 고를 수 있는 해당없음만 뺀다 (countedMaxSql) */
  maxSum: number;
}

export interface BootstrapResponse {
  user: User;
  settings: AppSettings;
  /** 계약상 존재하나 초기 DB 방어를 위해 null 허용 */
  activeCycle: ActiveCycle | null;
  /** 이번 응답의 분야 카드가 속한 주기 — ?cycle= 미지정이면 activeCycle과 동일 */
  cycle?: ActiveCycle | null;
  /** 연도(주기) 리스트 — 홈 연도별 진입 (새 주기 생성 시 자동 추가, 연도 내림차순) */
  cycles?: CycleSummary[];
  categories: CategorySummary[];
  hasPracticePdfs?: boolean;
  practice?: { categories: { id: number; name: string }[] };
}

export type AnswerChoice = 'yes' | 'no' | 'na';
export type RevisionStatus = 'same' | 'modified' | 'new';
/** 문항 유형: 핵심(C) / 필요(R) / 기본(B) — 실물 서식 계약 */
export type QuestionType = 'core' | 'required' | 'basic';
/** SQLite 정수 불리언(0/1) 또는 boolean */
export type BoolLike = boolean | 0 | 1;

export interface CategoryRef {
  id: number;
  code: string;
  name: string;
}

/**
 * 분야 표시명 — code(파일명 유래)와 name(표지 유래)이 사실상 같은 이름의 변형이면
 * name만 표시한다. 실측: '수혈의학'/'수혈의학[공통]', '임상화학_요경검학'/'임상화학[요경검학]'
 * 처럼 구두점·부제만 다른 쌍을 이어 붙이면 "수혈의학 수혈의학[공통]"으로 중복 표기된다.
 */
/**
 * code가 name과 사실상 같은 명칭이라 별도 표시가 군더더기인지 여부.
 * 공백·밑줄·괄호를 지운 뒤 같거나 한쪽이 다른 쪽의 접두이면 redundant.
 * 예: code '수혈의학' vs name '수혈의학[공통]', '임상화학_요경검학' vs '임상화학[요경검학]'.
 * 반면 code '50' vs name '개인정보보호'는 서로 정보가 달라 redundant 아님(코드 병기).
 */
export function isCategoryCodeRedundant(cat: { code: string; name: string }): boolean {
  const norm = (s: string): string => s.replace(/[\s_\-[\]()（）]/g, '');
  const c = norm(cat.code);
  const n = norm(cat.name);
  return c === n || n.startsWith(c) || c.startsWith(n);
}

export function categoryLabel(cat: { code: string; name: string }): string {
  return isCategoryCodeRedundant(cat) ? cat.name : `${cat.code} ${cat.name}`;
}

/** 채점 상태 (서버 domain/completion.ts 와 같은 값) */
export type GradingState = 'none' | 'partial' | 'done';

export interface QuestionListItem {
  id: number;
  questionNo: string;
  body: string;
  maxScore: number | null;
  allowNa: BoolLike;
  answerChoice: AnswerChoice | null;
  score: number | null;
  /** 채점 방식 (v1.5 Phase 3a) — composite/auto 는 answer_choice 없이 score 가 유효 총점 */
  scoringMode?: 'simple' | 'composite' | 'auto';
  /** 채점 상태(서버 공용 정의): none 시작 전, partial 채점 중(예 + 점수 없음, 합산 일부 채점), done 채점 끝 */
  grading?: GradingState;
  /** 합산: 세부항목 배점의 합이 문항 배점과 달라 채점 끝이 아님 */
  leafSumMismatch?: boolean;
  /** 예→만점 자동 채움 후 미확인 (v1.5 Phase 2) */
  scoreAutofilled?: BoolLike;
  /** 챕터(목차 대·중분류 제목 — v1.5 Phase 3b). null 이면 문항번호 접두 그룹핑 폴백 */
  chapterMajor?: string | null;
  chapterMinor?: string | null;
  /** 자동배점인데 지표 미바인딩/값 미입력 (v1.5 Phase 3b — 준비도 ④ 딥링크) */
  metricMissing?: BoolLike;
  /** 문항 유형(핵심/필요/기본) — 미분류 문항은 null */
  questionType?: QuestionType | null;
  /** 원문 유형기호 C/R/B — 미분류 문항은 null */
  gradeSymbol?: string | null;
  reviewed: BoolLike;
  revisionStatus: RevisionStatus | null;
  needsRecheck: BoolLike;
  /** 자동배점 후보 — 본문에 지표→점수 구간표가 감지된 문항 */
  autoCandidate?: boolean;
  hasAnswer: BoolLike;
  evidencePassages: number;
  evidenceRichdocs: number;
  /** 첨부파일·링크 수 — '근거 없음' 판단에 포함 (첨부/링크만 있어도 근거 있음) */
  attachmentCount?: number;
  linkCount?: number;
  findingsText: string | null;
  updatedAt: string;
  updatedByName: string | null;
}

export interface CategoryQuestionsResponse {
  category: CategoryRef;
  /** 분야가 속한 주기 — 목록 헤더 '개정(연도)' 표기·breadcrumb 연도 링크용 */
  cycle?: { id: number; name: string; year?: number | null } | null;
  questions: QuestionListItem[];
}

/** GET /api/questions/:id — 문항 전 필드 + category + rowVersion */
export interface QuestionFull {
  id: number;
  categoryId?: number;
  questionNo: string;
  sortKey?: number;
  body: string;
  answerJson: string | null;
  answerPlain: string | null;
  maxScore: number | null;
  allowNa: BoolLike;
  answerChoice: AnswerChoice | null;
  score: number | null;
  /** 예→만점 자동 채움 후 미확인 (v1.5 Phase 2) */
  scoreAutofilled?: boolean;
  /** 채점 방식 — simple/composite/auto (v1.5 Phase 3a) */
  scoringMode?: 'simple' | 'composite' | 'auto';
  /** 자동 점수 수기 override 여부 (v1.5 Phase 3a) */
  scoreOverridden?: boolean;
  /** 채점 상태(서버 공용 정의): 레일 상태 글리프가 목록과 같은 값을 쓴다 */
  grading?: GradingState;
  /** 문항 내용(본문, 배점, 해당없음, 유형)의 확인값: 점수, 검토완료를 저장할 때 본 문항을 밝힌다 */
  questionHash: string;
  /** 채점 내용(채점 방식, 점수, 세부항목이나 구간표)의 확인값 */
  scoringHash: string;
  /** 챕터(목차 대·중분류 — v1.5 Phase 3b) */
  chapterMajor?: string | null;
  chapterMinor?: string | null;
  findingsText: string | null;
  /** 문항 유형(핵심/필요/기본) — 미분류 문항은 null */
  questionType?: QuestionType | null;
  /** 원문 유형기호 C/R/B — 미분류 문항은 null */
  gradeSymbol?: string | null;
  revisionStatus: RevisionStatus | null;
  revisionNote?: string | null;
  needsRecheck: BoolLike;
  /** 자동배점 후보 — 본문에 지표→점수 구간표가 감지된 문항 */
  autoCandidate?: boolean;
  carriedFromId?: number | null;
  /** 전년도(이월 원본) 문항의 연도 — '전년도 문항 보기' 라벨용 */
  carriedFromYear?: number | null;
  /** 이 문항을 물려받은 이후 연도 문항(최신 1건) — 되돌아가기 링크용 */
  carriedToId?: number | null;
  carriedToYear?: number | null;
  reviewed: BoolLike;
  rowVersion: number;
  updatedAt: string;
  updatedBy?: number | null;
  updatedByName?: string | null;
  category: CategoryRef;
  /** 문항이 속한 주기 — breadcrumb 연도 링크용 (v1.5.4) */
  cycle?: { id: number; name: string; year: number | null } | null;
}

/** 화면이 본 점수: 단순 채점은 고른 값, 합산과 자동은 채점 패널이 보인 내용의 확인값(scoringHash) */
export interface SeenScore {
  seenScore?: { answerChoice: AnswerChoice | null; score: number | null };
  seenScoring?: string;
}

/** PATCH /api/questions/:id 요청 본문 (rowVersion 필수) */
export interface QuestionPatch extends SeenScore {
  rowVersion: number;
  answerChoice?: AnswerChoice | null;
  score?: number | null;
  /** 예→만점 자동 채움 미확인 비트 (v1.5 Phase 2 — UI 액션에서만 true) */
  scoreAutofilled?: boolean;
  findingsText?: string | null;
  answerJson?: string | null;
  answerPlain?: string | null;
  reviewed?: boolean;
  /** 글 칸 기준값(v1.7.2): 화면의 초안이 기준으로 삼은 서버 값. 지금 값과 다르면 판이 맞아도 409 */
  baseFindingsText?: string | null;
  baseAnswerPlain?: string | null;
  /** 보냈지만 답을 받지 못한 글과 그때의 판. 들어갔으면 서버가 그 글을 기준값으로 삼는다 */
  sentFindingsText?: SentText[];
  sentAnswerPlain?: SentText[];
  /** 점수, 검토완료의 기준값과 답을 받지 못한 앞 저장: 앞 저장의 답(새 판)을 받지 못한 채 보낼 때만 싣는다 */
  baseAnswerChoice?: AnswerChoice | null;
  baseScore?: number | null;
  baseScoreAutofilled?: boolean;
  baseReviewed?: boolean;
  sentScores?: SentChoice[];
  sentReviewed?: SentChoice[];
  /** 점수, 검토완료를 고를 때 본 문항의 확인값. 그사이 문항이 바뀌었으면 409. 검토완료를 켤 때는 본 점수(SeenScore)도 싣는다 */
  questionHash?: string;
}

export interface SentText {
  text: string;
  rowVersion: number;
}

/** 점수 칸의 값(선택, 점수, 확정 여부를 한 값으로 본다) 또는 검토완료의 값 */
export type ChoiceValue = Pick<QuestionPatch, 'answerChoice' | 'score' | 'scoreAutofilled' | 'reviewed'>;
export type SentChoice = ChoiceValue & { rowVersion: number };

export interface SearchFastpath {
  questionId: number;
  questionNo: string;
  /** 문항이 속한 주기와 연도 (검색 범위 주기) */
  cycleId?: number;
  year?: number | null;
}

export interface SearchQuestionHit {
  id: number;
  questionNo: string;
  categoryId: number;
  categoryCode: string;
  snippet: string;
  cycleId?: number;
  year?: number | null;
}

/** 통합 검색 — 문서 그룹 (Day 2) */
export interface SearchDocHit {
  id: number;
  title: string;
  /** 현재 판본의 연도 태그 (④ 연도 탭) — 이전 데이터는 null */
  year?: number | null;
}

/** 통합 검색 — 지침서 본문 그룹 (⑤ — 현재 판본 본문 쪽: PDF, Word, Excel 등) */
export interface SearchPageHit {
  documentId: number;
  versionId: number;
  docTitle: string;
  pageNo: number;
  year: number | null;
  /** 판본 원본 형식 (없으면 pdf 로 본다) */
  fileKind?: FileKind;
  /** 쪽 이름표: 엑셀 시트 이름, '슬라이드 N', '구간 N' (없으면 'p.N') */
  pageLabel?: string | null;
  snippet: string;
}

/** 통합 검색 — 발췌 그룹 (Day 2) */
export interface SearchPassageHit {
  passageId: number;
  /** 스니펫(FTS snippet) */
  quote: string;
  docTitle: string;
  questionNos: string[];
}

export interface SearchResponse {
  /** 문항을 찾은 주기 (지금 보는 연도, 없으면 현재 주기) */
  cycle?: { id: number; name: string; year: number | null } | null;
  /** 검색어를 문항 번호로 읽었으면 그 번호 (8자리 full, 뒷번호 6자리 suffix). 날짜는 번호로 읽지 않는다 */
  number?: { kind: 'full' | 'suffix'; canonical: string } | null;
  fastpath: SearchFastpath | null;
  /** 번호 후보 (바로 이동 아님): 뒷번호가 같은 문항, 또는 여러 분야에 있는 같은 번호의 문항 */
  similar?: SearchQuestionHit[];
  questions: SearchQuestionHit[];
  docs: SearchDocHit[];
  passages: SearchPassageHit[];
  /** 지침서 본문 페이지 그룹 (⑤) */
  pages: SearchPageHit[];
}

export interface ImportPreviewQuestion {
  questionNo: string;
  body: string;
  maxScore: number | null;
  allowNa: BoolLike;
}

/** 재인입 보호 필드 차이 (v1.5 A-1 — 덮어쓰지 않고 needs_recheck) */
export interface ImportProtectedDiff {
  questionNo: string;
  field: 'maxScore' | 'allowNa' | 'questionType' | 'gradeSymbol';
  current: unknown;
  parsed: unknown;
}

/** 드라이런 DB 대조 diff 리포트 (v1.5 A-1) */
export interface ImportDryRunDiff {
  /** 파일에 다시 나온, 이전에 삭제한 문항 수 */
  deletedCount?: number;
  create: number;
  update: number;
  unchanged: number;
  missingInPdf: string[];
  fieldChanges: Record<string, number>;
  protectedDiffs: ImportProtectedDiff[];
  criteriaEligible: number;
  criteriaManual: string[];
  criteriaViolations: Array<{ questionNo: string; reason: string }>;
  /** 실행 방식별 세부항목표 예고(방식마다 합계를 대조하는 문항 배점이 다르다). 예전 서버 응답에는 없다 */
  criteriaByMode?: Record<
    ImportMode,
    { eligible: number; manual: string[]; violations: Array<{ questionNo: string; reason: string }> }
  >;
  /** criteriaByMode 의 manual 중 저장된 세부항목이 PDF 와 달라 바꾸지 않는 문항번호. 예전 서버 응답에는 없다 */
  criteriaDifferByMode?: Record<ImportMode, string[]>;
  /** 실행 방식별로, 재확인 표시를 새로 붙일 문항번호(새로 만들 문항 포함). 예전 서버 응답에는 없다 */
  recheckByMode?: Record<ImportMode, string[]>;
  /** 실행 방식별로, 이미 등록된 문항 중 갱신할 수와 그대로 둘 수. 예전 서버 응답에는 없다 */
  countsByMode?: Record<ImportMode, { update: number; unchanged: number }>;
  autoCandidates: string[];
  chapterMissing: number;
}

export interface ImportFilePreview {
  fileName: string;
  /** 문항을 한 건도 읽지 못해 가져오지 않는 파일이면 null */
  categoryCode: string | null;
  categoryName: string | null;
  /**
   * 분야를 정한 방법: 표지 분야명(coverName), 코드만 같은 이름 다른 분야(code), 파일 이름(fileName), 새 분야(new),
   * 파서 지정(parser), 문항을 읽지 못해 가져오지 않음(none)
   */
  categoryMatch?: {
    code: string;
    by: 'parser' | 'coverName' | 'code' | 'fileName' | 'new' | 'none';
    matchedYear: number | null;
  };
  /**
   * 표지와 이름이 다른데 코드나 파일 이름(categoryMatch.by)만 맞은 분야: 같은 분야라고 확인하기 전에는 실행을
   * 거부하거나(target) 물려받지 않는다(carry). 확인할 것이 없으면 null
   */
  nameConflict?: {
    /** 확인 값: 같은 분야라고 확인하면 이 값을 돌려보낸다. 보인 두 이름이나 연도가 달라지면 바뀐다 */
    key: string;
    cover: string;
    code: string;
    /** changed: 답변, 점수, 검토완료가 있는 기존 문항 중 이 파일과 본문이 다른 수 */
    target: { year: number | null; name: string; changed: number } | null;
    carry: { year: number | null; name: string; matched: number; withAnswer: number; withEvidence: number } | null;
    confirmed: boolean;
  } | null;
  /** PDF 개정표에서 읽은 연도("YYYY 년 개정판"). 못 읽으면 null */
  editionYear?: number | null;
  questionCount: number;
  revisionRows: number;
  warnings: string[];
  questions: ImportPreviewQuestion[];
  diff: ImportDryRunDiff;
  // ── 전년도 이월 미리보기 (연도 지정 + 이월 켬일 때만 0 초과) ──
  /** 업로드 문항 중 (분야코드, 문항번호)로 전년도 문항과 매칭된 수 */
  carryMatched?: number;
  /** 매칭 중 전년도에 답변이 있는 문항 수 */
  carryWithAnswer?: number;
  /** 매칭 중 전년도에 근거 연결(발췌·자유문서·첨부·링크)이 있는 문항 수 */
  carryWithEvidence?: number;
  /** 물려받을 문항 중 내용이 바뀌어 '재확인' 표시를 붙일 수 */
  carryRecheck?: number;
  /** 개정표 신규인데 전년도에 같은 번호가 있는 문항(물려받지 않음) */
  carryNewCollisions?: string[];
}

export interface ImportDryRunResponse {
  batchId: number;
  files: ImportFilePreview[];
  /** 가져오기 대상 연도 (미지정이면 null = 활성 주기 인입) */
  targetYear?: number | null;
  /** 화면에서 고른 연도 (PDF 개정판 연도가 있으면 그쪽이 우선) */
  requestedYear?: number | null;
  /** 대상 연도를 정한 근거: pdf = PDF 개정판 연도, selected = 고른 연도, active = 현재 주기 */
  yearSource?: 'pdf' | 'selected' | 'active';
  /** 전년도 이월 여부 (연도 미지정이면 의미 없음) */
  carry?: boolean;
  /** 이월 원본 주기 id: 대상 연도보다 작은 최신 연도 주기(없으면 null). 물려받기를 끄면 null */
  carrySourceCycleId?: number | null;
  /** 물려받을 수 있는 지난 연도가 있는가(물려받기를 껐어도 알려 준다) */
  carryAvailable?: boolean;
  /** 물려받을 수 있는 지난 연도(없으면 null) */
  carrySourceYear?: number | null;
  /** 전 파일 합계 (파일별 carry* 필드의 합) */
  carryMatched?: number;
  carryWithAnswer?: number;
  carryWithEvidence?: number;
  carryRecheck?: number;
  /** 파일별 carryNewCollisions 수의 합 */
  carryNewCollisions?: number;
}

export type ImportMode = 'overwrite' | 'keep_existing' | 'reingest';

export interface ImportCommitResponse {
  /** 들인 연도(주기). 들인 문항이 없으면 0. 예전 서버 응답에는 없다 */
  cycleId?: number;
  /** 문항이 없던 현재 연도 대신 들인 연도를 현재 연도로 정했으면 앞 현재 연도와 함께 옮긴 기관 지표 수 */
  currentMoved?: { from: ActiveCycle; metrics: number } | null;
  created: number;
  updated: number;
  unchanged: number;
  categoriesCreated: number;
  /** 가져오지 않은 파일(문항 0건)과 행(번호 형식 불일치, 파일 안 중복 번호). 파일 전체면 questionNo 가 '-' */
  skipped?: Array<{ fileName: string; questionNo: string; reason: string }>;
  /** 개정표 '삭제' 행: 보고만 하고 지우지 않는다 */
  revisionDeleted?: Array<{ fileName: string; questionNo: string; note: string }>;
  protectedDiffs: Array<ImportProtectedDiff & { fileName: string }>;
  criteriaApplied: number;
  criteriaManual: Array<{ fileName: string; questionNo: string }>;
  /** criteriaManual 중 저장된 세부항목이 PDF 와 달라 바꾸지 않은 문항 */
  criteriaDiffer?: Array<{ fileName: string; questionNo: string }>;
  criteriaViolations: Array<{ fileName: string; questionNo: string; reason: string }>;
  /** 이번 실행이 재확인 표시를 새로 붙인 문항(새로 만든 문항 포함) */
  rechecked?: Array<{ fileName: string; questionNo: string }>;
  autoCandidates: Array<{ fileName: string; questionNo: string; rows: string[] }>;
  // ── 전년도 이월 (연도 지정 + 이월 켬 커밋에서만 0 초과) ──
  /** 답변·근거 연결을 전년도에서 복사한 신규 문항 수 */
  carriedQuestions?: number;
  /** 그중 답변이 복사된 문항 수 */
  carriedAnswers?: number;
  /** 복사된 근거 연결 행 수 합계 (발췌 + 자유문서 + 첨부 + 링크) */
  carriedEvidence?: number;
  /** 개정표 신규라 전년도 같은 번호 문항을 물려받지 않은 문항 */
  carrySkippedNew?: Array<{ fileName: string; questionNo: string }>;
}

// ── 오류 타입 ────────────────────────────────────────────────────────────────

export interface ApiErrorBody {
  error: string;
  details?: unknown;
  [k: string]: unknown;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: ApiErrorBody | null,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** 409 낙관적 잠금 충돌 — server 에 서버본 전체가 담긴다 */
export class ConflictError extends ApiError {
  constructor(
    body: ApiErrorBody | null,
    public readonly server: unknown,
  ) {
    super(409, body, '다른 사용자가 먼저 저장했습니다. 최신 내용을 확인하세요.');
    this.name = 'ConflictError';
  }
}

function messageFor(status: number, body: ApiErrorBody | null): string {
  if (body?.error === 'invalid_credentials') return '아이디 또는 비밀번호가 올바르지 않습니다.';
  // 다른 탭에서 계정이 바뀐 탭의 저장 거부(412), 다른 출처 요청 거부(403): 서버 문구를 그대로 보인다
  if ((body?.error === 'session_user_changed' || body?.error === 'cross_site') && typeof body.details === 'string') {
    return body.details;
  }
  if (status === 429) {
    return typeof body?.details === 'string'
      ? body.details
      : '시도가 너무 많습니다. 잠시 후 다시 시도하세요.';
  }
  if (status === 413) {
    return typeof body?.details === 'string' ? body.details : '올린 파일이 최대 크기를 초과했습니다.';
  }
  if (status === 408 && typeof body?.details === 'string') return body.details; // session-guard.ts 가 붙인 문구
  if (status === 401) return '로그인이 필요합니다.';
  if (status === 403) return '권한이 없습니다. 관리자에게 문의하세요.';
  if (status === 400) {
    // 서버가 글로 된 사유(details 문자열)를 주면 그대로 보인다: 예) 현재 판본이 아니어서 연결할 수 없음.
    // 입력 검사(zod) 실패처럼 details 가 글이 아니면 일반 문구
    if (typeof body?.details === 'string' && body.details.trim() !== '') return body.details;
    return '입력한 내용을 처리하지 못했습니다.';
  }
  if (status === 404) return '요청한 자료를 찾을 수 없습니다.';
  if (status >= 500) {
    return typeof body?.details === 'string' && body.details.trim() !== ''
      ? body.details
      : '서버 오류가 발생했습니다. 잠시 후 다시 시도하세요.';
  }
  return `요청에 실패했습니다. (HTTP ${status})`;
}

// ── fetch 래퍼 ───────────────────────────────────────────────────────────────

interface RequestOptions {
  method?: string;
  jsonBody?: unknown;
  formBody?: FormData;
  /** true 면 401 이어도 로그인 화면으로 리다이렉트하지 않음 (/api/me, /api/auth/*) */
  noAuthRedirect?: boolean;
  /** true 면 탭을 닫거나 새로 고쳐도 요청을 끝까지 보낸다(fetch keepalive). 본문이 크면(60KB 이상) 일반 요청으로 보낸다 */
  keepalive?: boolean;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const init: RequestInit = {
    method: opts.method ?? 'GET',
    credentials: 'same-origin',
  };
  if (opts.jsonBody !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.jsonBody);
    // keepalive 요청은 브라우저가 본문 크기를 제한한다(합계 64KB): 넘으면 요청 자체가 실패하므로 그때는 쓰지 않는다
    if (opts.keepalive && new TextEncoder().encode(init.body).length < 60_000) init.keepalive = true;
  } else if (opts.formBody) {
    init.body = opts.formBody; // multipart 경계는 브라우저가 설정
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, null, '서버에 연결할 수 없습니다. 서버 PC가 켜져 있는지, 네트워크가 연결되어 있는지 확인하세요.');
  }

  let parsed: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null; // JSON 이 아닌 응답(프록시 오류 등)
    }
  }

  if (res.ok) return parsed as T;

  const errBody = parsed && typeof parsed === 'object' ? (parsed as ApiErrorBody) : null;

  if (res.status === 401 && !opts.noAuthRedirect) {
    // 세션 만료 — 로그인 화면으로 (이미 로그인 화면이면 그대로)
    if (!window.location.pathname.startsWith('/login')) {
      window.location.assign('/login');
    }
    throw new ApiError(401, errBody, '로그인이 필요합니다.');
  }
  if (res.status === 409) {
    throw new ConflictError(errBody, errBody?.server ?? null);
  }
  throw new ApiError(res.status, errBody, messageFor(res.status, errBody));
}

/** 확인 필요 건수가 바뀌었을 수 있다: 상단 배지(AppShell)가 바로 다시 센다 (V10-WALKTHROUGH-03) */
function reviewChanged<T>(res: T): T {
  window.dispatchEvent(new Event('review:changed'));
  return res;
}

/** 새 버전이라 근거 위치를 옮긴 업로드 뒤에만 배지를 다시 세게 한다 */
function reviewChangedIfMoved<T extends { reanchor?: unknown }>(res: T): T {
  return res.reanchor ? reviewChanged(res) : res;
}

// ── 엔드포인트 ───────────────────────────────────────────────────────────────

export function fetchMe(): Promise<MeResponse> {
  return request<MeResponse>('/api/me', { noAuthRedirect: true });
}

export function apiLogin(username: string, password: string): Promise<{ user: User }> {
  return request<{ user: User }>('/api/auth/login', {
    method: 'POST',
    jsonBody: { username, password },
    noAuthRedirect: true,
  });
}

export function apiSetup(password: string, code?: string): Promise<{ user: User }> {
  return request<{ user: User }>('/api/auth/setup', {
    method: 'POST',
    jsonBody: { password, code },
    noAuthRedirect: true,
  });
}

export function apiLogout(): Promise<{ ok: true }> {
  return request<{ ok: true }>('/api/auth/logout', { method: 'POST', noAuthRedirect: true });
}

export function fetchBootstrap(
  cycleId?: number,
  opts?: Pick<RequestOptions, 'noAuthRedirect'>,
): Promise<BootstrapResponse> {
  const qs = cycleId != null ? `?cycle=${cycleId}` : '';
  return request<BootstrapResponse>(`/api/bootstrap${qs}`, opts).then((r) => {
    rememberActiveCycleYear(r.activeCycle?.year); // 근거자료 화면의 기본 연도 (cycle-scope-7)
    return r;
  });
}

export function previewPracticeDeletion() {
  return request<{
    revision: string;
    fileCount: number;
    questionCount: number;
    scoreCount: number;
    documentCount: number;
    evidenceCount: number;
    realQuestionCount: number;
    realEvidenceCount: number;
    attachmentCount: number;
    linkCount: number;
  }>('/api/practice');
}

export function deletePractice(revision: string) {
  return request<{ ok: true }>('/api/practice', {
    method: 'DELETE', jsonBody: { revision },
  }).then(reviewChanged);
}

export function fetchCategoryQuestions(
  categoryId: number | string,
): Promise<CategoryQuestionsResponse> {
  return request<CategoryQuestionsResponse>(`/api/categories/${categoryId}/questions`);
}

/** 읽는 중인 문항과, 그사이 답이 온 그 문항의 저장 */
const reading = new Set<{ id: number; saved: QuestionFull | null }>();

/** 저장하기 전에 읽은 문항이 저장의 답보다 늦게 오면 옛 내용이다: 그때는 저장의 답을 준다 */
export async function fetchQuestion(questionId: number | string): Promise<QuestionFull> {
  const r = { id: Number(questionId), saved: null as QuestionFull | null };
  reading.add(r);
  try {
    const q = await request<QuestionFull>(`/api/questions/${questionId}`);
    return r.saved && r.saved.rowVersion > q.rowVersion ? r.saved : q;
  } finally {
    reading.delete(r);
  }
}

/** Day 1 화면은 읽기 전용이지만 계약 전체를 제공 (Day 2 편집에서 사용) */
export async function patchQuestion(
  questionId: number | string,
  patch: QuestionPatch,
  opts?: { keepalive?: boolean },
): Promise<QuestionFull> {
  const q = await request<QuestionFull>(`/api/questions/${questionId}`, {
    method: 'PATCH',
    jsonBody: { ...patch, ...nextSaveOrder() },
    keepalive: opts?.keepalive,
  });
  for (const r of reading) if (r.id === q.id) r.saved = q;
  return q;
}

/** 통합 검색: scope 는 문항을 찾을 연도 (없거나 그 연도에 주기가 없으면 현재 주기. 응답의 cycle 이 실제로 찾은 주기) */
export function searchAll(q: string, scope?: CycleScope | null): Promise<SearchResponse> {
  return request<SearchResponse>(withContextScope(`/api/search?q=${encodeURIComponent(q)}`, scope));
}

export interface QuestionPdfFile {
  id: number;
  fileName: string;
  categoryName: string;
  questionCount: number;
  evidenceCount: number;
  attachmentCount: number;
  scoreCount: number;
  uploadedAt: string | null;
  uploadedBy: string | null;
  version: string;
}

export interface QuestionPdfList {
  cycleId: number | null;
  frozen: boolean;
  untrackedCount: number;
  files: QuestionPdfFile[];
}

export type QuestionPdfYear = number | 'practice';

export function fetchQuestionPdfs(year: QuestionPdfYear): Promise<QuestionPdfList> {
  return request<QuestionPdfList>(`/api/import/question-pdfs?year=${year}`);
}

export function deleteQuestionPdfs(year: QuestionPdfYear, cycleId: number, files: QuestionPdfFile[]) {
  return request<{ deleted: number }>('/api/import/question-pdfs', {
    method: 'DELETE',
    jsonBody: { year, cycleId, files: files.map(({ id, version }) => ({ id, version })) },
  }).then(reviewChanged);
}

export function importQuestionPdfsDryRun(
  files: File[],
  opts?: { year?: number; carry?: boolean; confirm?: string[] },
): Promise<ImportDryRunResponse> {
  const fd = new FormData();
  for (const f of files) fd.append('files', f, f.name);
  // 연도·이월은 미리보기(드라이런)에서 확정된다 — 커밋 본문은 {mode}만
  if (opts?.year != null) fd.append('year', String(opts.year));
  if (opts?.carry != null) fd.append('carry', opts.carry ? '1' : '0');
  // 표지와 이름이 다르지만 같은 분야가 맞다고 확인한 것(nameConflict.key)
  for (const key of opts?.confirm ?? []) fd.append('confirm', key);
  return request<ImportDryRunResponse>('/api/import/question-pdfs', {
    method: 'POST',
    formBody: fd,
  });
}

/** 실행하지 않은 미리보기를 취소한다(서버가 읽어 둔 문항 전문을 지움). 이미 실행한 배치는 그대로 */
export function discardQuestionPdfPreview(batchId: number): Promise<{ discarded: boolean }> {
  return request<{ discarded: boolean }>(`/api/import/question-pdfs/${batchId}`, { method: 'DELETE' });
}

/** 탭을 닫거나 다른 주소로 떠날 때 미리보기를 지운다: 페이지가 사라져도 요청이 나가도록 keepalive(응답은 보지 않음) */
export function discardQuestionPdfPreviewOnExit(batchId: number): void {
  fetch(`/api/import/question-pdfs/${batchId}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    keepalive: true,
  }).catch(() => {});
}

export function commitQuestionPdfImport(
  batchId: number,
  mode: ImportMode,
): Promise<ImportCommitResponse> {
  return request<ImportCommitResponse>(`/api/import/question-pdfs/${batchId}/commit`, {
    method: 'POST',
    jsonBody: { mode },
  }).then(reviewChanged); // 재확인 표시를 새로 붙이고, 현재 연도를 바꿨을 수도 있다
}

// ════════════════════════════════════════════════════════════════════════════
// 지침서(문서), 앵커, 근거 API 계약
// ════════════════════════════════════════════════════════════════════════════

// ── 문서/판본 타입 ───────────────────────────────────────────────────────────

/**
 * 판본 원본 형식 (설계서 §3.5). JSON 필드 이름은 언제나 fileKind 다:
 * kind 는 이미 document.kind('manual' | 'question_source') 뜻으로 쓰이고 있다.
 * 값이 없으면(구 서버 응답) pdf 로 본다. image 는 글자를 읽지 않는 그림 파일이다(근거는 그림 전체로 잇는다).
 */
export type FileKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'hwpx' | 'text' | 'image';

export interface DocCurrentVersion {
  id: number;
  versionLabel: string;
  pageCount: number;
  uploadedAt: string;
  /** 저밀도 페이지 경고(스캔 혼입 의심) — 0/1 또는 경고 문자열 */
  textWarning?: BoolLike | string | null;
  /** 판본 연도 태그 (④ 연도 탭) — 이전 데이터는 null */
  year?: number | null;
  /** 판본 원본 형식 */
  fileKind?: FileKind;
  /** 첫 쪽의 이름표 (쪽 수 단위 고르기용: 쪽 정보 없는 docx '구간 1', csv 시트 이름) */
  firstPageLabel?: string | null;
  /** 올린 파일 이름 (목록 보기의 유형 열은 이 이름의 확장자) */
  fileName?: string | null;
  /** 올린 파일 크기(바이트) */
  fileSize?: number | null;
}

/** GET /api/docs?year=N — 문서별 '그 연도의 최신 판본' */
export interface DocYearVersion {
  id: number;
  versionLabel: string;
  year: number | null;
  uploadedAt: string;
  pageCount: number;
  fileKind?: FileKind;
  firstPageLabel?: string | null;
  fileName?: string | null;
  fileSize?: number | null;
}

export interface DocSummary {
  id: number;
  code: string | null;
  title: string;
  kind: string;
  isPractice?: boolean;
  currentVersion: DocCurrentVersion | null;
  /** ?year= 필터 응답에서만 존재 — 그 연도의 최신 판본 */
  yearVersion?: DocYearVersion;
  passageCount: number;
  mappedQuestionCount: number;
}

export interface DocsResponse {
  docs: DocSummary[];
}

/** 예시와 파일 이름이 같은 기관 자료를 고를 때에도 두 자료를 구별한다. */
export function docDisplayTitle(d: Pick<DocSummary, 'title' | 'isPractice'>): string {
  return d.isPractice === false && d.title.startsWith('[연습용 예시]') ? `[직접 올린 자료] ${d.title}` : d.title;
}

/** GET /api/docs/:id 의 versions[] 항목. 서버 판에 따라 없을 수 있는 필드는 선택으로 둔다 */
export interface DocVersionInfo {
  id: number;
  versionLabel: string;
  pageCount?: number;
  status?: string;
  isCurrent?: BoolLike;
  uploadedAt?: string;
  textWarning?: BoolLike | string | null;
  /** 판본 연도 태그 (④ 연도 탭) — 이전 데이터는 null */
  year?: number | null;
  /** 원본 파일(hwp/docx 등 — v1.5 Phase 2 B-2). 없으면 null */
  sourceName?: string | null;
  sourceSize?: number | null;
  /** 원본 파일의 내용 해시: 원본 교체 요청이 '화면이 본 원본'으로 싣는다 */
  sourceSha256?: string | null;
  /** 판본 원본 형식: 판본마다 뷰어가 다르다 */
  fileKind?: FileKind;
  fileName?: string;
  fileSize?: number;
}

export interface DocDetailResponse {
  doc: {
    id: number;
    code: string | null;
    title: string;
    kind: string;
    isPractice?: boolean;
    currentVersionId?: number;
  };
  versions: DocVersionInfo[];
  needsReviewCount: number;
}

export interface UploadDocResponse {
  documentId: number;
  versionId: number;
  pageCount: number;
  textWarning?: BoolLike | string | null;
  /** 동일 (documentId, sha256) 재업로드 — versionId 는 기존 판본 */
  duplicate?: boolean;
  /** 새 판본 업로드 시 재앵커링 v1 이관 요약 (서버 응답 필드명 reanchor — docs.ts) */
  reanchor?: { auto: number; needsReview: number };
  fileKind?: FileKind;
  /** 첫 쪽의 이름표 (업로드 요약의 쪽 수 단위용) */
  firstPageLabel?: string | null;
}

// ── 앵커/발췌 타입 ───────────────────────────────────────────────────────────

/** 페이지별 정규화(0..1) 사각형 묶음 — [x0, y0, x1, y1] */
export type AnchorRectTuple = [number, number, number, number];
export interface AnchorPageRects {
  page: number;
  rects: AnchorRectTuple[];
}

export interface AnchorQuestionRef {
  id: number;
  questionNo: string;
  /** ≤60자 */
  bodyPreview: string;
  /** answer_plain ≤60자 */
  answerPreview: string | null;
  /** 문항의 주기(연도). 이월된 문항은 번호와 본문이 같아 연도로 구별한다 */
  cycleId?: number | null;
  year?: number | null;
  cycleName?: string | null;
}

export interface AnchorInfo {
  anchorId: number;
  passageId: number;
  /** resolved | resolved_auto | resolved_fuzzy | needs_review | unresolved | historical … */
  status: string;
  method: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  /** 파싱된 JSON — needs_review 행과 PDF 외 판본은 null */
  rects: AnchorPageRects[] | null;
  quote: string | null;
  quotePrefix?: string | null;
  quoteSuffix?: string | null;
  /** 정본 전문 기준 오프셋 — PDF 외 판본은 이것으로 화면 위치를 찾는다 (needs_review 는 null) */
  startOffset?: number | null;
  endOffset?: number | null;
  /** 시작 쪽 이름표: 엑셀 시트 이름, '슬라이드 N', '구간 N' (없으면 'p.N') */
  pageLabel?: string | null;
  label: string | null;
  color: string | null;
  geometryPrimary: BoolLike;
  questions: AnchorQuestionRef[];
}

export interface AnchorsResponse {
  fileKind?: FileKind;
  pageCount?: number | null;
  /** 이 버전이 문서의 현재 버전인가 (이전 버전 화면은 연결을 바꾸지 않는다) */
  isCurrent?: boolean;
  anchors: AnchorInfo[];
}

export interface PageTextEntry {
  pageNo: number;
  startOffset: number;
  text: string;
  /** 쪽 이름표: 엑셀 시트 이름, '슬라이드 N', '구간 N' (없으면 'p.N') */
  label?: string | null;
}

export interface PageTextResponse {
  fileKind?: FileKind;
  pages: PageTextEntry[];
}

export interface CreateAnchorRequest {
  documentVersionId: number;
  questionIds: number[];
  quoteExact: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  startOffset: number;
  endOffset: number;
  pageStart: number;
  pageEnd: number;
  /** PDF 판본에만 보낸다. Word, Excel 같은 판본은 보내지 않는다(서버가 거부) */
  rects?: AnchorPageRects[];
  label?: string;
  color?: string;
  geometryPrimary?: BoolLike;
  force?: boolean;
}

export interface AnchorOverlapInfo {
  passageId: number;
  anchorId: number;
  quote: string;
  questions: AnchorQuestionRef[];
}

/** 201 생성 또는 200 겹침 제안(아무것도 생성 안 됨) */
export type CreateAnchorResponse =
  | { passageId: number; anchorId: number; nudge?: string }
  | { overlap: AnchorOverlapInfo };

// ── 근거(문항 측) 타입 ───────────────────────────────────────────────────────

export interface EvidencePassageItem {
  type: 'passage';
  passageId: number;
  anchorId: number;
  documentId: number;
  versionId: number;
  sort: number;
  note: string | null;
  quote: string | null;
  label: string | null;
  color: string | null;
  docTitle: string;
  versionLabel: string;
  pageStart: number | null;
  status: string;
  /** 현재 판본 원본 형식(없으면 pdf 로 본다)과 시작 쪽 이름표 */
  fileKind?: FileKind | null;
  pageLabel?: string | null;
}

/** 자유형식 문서 근거 */
export interface EvidenceRichdocItem {
  type: 'richdoc';
  sort: number;
  note?: string | null;
  /** 본문 앞부분 발췌(1~2줄 미리보기) */
  excerpt?: string | null;
  [k: string]: unknown;
}

export type EvidenceItem = EvidencePassageItem | EvidenceRichdocItem;

export interface EvidenceResponse {
  items: EvidenceItem[];
}

export interface EvidencePatchItem {
  type: 'passage' | 'richdoc';
  passageId?: number;
  sort: number;
  note?: string | null;
}

// ── 지침서 전문 검색 ─────────────────────────────────────────────────────────

export interface DocSearchHit {
  versionId: number;
  docTitle: string;
  pageNo: number;
  /** 판본 연도 태그 (④ 연도 탭) — 이전 데이터는 null */
  year: number | null;
  fileKind?: FileKind;
  pageLabel?: string | null;
  snippet: string;
}

export interface DocSearchResponse {
  hits: DocSearchHit[];
}

// ── Day 2 엔드포인트 ─────────────────────────────────────────────────────────

export function fetchDocs(year?: number): Promise<DocsResponse> {
  const qs = year != null ? `?year=${year}` : '';
  return request<DocsResponse>(`/api/docs${qs}`);
}

interface DocDeletionPreview {
  documentCount: number;
  versionCount: number;
  sourceCount: number;
  passageCount: number;
  questionCount: number;
  evidenceCount: number;
  revision: string;
}

export function previewDocDeletion(documentIds: number[]): Promise<DocDeletionPreview> {
  return request('/api/docs/delete-preview', { method: 'POST', jsonBody: { documentIds } });
}

export function deleteDocs(documentIds: number[], revision: string) {
  return request<{ ok: true; documentCount: number }>('/api/docs', {
    method: 'DELETE',
    jsonBody: { documentIds, revision },
  }).then(reviewChanged);
}

export function fetchDoc(documentId: number | string): Promise<DocDetailResponse> {
  return request<DocDetailResponse>(`/api/docs/${documentId}`);
}

export interface UploadDocParams {
  file: File;
  title: string;
  versionLabel: string;
  code?: string;
  /** 지정 시 해당 문서의 새 판본으로 업로드(직전 판본 superseded + 재앵커링 v1) */
  documentId?: number;
  /** 판본 연도 태그 (④ 연도 탭) — 미지정 시 서버가 업로드한 해로 기록 */
  year?: number;
}

export function uploadDoc(params: UploadDocParams): Promise<UploadDocResponse> {
  const fd = new FormData();
  fd.append('file', params.file, params.file.name);
  fd.append('title', params.title);
  fd.append('versionLabel', params.versionLabel);
  if (params.code) fd.append('code', params.code);
  if (params.documentId != null) fd.append('documentId', String(params.documentId));
  if (params.year != null) fd.append('year', String(params.year));
  return request<UploadDocResponse>('/api/docs', { method: 'POST', formBody: fd }).then(reviewChangedIfMoved);
}

/** 일괄 업로드용 자동 인입 응답 (v1.5 — 제목=파일명, 같은 제목이면 새 판본) */
export interface UploadDocAutoResponse {
  duplicate?: boolean;
  /** ifExists 'skip' 에서 같은 제목, 같은 형식의 문서가 이미 있어 올리지 않았을 때 'exists' */
  skipped?: 'exists';
  documentId: number;
  /** skipped 이면 그 문서의 현재 판본(판본이 없으면 null) */
  versionId: number | null;
  pageCount?: number;
  title: string;
  newVersion?: boolean;
  textWarning?: string;
  reanchor?: { auto: number; needsReview: number };
  fileKind?: FileKind;
}

/**
 * 파일 이름이 제목인 근거자료 등록. ifExists 'skip' 이면 같은 제목, 같은 형식의 문서가 있을 때 새 버전을 만들지 않는다
 * (문항에서 첨부한 파일을 근거자료에도 올릴 때: 다른 문항의 근거가 걸린 자료를 건드리지 않게)
 */
export function uploadDocAuto(
  file: File,
  year?: number,
  opts?: { ifExists?: 'version' | 'skip' },
): Promise<UploadDocAutoResponse> {
  const fd = new FormData();
  fd.append('file', file, file.name);
  if (year != null) fd.append('year', String(year));
  if (opts?.ifExists) fd.append('ifExists', opts.ifExists);
  return request<UploadDocAutoResponse>('/api/docs/auto', { method: 'POST', formBody: fd }).then(reviewChangedIfMoved);
}

/** 판본 원본 URL. PDF 는 inline 이라 pdf.js 가 그대로 쓴다. 그 외 형식은 서버가 언제나 attachment 로 준다 */
export function versionFileUrl(versionId: number | string): string {
  return `/api/docs/versions/${versionId}/file`;
}

/** 판본 원본 내려받기 URL (PDF 도 attachment) */
export function versionDownloadUrl(versionId: number | string): string {
  return `/api/docs/versions/${versionId}/file?dl=1`;
}

/**
 * 1.7.1 까지 서버가 렌더 모델과 판본 그림을 브라우저 캐시에 1년(immutable) 두게 했다. 지금은 저장하지 않게 하지만
 * 이미 캐시된 항목은 같은 주소로 부르면 서버를 거치지 않고 나온다. 주소에 표지를 붙여 예전 캐시를 쓰지 않는다.
 * 남아 있는 옛 항목은 로그인한 뒤 old-cache.ts 가 지운다.
 */
const CACHE_GENERATION = 'c=2';

/** 렌더 모델이 가리키는 그림 URL (PDF 외 형식). mark: 그림을 보이는 화면의 표지(pictureMark.ts) */
export function versionMediaUrl(versionId: number | string, index: number, mark: string): string {
  return `/api/docs/versions/${versionId}/media/${index}?${CACHE_GENERATION}&${mark}`;
}

/** PDF 외 판본의 렌더 모델 JSON. 형태는 web/src/office/model.ts 의 RenderModel (호출 쪽에서 좁힌다) */
export function fetchVersionRender(versionId: number | string): Promise<unknown> {
  return request<unknown>(`/api/docs/versions/${versionId}/render?${CACHE_GENERATION}`);
}

/** 판본 형식, 쪽 수 (판본 ID 만 아는 화면이 뷰어를 고를 때) */
export interface VersionMeta {
  versionId: number;
  documentId: number;
  title: string;
  versionLabel: string;
  fileKind: FileKind;
  pageCount: number | null;
  isCurrent: boolean;
  fileName: string;
  fileSize: number;
  year: number | null;
}

export function fetchVersionMeta(versionId: number | string): Promise<VersionMeta> {
  return request<VersionMeta>(`/api/docs/versions/${versionId}/meta`);
}

export function fetchVersionAnchors(versionId: number | string): Promise<AnchorsResponse> {
  return request<AnchorsResponse>(`/api/docs/versions/${versionId}/anchors`);
}

/** 검색 결과의 하이라이트(발췌)를 열 자리 (ANC-10). 현재 버전의 앵커가 먼저, 없으면 가장 최근 버전의 앵커 */
export interface PassageTargetResponse {
  documentId: number;
  versionId: number | null;
  anchorId: number | null;
  status: string | null;
  isCurrent: boolean | null;
}

/** 발췌 번호 한 번의 조회로 문서, 버전, 앵커를 받는다. 발췌나 문서가 지워졌으면 404(ApiError) */
export function fetchPassageTarget(passageId: number): Promise<PassageTargetResponse> {
  return request<PassageTargetResponse>(`/api/passages/${passageId}/target`);
}

export function fetchVersionPageText(versionId: number | string): Promise<PageTextResponse> {
  return request<PageTextResponse>(`/api/docs/versions/${versionId}/page-text`);
}

export function createAnchor(body: CreateAnchorRequest): Promise<CreateAnchorResponse> {
  return request<CreateAnchorResponse>('/api/anchors', { method: 'POST', jsonBody: body });
}

/** 그림 전체 연결 응답: 처음이면 새 발췌(created), 그 그림에 근거가 있으면 거기에 문항을 더한다(added = 새로 이은 문항) */
export interface ImageAnchorResponse {
  passageId: number;
  anchorId: number;
  created: boolean;
  added?: number[];
}

/** 그림 판본: 그림 전체를 문항 근거로 연결 (글자가 없어 드래그 대신) */
export function createImageAnchor(body: {
  documentVersionId: number;
  questionIds: number[];
  color?: string;
}): Promise<ImageAnchorResponse> {
  return request<ImageAnchorResponse>('/api/anchors/image', { method: 'POST', jsonBody: body });
}

/** 그림 판본: 새 버전에서 확인 필요로 넘어온 근거를 그림 전체로 확정 */
export function confirmImageAnchor(anchorId: number): Promise<{ ok: boolean; passageId: number; anchorId: number }> {
  return request<{ ok: boolean; passageId: number; anchorId: number }>(`/api/anchors/${anchorId}/confirm-image`, {
    method: 'POST',
    jsonBody: {},
  }).then(reviewChanged);
}

/** 확인 필요 근거의 새 위치 (만들기 요청의 위치 부분: 고른 버전, 인용, 오프셋, 쪽, PDF 좌표). 고른 버전이 근거의 버전과 다르면 서버가 거절한다 */
export type RelocateAnchorRequest = Pick<
  CreateAnchorRequest,
  | 'documentVersionId'
  | 'quoteExact'
  | 'quotePrefix'
  | 'quoteSuffix'
  | 'startOffset'
  | 'endOffset'
  | 'pageStart'
  | 'pageEnd'
  | 'rects'
>;

/**
 * 확인 필요 근거의 새 위치 지정: 같은 발췌(passageId)와 그 문항 연결을 그대로 두고 현재 버전의 위치만 바꾼다.
 * 확인 필요 목록과 발췌 검색의 옛 인용도 함께 바뀐다(서버 한 트랜잭션)
 */
export function relocateAnchor(
  anchorId: number,
  body: RelocateAnchorRequest,
): Promise<{ ok: boolean; passageId: number; anchorId: number; questions: { id: number; questionNo: string }[] }> {
  return request<{ ok: boolean; passageId: number; anchorId: number; questions: { id: number; questionNo: string }[] }>(
    `/api/anchors/${anchorId}/relocate`,
    { method: 'POST', jsonBody: body },
  ).then(reviewChanged);
}

/** 만들기 요청에서 새 위치 지정에 쓰는 위치 부분만 고른다 (문항, 색, 겹침 무시 같은 만들기 전용 값은 뺀다) */
export function relocateBodyFrom(req: CreateAnchorRequest): RelocateAnchorRequest {
  const body: RelocateAnchorRequest = {
    documentVersionId: req.documentVersionId,
    quoteExact: req.quoteExact,
    startOffset: req.startOffset,
    endOffset: req.endOffset,
    pageStart: req.pageStart,
    pageEnd: req.pageEnd,
  };
  if (req.quotePrefix != null) body.quotePrefix = req.quotePrefix;
  if (req.quoteSuffix != null) body.quoteSuffix = req.quoteSuffix;
  if (req.rects != null) body.rects = req.rects;
  return body;
}

/**
 * 기존 발췌(passage)에 문항 추가 연결: 중복은 서버가 무시.
 * versionId 는 화면이 보고 있는 버전(필수): 서버는 그 버전이 현재 버전일 때만 잇는다(아니면 409)
 */
export function addPassageLink(
  passageId: number,
  questionId: number,
  versionId: number,
): Promise<{ ok?: boolean }> {
  return request<{ ok?: boolean }>(`/api/passages/${passageId}/links`, {
    method: 'POST',
    jsonBody: { questionId, versionId },
  });
}

/**
 * 문항-발췌 연결 해제.
 * 마지막 연결이면 409 {error:'last_link', requiresConfirm:true} 로 ConflictError 가 던져진다 —
 * 호출측에서 확인 후 confirm=true 로 재호출하면 링크 해제 + passage soft-delete.
 * versionId 는 화면이 본 버전(필수): 이전 버전이면 서버가 409, 모르면(null) 400 으로 거절한다
 */
export function removePassageLink(
  passageId: number,
  questionId: number,
  confirm: boolean,
  versionId: number | null,
): Promise<{ ok?: boolean; passageDeleted?: boolean }> {
  const params = new URLSearchParams();
  if (confirm) params.set('confirm', '1');
  if (versionId != null) params.set('versionId', String(versionId));
  return request<{ ok?: boolean; passageDeleted?: boolean }>(
    `/api/passages/${passageId}/links/${questionId}?${params.toString()}`,
    { method: 'DELETE' },
  ).then(reviewChanged);
}

export function fetchQuestionEvidence(questionId: number | string): Promise<EvidenceResponse> {
  return request<EvidenceResponse>(`/api/questions/${questionId}/evidence`);
}

export function patchQuestionEvidence(
  questionId: number | string,
  items: EvidencePatchItem[],
): Promise<EvidenceResponse> {
  return request<EvidenceResponse>(`/api/questions/${questionId}/evidence`, {
    method: 'PATCH',
    jsonBody: { items },
  });
}

/** 통합 지침서 전문 검색 (FTS kind='page_text', 3자 미만 LIKE 폴백) — year 지정 시 그 연도 판본만 */
export function searchDocsFulltext(q: string, year?: number): Promise<DocSearchResponse> {
  const qs = year != null ? `&year=${year}` : '';
  return request<DocSearchResponse>(`/api/docs/search?q=${encodeURIComponent(q)}${qs}`);
}

// ── 엑셀 내보내기 (Day 3 — 설계서 §6.3, §6.1) ─────────────────────────────────
// 바이너리 다운로드는 request() 래퍼(JSON 전용)를 쓰지 않고 별도 헬퍼로 처리한다.

/** Content-Disposition 에서 RFC5987 filename*(우선) 또는 filename= 을 추출 */
function filenameFromDisposition(disposition: string | null): string | null {
  if (!disposition) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      /* fallthrough */
    }
  }
  const plain = /filename="?([^"]+)"?/i.exec(disposition);
  return plain?.[1] ?? null;
}

/** 브라우저 저장 트리거 (Blob → 임시 URL → 앵커 클릭) */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * xlsx 등 바이너리 GET 다운로드.
 * - 세션 쿠키 동봉, 오류(401/403/…)는 request() 와 동일한 한국어 메시지로 throw.
 * - 파일명은 서버 Content-Disposition 을 우선, 없으면 fallbackName.
 */
async function downloadBinary(path: string, fallbackName: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, null, '서버에 연결할 수 없습니다. 서버 PC가 켜져 있는지, 네트워크가 연결되어 있는지 확인하세요.');
  }
  if (!res.ok) {
    let errBody: ApiErrorBody | null = null;
    try {
      const t = await res.text();
      errBody = t ? (JSON.parse(t) as ApiErrorBody) : null;
    } catch {
      errBody = null;
    }
    if (res.status === 401 && !window.location.pathname.startsWith('/login')) {
      window.location.assign('/login');
    }
    throw new ApiError(res.status, errBody, messageFor(res.status, errBody));
  }
  const blob = await res.blob();
  const name = filenameFromDisposition(res.headers.get('Content-Disposition')) ?? fallbackName;
  saveBlob(blob, name);
}

/** 분야별 엑셀 내보내기 (editor↑) */
export function downloadCategoryExcel(
  categoryId: number | string,
  fallbackName = '분야_문항내보내기.xlsx',
): Promise<void> {
  return downloadBinary(`/api/export/category/${categoryId}.xlsx`, fallbackName);
}

/** 전체 엑셀 내보내기 (editor↑) — cycleId 지정 시 그 연도(주기) 기준 */
export function downloadAllExcel(cycleId?: number): Promise<void> {
  const qs = cycleId != null ? `?cycle=${cycleId}` : '';
  return downloadBinary(`/api/export/all.xlsx${qs}`, '전체_문항내보내기.xlsx');
}

/** 문항 엑셀 양식 다운로드 (editor↑). 엑셀 가져오기는 아직 없다(§6.1) */
export function downloadTemplateExcel(): Promise<void> {
  return downloadBinary('/api/export/template.xlsx', '문항_엑셀_양식.xlsx');
}

// ── 운영 점검 (admin — 백업·무결성·상태) ─────────────────────────────────────

export interface BackupFileInfo {
  file: string;
  bytes: number;
  at: string;
}

/** 원본 파일까지 담은 전체 백업: 원본이 빠졌거나 손상됐으면 complete=false (이름도 -incomplete) */
export interface FullBackupInfo extends BackupFileInfo {
  complete: boolean;
  /** ZIP 자체의 이상: 만든 뒤 크기가 바뀜, ZIP 목록을 읽을 수 없음, 생성 기록이 없음(확인 전). 있으면 complete=false */
  problem?: 'size_changed' | 'not_zip' | 'no_record' | null;
  missingCount: number | null;
  corruptCount: number | null;
}

export interface AdminStatus {
  disk: { totalBytes: number; freeBytes: number; usedPct: number } | null;
  backups: {
    count: number;
    latest: string | null;
    latestBytes: number | null;
    latestAt: string | null;
    /** 가장 최근 백업이 불완전한 전체 백업인가 */
    latestIncomplete?: boolean;
    /** DB 만 담은 백업(야간 자동, 빠른 백업) 가운데 최신 */
    latestDb?: BackupFileInfo | null;
    /** 전체 백업(원본 포함) 가운데 최신 */
    latestFull?: FullBackupInfo | null;
    /** 가장 최근의 완전한 전체 백업 */
    latestCompleteFull?: BackupFileInfo | null;
    /** 마지막 야간 자동 백업 실패(그 뒤 성공하면 null) */
    lastDailyFailure?: { at: string; details: string } | null;
  };
  integrity: { ok: boolean; checkedAt: string } | null;
  config: { port: number; dataDir: string; maxPdfMB: number };
  /** 서버가 쓰는 시간대와 답할 때의 서버 시각 'YYYY-MM-DD HH:mm' */
  timeZone?: { zone: string; offset: string; source: 'env' | 'system' | 'default'; now: string };
}

/** 저장 파일이 쓰이는 곳. id 가 없으면 열 수 없는 곳이다(지운 자료 등) */
export interface FileUse {
  label: string;
  documentId?: number;
  versionId?: number;
  questionId?: number;
  richDocId?: number;
}

/**
 * 점검이 찾은 이상 한 건. 점검마다 실린 값이 다르다: 파일 점검은 sha256, fileName, relPath, usedIn(V7-OPS-02),
 * 나머지는 문항이나 자료의 id 와 이름. 모르는 값은 화면이 그대로 적는다
 */
export interface IntegrityOffender {
  reason?: string;
  sha256?: string;
  fileName?: string | null;
  relPath?: string;
  usedIn?: FileUse[];
  questionId?: number;
  questionNo?: string;
  documentId?: number;
  versionId?: number;
  versionLabel?: string;
  title?: string;
  [key: string]: unknown;
}

export interface IntegrityCheck {
  name: string;
  ok: boolean;
  offenderCount: number;
  /** 앞 50건까지 */
  offenders: IntegrityOffender[];
}

export interface IntegrityResult {
  checkedAt: string;
  ok: boolean;
  checks: IntegrityCheck[];
}

export interface BackupBundleResult {
  /** 빠른 백업은 늘 true. 전체 백업은 원본 누락, 손상이 없을 때만 true */
  ok: boolean;
  zipFile: string;
  zipPath: string;
  zipBytes: number;
  snapshotBytes: number;
  manifest: { fileCount: number; totalBytes: number; missingCount: number };
  createdAt: string;
}

export function fetchAdminStatus(): Promise<AdminStatus> {
  return request<AdminStatus>('/api/admin/status');
}

export function runAdminBackup(): Promise<BackupBundleResult> {
  return request<BackupBundleResult>('/api/admin/backup', { method: 'POST' });
}

/** 전체 백업(PDF 포함) 결과 — 빠른 백업 결과에 파일 수·누락 수가 더해진다 */
export interface FullBackupResult extends BackupBundleResult {
  /** ZIP에 담긴 원본 파일 수(DB 스냅샷·목록 제외) */
  fileCount: number;
  /** 원본이 없어 담지 못한 파일 수 */
  missingCount: number;
  /** 담았지만 내용이 저장할 때와 달라(SHA-256 불일치) 손상으로 본 파일 수 */
  corruptCount?: number;
  /** 누락도 손상도 없을 때만 true (false 면 ZIP 이름에 -incomplete) */
  complete?: boolean;
}

export function runAdminFullBackup(): Promise<FullBackupResult> {
  return request<FullBackupResult>('/api/admin/backup/full', { method: 'POST' });
}

export function fetchIntegrity(): Promise<IntegrityResult> {
  return request<IntegrityResult>('/api/admin/integrity');
}

export function runIntegrity(): Promise<IntegrityResult> {
  return request<IntegrityResult>('/api/admin/integrity/run', { method: 'POST' });
}

/**
 * 없어졌거나 손상된 저장 파일을 같은 내용의 원본으로 되살린다. restored: 되살린 자리 수, intact: 멀쩡해서 그대로 둔 자리 수.
 * 저장한 적 없는 내용이면 404 not_stored(details 에 이유)
 */
export function restoreStoredFile(file: File): Promise<{ fileName: string; restored: number; intact: number }> {
  const fd = new FormData();
  fd.append('file', file);
  return request('/api/admin/files/restore', { method: 'POST', formBody: fd });
}
