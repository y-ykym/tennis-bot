// ============================================================
// フェーズ11: 予約が成立した直後に Worker へ「その人の Google カレンダーを同期して」と頼む(待たない)。
//
// 同期は Worker が都サイトから予約一覧を取り直して行う。都サイトが混んで一覧を取れないと(結果の noDelete に 'site')、
// 「追加 0」で終わって新しい予約が載らない(2026-11-22 0 時の先着受付: 成立 2 件とも 502 で空振りし、毎時 0 分の同期まで載らなかった)。
// 空振り・失敗・頼めなかったときは retryMs 後にやり直す(maxRetries 回まで)。それでも駄目なら毎時の同期に任せる。
// 認証・権限の失敗(auth)はやり直しても直らないのでやり直さない。
//
//   const request = createCalendarSyncRequester({ trigger: (person, reason) => Promise<result>, log });
//   request('A', 'auto-booked');
// ============================================================
import { errorMessage, isUnknownArray, prop, str } from './guard.ts';
import type { Log, TimerHandle, Timers } from './types.ts';

export const CALENDAR_RETRY_MS = 3 * 60 * 1000;
export const CALENDAR_RETRY_MAX = 3;

export function createCalendarSyncRequester({
  trigger,
  log = () => {},
  retryMs = CALENDAR_RETRY_MS,
  maxRetries = CALENDAR_RETRY_MAX,
  timers = { setTimeout, clearTimeout },
}: {
  trigger: (person: 'A' | 'B', reason: string) => Promise<unknown>; // Worker の応答(同期の結果)。中身は下で確かめながら読む
  log?: Log;
  retryMs?: number;
  maxRetries?: number;
  timers?: Timers;
}) {
  const pending = new Map<string, TimerHandle>(); // person → やり直しのタイマー(新しい依頼が来たら入れ替える)

  function run(person: 'A' | 'B', reason: string, attempt: number): Promise<void> {
    const again = (why: string): void => {
      if (attempt >= maxRetries) {
        log(`[gcal] ${person} のカレンダー同期: ${why}。やり直しは ${maxRetries} 回までなので、毎時の同期に任せます`);
        return;
      }
      log(`[gcal] ${person} のカレンダー同期: ${why}。${Math.round(retryMs / 60000)} 分後にやり直します(${attempt + 1}/${maxRetries} 回目)`);
      pending.set(person, timers.setTimeout(() => {
        pending.delete(person);
        void run(person, reason, attempt + 1);
      }, retryMs));
    };
    return Promise.resolve()
      .then(() => trigger(person, reason))
      .then((r: unknown) => {
        const st = prop(r, person);
        const skipped = prop(r, 'skipped');
        if (skipped) return log(`[gcal] ${person} のカレンダー同期: skipped(${str(skipped)})`);
        const error = prop(st, 'error');
        if (error) {
          if (prop(st, 'auth')) return log(`[gcal] ${person} のカレンダー同期: 失敗 ${str(error)}(認証・権限のためやり直しません)`);
          return again(`失敗 ${str(error)}`);
        }
        log(`[gcal] ${person} のカレンダー同期: 追加 ${str(prop(st, 'inserted') ?? '-')} / 更新 ${str(prop(st, 'updated') ?? '-')} / 削除 ${str(prop(st, 'deleted') ?? '-')}`);
        const noDelete = prop(st, 'noDelete');
        if (isUnknownArray(noDelete) && noDelete.includes('site')) again('都サイトから予約一覧を取れず、新しい予約が載っていない可能性があります');
      })
      .catch((e: unknown) => again(`頼めませんでした(${errorMessage(e)})`));
  }

  return function request(person: unknown, reason: string): Promise<void> {
    if (person !== 'A' && person !== 'B') return Promise.resolve();
    const t = pending.get(person);
    if (t) {
      timers.clearTimeout(t);
      pending.delete(person);
    }
    return run(person, reason, 0);
  };
}
