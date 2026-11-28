// ============================================================
// グループで受け付ける合言葉と、クイックリプライ(メッセージの下に並ぶ丸いボタン。2026-11-06 追加)
//
//   合言葉の台帳(ひらがなの合言葉 text・ボタン表示 label)とボタン列の組み立ては lib/quick-reply.ts が唯一の定義。
//   このファイルはそれを Worker の中へ配るだけ(2026-11-28 に 1 か所へまとめた。それまでは同じ一覧をここにも書いていた)。
//   各モジュール(line.ts・auto.ts・card.ts・contacts.ts・event-notify.ts・help.ts)は合言葉をここから re-export している
//   (循環 import を避けるため、このファイルは Worker の他のファイルを import しない)。
//
//   bot が送るメッセージ(reply・push)の一番下に、6 つのボタンを line.ts が自動で付ける。
//   合言葉やボタンを変えるときは lib/quick-reply.ts を直し、Worker の deploy と Pi の再ビルドの両方をする。
// ============================================================

import { COMMANDS, commandByKey, QUICK_REPLY_BUTTONS, buildQuickReply, withQuickReply } from '../../lib/quick-reply.ts';

export { COMMANDS, QUICK_REPLY_BUTTONS, buildQuickReply, withQuickReply };

export const COMMAND_TEXT = commandByKey('reservations').text;
export const EVENT_COMMAND_TEXT = commandByKey('events').text;
export const AUTO_COMMAND_TEXT = commandByKey('auto').text;
export const CARD_COMMAND_TEXT = commandByKey('card').text;
export const CONTACT_COMMAND_TEXT = commandByKey('contacts').text;
export const HELP_COMMAND_TEXT = commandByKey('help').text;
