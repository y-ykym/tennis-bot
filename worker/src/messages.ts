// ============================================================
// LINE に返す固定メッセージ(キャンセル・自動予約)
//
// なぜ index.ts ではなくここに置くか:
//   エントリポイント(wrangler.toml の main = src/index.ts)の名前付き export は、
//   workerd が「もう 1 つの Worker の入口(handler)」として解釈する。
//   そのため関数以外の値を export すると、起動時に
//     Uncaught TypeError: Incorrect type for map entry '...':
//     the provided value is not of type 'function or ExportedHandler'
//   で `wrangler dev` が落ちる(deploy の dry-run は通ってしまうので気づきにくい)。
//   文字列・オブジェクトの定数は、この種の別モジュールに置いて index.ts からは re-export しないこと。
// ============================================================

// ---- フェーズ1.6 予約キャンセル ----
export const MSG_CANCEL_EXPIRED = '時間切れだッポ… 「よやく」からやり直してほしいクル';
export const MSG_CANCEL_NOT_FOUND = 'この予約は見つからなかったッポ…(もうキャンセル済みかもしれないッポ)。「よやく」で確認してほしいクル';
export const MSG_CANCEL_MISMATCH = '予約の内容が一覧と合わないから中止したッポ。「よやく」で確認してほしいクル';
export const MSG_CANCEL_DECLINED = 'キャンセルしなかったッポ';
// Pi に取消を任せたが 20 秒で終わらなかった(Pi が続けて、終わったら結果カードを push する。2026-11-24)
export const MSG_CANCEL_PENDING = '⏳ 予約サイトが混んでいて時間がかかっているッポ。取消は続けているッポ。結果はこのグループにカードで届くッポ(「はい」をもう一度押さなくて大丈夫だッポ)';
// Pi に頼んだが返事が来なかった(Pi が受け取ったかどうかわからない)
export const MSG_CANCEL_RELAY_LOST = '取消を自宅のサーバーに頼んだけど、返事がなかったッポ… 結果のカードが届かなければ、少し待って「よやく」で確かめてほしいクル';
// 「よやく」を Pi に頼んで、20 秒で一覧が取れなかった(2026-12-08)
export const MSG_RESERVATIONS_PENDING = '⏳ 予約サイトが混んでいて時間がかかっているッポ。一覧は取れしだい、このグループに届くッポ(「よやく」をもう一度送らなくて大丈夫だッポ)';
// Pi に頼んだが返事が来なかった
export const MSG_RESERVATIONS_RELAY_LOST = '予約一覧を自宅のサーバーに頼んだけど、返事がなかったッポ… 一覧が届かなければ、少し待ってもう一度「よやく」を送ってほしいクル';
// B・C の取消は Pi からしかできない(Worker は B・C のパスワードを持たない。2026-12-26)
export const MSG_CANCEL_NEEDS_PI = 'キャンセルできなかったッポ… 自宅のサーバーに繋がらず、取消は送っていないッポ。少し待って「よやく」からやり直すか、予約サイトから操作してほしいクル';
export const MSG_CANCEL_DISABLED = 'キャンセル機能はいま止まっているッポ。予約サイトから操作してほしいクル';

// ---- フェーズ3 自動予約(「せってい」) ----
export const MSG_AUTO_UNAVAILABLE = '自動予約の設定はいま使えないッポ…(署名鍵または KV が未設定)';
