import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { fullTextOf } from '../pdf/offsets.js';
import { loadPracticeMaterials } from './practice-materials.js';

const root = fs.realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const release = await import(pathToFileURL(path.join(root, 'packaging/release-lib.mjs')).href);

it('배포본에 담은 파일만으로 연습용 예시를 읽고, 지침서의 인용 위치가 원문과 맞는다', async () => {
  const stage = fs.mkdtempSync(path.join(root, '.practice-'));
  try {
    release.copyPracticeMaterials(root, stage);
    const dir = path.join(stage, 'server/practice');
    const names = fs.readdirSync(dir);
    expect(names).toHaveLength(6); // 문항과 지침서 PDF 4부, 인용 위치, 글꼴 라이선스
    expect(names.reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0)).toBeLessThan(1024 * 1024);
    expect(release.REQUIRED_LICENSE_FILES).toContain('server/practice/OFL.txt');
    expect(fs.readFileSync(path.join(dir, 'OFL.txt'), 'utf8')).toContain('SIL OPEN FONT LICENSE');
    const { categories, documents, scores } = await loadPracticeMaterials(stage);
    const questions = categories.flatMap((c) => c.questions);
    expect(questions).toHaveLength(55);
    expect(documents).toHaveLength(2);
    expect(documents.flatMap((d) => d.anchors)).toHaveLength(3);
    for (const doc of documents) {
      expect(doc.buffer.byteLength).toBeGreaterThan(0);
      for (const a of doc.anchors) {
        expect(fullTextOf(doc.pages).slice(a.startOffset, a.endOffset)).toBe(a.quoteExact);
        for (const no of a.questionNos) expect(questions.some((q) => q.questionNo === no)).toBe(true);
      }
    }
    for (const s of scores) {
      expect(questions.find((q) => q.questionNo === s.questionNo)?.maxScore).toBeGreaterThanOrEqual(s.score);
    }
  } finally {
    if (path.dirname(fs.realpathSync(stage)) !== root) throw new Error('연습용 예시 시험 폴더를 확인하세요.');
    fs.rmSync(stage, { recursive: true, maxRetries: 5 });
  }
}, 30_000);
