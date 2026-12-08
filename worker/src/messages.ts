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
export const MSG_CANCEL_EXPIRED = '時間切れです。「よやく」からやり直してください';
export const MSG_CANCEL_NOT_FOUND = 'この予約は見つかりませんでした(既にキャンセル済みの可能性があります)。「よやく」で確認してください';
export const MSG_CANCEL_MISMATCH = '予約の内容が一覧と一致しないため中止しました。「よやく」で確認してください';
export const MSG_CANCEL_DECLINED = 'キャンセルしませんでした';
// Pi に取消を任せたが 20 秒で終わらなかった(Pi が続けて、終わったら結果カードを push する。2026-11-24)
export const MSG_CANCEL_PENDING = '⏳ 予約サイトが混んでいて時間がかかっています。取消は続けています。結果はこのグループにカードで届きます(「はい」をもう一度押す必要はありません)';
// Pi に頼んだが返事が来なかった(Pi が受け取ったかどうかわからない)
export const MSG_CANCEL_RELAY_LOST = '取消を自宅のサーバーに頼みましたが、返事がありませんでした。結果のカードが届かなければ、少し待って「よやく」で確かめてください';
// 「よやく」を Pi に頼んで、20 秒で一覧が取れなかった(2026-12-08)
export const MSG_RESERVATIONS_PENDING = '⏳ 予約サイトが混んでいて時間がかかっています。一覧は取れしだい、このグループに届きます(「よやく」をもう一度送る必要はありません)';
// Pi に頼んだが返事が来なかった
export const MSG_RESERVATIONS_RELAY_LOST = '予約一覧を自宅のサーバーに頼みましたが、返事がありませんでした。一覧が届かなければ、少し待ってもう一度「よやく」を送ってください';
export const MSG_CANCEL_DISABLED = 'キャンセル機能は現在停止しています。予約サイトから操作してください';

// ---- フェーズ3 自動予約(「せってい」) ----
export const MSG_AUTO_UNAVAILABLE = '自動予約の設定は現在使えません(署名鍵または KV が未設定)';
