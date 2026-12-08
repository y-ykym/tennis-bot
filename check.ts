#!/usr/bin/env node
// ============================================================
// メイン処理: 空きチェック → 監視条件で絞り込み → 前回との差分検出
//            → 新しい空きだけLINE通知 → 状態保存
//
// 使い方:
//   node check.ts              通常実行(LINE通知あり)
//   node check.ts --dry-run    通知せず内容をコンソール表示のみ
//   MOCK_SLOTS_FILE=test/mock-slots.json node check.ts --dry-run
//                              スクレイピングせずモックデータで動作確認
//
// フェーズ3(自動予約)との分担: 新しい空きのうち、自宅 Pi の自動予約が生きていれば
//   「自動予約の対象(利用日 >= 今日+4 日、除外日以外)」は通知しない(Pi が予約し、結果カードで知らせる)。
//   Pi が止まっていれば従来どおり全部通知する(受け皿)。除外枠(人が手放した枠)は通知しない。
//   Pi の生死と除外一覧は Worker の GET /auto/state から取る(lib/auto-client.ts)。取れなければ全部通知(安全側)
// 予定との突き合わせ(2026-09-27): 通知する枠が残ったら、Worker の GET /auto/plans から A・B の予定(都の予約 + テニスベア)を取り、
//   時間が重なる枠は通知しない。時間が接する枠は同じ公園のものだけ通知する(自動予約と同じルール。lib/auto-rules.ts の filterPlaceConflicts)。
//   予定が取れなければ従来どおり全部通知(安全側)
// 「つうちおふ」中(2026-12-08): Pi の自動予約が動いていれば照会そのものをしない(lib/auto-rules.ts の shouldSkipPolling)
// ============================================================
import fs from 'node:fs';
import { scrapeAvailability, createListScraper } from './lib/scrape.ts';
import { filterTargetSlots } from './lib/filter.ts';
import { loadState, diffNewSlots, saveState } from './lib/state.ts';
import { sendLineMessage, formatMessage, warmupBookingServer } from './lib/notify.ts';
import { splitForNotification, filterPlaceConflicts, shouldSkipPolling } from './lib/auto-rules.ts';
import { fetchAutoState, fetchPlans } from './lib/auto-client.ts';
import { isArrayOf, isRecord, isSlot, toError } from './lib/guard.ts';
import type { SlotList } from './lib/types.ts';

const DRY_RUN = process.argv.includes('--dry-run');

