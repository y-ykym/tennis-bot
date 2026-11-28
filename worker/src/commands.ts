// ============================================================
// グループで受け付ける合言葉の台帳と、クイックリプライ(メッセージの下に並ぶ丸いボタン。2026-11-06 追加)
//
//   合言葉はここが唯一の定義。各モジュール(line.ts・auto.ts・card.ts・contacts.ts・event-notify.ts・help.ts)は
//   ここから re-export している(循環 import を避けるため、このファイルは何も import しない)。
//
//   text: ひらがなの合言葉(打ちやすさ優先)。クイックリプライのボタンを押したときに送られるのもこの文字
//   label: ボタンに見せる文字(絵文字つき。20 文字まで)。表示だけで、送られるのは text
//     (ボタンが送る文字を別の言葉(予約の一覧 など)にする案は 2026-11-06 に本人判断で取りやめ。言葉を 1 つにする)
//
//   bot が送るメッセージ(reply・push)の一番下に、この 6 つのボタンを line.ts が自動で付ける。
//   LINE の決まり: ボタンは bot のメッセージにしか付かない・スマホ版 LINE だけに出る・次の発言が来ると消える・
//   最大 13 個・ボタンの大きさと文字の大きさは変えられない。
//
//   Pi と GitHub Actions 用の同じボタン一覧は lib/quick-reply.ts(CommonJS)。両方が同じ中身であることを
//   test/commands.test.mjs が確かめる(ずれたらテストが落ちる)。
// ============================================================

import type { messagingApi } from '@line/bot-sdk'; // 型だけ借りる(実行時には読み込まない)
import type { Message } from './types.ts';

interface Command {
  key: string;
  text: string;
  label: string;
}

export interface QuickReplyButton {
  label: string;
  text: string;
}

export const COMMANDS: Command[] = [
  { key: 'reservations', text: 'よやく', label: '📅 予約の一覧' },
  { key: 'events', text: 'いべんと', label: '🔎 イベント' },
  { key: 'auto', text: 'せってい', label: '⚙️ 設定' }, // 2026-09-25 まで「じどう」
  { key: 'card', text: 'うけつけ', label: '🪪 受付カード' },
  { key: 'contacts', text: 'きゃんせる', label: '📞 電話番号' },
  { key: 'help', text: 'へるぷ', label: '📖 使い方' },
];

function byKey(key: string): Command {
  const c = COMMANDS.find((x) => x.key === key);
  if (!c) throw new Error(`合言葉の定義がありません: ${key}`);
  return c;
}

export const COMMAND_TEXT = byKey('reservations').text;
export const EVENT_COMMAND_TEXT = byKey('events').text;
export const AUTO_COMMAND_TEXT = byKey('auto').text;
export const CARD_COMMAND_TEXT = byKey('card').text;
export const CONTACT_COMMAND_TEXT = byKey('contacts').text;
export const HELP_COMMAND_TEXT = byKey('help').text;

// クイックリプライのボタン一覧(lib/quick-reply.ts と同じ中身)。並びはよく使う順(2026-11-06 本人決定)。へるぷカードの行の順とは別
const QUICK_REPLY_ORDER = ['reservations', 'card', 'contacts', 'events', 'auto', 'help'];
export const QUICK_REPLY_BUTTONS: QuickReplyButton[] = QUICK_REPLY_ORDER.map((k) => ({ label: byKey(k).label, text: byKey(k).text }));

export function buildQuickReply(buttons: QuickReplyButton[] = QUICK_REPLY_BUTTONS): messagingApi.QuickReply {
  return { items: buttons.map((b) => ({ type: 'action', action: { type: 'message', label: b.label, text: b.text } })) };
}

// messages(1〜5 件の配列)の最後のメッセージにクイックリプライを付けた新しい配列を返す。
// 元の配列・オブジェクトは変えない。すでに quickReply が付いていればそのまま。空配列はそのまま
export function withQuickReply(messages: Message[], buttons: QuickReplyButton[] = QUICK_REPLY_BUTTONS): Message[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  if (!last || typeof last !== 'object' || last.quickReply) return messages;
  return [...messages.slice(0, -1), { ...last, quickReply: buildQuickReply(buttons) }];
}
