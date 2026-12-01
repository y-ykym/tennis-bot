// ============================================================
// 確認画面(prwea1000.jsp)の JS を、確認画面の POST と同時に取り寄せておく(2026-12-01)
//   確認画面は「文書の応答(約 5 秒)→ 文書に書かれた JS 6 本(1 本 5〜6 秒。同時に読まれる)」の 2 段待ちになっている。
//   11 月中旬から都サイトの応答が遅くなり、枠選択 → 確認画面が 5〜10 秒 → 12〜16 秒に延びた。
//   JS をその予約の手続きの中で先に取り寄せておき、ブラウザが JS を求めたらそれを渡すと、2 段目の待ちが文書の待ちと重なる。
//   ・毎回その場でサイトから取り寄せる(手元に控えない)。10/25 に見送った「JS を控えて差し込む案」(古い JS で動く心配)とは別物
//   ・ブラウザの読み込みの代わりに取るだけなので、確認画面まで進んだ回はサイトへの通信の本数は同じ
//   ・取り寄せに失敗した・一覧に無い JS は、ブラウザがそのまま読み込む(従来どおり)
//   ・止めるのは CONFIRM_JS_PREFETCH=0
// ============================================================

// 確認画面が読み込む JS のうち、止めずに読むもの(2026-12-01 に保存済みの確認画面で確認。止めるもの: reserve.ts の route)
export const CONFIRM_SCRIPTS = ['js/lib/jquery-4.0.0.min.js', 'js/paw_bsui.js', 'js/paw_doaction.js', 'js/paw_errormsg.js', 'js/paw_common.js', 'js/prwea1000.js?y=20260705'];

// 照合のかぎ: パス(クエリ ?y=… は付け替えられることがあるので見ない)
export function scriptKey(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

export interface FetchedScript {
  status: number;
  contentType: string;
  body: Buffer;
}
export type ScriptFetcher = (url: string) => Promise<FetchedScript>;

export interface ScriptStash {
  // 取り寄せを始める(結果は待たない)
  start(urls: string[]): void;
  // ブラウザの読み込みと突き合わせる。取り寄せ中・済みのものがあれば 1 回だけ返す(失敗・200 以外は null = ブラウザに読ませる)
  take(url: string): Promise<FetchedScript | null> | null;
  stats(): { started: number; used: number; failed: number; readyMs: number | null };
}

export function createScriptStash(fetcher: ScriptFetcher, now: () => number = Date.now): ScriptStash {
  const pending = new Map<string, Promise<FetchedScript | null>>();
  let started = 0;
  let used = 0;
  let failed = 0;
  let startedAt = 0;
  let lastDoneAt: number | null = null;
  let outstanding = 0;
  return {
    start(urls) {
      startedAt = now();
      for (const url of urls) {
        const key = scriptKey(url);
        if (!key || pending.has(key)) continue;
        started++;
        outstanding++;
        const p = fetcher(url)
          .then((r) => (r.status === 200 ? r : null))
          .catch(() => null)
          .then((r) => {
            if (!r) failed++;
            outstanding--;
            if (outstanding === 0) lastDoneAt = now();
            return r;
          });
        pending.set(key, p);
      }
    },
    take(url) {
      const key = scriptKey(url);
      const p = key ? pending.get(key) : undefined;
      if (!key || !p) return null;
      pending.delete(key);
      used++;
      return p;
    },
    stats() {
      return { started, used, failed, readyMs: lastDoneAt === null ? null : lastDoneAt - startedAt };
    },
  };
}
