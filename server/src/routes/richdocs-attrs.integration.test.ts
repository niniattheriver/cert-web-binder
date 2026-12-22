// 자유형식 문서 JSON 의 속성 허용 목록 (AS-07, AS-08, AS-09)
// 편집기(Tiptap)는 표 칸 align 을 style 문자열에 그대로 이어 붙이고, colspan 만큼 열을 만들고, 링크의 rel, target, class 를
// 문서 JSON 값 그대로 그린다. 서버는 저장할 때 이 속성들을 허용 목록에 맞춰 고쳐 담는다(정상 값은 그대로 둔다).
import type Database from 'better-sqlite3';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/migrate.js';
import { createRichDocsRouter } from './richdocs.js';

let tmpDir: string;
let db: Database.Database;
let server: Server;
let base: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbinder-rich-attrs-'));
  db = openDatabase(path.join(tmpDir, 'test.db'));
  db.prepare(
    `INSERT INTO user (username, pw_hash, display_name, role, active) VALUES ('editor1','x','편집자','editor',1)`,
  ).run();
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: number } }).session = { userId: 1 };
    next();
  });
  app.use('/api', createRichDocsRouter(db, { filesDir: path.join(tmpDir, 'files') }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method: string, urlPath: string, bodyObj?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: bodyObj !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** 저장된 본문(서버 정본)을 객체로 */
function stored(id: number): any {
  const row = db.prepare('SELECT content_json FROM rich_doc WHERE id = ?').get(id) as { content_json: string };
  return JSON.parse(row.content_json);
}

const cellDoc = (attrs: Record<string, unknown>, type = 'tableCell') => ({
  type: 'doc',
  content: [
    {
      type: 'table',
      content: [{ type: 'tableRow', content: [{ type, attrs, content: [{ type: 'paragraph' }] }] }],
    },
  ],
});
const cellAttrs = (doc: any) => doc.content[0].content[0].content[0].attrs;

const linkDoc = (mark: Record<string, unknown>) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: '규정 보기', marks: [mark] }] }],
});
const textNode = (doc: any) => doc.content[0].content[0];

