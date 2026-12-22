/**
 * 엑셀 내보내기 — ExcelJS 워크북 생성 (설계서 §6.3, §6.1)
 * - buildExportWorkbook: 분야별/전체 왕복 내보내기(문항·채점·근거요약 + 분야별 합계 행 + 전체 합계).
 * - buildTemplateWorkbook: §6.1 가져오기 양식(+안내 시트).
 *
 * 합계 계산(bootstrap, 인쇄와 같은 정의: domain/completion.ts countedInTotals):
 *   취득(scoreSum) = Σ 예, 아니오, 합산, 자동의 점수              // 아니오는 0, 해당없음/미선택 제외
 *                    배점을 벗어난 점수는 넣지 않고, 뺀 문항 수를 합계 행의 달성률 옆에 적는다
 *   만점(maxSum)   = Σ max_score, 지금도 고를 수 있는 해당없음은 제외
 *   달성률          = maxSum>0 ? round(scoreSum/maxSum*100, 0.1) : null   // 만점에 못 미치면 100 이 되지 않는다
 */
import ExcelJS from 'exceljs';
import { countedInTotals } from '../domain/completion.js';
import type { AnswerChoice, ExportCategory, ExportQuestionRow, QuestionTypeCode } from './data.js';

// ── 표시 매핑 ────────────────────────────────────────────────────────────────

const TYPE_LABEL: Record<QuestionTypeCode, string> = {
  core: '핵심',
  required: '필요',
  basic: '기본',
};
const CHOICE_LABEL: Record<AnswerChoice, string> = {
  yes: '예',
  no: '아니오',
  na: '해당없음',
};

/** 완성도 파생(저장 안 함): 완료(채점과 근거) / 진행 중(둘 중 하나) / 시작 전(둘 다 없음) + 검토완료.
 *  화면 목록(web status.ts)과 같은 정의: 채점 상태는 수집 계층이 공용 정의(domain/completion.ts)로 실어 온다.
 *  채점 중(예 + 점수 없음, 합산 일부 채점, 세부항목 배점의 합이 다른 합산)은 근거가 있어도 진행 중이다(CS-09, SCO-03, R3-12).
 *  grading 이 없는 행(직접 만든 행)은 예전 기준(선택 또는 합산, 자동 점수 있음)으로 본다. */
export function statusText(q: ExportQuestionRow): string {
  const grading =
    q.grading ??
    (q.answerChoice != null || (q.scoringMode !== 'simple' && q.score != null) ? 'done' : 'none');
  const graded = grading === 'done';
  const prepared = q.hasEvidence;
  const base =
    graded && prepared ? '완료' : graded || prepared || grading === 'partial' ? '진행 중' : '시작 전';
  return q.reviewed ? `${base}, 검토완료` : base;
}

/** 문항 행의 상태 칸: 상태 뒤에, 점수를 그대로 믿으면 안 되는 까닭을 적는다.
 *  합계 행에는 뺀 문항 수만 나오므로 어느 문항인지는 여기서 보인다. 까닭이 없으면 statusText 그대로다 */
function statusCell(q: ExportQuestionRow): string {
  const notes = [statusText(q)];
  if (countedInTotals(q).excluded) notes.push('배점을 벗어난 점수(합계 제외)');
  else if (q.leafSumMismatch) notes.push('세부항목 배점의 합이 문항 배점과 다름(항목 구성 확인 필요)');
  if (q.scoringMode === 'simple' && q.answerChoice === 'na' && !q.allowNa) {
    notes.push('해당없음을 고를 수 없음(다시 채점 필요)');
  }
  if (q.needsRecheck) notes.push('재확인 필요');
  return notes.join(', ');
}

export interface CategoryTotals {
  scoreSum: number;
  maxSum: number;
  /** 달성률(%) — 소수 1자리 반올림. 분모 0이면 null. */
  achievementPct: number | null;
  /** 배점을 벗어나 취득에서 뺀 점수가 있는 문항 수 (합계 행이 적는다) */
  excludedCount: number;
}

/** 소수를 더해 생기는 끝자리 오차(0.30000000000000004)를 지운다: 칸의 수가 화면, 인쇄에 보이는 수(web util.ts fmtNum)와 같다 */
function tidy(v: number): number {
  return Number(v.toPrecision(12));
}

