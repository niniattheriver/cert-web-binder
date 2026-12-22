// 저장 파일을 되살린 뒤의 첨부 미리보기: 되살리기 전에 읽거나 해석한 손상본은 캐시에 남지도, 되살린 뒤에 온 요청에 돌아가지도
// 않아야 한다. 내려받은 파일과 자료 점검은 멀쩡한데 미리보기만 손상본이면 알아차리기 어렵다.
// 파일 읽기와 해석을 잠시 붙잡아 그 사이에 되살린다. 저장, 형식 판별, 해석은 실제 코드를 쓴다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../docs/store.js';
import { closeIdleWorkers } from '../jobs/isolated.js';
import { makeDocx, PNG_1X1, pt, sectPr } from '../office/docx/testkit.js';
import { attachmentPath } from '../richdocs/service.js';
import { attachmentMedia, buildPreview, forgetPreview, generationOf, type ModelPreview } from './preview.js';
import { placeBuffer, placeUploadedFile } from './stored-file.js';

interface Hold {
  reached: () => void;
  release: Promise<void>;
}

/** 다음 해석 한 번을 결과를 넘기기 직전에 붙잡는다 */
const gate = vi.hoisted(() => ({ parse: null as Hold | null }));

vi.mock('../office/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../office/index.js')>();
  return {
    ...real,
    extractOfficeIsolated: async (...args: Parameters<typeof real.extractOfficeIsolated>) => {
      const h = gate.parse;
      gate.parse = null;
      const result = await real.extractOfficeIsolated(...args);
      h?.reached();
      await h?.release;
      return result;
    },
  };
});

/** reached: 붙잡는 자리에 이르면 풀린다. release: 놓아준다 */
function newHold(): { hold: Hold; reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const hold = { reached: reach, release: new Promise<void>((r) => (release = r)) };
  return { hold, reached, release };
}

const holdNextParse = (): { reached: Promise<void>; release: () => void } => {
  const h = newHold();
  gate.parse = h.hold;
  return h;
};

/** 다음 파일 읽기 한 번을 붙잡는다: 바이트는 이미 읽었고 부른 쪽에 넘기기 직전이다 */
const holdNextRead = (): { reached: Promise<void>; release: () => void } => {
  const h = newHold();
  const real = fs.promises.readFile;
  vi.spyOn(fs.promises, 'readFile').mockImplementationOnce((async (...args: Parameters<typeof real>) => {
    const buf = await real(...args);
    h.hold.reached();
    await h.hold.release;
    return buf;
  }) as typeof real);
  return h;
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-preview-restore-'));
const filesDir = path.join(root, 'files');
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  closeIdleWorkers();
  fs.rmSync(root, { recursive: true, force: true });
});

interface Stored {
  name: string;
  good: Buffer;
  sha256: string;
  file: string;
}

/** 저장본이 손상된 첨부 하나 */
function storeDamaged(name: string, good: Buffer, bad: Buffer): Stored {
  const sha256 = sha256Hex(good);
  const file = attachmentPath(filesDir, sha256);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bad);
  return { name, good, sha256, file };
}

let seq = 0;
const damagedText = (): Stored => {
  seq += 1;
  return storeDamaged(`record-${seq}.txt`, Buffer.from(`RIGHT 가상 기록 ${seq}`), Buffer.from(`WRONG 가상 기록 ${seq}`));
};

const open = async (s: Stored): Promise<ModelPreview> => {
  const r = await buildPreview(s.file, s.name, { sha256: s.sha256 });
  expect(r.kind).toBe('model');
  return r as ModelPreview;
};
/** 미리보기에 보이는 것이 원래 내용(RIGHT)인가 손상본(WRONG)인가 */
const shown = async (s: Stored): Promise<string> => /RIGHT|WRONG/.exec((await open(s)).render.toString('utf8'))![0];

/** 저장 파일을 되살리는 두 함수 */
const WAYS: [string, (s: Stored) => Promise<unknown>][] = [
  [
    '디스크로 받은 파일(첨부, 편집용 원본, 운영 점검)',
    (s) => {
      const tmp = path.join(root, 'upload.tmp');
      fs.writeFileSync(tmp, s.good);
      return placeUploadedFile(tmp, s.file, s.sha256);
    },
  ],
  ['메모리로 받은 파일(편집기 그림, 근거자료)', async (s) => placeBuffer(s.file, s.good, s.sha256)],
];

