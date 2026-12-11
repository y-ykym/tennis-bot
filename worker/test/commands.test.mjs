// 合言葉の台帳とクイックリプライ(lib/quick-reply.ts が唯一の定義。commands.ts はそれを Worker の中へ配る)のテスト
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMANDS, QUICK_REPLY_BUTTONS, buildQuickReply, withQuickReply,
  COMMAND_TEXT, EVENT_COMMAND_TEXT, AUTO_COMMAND_TEXT, CARD_COMMAND_TEXT, CONTACT_COMMAND_TEXT, HELP_COMMAND_TEXT,
} from '../src/commands.ts';
import { replyMessages, pushMessages } from '../src/line.ts';
import { helpRows } from '../src/help.ts';

import * as libQuickReply from '../../lib/quick-reply.ts';
import { REST_COMMAND_TEXT } from '../../lib/godai-rest.ts';
import { TRANSFER_COMMAND_TEXT } from '../../lib/godai-transfer.ts';

test('台帳: 合言葉・ボタン表示が重複せず、label は 20 文字以内', () => {
  const all = COMMANDS.flatMap((c) => [c.text, c.label]);
  assert.equal(new Set(all).size, all.length);
  for (const c of COMMANDS) assert.ok([...c.label].length <= 20, c.label);
  assert.equal(COMMANDS.length, 6);
  // へるぷカードの行と同じ合言葉が同じ順で載っている
  assert.deepEqual(helpRows().map((r) => r.keyword), COMMANDS.map((c) => c.text));
});

test('ボタンが送る文字はひらがなの合言葉そのもの。並びはよく使う順(2026-11-06 本人決定)', () => {
  assert.deepEqual(QUICK_REPLY_BUTTONS.map((b) => b.text), ['よやく', 'うけつけ', 'きゃんせる', 'いべんと', 'せってい', 'おやすみ', 'ふりかえ', 'へるぷ']);
  // スクールの 2 つは、Worker が反応する合言葉そのもの(2026-12-11 追加)。ボタンは 13 個まで・label は 20 文字まで・重複なし
  assert.deepEqual(QUICK_REPLY_BUTTONS.slice(5, 7).map((b) => b.text), [REST_COMMAND_TEXT, TRANSFER_COMMAND_TEXT]);
  assert.ok(QUICK_REPLY_BUTTONS.length <= 13);
  for (const b of QUICK_REPLY_BUTTONS) assert.ok([...b.label].length <= 20, b.label);
  assert.equal(new Set(QUICK_REPLY_BUTTONS.flatMap((b) => [b.label, b.text])).size, QUICK_REPLY_BUTTONS.length * 2);
});

test('withQuickReply: 最後のメッセージにだけ付け、元を変えない。空配列・付与済みはそのまま', () => {
  const msgs = [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }];
  const out = withQuickReply(msgs);
  assert.equal(out[0].quickReply, undefined);
  assert.equal(out[1].quickReply.items.length, 8);
  assert.deepEqual(out[1].quickReply.items[0], { type: 'action', action: { type: 'message', label: '📅 予約の一覧', text: 'よやく' } });
  assert.equal(msgs[1].quickReply, undefined); // 元は変えない
  assert.deepEqual(withQuickReply([]), []);
  const own = [{ type: 'text', text: 'x', quickReply: { items: [] } }];
  assert.deepEqual(withQuickReply(own), own);
});

test('Worker のボタン一覧は lib/quick-reply.ts(Pi・Actions も読む)そのもの。写しを持たない', () => {
  assert.equal(QUICK_REPLY_BUTTONS, libQuickReply.QUICK_REPLY_BUTTONS);
  assert.equal(COMMANDS, libQuickReply.COMMANDS);
  assert.equal(buildQuickReply, libQuickReply.buildQuickReply);
  assert.equal(withQuickReply, libQuickReply.withQuickReply);
});

// まとめる前(2026-11-28 まで)の Worker・lib の一覧を、そのまま書き写したもの。まとめた後も 1 文字も変わっていないことを見る
test('台帳とボタン一覧の中身は、まとめる前と同じ', () => {
  assert.deepEqual(COMMANDS, [
    { key: 'reservations', text: 'よやく', label: '📅 予約の一覧' },
    { key: 'events', text: 'いべんと', label: '🔎 イベント' },
    { key: 'auto', text: 'せってい', label: '⚙️ 設定' },
    { key: 'card', text: 'うけつけ', label: '🪪 受付カード' },
    { key: 'contacts', text: 'きゃんせる', label: '📞 電話番号' },
    { key: 'help', text: 'へるぷ', label: '📖 使い方' },
  ]);
  assert.deepEqual(QUICK_REPLY_BUTTONS, [
    { label: '📅 予約の一覧', text: 'よやく' },
    { label: '🪪 受付カード', text: 'うけつけ' },
    { label: '📞 電話番号', text: 'きゃんせる' },
    { label: '🔎 イベント', text: 'いべんと' },
    { label: '⚙️ 設定', text: 'せってい' },
    { label: '🛌 スクールお休み', text: 'おやすみ' },
    { label: '🔁 スクール振替', text: 'ふりかえ' },
    { label: '📖 使い方', text: 'へるぷ' },
  ]);
  assert.deepEqual(
    [COMMAND_TEXT, EVENT_COMMAND_TEXT, AUTO_COMMAND_TEXT, CARD_COMMAND_TEXT, CONTACT_COMMAND_TEXT, HELP_COMMAND_TEXT],
    ['よやく', 'いべんと', 'せってい', 'うけつけ', 'きゃんせる', 'へるぷ']
  );
});

test('replyMessages / pushMessages: 送る本文の最後のメッセージにクイックリプライが付く', async () => {
  const realFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); };
  try {
    await replyMessages('tok', 'rt', [{ type: 'text', text: 'hi' }]);
    await pushMessages('tok', 'G', [{ type: 'text', text: '1' }, { type: 'text', text: '2' }]);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(bodies[0].messages[0].quickReply.items.length, 8);
  assert.equal(bodies[1].messages[0].quickReply, undefined);
  assert.equal(bodies[1].messages[1].quickReply.items.length, 8);
});