/** 달성률: 만점에 못 미치면 반올림해도 100% 라고 하지 않는다(화면, 인쇄의 web util.ts percentOf 와 같은 규칙) */
function achievement(scoreSum: number, maxSum: number): number | null {
  if (maxSum <= 0) return null;
  const pct = Math.round((scoreSum / maxSum) * 1000) / 10;
  return pct >= 100 && scoreSum < maxSum ? 99.9 : pct;
}

/** 분야(또는 문항 묶음) 합계: 해당없음은 분모(만점)에서 제외(고를 수 없게 된 해당없음은 남긴다).
 *  합산/자동 모드는 answer_choice 없이 score 가 유효 총점 (bootstrap 집계와 동일 정의 — Phase 3a) */
export function computeTotals(questions: ExportQuestionRow[]): CategoryTotals {
  let scoreSum = 0;
  let maxSum = 0;
  let excludedCount = 0;
  for (const q of questions) {
    const counted = countedInTotals(q);
    scoreSum += counted.score;
    maxSum += counted.max;
    if (counted.excluded) excludedCount += 1;
  }
  scoreSum = tidy(scoreSum);
  maxSum = tidy(maxSum);
  return { scoreSum, maxSum, achievementPct: achievement(scoreSum, maxSum), excludedCount };
}

/** 합계 행의 상태 칸: 달성률, 그리고 배점을 벗어나 합계에서 뺀 점수가 있으면 그 문항 수(조용히 빼지 않는다) */
function pctText(pct: number | null, excludedCount: number): string {
  const base = pct != null ? `달성률 ${pct}%` : '달성률 없음';
  if (excludedCount === 0) return base;
  return `${base}${pct != null ? ' ' : ''}(배점을 벗어난 점수 ${excludedCount}문항 제외)`;
}

/**
 * DB 의 UTC ISO 일시 → 서버 현지 시각 'YYYY-MM-DD HH:mm' (화면 fmtDate 와 같은 형식).
 * UTC 문자열을 그대로 쓰면 한국 시각 00~09시 수정이 하루 앞 날짜로 보인다. 읽지 못하는 값은 그대로 둔다.
 */
export function localDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * XML 1.0 이 허용하지 않는 비문자 U+FFFE, U+FFFF 를 뺀다. ExcelJS 는 제어 문자는 빼 주지만 이 둘은
 * 그대로 써서, 셀 하나에만 있어도 Excel 이 파일을 손상으로 보고 ExcelJS 도 다시 읽지 못한다(엑셀 왕복 불가).
 * 텍스트 지침서(UTF-8)의 비문자는 정본 글자에 남아 근거 인용으로 들어올 수 있다.
 */
export function xmlSafe(s: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 0xfffe || c === 0xffff) {
      out += s.slice(from, i);
      from = i + 1;
    }
  }
  return from === 0 ? s : out + s.slice(from);
}

/** 머리글/바닥글 글자: & 는 명령 문자라 두 번 쓰고, 엑셀의 머리글 길이 제한(255자) 안에 들게 부분마다 줄인다 */
function headerText(s: string, max: number): string {
  const t = xmlSafe(s).replace(/\s+/g, ' ').trim();
  return (t.length > max ? `${t.slice(0, max)}…` : t).replace(/&/g, '&&');
}

/**
 * 인쇄 머리글(왼쪽 기관, 가운데 심사 주기와 범위, 오른쪽 내보낸 시각)과 쪽 번호 바닥글.
 * 연도별 파일을 인쇄해 섞어도 어느 심사의 자료인지 보이게 한다. 표 첫 행(열 제목)은 그대로 둔다.
 */
function applyPrintHeader(ws: ExcelJS.Worksheet, meta: ExportMeta, createdAt: Date): void {
  const center = [meta.cycleName, meta.scopeLabel].filter((s): s is string => !!s && s.trim() !== '').join(', ');
  let header = '';
  if (meta.orgName && meta.orgName.trim() !== '') header += `&L${headerText(meta.orgName, 60)}`;
  if (center) header += `&C${headerText(center, 90)}`;
  header += `&R${headerText(`내보낸 시각 ${localDateTime(createdAt.toISOString())}`, 40)}`;
  ws.headerFooter.oddHeader = header;
  ws.headerFooter.oddFooter = '&C&P / &N';
}