describe('자유형식 문서 속성 허용 목록: 저장할 때 고쳐 담는다', () => {
  it('정상 값(align center, justify, colspan 2, 열 너비, 기본 링크)은 그대로 저장된다', async () => {
    const r = await api('POST', '/api/richdocs', {
      title: '정상 표',
      contentJson: cellDoc({ align: 'center', colspan: 2, rowspan: 1, colwidth: [120, 0] }),
    });
    expect(r.status).toBe(201);
    expect(cellAttrs(stored(r.body.id))).toEqual({ align: 'center', colspan: 2, rowspan: 1, colwidth: [120, 0] });
    const j = await api('POST', '/api/richdocs', { title: '양쪽 맞춤', contentJson: cellDoc({ align: 'justify' }, 'tableHeader') });
    expect(cellAttrs(stored(j.body.id)).align).toBe('justify');

    const link = {
      type: 'link',
      attrs: { href: 'https://example.org/a', target: '_blank', rel: 'noopener noreferrer nofollow', class: null, title: null },
    };
    const l = await api('POST', '/api/richdocs', { title: '정상 링크', contentJson: linkDoc(link) });
    expect(l.status).toBe(201);
    expect(textNode(stored(l.body.id)).marks).toEqual([link]);
    const mail = await api('POST', '/api/richdocs', { title: '메일', contentJson: linkDoc({ type: 'link', attrs: { href: 'mailto:dpo@example.org' } }) });
    expect(textNode(stored(mail.body.id)).marks[0].attrs.href).toBe('mailto:dpo@example.org');
  });

  it('AS-07: 표 칸 align 에 CSS 를 이어 붙인 값은 버린다(배열로 감싼 값도)', async () => {
    const evil = 'left; position: fixed; inset: 0; z-index: 2147483647; background: #fff url(http://evil.invalid/beacon.png)';
    for (const align of [evil, [evil], 'LEFT', 'start']) {
      const r = await api('POST', '/api/richdocs', { title: 'align', contentJson: cellDoc({ align }) });
      expect(r.status).toBe(201);
      expect(cellAttrs(stored(r.body.id)).align, JSON.stringify(align)).toBeNull();
      expect(JSON.stringify(stored(r.body.id))).not.toContain('evil.invalid');
    }
  });

  it('AS-08: colspan, rowspan 은 1..100 정수로, 열 너비는 숫자 배열만 받는다', async () => {
    const r = await api('POST', '/api/richdocs', {
      title: 'span',
      contentJson: cellDoc({ colspan: 20_000_000, rowspan: '3000000', colwidth: ['100px; position: fixed'] }),
    });
    expect(r.status).toBe(201);
    expect(cellAttrs(stored(r.body.id))).toEqual({ colspan: 100, rowspan: 100, colwidth: null });
    const neg = await api('POST', '/api/richdocs', { title: 'span', contentJson: cellDoc({ colspan: -4, rowspan: 'x' }) });
    expect(cellAttrs(stored(neg.body.id))).toEqual({ colspan: 1, rowspan: 1 });
  });

  it('AS-09: 링크의 rel 은 늘 noopener, class 는 없애고, target 은 _blank 또는 없음만 둔다', async () => {
    const r = await api('POST', '/api/richdocs', {
      title: 'link',
      contentJson: linkDoc({
        type: 'link',
        attrs: { href: 'http://intranet.invalid/rule', target: '_top', rel: 'opener', class: 'btn btn-primary' },
      }),
    });
    expect(r.status).toBe(201);
    const attrs = textNode(stored(r.body.id)).marks[0].attrs;
    expect(attrs).toEqual({ href: 'http://intranet.invalid/rule', target: '_blank', rel: 'noopener noreferrer nofollow', class: null });
    // 문자열이 아닌 type 으로 link 검사를 비켜 가는 표시도 같은 규칙
    const sneaky = await api('POST', '/api/richdocs', {
      title: 'link',
      contentJson: linkDoc({ type: ['link'], attrs: { href: 'https://example.org', rel: 'opener', class: 'btn' } }),
    });
    const m = textNode(stored(sneaky.body.id)).marks[0];
    expect(m.type).toBe('link');
    expect(m.attrs.rel).toBe('noopener noreferrer nofollow');
    expect(m.attrs.class).toBeNull();
  });

  it('AS-09: http(s), mailto 가 아닌 주소의 링크 표시는 떼고 글자만 남긴다', async () => {
    for (const href of ['javascript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'vbscript:x', '/q/1', 42]) {
      const r = await api('POST', '/api/richdocs', { title: 'href', contentJson: linkDoc({ type: 'link', attrs: { href } }) });
      expect(r.status).toBe(201);
      const t = textNode(stored(r.body.id));
      expect(t.text).toBe('규정 보기');
      expect(t.marks ?? [], String(href)).toEqual([]);
    }
  });

  it('코드 블록 language 는 class 로 그려지므로 짧은 이름만 받는다', async () => {
    const doc = { type: 'doc', content: [{ type: 'codeBlock', attrs: { language: 'x btn btn-primary' }, content: [{ type: 'text', text: 'a' }] }] };
    const r = await api('POST', '/api/richdocs', { title: 'code', contentJson: doc });
    expect(stored(r.body.id).content[0].attrs.language).toBeNull();
    const ok = { type: 'doc', content: [{ type: 'codeBlock', attrs: { language: 'sql' }, content: [{ type: 'text', text: 'a' }] }] };
    const r2 = await api('POST', '/api/richdocs', { title: 'code', contentJson: ok });
    expect(stored(r2.body.id).content[0].attrs.language).toBe('sql');
  });

  it('문자열로 보낸 문서와 수정(PATCH)에도 같은 규칙이 적용되고, 고칠 것이 없는 문자열은 그대로 둔다', async () => {
    const s = await api('POST', '/api/richdocs', { title: '문자열', contentJson: JSON.stringify(cellDoc({ align: 'left;color:red' })) });
    expect(cellAttrs(stored(s.body.id)).align).toBeNull();

    const plain = JSON.stringify(cellDoc({ align: 'right' }), null, 2);
    const p = await api('POST', '/api/richdocs', { title: '그대로', contentJson: plain });
    const row = db.prepare('SELECT content_json FROM rich_doc WHERE id = ?').get(p.body.id) as { content_json: string };
    expect(row.content_json).toBe(plain);

    const u = await api('PATCH', `/api/richdocs/${p.body.id}`, {
      rowVersion: 1,
      contentJson: linkDoc({ type: 'link', attrs: { href: 'https://example.org', rel: 'opener' } }),
    });
    expect(u.status).toBe(200);
    expect(textNode(stored(p.body.id)).marks[0].attrs.rel).toBe('noopener noreferrer nofollow');
    // 응답 본문도 고친 정본이다
    expect(u.body.contentJson).not.toContain('"opener"');
  });
});
