// GODAI の受講予定の定期同期(src/godai-sync.ts)。通信は偽物
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGodaiSync, GODAI_SYNC_EVERY_MS, GODAI_SYNC_FIRST_MS } from '../src/godai-sync.ts';

// タイマーの偽物。fire() で、待っている 1 本を今すぐ動かす
function fakeTimers() {
  const waiting = [];
  return {
    waiting,
    setTimeout(fn, ms) { const h = { fn, ms }; waiting.push(h); return h; },
    clearTimeout(h) { const i = waiting.indexOf(h); if (i >= 0) waiting.splice(i, 1); },
    async fire() { const h = waiting.shift(); h.fn(); await new Promise((r) => setImmediate(r)); return h.ms; },
  };
}
const LESSONS = [{ date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', attending: true }];

test('godai-sync: 起動の 2 分後に 1 回、その後は 3 時間おきに「取る → Worker へ届ける」。止めたら次は動かない', async () => {
  const timers = fakeTimers();
  const sent = [];
  const logs = [];
  const sync = createGodaiSync({ fetchLessons: async () => LESSONS, send: async (l) => (sent.push(l), { A: { inserted: 1, updated: 0, deleted: 0 } }), person: 'A', log: (m) => logs.push(m), timers });
  sync.start();
  sync.start(); // 二重に起動しない
  assert.deepEqual(timers.waiting.map((h) => h.ms), [GODAI_SYNC_FIRST_MS]);
  assert.equal(await timers.fire(), GODAI_SYNC_FIRST_MS);
  assert.deepEqual(sent, [LESSONS]);
  assert.match(logs.at(-1), /受講予定 1 件 → カレンダー 追加 1 \/ 更新 0 \/ 削除 0/);
  assert.deepEqual(timers.waiting.map((h) => h.ms), [GODAI_SYNC_EVERY_MS]);
  await timers.fire();
  assert.equal(sent.length, 2);
  sync.stop();
  assert.equal(timers.waiting.length, 0);
});

test('godai-sync: 取れない・届けられない回は何も送らず、次の回にやり直す。Worker 側の skipped・失敗はログに出す', async () => {
  const logs = [];
  let sends = 0;
  const failFetch = createGodaiSync({ fetchLessons: async () => { throw new Error('HTTP 503'); }, send: async () => { sends += 1; }, person: 'A', log: (m) => logs.push(m) });
  assert.equal(await failFetch.runOnce(), 'fetch-failed');
  assert.equal(sends, 0);
  const failSend = createGodaiSync({ fetchLessons: async () => LESSONS, send: async () => { throw new Error('Worker HTTP 502'); }, person: 'A', log: (m) => logs.push(m) });
  assert.equal(await failSend.runOnce(), 'send-failed');
  const skipped = createGodaiSync({ fetchLessons: async () => LESSONS, send: async () => ({ A: { skipped: 'disabled' } }), person: 'A', log: (m) => logs.push(m) });
  assert.equal(await skipped.runOnce(), 'ok');
  assert.match(logs.at(-1), /skipped\(disabled\)/);
  const gcalNg = createGodaiSync({ fetchLessons: async () => LESSONS, send: async () => ({ A: { error: 'HTTP 403', auth: true } }), person: 'A', log: (m) => logs.push(m) });
  await gcalNg.runOnce();
  assert.match(logs.at(-1), /カレンダー同期に失敗: HTTP 403/);
});

test('godai-sync: 認証エラーの後は 24 時間、取りに行かない(ロックよけ)。過ぎたらまた取りに行く', async () => {
  let t = 1000;
  let fetches = 0;
  const authError = Object.assign(new Error('ng'), { name: 'GodaiAuthError' });
  const sync = createGodaiSync({ fetchLessons: async () => { fetches += 1; throw authError; }, send: async () => ({}), person: 'A', now: () => t, authPauseMs: 100 });
  assert.equal(await sync.runOnce(), 'auth');
  assert.equal(await sync.runOnce(), 'paused');
  assert.equal(fetches, 1);
  t += 100;
  assert.equal(await sync.runOnce(), 'auth');
  assert.equal(fetches, 2);
});
