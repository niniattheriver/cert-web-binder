/**
 * DB 를 열다 난 오류 가운데 파일이 손상된 것(SQLITE_CORRUPT, SQLITE_NOTADB)이면 기동 실패로 보일 문장, 아니면 null.
 * 백업 사본(app-YYYYMMDD.db 등)을 app.db 자리에 덮어쓰면서 예전 app.db-wal 을 남긴 경우가 흔하다: 사본과 어긋난 기록이 섞여
 * 읽지 못한다. 영어 원문 스택만으로는 무엇을 할지 알 수 없었다.
 */
export function corruptDbMessage(err: unknown, dbPath: string): string | null {
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  if (!code.startsWith('SQLITE_CORRUPT') && code !== 'SQLITE_NOTADB') return null;
  return (
    `DB 파일(${dbPath})을 읽을 수 없습니다(${code}). 백업 사본을 app.db 로 복사한 직후라면, 옆에 남은 app.db-wal, app.db-shm 을 ` +
    "다른 폴더로 옮기고 사본을 다시 복사한 뒤 시작하세요. 순서는 docs 폴더의 운영 런북 'DB만 되돌리기'에 있습니다. 지금 파일은 지우지 말고 보관하세요."
  );
}