/** 시트의 글자 셀을 전부 xmlSafe 로 거른다(열을 더해도 빠지지 않게 시트 단위로 한 번에) */
function sanitizeSheet(ws: ExcelJS.Worksheet): void {
  ws.eachRow((row) => {
    row.eachCell((cell) => {
      if (typeof cell.value === 'string') {
        const safe = xmlSafe(cell.value);
        if (safe !== cell.value) cell.value = safe;
      }
    });
  });
}

// ── 열 정의 (§6.3) ───────────────────────────────────────────────────────────

interface ColSpec {
  header: string;
  key: string;
  width: number;
}
const COLUMNS: ColSpec[] = [
  { header: '분야코드', key: 'categoryCode', width: 10 },
  { header: '문항 번호', key: 'questionNo', width: 14 },
  { header: '문항', key: 'body', width: 50 },
  { header: '유형', key: 'type', width: 8 },
  { header: '배점', key: 'maxScore', width: 8 },
  { header: '선택', key: 'choice', width: 12 },
  { header: '점수', key: 'score', width: 8 },
  { header: '지적/권장사항', key: 'findings', width: 30 },
  { header: '답변(평문)', key: 'answer', width: 40 },
  { header: '상태', key: 'status', width: 16 },
  { header: '근거요약', key: 'evidence', width: 45 },
  { header: '최종수정자', key: 'updatedBy', width: 12 },
  { header: '최종수정일시', key: 'updatedAt', width: 20 },
];
// 합계 행에서 값을 채우는 열 위치(1-base) — 재파싱/검증의 기준
export const COL_INDEX = {
  categoryCode: 1,
  maxScore: 5,
  score: 7,
  status: 10,
} as const;

const HEADER_FILL = 'FFE8EEF7';
const SUBTOTAL_FILL = 'FFF3F4F6';
const GRANDTOTAL_FILL = 'FFE5E7EB';

function styleHeaderRow(row: ExcelJS.Row): void {
  row.font = { bold: true };
  row.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  row.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFB0B7C3' } } };
  });
}

export interface ExportMeta {
  orgName?: string;
  cycleName?: string;
  /** 시트에 표기할 범위 명칭 (예: '전체' 또는 '50 개인정보보호') */
  scopeLabel?: string;
  /** '준비도 요약' 시트 데이터 (C-2 — 전체 내보내기에서만 전달. 심사 D-7 점검 회의용) */
  readiness?: {
    categories: {
      code: string;
      name: string;
      questionCount: number;
      noEvidence: number;
      autofilled: number;
      needsRecheck: number;
      metricMissing: number;
    }[];
    totals: {
      noEvidence: number;
      autofilled: number;
      needsRecheck: number;
      metricMissing: number;
      reviewOpen: number;
    };
  };
}

