// ============================================================
// グループで受け付ける合言葉の台帳と、LINE のクイックリプライ(メッセージの下に並ぶ丸いボタン。2026-11-06 追加)
//
//   合言葉(ひらがな)とボタンの表示は、ここが唯一の定義。Worker(worker/src/commands.ts)も
//   Pi(booking/)も GitHub Actions(lib/notify.ts)も、このファイルを読む(2026-11-28 に 1 か所へまとめた。
//   それまでは Worker 用の同じ一覧が worker/src/commands.ts にもあった)。
//   合言葉やボタンを変えたら、Worker の deploy と Pi の再ビルドの両方が要る(片方だけだと、送り主によってボタンが違う)。
//
//   この bot が送るメッセージ(返信・通知)の一番下のメッセージに、合言葉のボタン列を付ける。
//   ボタンを押すと text がグループに送られ、Worker が合言葉として反応する(打ち込み不要)。
//
//   text: ひらがなの合言葉(打ちやすさ優先)。クイックリプライのボタンを押したときに送られるのもこの文字
//   label: ボタンに見せる文字(絵文字つき。20 文字まで)。表示だけで、送られるのは text
//     (ボタンが送る文字を別の言葉(予約の一覧 など)にする案は 2026-11-06 に本人判断で取りやめ。言葉を 1 つにする)
//
//   LINE の決まり: ボタンは bot のメッセージにしか付かない・スマホ版 LINE だけに出る・
//   次の発言が来ると消える・最大 13 個・label は 20 文字まで・ボタンの大きさと文字の大きさは変えられない。
//
//   Worker が束ねて読むので、このファイルは Node 専用の機能(fs・crypto など)を使わない・何も import しない(型を除く)。
// ============================================================

import type { messagingApi } from '@line/bot-sdk'; // 型だけ借りる(実行時には読み込まない)

type Message = messagingApi.Message;

interface Command {
  key: string;
  text: string;
  label: string;
}

interface QuickReplyButton {
  label: string;
  text: string;
}

// 並びは「へるぷ」カードの行の順(worker/src/help.ts)
const COMMANDS: Command[] = [
  { key: 'reservations', text: 'よやく', label: '📅 予約の一覧' },
  { key: 'events', text: 'いべんと', label: '🔎 イベント' },
  { key: 'auto', text: 'せってい', label: '⚙️ 設定' }, // 2026-09-25 まで「じどう」
  { key: 'card', text: 'うけつけ', label: '🪪 受付カード' },
  { key: 'contacts', text: 'きゃんせる', label: '📞 電話番号' },
  { key: 'help', text: 'へるぷ', label: '📖 使い方' },
];

// key から台帳の 1 行を返す。無ければ例外(書き間違いに読み込みの時点で気づく)
function commandByKey(key: string): Command {
  const c = COMMANDS.find((x) => x.key === key);
  if (!c) throw new Error(`合言葉の定義がありません: ${key}`);
  return c;
}

// クイックリプライのボタン一覧。並びはよく使う順(2026-11-06 本人決定)。へるぷカードの行の順とは別
const QUICK_REPLY_ORDER = ['reservations', 'card', 'contacts', 'events', 'auto', 'help'];
// テニススクール(GODAI)の合言葉のボタン(2026-12-11 本人依頼で追加)。へるぷカードの行(COMMANDS)には載せず、ボタンだけ足す。
// 合言葉の文字は lib/godai-rest.ts の REST_COMMAND_TEXT・lib/godai-transfer.ts の TRANSFER_COMMAND_TEXT と同じ(このファイルは何も import しないので、
// 文字をここにも書く。食い違いは worker/test/commands.test.mjs が見る)。絵文字はそれぞれのカードの帯と同じ
const SCHOOL_BUTTONS: QuickReplyButton[] = [
  { label: '🛌 スクールお休み', text: 'おやすみ' },
  { label: '🔁 スクール振替', text: 'ふりかえ' },
];
// 並び: コートの合言葉 → スクール → 使い方(へるぷは最後のまま)
const COURT_BUTTONS: QuickReplyButton[] = QUICK_REPLY_ORDER.map((k) => ({ label: commandByKey(k).label, text: commandByKey(k).text }));
const QUICK_REPLY_BUTTONS: QuickReplyButton[] = [...COURT_BUTTONS.slice(0, -1), ...SCHOOL_BUTTONS, ...COURT_BUTTONS.slice(-1)];

function buildQuickReply(buttons: QuickReplyButton[] = QUICK_REPLY_BUTTONS): messagingApi.QuickReply {
  return { items: buttons.map((b) => ({ type: 'action', action: { type: 'message', label: b.label, text: b.text } })) };
}

// messages(1〜5 件の配列)の最後のメッセージにクイックリプライを付けた新しい配列を返す。
// 元の配列・オブジェクトは変えない。すでに quickReply が付いていればそのまま。空配列はそのまま
function withQuickReply(messages: Message[], buttons: QuickReplyButton[] = QUICK_REPLY_BUTTONS): Message[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  if (!last || typeof last !== 'object' || last.quickReply) return messages;
  return [...messages.slice(0, -1), { ...last, quickReply: buildQuickReply(buttons) }];
}

export { COMMANDS, commandByKey, QUICK_REPLY_BUTTONS, buildQuickReply, withQuickReply };