describe.each(WAYS)('되살린 뒤의 미리보기: %s', (_way, restore) => {
  describe.each(['corrupt', 'missing'] as const)('되살리기 직전의 상태 %s', (state) => {
    /** 손상본을 두거나(corrupt) 없앤(missing) 뒤 되살린다 */
    const breakAndRestore = async (s: Stored): Promise<void> => {
      if (state === 'missing') fs.rmSync(s.file);
      expect(await restore(s)).toMatchObject({ state });
    };

    it('손상본을 본 뒤에 되살리면 원래 내용이 보이고, 다시 열 때는 캐시를 쓴다', async () => {
      const s = damagedText();
      expect(await shown(s)).toBe('WRONG');
      await breakAndRestore(s);
      expect(await shown(s)).toBe('RIGHT');
      expect((await open(s)).render).toBe((await open(s)).render);
    });

    it('손상본을 해석하는 동안 되살리면, 뒤에 온 요청은 그 결과를 나눠 받지 않고 캐시에도 남지 않는다', async () => {
      const s = damagedText();
      const parse = holdNextParse();
      const early = shown(s);
      await parse.reached;
      await breakAndRestore(s);
      const later = shown(s);
      await new Promise((r) => setTimeout(r, 50)); // 뒤 요청이 앞 해석과 만날 자리까지 가게 둔다
      parse.release();
      expect(await later).toBe('RIGHT');
      await early;
      expect(await shown(s)).toBe('RIGHT');
    });

    it('손상본을 읽는 동안 되살리면, 늦게 끝난 읽기가 캐시를 채우지 않는다', async () => {
      const s = damagedText();
      const read = holdNextRead();
      const early = shown(s);
      await read.reached;
      await breakAndRestore(s);
      read.release();
      await early;
      expect(await shown(s)).toBe('RIGHT');
    });
  });
});

it('누가 멀쩡한 파일을 저장 폴더에 직접 넣어 둔 뒤에는, 같은 파일을 다시 올리면 미리보기를 새로 만든다', async () => {
  const s = damagedText();
  expect(await shown(s)).toBe('WRONG');
  fs.writeFileSync(s.file, s.good);
  const tmp = path.join(root, 'upload.tmp');
  fs.writeFileSync(tmp, s.good);
  expect(await placeUploadedFile(tmp, s.file, s.sha256)).toEqual({ state: 'ok' });
  expect(await shown(s)).toBe('RIGHT');
});

describe('저장본의 세대 번호', () => {
  /** 다른 파일을 아주 많이 저장한 것과 같다 */
  const storeManyOthers = (): void => {
    for (let i = 0; i < 1500; i += 1) forgetPreview(sha256Hex(Buffer.from(`다른 파일 ${i}`)));
  };

  it('저장한 파일마다 끝없이 쌓이지 않는다: 다른 파일을 많이 저장하면 목록에서 빠진다', () => {
    const [stored, neverStored] = [sha256Hex(Buffer.from('저장한 파일')), sha256Hex(Buffer.from('저장한 적 없는 파일'))];
    forgetPreview(stored);
    expect(generationOf(stored)).not.toBe(generationOf(neverStored));
    storeManyOthers();
    expect(generationOf(stored)).toBe(generationOf(neverStored));
  });

  it('되살린 뒤 목록에서 빠져도, 되살리기 전에 시작한 해석의 결과는 캐시에 남지 않는다', async () => {
    const s = damagedText();
    const parse = holdNextParse();
    const early = shown(s);
    await parse.reached;
    placeBuffer(s.file, s.good, s.sha256);
    storeManyOthers();
    parse.release();
    await early;
    expect(await shown(s)).toBe('RIGHT');
  });
});

describe('되살린 뒤의 미리보기 그림', () => {
  /** 그림 한 장이 든 Word 문서. 그림 끝의 표식으로 어느 문서의 그림인지 가른다 */
  const docx = (mark: string): Buffer =>
    makeDocx({
      rels: [{ id: 'rImg', type: 'image', target: `media/${mark}.png` }],
      files: { [`word/media/${mark}.png`]: Buffer.concat([PNG_1X1, Buffer.from(mark)]) },
      body:
        '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><a:graphic><a:graphicData uri="x"><pic:pic>' +
        '<pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
        pt(`${mark} 본문`) +
        sectPr(),
    });
  const picture = async (s: Stored): Promise<string | undefined> =>
    (await attachmentMedia(s.file, s.name, s.sha256, 0))?.bytes.subarray(PNG_1X1.length).toString();

  it.each(['corrupt', 'missing'] as const)('그림도 되살린 파일에서 꺼낸다(%s)', async (state) => {
    const s = storeDamaged(`picture-${state}.docx`, docx(`RIGHT-${state}`), docx(`WRONG-${state}`));
    expect(await picture(s)).toBe(`WRONG-${state}`);
    if (state === 'missing') fs.rmSync(s.file);
    expect(placeBuffer(s.file, s.good, s.sha256).state).toBe(state);
    expect(await picture(s)).toBe(`RIGHT-${state}`);
  });
});
