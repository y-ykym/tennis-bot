import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordPush, withPushLog, pushNote, jstMonth, PUSH_LOG_PREFIX } from '../src/push-log.js';
import { runMonitor } from '../src/monitor.js';

function fakeKv({ fail = false } = {}) {
  const store = new Map();
  return {
    store,
    opts: new Map(),
    async get(k) {
      if (fail) throw new Error('KV down');
      return store.has(k) ? store.get(k) : null;
    },
    async put(k, v, o) {
      if (fail) throw new Error('KV down');
      store.set(k, v);
      this.opts.set(k, o);
    },
  };
}
const NOW = Date.UTC(2026, 10, 23, 12, 0, 0); // 2026-11-23 21:00 JST

test('push-log: 月は日本時間で決める(UTC の月末 15:00 は翌月)', () => {
  assert.equal(jstMonth(NOW), '2026-11');
  assert.equal(jstMonth(Date.UTC(2026, 10, 30, 15, 0, 0)), '2026-12');
});

test('push-log: 見分け用の文面はテキストの本文・カードの altText の先頭 30 字', () => {
  assert.equal(pushNote('⚠️ 自宅 PC に\n届きません'), '⚠️ 自宅 PC に 届きません');
  assert.equal(pushNote([{ type: 'flex', altText: 'キャンセル期限のお知らせ', contents: {} }]), 'キャンセル期限のお知らせ');
  assert.equal(pushNote([{ type: 'text', text: 'あ'.repeat(50) }]).length, 30);
  assert.equal(pushNote([{ type: 'image' }]), 'image');
});

test('push-log: 送信に成功したら月ごとのキーに 1 行ずつ足す(100 日で消える)', async () => {
  const kv = fakeKv();
  const env = { BOOKING_KV: kv };
  const sent = [];
  const push = withPushLog(env, 'penalty', async (...a) => void sent.push(a), () => NOW);
  await push('t', 'C1', [{ type: 'flex', altText: '予告' }]);
  await push('t', 'C1', 'テキスト');
  const log = JSON.parse(kv.store.get(`${PUSH_LOG_PREFIX}2026-11`));
  assert.equal(sent.length, 2);
  assert.deepEqual(log, { month: '2026-11', entries: [{ at: NOW, kind: 'penalty', note: '予告' }, { at: NOW, kind: 'penalty', note: 'テキスト' }] });
  assert.equal(kv.opts.get(`${PUSH_LOG_PREFIX}2026-11`).expirationTtl, 100 * 24 * 3600);
});

test('push-log: 送信が失敗したら記録しない(例外はそのまま)。記録の失敗では送信を失敗にしない', async () => {
  const kv = fakeKv();
  const failing = withPushLog({ BOOKING_KV: kv }, 'event', async () => { throw Object.assign(new Error('429'), { status: 429 }); }, () => NOW);
  await assert.rejects(() => failing('t', 'C1', 'x'), (e) => e.status === 429);
  assert.equal(kv.store.size, 0);

  let sent = 0;
  const ok = withPushLog({ BOOKING_KV: fakeKv({ fail: true }) }, 'event', async () => void sent++, () => NOW);
  await ok('t', 'C1', 'x');
  assert.equal(sent, 1);
  await recordPush({}, 'event', 'x', NOW); // KV が無くても落ちない
});

test('push-log: 監視の知らせ(runMonitor)が送った push は monitor として残る', async () => {
  const kv = fakeKv();
  const env = { BOOKING_KV: kv, LINE_CHANNEL_ACCESS_TOKEN: 't', LINE_GROUP_ID: 'C1' };
  const sent = [];
  const opts = { now: NOW, probe: async () => ({ ok: false, reason: 'timeout' }), status: async () => null, quota: async () => 0, push: async (...a) => void sent.push(a), pushCard: async (...a) => void sent.push(a) };
  for (let i = 0; i < 5 && sent.length === 0; i++) await runMonitor(env, { ...opts, now: NOW + i * 3600 * 1000 });
  assert.ok(sent.length >= 1, '停止の知らせが出る');
  const log = JSON.parse(kv.store.get(`${PUSH_LOG_PREFIX}2026-11`));
  assert.equal(log.entries.length, sent.length);
  assert.equal(log.entries[0].kind, 'monitor');
});
