// 배포 설정 파일(packaging/)의 정적 시험: 운영 서버에서만 드러나는 설정 누락을 저장소에서 잡는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

/** systemd 유닛에서 한 구역([Service] 등)의 설정 줄만(주석 제외) */
function unitSection(text: string, name: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^\[(.+)\]$/.exec(line);
    if (m) cur = m[1] ?? '';
    else if (cur === name && line && !line.startsWith('#')) out.push(line);
  }
  return out;
}

describe('시간대(LNX-04): 버전 이름의 날짜, 내보내기와 백업 파일 이름, 03:00 자동 백업이 서버 시간대를 따른다', () => {
  it('systemd 유닛은 [Service] 에서 TZ=Asia/Seoul 을 준다(관리자가 바꿀 수 있다는 주석과 함께)', () => {
    const unit = read('packaging/qaevidence.service');
    expect(unitSection(unit, 'Service')).toContain('Environment=TZ=Asia/Seoul');
    expect(unit).toMatch(/#.*바꿔도 된다/);
  });

  it('Dockerfile 은 ENV TZ=Asia/Seoul 을 둔다(컨테이너 기본값은 UTC)', () => {
    const lines = read('packaging/Dockerfile')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('#'));
    const from = lines.findIndex((l) => l.startsWith('FROM '));
    const tz = lines.findIndex((l) => l.trim() === 'ENV TZ=Asia/Seoul');
    expect(from).toBeGreaterThanOrEqual(0);
    expect(tz).toBeGreaterThan(from);
  });
});
