/**
 * fix6-w4a-edit-*.spec.ts 공용 도구(v1.7.2): 저장이 서버에 닿는 때와 화면이 그 답을 듣는 때를 시험이 정하는 앞단.
 * 로그인, 문항 되돌리기 등은 fix3-w3a-edit-helpers.ts 의 것을 쓴다.
 */
import { expect, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * pass: 그대로 넘긴다. hold: 붙잡아 두고 release() 때 서버에 넘긴다(보낸 탭이 닫혀도 넘긴다).
 * hold-answer: 바로 넘기고 답은 release() 때 준다. drop: 서버에 닿기 전에 끊는다. drop-answer: 서버는 처리했지만 답을 주지 않고 끊는다
 */
export type Plan = 'pass' | 'hold' | 'hold-answer' | 'drop' | 'drop-answer';

export interface GatedSave {
  /** '/api/questions/12' 등 */
  path: string;
  body: Record<string, any>;
  plan: Plan;
  /** 서버가 답한 상태 코드. 아직 닿지 않았거나 끊었으면 없다 */
  status?: number;
  release(): void;
}

/** 문항과 자유형식 문서의 저장(PATCH)을 붙잡고 끊을 수 있는 앞단. 나머지 요청은 그대로 지나간다 */
export async function saveGate(target: string | undefined) {
  const to = new URL(target ?? 'http://localhost:5173');
  const saves: GatedSave[] = [];
  let planOf: (body: Record<string, any>) => Plan = () => 'pass';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const isSave = req.method === 'PATCH' && /^\/api\/(questions|richdocs)\/\d+$/.test(req.url ?? '');
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      const body = isSave ? (JSON.parse(raw.toString('utf8')) as Record<string, any>) : {};
      const save: GatedSave = { path: req.url ?? '', body, plan: isSave ? planOf(body) : 'pass', release };
      if (isSave) saves.push(save);
      if (save.plan === 'drop') return res.destroy();
      if (save.plan === 'hold') await released;
      const fwd = http.request(
        { hostname: to.hostname, port: to.port, path: req.url, method: req.method, headers: req.headers },
        async (up) => {
          const answer: Buffer[] = [];
          for await (const c of up) answer.push(c as Buffer);
          save.status = up.statusCode;
          if (save.plan === 'drop-answer') return res.destroy();
          if (save.plan === 'hold-answer') await released;
          res.writeHead(up.statusCode ?? 502, up.headers);
          res.end(Buffer.concat(answer));
        },
      );
      fwd.on('error', () => res.destroy());
      fwd.end(raw);
    });
  });
  // 포트는 운영체제가 주는 빈 것을 쓴다. 정해진 포트만 써야 하는 곳에서는 E2E_PROXY_PORT 로 준다
  await new Promise<void>((resolve) => server.listen(Number(process.env.E2E_PROXY_PORT ?? 0), 'localhost', resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    /** 닿은 차례대로 */
    saves,
    /** 이제부터 닿는 저장을 어떻게 다룰지 */
    plan(f: (body: Record<string, any>) => Plan) {
      planOf = f;
    },
    /** 조건에 맞는 저장이 앞단에 닿기를 기다린다 */
    async next(match: (body: Record<string, any>) => boolean): Promise<GatedSave> {
      await expect.poll(() => saves.some((s) => match(s.body)), { timeout: 10_000 }).toBe(true);
      return saves.find((s) => match(s.body))!;
    },
    async close() {
      for (const s of saves) s.release();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 상태 문구(selector 의 첫 요소)가 바뀔 때마다 적는다. 돌려준 함수가 지금까지 적은 것을 준다 */
export async function watchText(p: Page, selector: string): Promise<() => Promise<string[]>> {
  await p.evaluate((sel) => {
    const log: string[] = [];
    (window as unknown as Record<string, string[]>)[`watch:${sel}`] = log;
    const note = () => {
      const text = document.querySelector(sel)?.textContent ?? '';
      if (log[log.length - 1] !== text) log.push(text);
    };
    note();
    new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, selector);
  return () => p.evaluate((sel) => (window as unknown as Record<string, string[]>)[`watch:${sel}`]!, selector);
}

/** 적어 둔 상태 문구 가운데 '저장됨 HH:MM' 이 나온 횟수 */
export const savedTimes = (log: string[]): number => log.filter((t) => t.startsWith('저장됨')).length;
