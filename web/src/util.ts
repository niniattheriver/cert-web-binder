/** 공통 유틸 — 표시 포맷터 (UI 전용, 도메인 로직 없음) */

/** SQLite 정수 불리언(0/1)과 JS boolean을 모두 허용해 참/거짓으로 변환 */
export function truthy(v: boolean | 0 | 1 | number | null | undefined): boolean {
  return !!v;
}

/**
 * 개정 사유 표시 문구 — 문항 PDF의 공식 개정 요약표에서 온 값이면 출처를 붙인다.
 * 서버가 본문 비교로 만든 폴백 문구('…(개정표 미기재)')에는 붙이지 않는다(자기모순 방지).
 */
export function revisionNoteLabel(note: string | null | undefined): string | null {
  if (!note) return null;
  return note.includes('개정표 미기재') ? note : `개정 요약표: ${note}`;
}

/** ISO 일시 → 'YYYY-MM-DD HH:mm' (파싱 실패 시 원문 반환) */
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '없음';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 점수, 배점, 합계 표시: 저장한 자릿수 그대로 보인다(4.99점을 반올림하면 감점이 만점으로 읽힌다).
 * 소수를 더해 생기는 끝자리 오차(0.30000000000000004)만 지운다. 엑셀의 수도 같다(server export/workbook.ts tidy)
 */
export function fmtNum(v: number | null | undefined): string {
  return v == null ? '없음' : String(Number(v.toPrecision(12)));
}

/**
 * 비율(%)을 소수 digits 자리로 반올림한다. 전체가 0이면 null.
 * 다 차지 않았으면 반올림해도 100 이 되지 않게 한 눈금 아래로 둔다(400문항 가운데 399문항은 99%).
 * 엑셀의 달성률도 같은 규칙이다(server export/workbook.ts achievement)
 */
export function percentOf(part: number, whole: number, digits = 0): number | null {
  if (whole <= 0) return null;
  const unit = 10 ** digits;
  // 0.1 + 0.2 같은 끝자리 오차를 먼저 없앤다: 엑셀(workbook.ts 의 tidy)과 같은 값이 나오게
  const [p, w] = [Number(part.toPrecision(12)), Number(whole.toPrecision(12))];
  const pct = Math.round((p / w) * (100 * unit)) / unit;
  return pct >= 100 && p < w ? 100 - 1 / unit : pct;
}

/** 파일 크기(바이트) → '350KB', '1.2MB' (빠른 보기 창, 첨부 목록과 같은 표기). 값이 없으면 '없음' */
export function fmtFileSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '없음';
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / 1024 / 1024) * 10) / 10}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/** 오류 → 사용자 표시용 한국어 메시지 */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/**
 * 글머리기호 글리프 교정(표시용): 일부 PDF가 글머리기호를 사설영역(PUA) 코드포인트로 내보내
 * 표준 폰트에서 "두부(▯)"로 깨져 보인다. 알려진 불릿 PUA(U+F09F, U+F0B7)를
 * 마크다운 불릿 크기의 작은 동그라미 •(U+2022)로 치환한다(인라인 표시용).
 * 상세 본문은 QuestionBody가 이 문자를 감지해 들여쓰기+CSS 동그라미로 렌더한다.
 * 저장 텍스트는 건드리지 않는다(canon_norm 무접촉) — 표시 계층 전용.
 */
const BULLET_PUA_RE = new RegExp('[\\uF09F\\uF0B7]', 'g');
export function fixBullets(s: string | null | undefined): string {
  return s == null ? '' : s.replace(BULLET_PUA_RE, '•');
}

/** 괄호 앞 띄어쓰기: 한글 바로 뒤면 붙이고, 그 밖(영문, 숫자, 기호)이면 한 칸 띄운다 */
export function withParen(text: string, inner: string): string {
  return /[\u3131-\u318E\uAC00-\uD7A3]$/.test(text) ? `${text}(${inner})` : `${text} (${inner})`;
}