async function main(): Promise<void> {
  const booking = process.env.BOOKING_BASE_URL && process.env.BOOKING_SIGNING_SECRET
    ? { base: process.env.BOOKING_BASE_URL, secret: process.env.BOOKING_SIGNING_SECRET }
    : null;

  // 0. Pi の状態を先に取る。「つうちおふ」中で Pi の自動予約が動いていれば、照会しても通知する先が無いので照会しない(2026-12-08)。
  //    state.json も書き換えない(「つうちおん」に戻した最初の回は、その時点の空きが新しい空きとして届く)
  const autoState = booking ? await fetchAutoState(booking.base, booking.secret) : null;
  if (!process.env.MOCK_SLOTS_FILE && shouldSkipPolling(autoState)) {
    console.log('空き通知は LINE の「つうちおふ」で停止中、自動予約は Pi が稼働中のため、照会しません(都サイトへの通信を減らす)。');
    return;
  }

  // 1. 空き状況を取得
  let slots: SlotList;
  if (process.env.MOCK_SLOTS_FILE) {
    const data: unknown = JSON.parse(fs.readFileSync(process.env.MOCK_SLOTS_FILE, 'utf8'));
    if (!isArrayOf(data, isSlot)) throw new Error(`${process.env.MOCK_SLOTS_FILE} の形が想定外です(空き枠の配列ではない)`);
    slots = data;
    console.log(`[mock] ${process.env.MOCK_SLOTS_FILE} から ${slots.length}件読込`);
  } else {
    try {
      // 空いている枠だけ返る一覧 JSON を公園ごとに 1 本取る(Pi の自動予約と同じ取り方。2026-11-21)。
      // 以前は公園ごとに トップ + 検索 + 週 JSON × 4 の 6 通信(4 公園で 24 通信・週 JSON は 1 本 5.6 秒)だったのを、
      // トップ + 一覧 の 2 通信(4 公園で 8 通信・一覧は 1 本 0.3〜0.4 秒)に減らす。都サイトへの負荷を下げるため。
      // SCRAPE_LIST=0 で以前の取り方に戻す
      if (process.env.SCRAPE_LIST === '0') {
        slots = await scrapeAvailability();
      } else {
        slots = await createListScraper()();
        // 一部の公園だけ取れなかった回は使わない(取れなかった公園の枠が「消えた」ことになり、次の回に同じ空きをもう一度通知してしまう)
        const failed = slots.failures?.[0];
        if (failed) throw failed.error;
      }
    } catch (err) {
      const e = toError(err);
      // メンテナンスや一時的な障害の可能性が高いので、静かにスキップ(次回に任せる)。
      // 定期メンテの時間帯の決め打ちはしない(旧システムの公表値「毎月 27 日 12:00〜28 日 8:45」で
      // 2026-09-27 に稼働中のサイトを 21 時間飛ばしたため撤去。新システムに定期メンテの公表は無い)
      console.log(`取得失敗のためスキップします: ${e.message}`);
      return;
    }
  }

  // 2. 監視条件(平日=猿江19時 / 土日祝=4公園全時間)で絞り込み
  const targets = filterTargetSlots(slots);
  console.log(`空き枠: サイト全体 ${slots.length}件 / 監視対象 ${targets.length}件`);

  // 3. 前回結果と比較して「新しく出た空き」だけ抽出
  const prev = loadState();
  const newSlots = diffNewSlots(prev, targets);

  // 3.5 フェーズ3: Pi の自動予約が生きていれば、対象期間の枠は通知しない(Pi が予約する)。除外枠は通知しない
  let toNotify = newSlots;
  if (newSlots.length > 0 && booking) {
    const { notify, suppressed, piAlive } = splitForNotification(newSlots, { now: Date.now(), autoState });
    console.log(`自動予約(Pi): ${autoState ? (piAlive ? '稼働中' : autoState.alive ? `生存(mode=${autoState.mode || '?'}, 自動予約は停止中)` : '停止中(生存の合図なし)') : '状態不明'}${autoState?.notifyEnabled === false ? ' / 空き通知は LINE の「つうちおふ」で停止中' : ''}`);
    for (const s of suppressed) console.log(`  通知しない: ${s.slot.date} ${s.slot.time} ${s.slot.facility} (${s.reason})`);
    toNotify = notify;
  }

  // 3.6 予定との突き合わせ: A・B の予定と時間が重なる枠は通知しない。接する枠は同じ公園のものだけ通知する(取れなければ全部通知)
  if (toNotify.length > 0 && booking) {
    const res = await fetchPlans(booking.base, booking.secret);
    if (res) {
      const { notify, suppressed } = filterPlaceConflicts(toNotify, res.plans);
      console.log(`A・B の予定 ${res.plans.length} 件と照合${res.failed?.length ? `(取れなかった分: ${res.failed.join('、')}。その分の重なりは判定できない)` : ''}`);
      for (const s of suppressed) console.log(`  通知しない: ${s.slot.date} ${s.slot.time} ${s.slot.facility} (${s.reason})`);
      toNotify = notify;
    }
  }

  // 4. 新しい空きがあればLINEへ通知(Flex Message。dry-run時はテキスト表現で表示)
  if (toNotify.length > 0) {
    if (DRY_RUN) {
      console.log('[dry-run] 送信される通知内容:\n' + formatMessage(toNotify));
    } else {
      // 予約支援サーバー(フェーズ2)を通知と同時に起こしておく(コールドスタート対策。失敗しても通知は送る)
      const [sent] = await Promise.allSettled([sendLineMessage(toNotify), warmupBookingServer()]);
      if (sent.status === 'rejected') {
        // 今月の LINE の通数を使い切っているときは、月が替わるまで何度やっても送れない。失敗にせず結果を保存して終える
        // (失敗にすると 3 分おきに同じ空きを送ろうとして、月末まで失敗の記録が並ぶ。自動予約は Pi が別に動いている)
        const reason: unknown = sent.reason;
        if (!(isRecord(reason) && reason.quotaExceeded)) throw toError(reason);
        console.log(`LINE の今月の通数を使い切っているため通知できませんでした (${toNotify.length}件)。結果は保存して続けます。`);
      } else {
        console.log(`LINE通知を送信しました (${toNotify.length}件)`);
      }
    }
  } else {
    console.log(newSlots.length > 0 ? '新しい空きはすべて自動予約の対象(または除外枠・予定と重なる枠)のため通知しません。' : '新しい空きはありません。');
  }

  // 5. 今回の結果を保存(次回の比較用)
  saveState(targets);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