export function buildExportWorkbook(
  categories: ExportCategory[],
  meta: ExportMeta = {},
): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = meta.orgName && meta.orgName.length > 0 ? meta.orgName : '우수검사실 신임인증 웹 바인더';
  wb.created = new Date();

  const ws = wb.addWorksheet('문항', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  ws.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  styleHeaderRow(ws.getRow(1));

  let grandScore = 0;
  let grandMax = 0;
  let grandExcluded = 0;

  for (const cat of categories) {
    for (const q of cat.questions) {
      const scoreCell =
        q.scoringMode !== 'simple'
          ? (q.score ?? null) // 합산/자동 — 구체화된 유효 총점 그대로 (§6.3)
          : q.answerChoice === 'na' || q.answerChoice == null
            ? null
            : (q.score ?? null);
      const row = ws.addRow({
        categoryCode: cat.code,
        questionNo: q.questionNo,
        body: q.body,
        type: q.questionType ? TYPE_LABEL[q.questionType] : '',
        maxScore: q.maxScore ?? null,
        choice: q.answerChoice ? CHOICE_LABEL[q.answerChoice] : '',
        score: scoreCell == null ? null : tidy(scoreCell),
        findings: q.findingsText ?? '',
        answer: q.answerPlain ?? '',
        status: statusCell(q),
        evidence: q.evidenceSummary,
        updatedBy: q.updatedByName ?? '',
        updatedAt: localDateTime(q.updatedAt),
      });
      row.alignment = { vertical: 'top', wrapText: true };
    }

    const totals = computeTotals(cat.questions);
    grandScore = tidy(grandScore + totals.scoreSum);
    grandMax = tidy(grandMax + totals.maxSum);
    grandExcluded += totals.excludedCount;
    const sub = ws.addRow({
      categoryCode: '합계',
      body: `${cat.code} ${cat.name} 합계`,
      maxScore: totals.maxSum,
      score: totals.scoreSum,
      status: pctText(totals.achievementPct, totals.excludedCount),
    });
    sub.font = { bold: true };
    sub.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUBTOTAL_FILL } };
    });
  }

  // 답변 입력칸은 화면에서 빠져 새 자료에는 답변이 없다. 답변이 하나도 없으면 빈 '답변(평문)' 열을 숨긴다
  // (열을 빼면 상태, 근거요약 열 위치(COL_INDEX)가 바뀌므로 자리는 두고 숨기기만 한다. 예전 답변이 있으면 보인다)
  const anyAnswer = categories.some((c) => c.questions.some((q) => (q.answerPlain ?? '').trim() !== ''));
  ws.getColumn('answer').hidden = !anyAnswer;

  // 전체 내보내기(분야 2개↑)일 때만 전체 합계 행
  if (categories.length > 1) {
    const grand = ws.addRow({
      categoryCode: '전체 합계',
      body: '전체 합계',
      maxScore: grandMax,
      score: grandScore,
      status: pctText(achievement(grandScore, grandMax), grandExcluded),
    });
    grand.font = { bold: true };
    grand.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRANDTOTAL_FILL } };
      cell.border = { top: { style: 'medium', color: { argb: 'FF9CA3AF' } } };
    });
  }

  // '준비도 요약' 시트 (C-2 — 전체 내보내기에서만. ①'근거 없음'은 발췌·자유문서·첨부파일·
  // 링크 네 종류 모두 없는 문항 — 대시보드 준비도 진단(computeReadiness)과 동일 정의)
  if (meta.readiness) {
    const rs = wb.addWorksheet('준비도 요약', { views: [{ state: 'frozen', ySplit: 1 }] });
    rs.columns = [
      { header: '분야코드', key: 'code', width: 10 },
      { header: '분야명', key: 'name', width: 26 },
      { header: '문항 수', key: 'questionCount', width: 10 },
      { header: '근거 연결 전', key: 'noEvidence', width: 12 },
      { header: '자동 입력 미확정', key: 'autofilled', width: 16 },
      { header: '재확인 필요', key: 'needsRecheck', width: 12 },
      { header: '지표 미입력(자동배점)', key: 'metricMissing', width: 20 },
    ];
    styleHeaderRow(rs.getRow(1));
    for (const c of meta.readiness.categories) {
      rs.addRow({
        code: c.code,
        name: c.name,
        questionCount: c.questionCount,
        noEvidence: c.noEvidence,
        autofilled: c.autofilled,
        needsRecheck: c.needsRecheck,
        metricMissing: c.metricMissing,
      });
    }
    const t = meta.readiness.totals;
    const totalRow = rs.addRow({
      code: '전체',
      name: `확인 필요 미처리 ${t.reviewOpen}건`,
      questionCount: meta.readiness.categories.reduce((s, c) => s + c.questionCount, 0),
      noEvidence: t.noEvidence,
      autofilled: t.autofilled,
      needsRecheck: t.needsRecheck,
      metricMissing: t.metricMissing,
    });
    totalRow.font = { bold: true };
    totalRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRANDTOTAL_FILL } };
      cell.border = { top: { style: 'medium', color: { argb: 'FF9CA3AF' } } };
    });
  }

  // 문항 본문, 답변, 근거요약(지침서 인용) 같은 자유 글자에 XML 이 받지 않는 글자가 섞여도 파일이 열리게
  wb.eachSheet((sheet) => sanitizeSheet(sheet));
  wb.creator = xmlSafe(wb.creator);
  // 심사 주기(연도)와 범위: 문서 속성 제목과 모든 시트의 인쇄 머리글
  wb.title = xmlSafe([meta.cycleName, meta.scopeLabel, '문항 내보내기'].filter((s) => !!s && s.trim() !== '').join(' '));
  wb.eachSheet((sheet) => applyPrintHeader(sheet, meta, wb.created));
  return wb;
}

