// GODAI の「空いたら振替」の見張り(src/godai-watch.ts)。GODAI・Worker への通信は偽物
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGodaiWatch } from '../src/godai-watch.ts';

const NOW = Date.parse('2026-12-11T12:00:00+09:00');
const SLOT = { date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345' };
const VAC = { ...SLOT, getudo: '202610', vacancy: 1 };
const tick = () => new Promise((r) => setImmediate(r));

function setup({ watch = [SLOT], vacancies = [VAC], results = [{ status: 'done', source: '2026-11-18' }], mode = 'on', vacFail = null, dropFail = false, left = undefined } = {}) {
  const s = { transfers: [], drops: [], notes: [], cards: [], logs: [], resyncs: 0, vacCalls: [], now: NOW, watch, vacancies, vacFail, dropFail, left };
  s.w = createGodaiWatch({
    fetchWatch: async () => s.watch,
    fetchVacancies: async (months) => {
      s.vacCalls.push(months);
      if (s.vacFail) throw s.vacFail;
      return s.vacancies;
    },
    transferLeft: () => s.left,
    transfer: async (target, opts) => {
      s.transfers.push([target, opts]);
      const r = results[Math.min(s.transfers.length, results.length) - 1];
      if (r instanceof Error) throw r;
      return r;
    },
    drop: async (slot) => {
      if (s.dropFail) throw new Error('HTTP 502');
      s.drops.push(slot);
    },
    notify: (text, card) => {
      s.notes.push(text);
      s.cards.push(card ?? null);
    },
    resync: () => {
      s.resyncs += 1;
    },
    mode,
    log: (m) => s.logs.push(m),
    now: () => s.now,
  });
  return s;
}

test('godai-watch: 見張る枠が無ければ GODAI に行かない。空いていなければ振替しない', async () => {
  const idle = setup({ watch: [] });
  assert.equal(await idle.w.runOnce(), 'idle');
  assert.equal(idle.vacCalls.length, 0);
  const none = setup({ vacancies: [{ ...VAC, course: '5325' }] });
  assert.equal(await none.w.runOnce(), 'none');
  assert.equal(none.transfers.length, 0);
  // 締切(開始の 1 時間前)を過ぎた枠は見ない
  const late = setup();
  late.now = Date.parse('2026-12-25T19:30:00+09:00');
  assert.equal(await late.w.runOnce(), 'idle');
  // 止めてあれば何もしない
  const off = setup({ mode: 'off' });
  assert.equal(await off.w.runOnce(), 'off');
});

test('godai-watch: 空いたら振替 → 見張りから外す → 知らせる → 受講予定を取り直す(空きを見つけた時の年月度を使う)', async () => {
  const s = setup();
  assert.equal(await s.w.runOnce(), 'done');
  assert.deepEqual(s.transfers, [[{ date: '2026-12-25', course: '5345', getudo: '202610' }, { dryRun: false }]]);
  assert.deepEqual(s.drops, [SLOT]);
  assert.match(s.notes[0], /振り替えたッポ\n12\/25\(金\) 20:25 金N2C\n振替元は 11\/18\(水\) のお休みの分/);
  // 結果はカード(Flex)で送る。文字は通知用(2026-12-12)
  assert.equal(s.cards[0].type, 'flex');
  assert.equal(s.cards[0].contents.header.contents[0].text, '🔁 振替が完了だッポー！');
  await tick();
  assert.equal(s.resyncs, 1);
  assert.deepEqual(s.vacCalls, [1], '12 月の枠だけなら 1 か月ぶん');
  // 来月の枠があれば 2 か月ぶん見る
  const jan = setup({ watch: [{ ...SLOT, date: '2027-01-08' }], vacancies: [] });
  await jan.w.runOnce();
  assert.deepEqual(jan.vacCalls, [2]);
});

test('godai-watch: 前日・当日に振替できたら、取消が有料だと添える(それより前は添えない)', async () => {
  const early = setup();
  await early.w.runOnce();
  assert.doesNotMatch(early.notes[0], /330 円/);
  const paid = setup();
  paid.now = Date.parse('2026-12-25T15:00:00+09:00');
  assert.equal(await paid.w.runOnce(), 'done');
  assert.match(paid.notes[0], /⚠ この振替を取り消すと 330 円かかるッポ/);
});

test('godai-watch: 見張りから外せなくても、同じ枠を二度は振替しない', async () => {
  const s = setup({ dropFail: true });
  assert.equal(await s.w.runOnce(), 'done');
  assert.equal(await s.w.runOnce(), 'idle');
  assert.equal(s.transfers.length, 1);
  assert.equal(s.notes.length, 1);
});

test('godai-watch: 先に取られたら黙って続ける。失敗は 3 回で外す。使えるお休みが無ければ外す', async () => {
  const full = setup({ results: [{ status: 'full' }] });
  assert.equal(await full.w.runOnce(), 'full');
  assert.equal(await full.w.runOnce(), 'full');
  assert.deepEqual([full.drops.length, full.notes.length], [0, 0]);
  const failed = setup({ results: [{ status: 'failed' }, new Error('HTTP 500'), { status: 'failed' }] });
  assert.equal(await failed.w.runOnce(), 'failed');
  assert.equal(await failed.w.runOnce(), 'failed');
  assert.equal(failed.drops.length, 0);
  assert.equal(await failed.w.runOnce(), 'failed');
  assert.equal(failed.drops.length, 1);
  assert.match(failed.notes[0], /3 回失敗/);
  assert.equal(await failed.w.runOnce(), 'idle');
  const none = setup({ results: [{ status: 'no_source' }] });
  assert.equal(await none.w.runOnce(), 'no_source');
  assert.equal(none.drops.length, 1);
  assert.match(none.notes[0], /お休みの分\(振替残\)が無くて/);
  await tick();
  assert.equal(none.resyncs, 0);
});

test('godai-watch: お休みの分(振替残)が 0 回なら、それを使う枠をまとめて外して 1 通で知らせる。受ける回から移す枠は残す(2026-12-22)', async () => {
  const other = { ...SLOT, date: '2026-12-18' };
  const moved = { ...SLOT, date: '2026-12-24', source: '2026-12-23', sourceStart: '20:25' };
  const s = setup({ watch: [SLOT, other, moved], left: 0 }); // SLOT は空いているが、使えるお休みが無い
  assert.equal(await s.w.runOnce(), 'none');
  assert.deepEqual([s.drops, s.transfers.length], [[SLOT, other], 0]);
  assert.equal(s.notes.length, 1);
  assert.equal(s.notes[0], 'お休みの分(振替残)がもう無いから、見張りを解除したッポ\n12/25(金) 20:25 金N2C\n12/18(金) 20:25 金N2C');
  assert.equal(s.cards[0].contents.header.contents[0].text, '🔁 見張りを解除したッポ');
  // 受ける回から移す枠は、空けば振り替える
  s.watch = [moved];
  s.vacancies = [{ ...VAC, date: '2026-12-24' }];
  assert.equal(await s.w.runOnce(), 'done');
  // 後でお休みを入れて同じ枠を足し直したら、また見張る
  const again = setup({ left: 0 });
  assert.equal(await again.w.runOnce(), 'no_left');
  again.left = 1;
  assert.equal(await again.w.runOnce(), 'done');
  // 数を読めなかったとき・残っているとき・お試しでは外さない
  for (const opt of [{ left: undefined }, { left: 1 }, { left: 0, mode: 'dry' }]) {
    const keep = setup({ ...opt, vacancies: [] });
    assert.equal(await keep.w.runOnce(), 'none');
    assert.equal(keep.drops.length, 0);
  }
  // 外せなかったら知らせず、次の回にまた外す
  const retry = setup({ left: 0, dropFail: true });
  assert.equal(await retry.w.runOnce(), 'no_left');
  assert.equal(retry.notes.length, 0);
  retry.dropFail = false;
  await retry.w.runOnce();
  assert.deepEqual([retry.drops.length, retry.notes.length], [1, 1]);
});

test('godai-watch: dry は確認画面までを 1 回だけ試し、見張りは残す。認証エラーは 24 時間止める', async () => {
  const dry = setup({ mode: 'dry', results: [{ status: 'dry', source: '2026-11-18' }] });
  assert.equal(await dry.w.runOnce(), 'dry');
  assert.deepEqual(dry.transfers[0][1], { dryRun: true });
  assert.equal(await dry.w.runOnce(), 'idle');
  assert.deepEqual([dry.drops.length, dry.notes.length, dry.transfers.length], [0, 1, 1]);
  const auth = setup({ vacFail: Object.assign(new Error('x'), { name: 'GodaiAuthError' }) });
  assert.equal(await auth.w.runOnce(), 'auth');
  assert.equal(await auth.w.runOnce(), 'paused');
  assert.equal(auth.notes.length, 1, '止めたことを LINE に 1 通だけ知らせる');
  assert.match(auth.notes[0], /ログインできなかったッポ… 振替の見張りを 24 時間止めるッポ/);
  assert.equal(auth.cards[0], null, '止めた知らせは文字だけ');
  assert.equal(dry.cards[0].type, 'flex', 'お試しの結果もカード');
  auth.now += 25 * 3600000;
  auth.vacFail = null;
  assert.equal(await auth.w.runOnce(), 'done');
});

test('godai-watch: 空き状況を読めない失敗は次の回にやり直す。3 回続いたら 1 時間おきに広げ、読めたら元に戻す(知らせは送らない)', async () => {
  const net = setup({ vacFail: new Error('GODAI HTTP 503') });
  assert.equal(await net.w.runOnce(), 'fetch-failed');
  assert.equal(await net.w.runOnce(), 'fetch-failed', '1〜2 回の失敗では止めない');
  assert.equal(await net.w.runOnce(), 'fetch-failed');
  assert.equal(await net.w.runOnce(), 'paused', '3 回続いたら 1 時間は GODAI に行かない');
  assert.equal(net.vacCalls.length, 3);
  net.now += 59 * 60000;
  assert.equal(await net.w.runOnce(), 'paused');
  net.now += 2 * 60000;
  assert.equal(await net.w.runOnce(), 'fetch-failed', '1 時間たったら 1 回試す');
  assert.equal(await net.w.runOnce(), 'paused', 'まだ読めなければ、また 1 時間');
  assert.match(net.logs.at(-1), /4 回続けて読めませんでした\(60 分後にやり直します\)/);
  // 読めたら元の間隔に戻る(次の失敗は 1 回目から数え直す)
  net.now += 61 * 60000;
  net.vacFail = null;
  net.vacancies = [];
  assert.equal(await net.w.runOnce(), 'none');
  net.vacFail = new Error('timeout');
  assert.equal(await net.w.runOnce(), 'fetch-failed');
  assert.equal(await net.w.runOnce(), 'fetch-failed', '数え直すので、すぐには広げない');
  assert.equal(net.notes.length, 0);
});

test('godai-watch: 振替元の回がある枠は、その回を渡して振替する。その回の 1 時間前を過ぎたら外して知らせる', async () => {
  const slot = { ...SLOT, source: '2026-12-16', sourceStart: '20:25' };
  const s = setup({ watch: [slot], results: [{ status: 'done', source: '2026-12-16' }] });
  assert.equal(await s.w.runOnce(), 'done');
  assert.deepEqual(s.transfers[0][1], { dryRun: false, source: '2026-12-16' });
  assert.match(s.notes[0], /振替元は 12\/16\(水\) 20:25 の回だッポ/);
  const late = setup({ watch: [slot] });
  late.now = Date.parse('2026-12-16T19:30:00+09:00');
  assert.equal(await late.w.runOnce(), 'idle');
  assert.deepEqual([late.vacCalls.length, late.transfers.length, late.drops.length], [0, 0, 1], 'GODAI には行かない');
  assert.match(late.notes[0], /^振替元の回\(12\/16\(水\) 20:25\)の 1 時間前を過ぎたから/);
  assert.equal(await late.w.runOnce(), 'idle');
  assert.equal(late.notes.length, 1);
});
