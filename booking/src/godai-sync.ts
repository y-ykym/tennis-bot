// ============================================================
// テニススクール(GODAI)の受講予定を定期的に取り、Worker へ届ける(Worker がその人の Google カレンダーの GODAI の予定を直す)。
//
// なぜ Pi か: Worker(Cloudflare)からは GODAI の振替システムに入れない(ログインは通るが、その先で NoAccess と拒否される。2026-12-11)。
// 自宅の回線からは入れるので、取るのは Pi、カレンダーに書くのは Worker、と分ける。
//
//   const sync = createGodaiSync({ fetchLessons, send, person: 'A', log });
//   sync.start();            // firstMs 後に 1 回、その後は everyMs おき
//   await sync.runOnce();    // 今すぐ 1 回(手動の確認用)
//
// 方針:
//   - 取れなかった回・届けられなかった回は何もしない(カレンダーの予定はそのまま)。次の回にやり直す
//   - 認証エラー(会員番号・パスワード違い)は、繰り返すとロックの恐れがあるので authPauseMs の間は取りに行かない
//   - ログに会員番号・パスワードは出さない(件数だけ)
// ============================================================
import { errorMessage, prop, str } from './guard.ts';
import type { Log, TimerHandle, Timers } from './types.ts';

export const GODAI_SYNC_EVERY_MS = 3 * 60 * 60 * 1000;
export const GODAI_SYNC_FIRST_MS = 2 * 60 * 1000;
export const GODAI_AUTH_PAUSE_MS = 24 * 60 * 60 * 1000;

export function createGodaiSync<L>({
  fetchLessons,
  send,
  person,
  log = () => {},
  everyMs = GODAI_SYNC_EVERY_MS,
  firstMs = GODAI_SYNC_FIRST_MS,
  authPauseMs = GODAI_AUTH_PAUSE_MS,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
}: {
  fetchLessons: () => Promise<L[]>;
  send: (lessons: L[]) => Promise<unknown>; // Worker の応答 { [person]: 同期の結果 }
  person: 'A' | 'B';
  log?: Log;
  everyMs?: number;
  firstMs?: number;
  authPauseMs?: number;
  now?: () => number;
  timers?: Timers;
}) {
  let timer: TimerHandle | null = null;
  let pausedUntil = 0;

  // 1 回ぶん。戻り値: 'ok' | 'paused' | 'auth' | 'fetch-failed' | 'send-failed'
  async function runOnce(): Promise<string> {
    if (now() < pausedUntil) {
      log('[godai] 認証エラーの後なので、今回は取りに行きません');
      return 'paused';
    }
    let lessons: L[];
    try {
      lessons = await fetchLessons();
    } catch (e) {
      if (prop(e, 'name') === 'GodaiAuthError') {
        pausedUntil = now() + authPauseMs;
        log(`[godai] ログインできませんでした(${errorMessage(e)})。${Math.round(authPauseMs / 3600000)} 時間は取りに行きません。.env の GODAI_USER_A / GODAI_PASS_A を確かめてください`);
        return 'auth';
      }
      log(`[godai] 受講予定を取れませんでした(カレンダーはそのまま。次の回にやり直します): ${errorMessage(e)}`);
      return 'fetch-failed';
    }
    try {
      const st = prop(await send(lessons), person);
      const skipped = prop(st, 'skipped');
      const error = prop(st, 'error');
      if (skipped) log(`[godai] 受講予定 ${lessons.length} 件を届けました。カレンダー同期: skipped(${str(skipped)})`);
      else if (error) log(`[godai] 受講予定 ${lessons.length} 件を届けましたが、カレンダー同期に失敗: ${str(error)}`);
      else log(`[godai] 受講予定 ${lessons.length} 件 → カレンダー 追加 ${str(prop(st, 'inserted') ?? '-')} / 更新 ${str(prop(st, 'updated') ?? '-')} / 削除 ${str(prop(st, 'deleted') ?? '-')}`);
      return 'ok';
    } catch (e) {
      log(`[godai] 受講予定を Worker に届けられませんでした(次の回にやり直します): ${errorMessage(e)}`);
      return 'send-failed';
    }
  }

  function schedule(ms: number): void {
    timer = timers.setTimeout(() => {
      void runOnce().finally(() => {
        if (timer !== null) schedule(everyMs);
      });
    }, ms);
  }

  return {
    runOnce,
    start(): void {
      if (timer !== null) return;
      schedule(firstMs);
    },
    stop(): void {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
  };
}