// ── §6.1 가져오기 양식 ────────────────────────────────────────────────────────

interface TemplateColSpec {
  header: string;
  key: string;
  width: number;
}
const TEMPLATE_COLUMNS: TemplateColSpec[] = [
  { header: '분야코드', key: 'code', width: 12 },
  { header: '분야명', key: 'name', width: 20 },
  { header: '문항 번호', key: 'no', width: 14 },
  { header: '문항', key: 'body', width: 50 },
  { header: '배점', key: 'max', width: 8 },
  { header: '해당없음가능', key: 'na', width: 14 },
  { header: '유형(선택)', key: 'type', width: 12 },
  { header: '답변(선택)', key: 'answer', width: 40 },
  { header: '근거참조(선택)', key: 'ref', width: 30 },
];

export function buildTemplateWorkbook(): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = '우수검사실 신임인증 웹 바인더';
  wb.created = new Date();

  const ws = wb.addWorksheet('문항', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = TEMPLATE_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  styleHeaderRow(ws.getRow(1));

  // 예시 행(무저작권 가상 문항 — 실제 인증 문항 아님)
  const examples = [
    {
      code: '50',
      name: '개인정보보호',
      no: '50.010.010',
      body: '(예시) 개인정보 처리방침을 수립하여 공개하고 있는가?',
      max: 3,
      na: '아니오',
      type: '핵심',
      answer: '',
      ref: '처리지침 p.12, 처리방침 게시화면',
    },
    {
      code: '50',
      name: '개인정보보호',
      no: '50.010.020',
      body: '(예시) 개인정보 파기 대장을 작성하고 관리하는가?',
      max: 2,
      na: '예',
      type: '기본',
      answer: '',
      ref: '',
    },
  ];
  for (const e of examples) {
    const r = ws.addRow(e);
    r.alignment = { vertical: 'top', wrapText: true };
    r.font = { color: { argb: 'FF6B7280' } }; // 예시행은 회색 — 삭제 후 실데이터 입력 안내
  }

  // 안내 시트
  const guide = wb.addWorksheet('안내');
  guide.columns = [
    { header: '항목', key: 'k', width: 18 },
    { header: '설명', key: 'v', width: 80 },
  ];
  styleHeaderRow(guide.getRow(1));
  const notes: [string, string][] = [
    [
      '사용 방법',
      "‘문항’ 시트의 회색 예시 2행을 지우고 아래 규칙에 따라 문항을 입력하세요. 엑셀 가져오기는 아직 지원하지 않습니다(지금 가져오기 화면은 문항 PDF만 받습니다).",
    ],
    ['분야코드', '분야 식별 코드(필수). 같은 분야는 동일 코드를 사용합니다. 예: 50'],
    ['분야명', '분야 이름(필수). 예: 개인정보보호'],
    ['문항 번호', '문항 식별 번호(필수). 형식 예: 50.010.010'],
    ['문항', '문항 본문(필수).'],
    ['배점', '문항 배점(숫자). 예: 3, 2.5'],
    ['해당없음가능', "‘해당없음’ 선택 허용 여부. ‘예’ 또는 ‘아니오’로 입력."],
    ['유형(선택)', "문항 유형. ‘핵심’, ‘필요’, ‘기본’ 중 하나(비워도 됨)."],
    ['답변(선택)', '초기 답변 평문(비워도 됨).'],
    ['근거참조(선택)', "기존 바인더의 쪽 참조나 검색어. 예: ‘처리지침 p.37, 파기대장’."],
  ];
  for (const [k, v] of notes) {
    const r = guide.addRow({ k, v });
    r.getCell('k').font = { bold: true };
    r.getCell('v').alignment = { wrapText: true, vertical: 'top' };
  }

  return wb;
}
