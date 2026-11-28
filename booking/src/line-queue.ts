// ============================================================
// LINE への push を「届くまで持ち越す」小さな待ち行列。
//
// 自宅回線(モバイル回線のホームルーター)は数分の断が起きる。予約の結果カードを送る瞬間に切れていると、その場の再試行(数秒)では
// 届かず、利用者には「結果が返ってこない」と見える(2026-09-13 21:34 に実際に起きた)。
// 送れなかったカードはファイルに保存し、1 分ごとに再送を試みる。届いたら消す。古すぎるものは諦める。
//
//   const q = createLineQueue({ file, push: (message) => Promise, log })
//   await q.send(message, '結果カード')   … その場で 1 回送る。失敗したら保存して後で再送
//   await q.flush()                        … 保存分をまとめて再送(タイマーからも呼ぶ)
//   q.start() / q.stop()                   … 1 分ごとの再送タイマー
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, parseJson, readPendingList } from './guard.ts';
import type { PendingItem } from './guard.ts';
import type { Log } from './types.ts';

const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000; // これ以上古いものは送らない(6 時間後に届いても混乱するだけ)
const DEFAULT_INTERVAL_MS = 60 * 1000;

export function createLineQueue({
  file,
  push,
  log = () => {},
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  now = Date.now,
}: {
  file: string;
  push: (message: unknown) => Promise<unknown>; // message は送る側が渡したもの、またはファイルから読み戻したもの(中身は push 側で確かめる)
  log?: Log;
  maxAgeMs?: number;
  intervalMs?: number;
  now?: () => number;
}) {
  // 保存分を読む。配列でなければ空、形の違う 1 件({ at, what, message } でないもの)は捨てる
  const load = (): PendingItem[] => {
    try {
      return readPendingList(parseJson(fs.readFileSync(file, 'utf8')));
    } catch {
      return [];
    }
  };
  const save = (list: PendingItem[]): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (list.length === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.writeFileSync(file, JSON.stringify(list));
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  let flushing = false;

  async function send(message: unknown, what: string): Promise<boolean> {
    try {
      await push(message);
      log(`${what}を LINE に送りました`);
      return true;
    } catch (e) {
      const list = load();
      list.push({ at: now(), what, message });
      save(list);
      log(`${what}の LINE 送信に失敗。持ち越して 1 分ごとに再送します(${errorMessage(e)})`);
      return false;
    }
  }

  async function flush(): Promise<{ sent: number; kept: number; dropped: number }> {
    if (flushing) return { sent: 0, kept: 0, dropped: 0 };
    flushing = true;
    try {
      const list = load();
      if (list.length === 0) return { sent: 0, kept: 0, dropped: 0 };
      const keep: PendingItem[] = [];
      let sent = 0;
      let dropped = 0;
      for (const item of list) {
        if (now() - item.at > maxAgeMs) {
          dropped++;
          log(`持ち越していた${item.what}は古すぎるため送らずに捨てました(${Math.round((now() - item.at) / 60000)}分経過)`);
          continue;
        }
        try {
          await push(item.message);
          sent++;
          log(`持ち越していた${item.what}を LINE に送りました(${Math.round((now() - item.at) / 60000)}分遅れ)`);
        } catch {
          keep.push(item);
        }
      }
      save(keep);
      return { sent, kept: keep.length, dropped };
    } finally {
      flushing = false;
    }
  }

  return {
    send,
    flush,
    pending: () => load().length,
    start() {
      if (!timer) timer = setInterval(() => flush().catch((e: unknown) => log(`持ち越し分の再送でエラー: ${errorMessage(e)}`)), intervalMs);
      return this;
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
