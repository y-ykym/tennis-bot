// ============================================================
// テニススクール(GODAI)の「空いたら振替」の見張り(2026-12-11)。
//
// LINE の「ふりかえ」で入れた枠(Worker の KV)を 9 分おきに読み、枠があるときだけ GODAI の空き状況を見る。
// 空いていたら、お休み済みの回(振替残)の一番古い分を使って振替し、結果を LINE に知らせて見張りから外す。
//
//   const watch = createGodaiWatch({ fetchWatch, fetchVacancies, transfer, drop, notify, resync, mode, log });
//   watch.start();           // firstMs 後に 1 回、その後は everyMs おき(±jitterMs のぶれ)
//   await watch.runOnce();   // 今すぐ 1 回
//
// 方針:
//   - 見張る枠が無い回は GODAI に行かない(通信しない)
//   - 空き状況は 1 か月 1 通信。ログインは持ち回す(呼ぶ側の fetchVacancies が lib/godai.ts の hold を使う)
//   - 振替は 1 回の見回りで 1 枠だけ(続けて何枠も動かさない)。登録は lib/godai.ts が 1 回だけ送る
//   - 枠に振替元の回(slot.source)があれば、お休みの分ではなくその回から移す。その回の 1 時間前を過ぎたら外して知らせる
//   - お休みの分(振替残)が 0 回なら、それを使う枠(slot.source が無い枠)は空いても振り替えられないので、まとめて外して 1 通で知らせる(2026-12-22)
//   - 結果ごと: done / already / no_source / unknown は見張りから外して知らせる。full(先に取られた)は黙って見張りを続ける。
//     failed は 3 回続いたら外して知らせる。外せなかった枠は、この起動のあいだ二度と振替しない(二重の振替を防ぐ)
//   - 認証エラー(会員番号かパスワードが違う)は authPauseMs の間は何もしない(繰り返すとロックの恐れ)。止めたことは LINE に 1 通知らせる
//   - 空き状況を読めない失敗(通信の乱れ・メンテナンスなど)は次の回にやり直す。slowAfter 回続いたら「メンテナンスらしい」と見て
//     slowMs(1 時間)おきに広げ、1 回でも読めたら元の間隔に戻す(2026-12-11 本人決定。知らせは送らない)
//   - mode: 'on' / 'dry'(確認画面まで。1 枠につき 1 回だけ試して知らせる)/ 'off'。.env の GODAI_TRANSFER
// ============================================================
import { watchKey, watchClosed, sourceClosed, cancelPaid, transferResultText, noLeftText, MSG_WATCH_AUTH_PAUSED } from '../../lib/godai-transfer.ts';
import type { WatchSlot } from '../../lib/godai-transfer.ts';
import type { GodaiTransferResult, GodaiRestTarget, GodaiVacancy } from '../../lib/godai.ts';
import { buildTransferResultFlex, buildNoLeftFlex } from './godai-flex.ts';
import { errorMessage, prop } from './guard.ts';
import type { FlexMessage, Log, TimerHandle, Timers } from './types.ts';

// 9 分おき(2026-12-11)。GODAI のログインは約 10 分で切れる(Pi の記録: 10 分未満の回は使い回せ、10 分を超えた回は全部入り直し)。
// ぶれ(±30 秒)を足しても 10 分未満に収まる間隔にして、ログインを毎回使い回す
export const GODAI_WATCH_EVERY_MS = 9 * 60 * 1000;
export const GODAI_WATCH_FIRST_MS = 3 * 60 * 1000;
export const GODAI_WATCH_JITTER_MS = 30 * 1000;
const AUTH_PAUSE_MS = 24 * 60 * 60 * 1000;
const MAX_FAILS = 3;
const SLOW_AFTER = 3; // 空き状況をこの回数続けて読めなかったら
const SLOW_MS = 60 * 60 * 1000; // この間隔に広げる
export type GodaiWatchMode = 'on' | 'dry' | 'off';

export function createGodaiWatch({
  fetchWatch,
  fetchVacancies,
  transferLeft = () => undefined,
  transfer,
  drop,
  notify,
  resync = () => {},
  mode = 'on',
  log = () => {},
  everyMs = GODAI_WATCH_EVERY_MS,
  firstMs = GODAI_WATCH_FIRST_MS,
  jitterMs = GODAI_WATCH_JITTER_MS,
  authPauseMs = AUTH_PAUSE_MS,
  slowAfter = SLOW_AFTER,
  slowMs = SLOW_MS,
  now = Date.now,
  random = Math.random,
  timers = { setTimeout, clearTimeout },
}: {
  fetchWatch: () => Promise<WatchSlot[]>;
  fetchVacancies: (months: number) => Promise<GodaiVacancy[]>;
  transferLeft?: () => number | undefined; // 直前の fetchVacancies で読んだ振替残回数(読めなければ undefined)
  transfer: (target: GodaiRestTarget, opts: { dryRun: boolean; source?: string | undefined }) => Promise<GodaiTransferResult>;
  drop: (slot: WatchSlot) => Promise<unknown>;
  notify: (text: string, card?: FlexMessage | null) => unknown; // card: 振替の結果カード(あればこちらを送る。text は通知用の文字と同じ内容)
  resync?: () => unknown;
  mode?: GodaiWatchMode;
  log?: Log;
  everyMs?: number;
  firstMs?: number;
  jitterMs?: number;
  authPauseMs?: number;
  slowAfter?: number;
  slowMs?: number;
  now?: () => number;
  random?: () => number;
  timers?: Timers;
}) {
  let timer: TimerHandle | null = null;
  let pausedUntil = 0;
  let running = false;
  let fetchFails = 0; // 空き状況を続けて読めなかった回数
  const fails = new Map<string, number>();
  const finished = new Set<string>(); // もう手を出さない枠(済んだ・あきらめた・dry で試した)

  // 今月から何か月ぶん見ればよいか(一番先の枠の月まで。最大 3)
  const monthsFor = (slots: WatchSlot[]): number => {
    const d = new Date(now() + 9 * 3600000);
    const cur = d.getUTCFullYear() * 12 + d.getUTCMonth();
    const far = Math.max(...slots.map((s) => Number(s.date.slice(0, 4)) * 12 + Number(s.date.slice(5, 7)) - 1));
    return Math.min(3, Math.max(1, far - cur + 1));
  };

  // 見張りから外して知らせる
  async function finish(slot: WatchSlot, status: string, source = ''): Promise<void> {
    finished.add(watchKey(slot));
    try {
      await drop(slot);
    } catch (e) {
      log(`[振替] 見張りから外せませんでした(この起動のあいだは手を出しません): ${errorMessage(e)}`);
    }
    const paid = cancelPaid(slot, now());
    const text = transferResultText(status, slot, source, { paid });
    if (text) await Promise.resolve(notify(text, buildTransferResultFlex(status, slot, source, { paid }))).catch((e: unknown) => log(`[振替] 結果を知らせられませんでした: ${errorMessage(e)}`));
  }

  // お休みの分がもう無い: それを使う枠を外して、まとめて 1 通で知らせる。外せなかった枠は次の回にまた試す
  // (finished には入れない。後でお休みを入れて同じ枠を足し直したら、また見張れるように)
  async function dropNoLeft(slots: WatchSlot[]): Promise<void> {
    const dropped: WatchSlot[] = [];
    for (const slot of slots) {
      try {
        await drop(slot);
        dropped.push(slot);
      } catch (e) {
        log(`[振替] 見張りから外せませんでした(次の回にやり直します): ${errorMessage(e)}`);
      }
    }
    if (dropped.length === 0) return;
    log(`[振替] お休みの分(振替残)が 0 回なので、見張りを ${dropped.length} 枠外しました`);
    await Promise.resolve(notify(noLeftText(dropped), buildNoLeftFlex(dropped))).catch((e: unknown) => log(`[振替] 外したことを知らせられませんでした: ${errorMessage(e)}`));
  }

  // ログインできなかった: 見張りを止めて、LINE に 1 通だけ知らせる(止まっている間は runOnce が何もしないので、重ねては送らない)
  async function pauseForAuth(): Promise<void> {
    pausedUntil = now() + authPauseMs;
    log(`[振替] ログインできませんでした。${Math.round(authPauseMs / 3600000)} 時間は見張りを止めます`);
    await Promise.resolve(notify(MSG_WATCH_AUTH_PAUSED)).catch((e: unknown) => log(`[振替] 止めたことを知らせられませんでした: ${errorMessage(e)}`));
  }

  // 1 回ぶん。戻り値: 'off' | 'paused' | 'busy' | 'idle'(見張る枠なし)| 'no_left'(お休みの分が無く全部外した)| 'none'(空きなし)| 'watch-failed' | 'fetch-failed' | 'auth' | 振替の status
  async function runOnce(): Promise<string> {
    if (mode === 'off') return 'off';
    if (now() < pausedUntil) return 'paused';
    if (running) return 'busy';
    running = true;
    try {
      let slots: WatchSlot[];
      try {
        slots = (await fetchWatch()).filter((s) => !watchClosed(s, now()) && !finished.has(watchKey(s)));
      } catch (e) {
        log(`[振替] 見張りの一覧を読めませんでした: ${errorMessage(e)}`);
        return 'watch-failed';
      }
      // 振替元に選んだ回の締切(開始の 1 時間前)を過ぎた枠は、外して知らせる
      for (const slot of slots.filter((x) => sourceClosed(x, now()))) await finish(slot, 'source_closed');
      slots = slots.filter((x) => !finished.has(watchKey(x)));
      if (slots.length === 0) return 'idle';
      let vacancies: GodaiVacancy[];
      try {
        vacancies = await fetchVacancies(monthsFor(slots));
      } catch (e) {
        if (prop(e, 'name') === 'GodaiAuthError') {
          await pauseForAuth();
          return 'auth';
        }
        fetchFails += 1;
        if (fetchFails >= slowAfter) {
          pausedUntil = now() + slowMs;
          log(`[振替] 空き状況を ${fetchFails} 回続けて読めませんでした(${Math.round(slowMs / 60000)} 分後にやり直します): ${errorMessage(e)}`);
        } else {
          log(`[振替] 空き状況を読めませんでした(次の回にやり直します): ${errorMessage(e)}`);
        }
        return 'fetch-failed';
      }
      fetchFails = 0;
      if (mode === 'on' && transferLeft() === 0) {
        const useless = slots.filter((s) => s.source === undefined);
        if (useless.length > 0) await dropNoLeft(useless);
        slots = slots.filter((s) => s.source !== undefined);
        if (slots.length === 0) return 'no_left';
      }
      let hit: { slot: WatchSlot; vacancy: GodaiVacancy } | undefined;
      for (const slot of slots) {
        const vacancy = vacancies.find((v) => watchKey(v) === watchKey(slot));
        if (vacancy) {
          hit = { slot, vacancy };
          break;
        }
      }
      if (!hit) return 'none';
      const { slot, vacancy } = hit;
      const key = watchKey(slot);
      log(`[振替] 空きが出ました: ${slot.date} ${slot.start} ${slot.name}(空き ${vacancy.vacancy})`);
      let result: GodaiTransferResult;
      try {
        result = await transfer({ date: slot.date, course: slot.course, getudo: vacancy.getudo }, { dryRun: mode === 'dry', ...(slot.source ? { source: slot.source } : {}) });
      } catch (e) {
        if (prop(e, 'name') === 'GodaiAuthError') {
          await pauseForAuth();
          return 'auth';
        }
        log(`[振替] 失敗(登録を送る前): ${errorMessage(e)}`);
        result = { status: 'failed' };
      }
      log(`[振替] ${result.status}: ${slot.date} ${slot.start} ${slot.name}`);
      if (result.status === 'full') return 'full'; // 先に取られた。見張りを続ける
      if (result.status === 'failed') {
        const n = (fails.get(key) ?? 0) + 1;
        fails.set(key, n);
        if (n >= MAX_FAILS) await finish(slot, 'failed');
        return 'failed';
      }
      if (result.status === 'dry') {
        // お試し: 見張りは残す(本番に切り替えたら取りに行く)。同じ枠を見回りのたびに知らせないよう、この起動では 1 回だけ
        finished.add(key);
        await Promise.resolve(notify(transferResultText('dry', slot), buildTransferResultFlex('dry', slot))).catch((e: unknown) => log(`[振替] 結果を知らせられませんでした: ${errorMessage(e)}`));
        return 'dry';
      }
      await finish(slot, result.status, result.source);
      if (result.status === 'done' || result.status === 'unknown') {
        void Promise.resolve()
          .then(resync)
          .catch((e: unknown) => log(`[振替] 受講予定の取り直しに失敗: ${errorMessage(e)}`));
      }
      return result.status;
    } finally {
      running = false;
    }
  }

  function schedule(ms: number): void {
    timer = timers.setTimeout(() => {
      void runOnce()
        .catch((e: unknown) => log(`[振替] 見回りで例外: ${errorMessage(e)}`))
        .finally(() => {
          if (timer !== null) schedule(everyMs + Math.round((random() * 2 - 1) * jitterMs));
        });
    }, ms);
  }

  return {
    runOnce,
    start(): void {
      if (timer !== null || mode === 'off') return;
      schedule(firstMs);
    },
    stop(): void {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
  };
}
