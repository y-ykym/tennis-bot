import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleAuto, verifyAutoRequest, pruneExclusions, addExcludedSlots, loadExclusions, autoStatus, signAutoData, verifyAutoData,
  buildAutoSettingsReply, handleAutoPostback, slotKeyOf, ALIVE_WITHIN_MS, MSG_AUTO_EXPIRED, MSG_AUTO_BAD_DATE, AUTO_COMMAND_TEXT,
  MSG_AUTO_BAD_SLOT, START_HOURS, hoursRangeText, addAllowedSlots, addExcludedDate, dropAllowedSlotsAt,
} from '../src/auto.ts';
import { buildPostbackReply, cancelForLine } from '../src/index.ts';
import { relayCancelToPi, relayReservationsToPi } from '../src/booking.ts';
import { signAutoRequest } from '../src/auto.ts';
import { MSG_AUTO_UNAVAILABLE, MSG_CANCEL_PENDING, MSG_CANCEL_RELAY_LOST } from '../src/messages.ts';
import { handleAutoSwitchCommand, loadAutoSwitch, AUTO_ON_TEXT, AUTO_OFF_TEXT, handleNotifySwitchCommand, loadNotifySwitch } from '../src/auto.ts';
import { signCancelToken } from '../src/cancel-token.ts';
import { runMonitor, AUTO_STALL_MS, PROBE_ATTEMPTS as MONITOR_PROBE_ATTEMPTS } from '../src/monitor.ts';
import { pickTextCommandEvents } from '../src/line.ts';

// Actions / Pi 側の署名実装(Node crypto)。Worker(Web Crypto)と相互に検証できることを確かめる
import { signRequest, verifySignedRequest } from '../../lib/auto-client.ts';
import { slotKey } from '../../lib/auto-rules.ts';
import { AUTO_BOOKING } from '../../lib/config.ts';

// 本番の設定は A だけ(2026-12-27)。名義を選ぶ仕組みは残しているので、試験は 3 名義で行う(A だけの動きは専用の試験で確かめる)
const REAL_ALLOW_PERSONS = AUTO_BOOKING.ALLOW_PERSONS;
AUTO_BOOKING.ALLOW_PERSONS = ['A', 'B', 'C'];

const SECRET = 'test-signing-secret';
const NOW = Date.parse('2026-09-14T01:00:00Z'); // JST 9/14(月) 10:00
function fakeKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
    store,
  };
}
const ctx = { waitUntil() {} };
// Pi の /auto/status をトンネル越しに聞く fetch を差し替える。status が null なら「届かない」
function withPiStatus(status, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    if (status === null) throw new TypeError('fetch failed');
    if (status === 'http530') return new Response('error', { status: 530 });
    return Response.json(status, { status: 200 });
  };
  return Promise.resolve()
    .then(() => fn(calls))
    .finally(() => {
      globalThis.fetch = realFetch;
    });
}
const envOf = (kv = fakeKV()) => ({ BOOKING_SIGNING_SECRET: SECRET, BOOKING_KV: kv, LINE_CHANNEL_ACCESS_TOKEN: 't', LINE_GROUP_ID: 'C1', LABEL_A: 'ゆう', SITE_USER_A: 'u', SITE_PASS_A: 'p' });
const signed = (method, path, payload, ts = Date.now()) => {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const headers = { ...signRequest(SECRET, { method, path, body, ts }) };
  if (body) headers['content-type'] = 'application/json';
  return new Request(`https://w.example${path}`, { method, headers, body: body || undefined });
};
function texts(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => texts(n, out));
  else if (node && typeof node === 'object') {
    if ((node.type === 'text' || node.type === 'span') && typeof node.text === 'string') out.push(node.text);
    Object.values(node).forEach((v) => texts(v, out));
  }
  return out;
}
function actions(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => actions(n, out));
  else if (node && typeof node === 'object') {
    if (node.action && typeof node.action === 'object') out.push(node.action);
    Object.values(node).forEach((v) => actions(v, out));
  }
  return out;
}

test('署名: Actions/Pi(Node crypto)の signRequest を Worker(Web Crypto)で検証できる。時刻のずれ・改ざん・別の鍵は弾く', async () => {
  const ts = NOW;
  const h = signRequest(SECRET, { method: 'POST', path: '/auto/heartbeat', body: '{"active":true}', ts });
  const args = { method: 'POST', path: '/auto/heartbeat', body: '{"active":true}', ts: h['x-booking-ts'], auth: h['x-booking-auth'] };
  assert.equal(await verifyAutoRequest(SECRET, args, NOW), true);
  assert.equal(await verifyAutoRequest(SECRET, args, NOW + 6 * 60 * 1000), false, '5 分より古い');
  assert.equal(await verifyAutoRequest(SECRET, { ...args, body: '{"active":false}' }, NOW), false, '本文の改ざん');
  assert.equal(await verifyAutoRequest(SECRET, { ...args, path: '/auto/state' }, NOW), false, 'パスの改ざん');
  assert.equal(await verifyAutoRequest('other', args, NOW), false);
  assert.equal(await verifyAutoRequest(SECRET, { ...args, auth: '' }, NOW), false);
});

test('API: 認証なしは 401。heartbeat は KV に書かず除外一覧だけ返す。/auto/state は Pi の /auto/status を直接聞いて生存を判定する', async () => {
  const env = envOf();
  const r401 = await handleAuto(new Request('https://w.example/auto/state'), env, ctx);
  assert.equal(r401.status, 401);
  assert.equal(await handleAuto(new Request('https://w.example/webhook', { method: 'POST' }), env, ctx), null, '他のパスは触らない');

  // URL 登録が無い = Pi が止まっている
  const s0 = await (await handleAuto(signed('GET', '/auto/state', undefined, NOW), env, ctx, { now: NOW })).json();
  assert.deepEqual([s0.registered, s0.alive, s0.active, s0.dates, s0.slots], [false, false, false, [], []]);

  // heartbeat は除外一覧を返すだけで KV には書かない
  const before = [...env.BOOKING_KV.store.keys()];
  const hb = await handleAuto(signed('POST', '/auto/heartbeat', { active: true, mode: 'on', at: NOW }, NOW), env, ctx, { now: NOW });
  assert.equal(hb.status, 200);
  assert.deepEqual([(await hb.json()).dates, [...env.BOOKING_KV.store.keys()]], [[], before], 'KV の書き込みなし');

  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  // Pi が on で 1 分前に照会
  await withPiStatus({ mode: 'on', active: true, startedAt: NOW - 3600000, lastCycle: { at: NOW - 60000 } }, async (calls) => {
    const s1 = await (await handleAuto(signed('GET', '/auto/state', undefined, NOW), env, ctx, { now: NOW })).json();
    assert.deepEqual([s1.registered, s1.reachable, s1.alive, s1.active, s1.mode], [true, true, true, true, 'on']);
    assert.equal(calls[0], 'https://abc.trycloudflare.com/auto/status');
  });
  // dry-run は alive だが active=false
  await withPiStatus({ mode: 'dry-run', active: false, lastCycle: { at: NOW - 60000 } }, async () => {
    const s2 = await autoStatus(env, NOW);
    assert.deepEqual([s2.alive, s2.active, s2.mode], [true, false, 'dry-run']);
  });
  // 最後の照会が 5 分より古い = 照会ループが止まっている
  await withPiStatus({ mode: 'on', active: true, lastCycle: { at: NOW - ALIVE_WITHIN_MS - 1000 } }, async () => {
    const s3 = await autoStatus(env, NOW);
    assert.deepEqual([s3.reachable, s3.alive, s3.active], [true, false, false]);
  });
  // off なら alive ではない
  await withPiStatus({ mode: 'off', active: false, lastCycle: null }, async () => {
    assert.equal((await autoStatus(env, NOW)).alive, false);
  });
  // トンネル越しに届かない(瞬断は 2 回試す)
  await withPiStatus(null, async (calls) => {
    const s4 = await autoStatus(env, NOW, { retryMs: 0 });
    assert.deepEqual([s4.registered, s4.reachable, s4.alive], [true, false, false]);
    assert.match(s4.reason, /届きません/);
    assert.equal(calls.length, 2);
  });
  await withPiStatus('http530', async () => {
    assert.equal((await autoStatus(env, NOW, { retryMs: 0 })).alive, false);
  });
});

test('API: /auto/exclusions で Pi が手放した枠を登録できる(公園名・終了時刻を補い、重複は 1 件)', async () => {
  const env = envOf();
  const future = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const r = await handleAuto(
    signed('POST', '/auto/exclusions', { addSlots: [{ park: '1160', date: future, start: '13:00', reason: 'released' }, { facility: '大島小松川公園', date: future, start: '13:00', end: '15:00' }, { park: '9999', date: future, start: '09:00' }] }),
    env,
    ctx
  );
  const ex = await r.json();
  assert.equal(ex.slots.length, 1, '同じ枠は 1 件、知らない公園は無視');
  assert.deepEqual(ex.slots[0], { ...ex.slots[0], park: '1160', facility: '大島小松川公園', start: '13:00', end: '15:00', reason: 'released' });
  assert.equal(slotKeyOf(ex.slots[0]), `1160|${future}|13:00`);
  assert.equal(slotKeyOf(ex.slots[0]), slotKey(ex.slots[0]), 'lib/auto-rules.ts の枠キーと同じ');
});

test('除外一覧の掃除: 過ぎた日・開始時刻を過ぎた枠は落ちる', () => {
  const now = Date.parse('2026-09-14T05:30:00Z'); // JST 14:30
  const ex = {
    dates: ['2026-09-13', '2026-09-14', '2026-09-20', '2026-09-20', 'bad'],
    slots: [
      { park: '1040', date: '2026-09-14', start: '13:00', facility: '猿江恩賜公園' },
      { park: '1040', date: '2026-09-14', start: '15:00', facility: '猿江恩賜公園' },
      { park: '1160', date: '2026-09-13', start: '09:00', facility: '大島小松川公園' },
    ],
  };
  const w = pruneExclusions(ex, now);
  assert.deepEqual(w.dates, ['2026-09-14', '2026-09-20']);
  assert.deepEqual(w.slots.map((s) => `${s.date} ${s.start}`), ['2026-09-14 15:00']);
});

test('キャンセル成功 → その枠が除外枠に載る(返信より前に KV へ)。失敗なら載せない', async () => {
  const env = envOf();
  const future = new Date(NOW + 10 * 86400000).toISOString().slice(0, 10);
  const yes = await signCancelToken(SECRET, { kind: 'y', person: 'A', id: '2026000123', date: future, start: '17:00', end: '19:00', facility: '大島小松川公園', penaltyDay: 3, exp: Math.floor(NOW / 1000) + 600 });
  const env2 = { ...env, CANCEL_ENABLED: '1' };
  let kvAtCancel = null;
  const order = [];
  const cancel = async () => {
    order.push('cancel');
    kvAtCancel = env.BOOKING_KV.store.get('auto_exclusions') || null;
    return { status: 'success', reservation: { id: '2026000123' } };
  };
  const reply = await buildPostbackReply(env2, yes, { now: NOW, cancel });
  assert.match(reply.text, /キャンセルしたッポ/);
  assert.equal(kvAtCancel, null, '取消 POST の時点では未登録');
  const ex = await loadExclusions(env, NOW);
  assert.equal(ex.slots.length, 1);
  assert.deepEqual([ex.slots[0].park, ex.slots[0].date, ex.slots[0].start, ex.slots[0].end, ex.slots[0].reason], ['1160', future, '17:00', '19:00', 'cancel']);

  const env3 = envOf();
  await buildPostbackReply({ ...env3, CANCEL_ENABLED: '1' }, yes, { now: NOW, cancel: async () => ({ status: 'failed' }) });
  assert.equal((await loadExclusions(env3, NOW)).slots.length, 0);
});

test('「せってい」カード: スイッチ 2 つ(ON/OFF ボタン)・除外日(解除)・除外枠(解除)・日を追加(datetimepicker)。postback の data は署名付きで 300 文字以内', async () => {
  const env = envOf();
  const d = new Date(NOW + 13 * 86400000).toISOString().slice(0, 10);
  await addExcludedSlots(env, [{ park: '1160', date: d, start: '13:00', reason: 'cancel' }], NOW);
  env.BOOKING_KV.store.set('auto_exclusions', JSON.stringify({ ...(await loadExclusions(env, NOW)), dates: [d] }));
  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');

  const reply = await withPiStatus({ mode: 'on', active: true, lastCycle: { at: NOW } }, () => buildAutoSettingsReply(env, { now: NOW + 1000 }));
  const t = texts(reply.flex.contents);
  assert.ok(t.includes('⚙️ 設定'));
  assert.ok(t.some((s) => s.includes('稼働中')));
  assert.equal(t.filter((s) => s === 'ON').length, 2, '自動予約・空き通知カードとも ON');
  assert.ok(t.some((s) => s.includes('大島小松川公園')));
  assert.equal(t.some((s) => s.includes('キャンセル済み')), false, '除外枠の行に理由は出さない(2026-11-10)');
  const acts = actions(reply.flex.contents);
  const picker = acts.find((a) => a.type === 'datetimepicker' && a.mode === 'date');
  assert.equal(picker.mode, 'date');
  assert.equal(picker.min, '2026-09-14');
  assert.equal(picker.max, '2026-10-19');
  const removes = acts.filter((a) => a.type === 'postback' && a.label === '解除');
  assert.equal(removes.length, 2, '除外日 1 + 除外枠 1');
  for (const a of [picker, ...removes]) {
    assert.ok(a.data.length <= 300);
    const v = await verifyAutoData(SECRET, a.data, NOW + 1000);
    assert.ok(v && !v.expired, `署名が正しい: ${a.data}`);
  }
  assert.ok(new TextEncoder().encode(JSON.stringify(reply.flex.contents)).length < 28000);
  assert.match(reply.text, /除外日: /);
  // フッターの「更新」は置かない(2026-11-10 本人決定。「せってい」はクイックリプライから送れる)
  assert.equal(reply.flex.contents.footer, undefined);
  assert.equal(acts.some((a) => a.type === 'message' && a.text === 'せってい'), false);
  // スイッチのボタンは message アクション(署名・期限なし)。どちらも ON なので「OFF にする」が 2 つ
  const offs = acts.filter((a) => a.type === 'message' && a.label === 'OFF にする');
  assert.deepEqual(offs.map((a) => a.text), ['じどうおふ', 'つうちおふ']);
  assert.equal(acts.filter((a) => a.type === 'message' && a.label === 'ON にする').length, 0);
  assert.match(reply.text, /^⚙️ 設定/);
  assert.match(reply.text, /「じどうおん」「じどうおふ」/, 'テキスト版はボタンが無いので合言葉を添える');
});

test('「せってい」postback: 日を追加(params.date)・除外日の解除・除外枠の解除。期限切れ・範囲外・署名不正', async () => {
  const env = envOf();
  const exp = Math.floor(NOW / 1000) + 3600;
  const add = await signAutoData(SECRET, 'a', '-', exp);
  const r1 = await buildPostbackReply(env, add, { now: NOW, params: { date: '2026-09-27' } });
  assert.ok(texts(r1.flex.contents).some((s) => s.includes('9/27(日) を除外日に追加したッポ')));
  assert.deepEqual((await loadExclusions(env, NOW)).dates, ['2026-09-27']);
  assert.deepEqual(await buildPostbackReply(env, add, { now: NOW, params: { date: '2026-09-13' } }), { text: MSG_AUTO_BAD_DATE }, '過去の日');
  assert.deepEqual(await buildPostbackReply(env, add, { now: NOW, params: { date: '2026-12-01' } }), { text: MSG_AUTO_BAD_DATE }, '遠すぎる日');

  const del = await signAutoData(SECRET, 'd', '20260927', exp);
  const r2 = await buildPostbackReply(env, del, { now: NOW });
  assert.ok(texts(r2.flex.contents).some((s) => s.includes('9/27(日) の除外を解除したッポ')));
  assert.deepEqual((await loadExclusions(env, NOW)).dates, []);

  await addExcludedSlots(env, [{ park: '1040', date: '2026-09-25', start: '19:00' }], NOW);
  const rs = await signAutoData(SECRET, 's', '1040_20260925_1900', exp);
  const r3 = await buildPostbackReply(env, rs, { now: NOW });
  assert.ok(texts(r3.flex.contents).some((s) => s.includes('猿江恩賜公園 の除外を解除したッポ')));
  assert.equal((await loadExclusions(env, NOW)).slots.length, 0);

  const expired = await signAutoData(SECRET, 'a', '-', Math.floor(NOW / 1000) - 1);
  assert.deepEqual(await buildPostbackReply(env, expired, { now: NOW, params: { date: '2026-09-27' } }), { text: MSG_AUTO_EXPIRED });
  assert.equal(await buildPostbackReply(env, 'x|a|-|1.zzzzzzzzzzzzzzzzzzzzzz', { now: NOW }), null, '署名不正は無視');
  assert.deepEqual(await buildPostbackReply({ ...env, BOOKING_KV: undefined }, add, { now: NOW }), { text: MSG_AUTO_UNAVAILABLE });
});

test('「せってい」の抽出は pickTextCommandEvents で(「よやく」と同じ条件)。旧合言葉「じどう」は拾わない', () => {
  const ev = (text) => ({ type: 'message', replyToken: 'rt', source: { type: 'group', groupId: 'C1' }, message: { type: 'text', text } });
  const raw = JSON.stringify({ events: [ev('せってい'), ev(' せってい '), ev('よやく'), ev('せってい!'), ev('じどう')] });
  assert.equal(AUTO_COMMAND_TEXT, 'せってい');
  assert.equal(pickTextCommandEvents(raw, 'C1', [AUTO_COMMAND_TEXT]).length, 2);
  assert.equal(pickTextCommandEvents(raw, 'C1', ['よやく']).length, 1);
});

test('生存監視: Pi は動いているのに自動予約の照会が 15 分以上止まっていれば 1 回知らせ、戻れば 1 回知らせる(起動直後は判定しない)', async () => {
  const env = envOf();
  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  const pushed = [];
  const push = async (_t, _to, text) => pushed.push(text);
  const up = async () => ({ ok: true });
  const started = NOW - 3600000;
  let r = await withPiStatus({ mode: 'on', startedAt: started, lastCycle: { at: NOW } }, () => runMonitor(env, { now: NOW + 60000, probe: up, push }));
  assert.equal(r.autoNotified, null);
  r = await withPiStatus({ mode: 'on', startedAt: started, lastCycle: { at: NOW } }, () => runMonitor(env, { now: NOW + AUTO_STALL_MS + 60000, probe: up, push }));
  assert.equal(r.autoNotified, 'stalled');
  assert.match(pushed[0], /自動予約の空きチェックが止まっているッポ！？/);
  r = await withPiStatus({ mode: 'on', startedAt: started, lastCycle: { at: NOW } }, () => runMonitor(env, { now: NOW + AUTO_STALL_MS + 120000, probe: up, push }));
  assert.equal(r.autoNotified, null, '連続では鳴らさない');
  const t2 = NOW + AUTO_STALL_MS + 180000;
  r = await withPiStatus({ mode: 'on', startedAt: started, lastCycle: { at: t2 - 10000 } }, () => runMonitor(env, { now: t2, probe: up, push }));
  assert.equal(r.autoNotified, 'resumed');
  assert.equal(pushed.length, 2);
  // dry-run / off、起動直後(初回の照会前)、Pi に届かないときは鳴らさない
  const env2 = envOf();
  env2.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  assert.equal((await withPiStatus({ mode: 'dry-run', startedAt: started, lastCycle: null }, () => runMonitor(env2, { now: NOW + 3600000, probe: up, push }))).autoNotified, null);
  assert.equal((await withPiStatus({ mode: 'on', startedAt: NOW, lastCycle: null }, () => runMonitor(env2, { now: NOW + 60000, probe: up, push }))).autoNotified, null, '起動直後');
  assert.equal((await withPiStatus(null, () => runMonitor(env2, { now: NOW + 3600000, probe: up, push }))).autoNotified, null, '届かない');
  assert.equal(MONITOR_PROBE_ATTEMPTS, 4);
});

test('「じどうおふ」「じどうおん」: KV のスイッチを切り替え、heartbeat と /auto/state に enabled が載る。カードに結果を添える', async () => {
  const env = envOf();
  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  assert.equal((await loadAutoSwitch(env)).enabled, true, '既定は ON');
  // OFF
  const off = await withPiStatus({ mode: 'on', active: true, lastCycle: { at: NOW } }, () => handleAutoSwitchCommand(env, false, { now: NOW }));
  assert.ok(texts(off.flex.contents).some((s) => s.includes('自動予約を OFF にしたッポ')));
  assert.ok(texts(off.flex.contents).some((s) => s.includes('停止中')), '自動予約の行が停止中の説明');
  assert.ok(texts(off.flex.contents).includes('OFF'), 'スイッチが OFF 表示');
  assert.ok(actions(off.flex.contents).some((a) => a.type === 'message' && a.label === 'ON にする' && a.text === AUTO_ON_TEXT), 'ボタンは「ON にする」(じどうおん)');
  assert.equal((await loadAutoSwitch(env)).enabled, false);
  const hb = await (await handleAuto(signed('POST', '/auto/heartbeat', { active: true, mode: 'on' }, NOW), env, ctx, { now: NOW })).json();
  assert.equal(hb.enabled, false, 'Pi は heartbeat の応答で受け取る');
  // Pi が paused を申告 → alive だが active=false
  await withPiStatus({ mode: 'paused', active: false, lastCycle: { at: NOW } }, async () => {
    const st = await (await handleAuto(signed('GET', '/auto/state', undefined, NOW), env, ctx, { now: NOW })).json();
    assert.deepEqual([st.alive, st.active, st.mode, st.enabled], [true, false, 'paused', false]);
  });
  // ON(Pi の .env が dry-run なら注意書き)
  const on = await withPiStatus({ mode: 'dry-run', active: false, lastCycle: { at: NOW } }, () => handleAutoSwitchCommand(env, true, { now: NOW }));
  assert.ok(texts(on.flex.contents).some((s) => s.includes('自動予約を ON にしたッポ') && s.includes('dry-run')));
  assert.equal((await loadAutoSwitch(env)).enabled, true);
  // 合言葉の抽出
  const ev = (text) => ({ type: 'message', replyToken: 'rt', source: { type: 'group', groupId: 'C1' }, message: { type: 'text', text } });
  const raw = JSON.stringify({ events: [ev('じどうおん'), ev('じどうおふ'), ev('せってい'), ev('じどう おん')] });
  assert.equal(pickTextCommandEvents(raw, 'C1', [AUTO_COMMAND_TEXT, AUTO_ON_TEXT, AUTO_OFF_TEXT]).length, 3);
});

test('「つうちおふ」「つうちおん」: 空き通知のスイッチを KV に持ち、/auto/state と heartbeat に notifyEnabled が載る。カードに状態行が出る', async () => {
  const env = envOf();
  assert.equal((await loadNotifySwitch(env)).enabled, true, '既定は届く');
  const off = await withPiStatus(null, () => handleNotifySwitchCommand(env, false, { now: NOW }));
  assert.ok(texts(off.flex.contents).some((s) => s.includes('空き通知を OFF にしたッポ')));
  assert.ok(texts(off.flex.contents).some((s) => s.includes('止めているッポ')));
  assert.ok(actions(off.flex.contents).some((a) => a.type === 'message' && a.label === 'ON にする' && a.text === 'つうちおん'), 'ボタンは「ON にする」(つうちおん)');
  assert.equal((await loadNotifySwitch(env)).enabled, false);
  const st = await (await handleAuto(signed('GET', '/auto/state', undefined, NOW), env, ctx, { now: NOW })).json();
  assert.equal(st.notifyEnabled, false);
  const hb = await (await handleAuto(signed('POST', '/auto/heartbeat', { active: true, mode: 'on' }, NOW), env, ctx, { now: NOW })).json();
  assert.equal(hb.notifyEnabled, false);
  const on = await withPiStatus(null, () => handleNotifySwitchCommand(env, true, { now: NOW }));
  assert.ok(texts(on.flex.contents).some((s) => s.includes('空き通知を ON にしたッポ')));
  assert.equal((await loadNotifySwitch(env)).enabled, true);
  assert.match(on.text, /空き通知カード: ON/);
});

test('POST /auto/tennisbear(2026-09-24): その人のテニスベアの予定を公園コード付きで返す。未設定は configured:false、失敗は 502、person 不正は 400。イベント名は返さない', async () => {
  const env = { ...envOf(), TB_EMAIL_A: 'a@example.com', TB_PASS_A: 'pw' };
  const calls = [];
  const fetchEvents = async ({ email, password }, { log }) => {
    calls.push(email);
    log('GET events/me/future 200 100ms');
    if (email === 'fail@example.com') throw new Error('down');
    return [
      { source: 'tennisbear', id: '1', title: '秘密のイベント名', date: '2026-09-27', start: '11:00', end: '13:00', facility: '亀戸中央公園', placeCode: '0100010009', lat: 1, lng: 2, organizer: false },
      { source: 'tennisbear', id: '2', title: 'x', date: '2026-09-28', start: '19:00', end: '', facility: '有明テニスの森 A', placeCode: '9999999999', lat: null, lng: null, organizer: true },
      { source: 'tennisbear', id: '3', title: 'y', date: '2026-09-29', start: '09:00', end: '11:00', facility: '大島小松川公園Ａ', placeCode: '', lat: null, lng: null, organizer: true },
    ];
  };
  const r = await handleAuto(signed('POST', '/auto/tennisbear', { person: 'A' }, NOW), env, ctx, { now: NOW, fetchEvents });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.configured, true);
  assert.deepEqual(body.events, [
    { source: 'tennisbear', date: '2026-09-27', start: '11:00', end: '13:00', park: '1050', facility: '亀戸中央公園' },
    { source: 'tennisbear', date: '2026-09-28', start: '19:00', end: '', park: null, facility: '有明テニスの森 A' },
    { source: 'tennisbear', date: '2026-09-29', start: '09:00', end: '11:00', park: '1160', facility: '大島小松川公園Ａ' },
  ]);
  assert.ok(!JSON.stringify(body).includes('秘密のイベント名'), 'イベント名は返さない');
  assert.deepEqual(calls, ['a@example.com']);
  // B は未設定
  const rb = await (await handleAuto(signed('POST', '/auto/tennisbear', { person: 'B' }, NOW), env, ctx, { now: NOW, fetchEvents })).json();
  assert.deepEqual(rb, { person: 'B', configured: false, events: [] });
  assert.deepEqual(calls, ['a@example.com'], '未設定なら取りに行かない');
  // 失敗は 502
  const envFail = { ...env, TB_EMAIL_A: 'fail@example.com' };
  const rf = await handleAuto(signed('POST', '/auto/tennisbear', { person: 'A' }, NOW), envFail, ctx, { now: NOW, fetchEvents });
  assert.equal(rf.status, 502);
  assert.match((await rf.json()).error, /テニスベアの予定を取得できませんでした/);
  // person 不正・認証なし
  assert.equal((await handleAuto(signed('POST', '/auto/tennisbear', { person: 'C' }, NOW), env, ctx, { now: NOW, fetchEvents })).status, 400);
  assert.equal((await handleAuto(new Request('https://w.example/auto/tennisbear', { method: 'POST', body: '{"person":"A"}' }), env, ctx, { now: NOW, fetchEvents })).status, 401);
});

test('GET /auto/plans(2026-09-27): A・B の都の予約とテニスベアの予定を 1 本にして返す(公園コード・呼び名付き)。取れなかった人は failed に名前。配線が無ければ plans:null。イベント名は返さない', async () => {
  const { buildPlans } = await import('../src/auto.ts');
  const env = { ...envOf(), LABEL_B: 'まき', SITE_USER_B: 'u2', SITE_PASS_B: 'p2' };
  const fetchResults = async () => [
    { slot: 'A', label: 'ゆう', reservations: [
      { id: '1', date: '2026-09-27', start: '13:00', end: '15:00', facility: '猿江恩賜公園' },
      { id: '2', date: '2026-10-03', start: '09:00', end: '11:00', facility: '有明テニスの森公園' },
      { id: '3', date: '', start: '', end: '', facility: '壊れた行' },
    ] },
    { slot: 'B', label: 'まき', error: new Error('timeout') },
  ];
  const fetchTb = async () => [
    { slot: 'A', events: [{ source: 'tennisbear', id: '9', title: '秘密のイベント名', date: '2026-09-28', start: '18:00', end: '', facility: '亀戸中央公園', placeCode: '0100010009' }] },
    { slot: 'B', events: [{ source: 'tennisbear', id: '8', title: 'x', date: '2026-09-26', start: '10:00', end: '12:00', facility: '有明テニスの森 A', placeCode: '9999999999' }] },
  ];
  const r = await handleAuto(signed('GET', '/auto/plans', undefined, NOW), env, ctx, { now: NOW, fetchResults, fetchTb });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body.plans, [
    { person: 'B', label: 'まき', source: 'tennisbear', date: '2026-09-26', start: '10:00', end: '12:00', park: null, facility: '有明テニスの森 A' },
    { person: 'A', label: 'ゆう', source: 'site', date: '2026-09-27', start: '13:00', end: '15:00', park: '1040', facility: '猿江恩賜公園' },
    { person: 'A', label: 'ゆう', source: 'tennisbear', date: '2026-09-28', start: '18:00', end: '', park: '1050', facility: '亀戸中央公園' },
    { person: 'A', label: 'ゆう', source: 'site', date: '2026-10-03', start: '09:00', end: '11:00', park: null, facility: '有明テニスの森公園' },
  ]);
  assert.deepEqual(body.failed, ['まき(都の予約)']);
  assert.ok(!JSON.stringify(body).includes('秘密のイベント名'), 'イベント名は返さない');
  // 都の取得そのものが例外 → テニスベアの分だけ返し、failed に「都の予約」
  const r2 = await (await handleAuto(signed('GET', '/auto/plans', undefined, NOW), env, ctx, { now: NOW, fetchResults: async () => { throw new Error('down'); }, fetchTb })).json();
  assert.equal(r2.plans.length, 2);
  assert.deepEqual(r2.failed, ['都の予約']);
  // 配線が無い(index.ts 以外から呼んだ)→ plans:null(Actions は従来どおり全部通知する)
  const r3 = await (await handleAuto(signed('GET', '/auto/plans', undefined, NOW), env, ctx, { now: NOW })).json();
  assert.equal(r3.plans, null);
  // 認証なしは 401
  assert.equal((await handleAuto(new Request('https://w.example/auto/plans'), env, ctx)).status, 401);
  // buildPlans 単体: 空でも壊れない
  assert.deepEqual(buildPlans([], []), { plans: [], failed: [] });
});

test('追加枠(2026-10-25): 日付ピッカー(b)→ 時間帯とコートを選ぶカード(t で切り替え・c で決定。複数可)で追加、カードに一覧と「解除」(u)。除外枠とは両立せず除外日とは両立する。過ぎた枠・範囲外は断る', async () => {
  const env = envOf();
  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  assert.deepEqual(START_HOURS, [9, 11, 13, 15, 17, 19]);
  assert.deepEqual([[13, 15, 17], [9, 13, 15, 19], [11], [17, 9]].map(hoursRangeText), ['13:00〜19:00', '9:00〜11:00・13:00〜17:00・19:00〜21:00', '11:00〜13:00', '9:00〜11:00・17:00〜19:00']);

  const pi = { mode: 'on', active: true, lastCycle: { at: NOW } };
  const r0 = await withPiStatus(pi, () => buildAutoSettingsReply(env, { now: NOW }));
  const t0 = texts(r0.flex.contents);
  assert.ok(t0.includes('追加枠'));
  assert.ok(!t0.some((s) => s.includes('ペナルティ期間でも予約する日')), '日単位の旧機能は消えている');
  const pickers = actions(r0.flex.contents).filter((a) => a.type === 'datetimepicker');
  assert.deepEqual(pickers.map((a) => [a.label, a.mode]), [['＋ 追加', 'date'], ['＋ 追加', 'date']], '除外日・追加枠の見出しの右に「＋ 追加」(どちらも日付ピッカー)');
  const add = pickers[1];
  assert.equal(r0.flex.contents.footer, undefined, 'フッターは置かない');
  assert.ok(add.data.length <= 300);
  assert.equal((await verifyAutoData(SECRET, add.data, NOW)).kind, 'b');
  assert.match(r0.text, /追加枠: なし/);

  // 9/16(水) を選ぶ → 時間帯 6 行とコート 3 行のカード(押すと切り替わる、kind t。まだ何も選んでいないので「決定」は無い)。KV にはまだ書かない
  const r1 = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-16' } });
  const t1 = texts(r1.flex.contents);
  assert.ok(t1.includes('9/16(水)'));
  assert.ok(t1.some((s) => s.includes('ペナルティ期間')), '+2 日なので警告');
  const HOURS = ['9:00〜11:00', '11:00〜13:00', '13:00〜15:00', '15:00〜17:00', '17:00〜19:00', '19:00〜21:00'];
  const PARKS = ['猿江恩賜公園', '亀戸中央公園', '木場公園', '大島小松川公園', 'ゆう', 'B', 'C']; // 公園コードの昇順(1040・1050・1060・1160)。続けて名義 3 つ(2026-12-15)
  const pb = (r) => actions(r.flex.contents).filter((a) => a.type === 'postback');
  const acts1 = pb(r1);
  assert.deepEqual(acts1.map((a) => a.label), [...HOURS, ...PARKS], '「決定」はまだ無い');
  assert.deepEqual(await verifyAutoData(SECRET, acts1[2].data, NOW).then((x) => [x.kind, x.value]), ['t', '0_20260916_13_0_A']);
  assert.equal(acts1[2].displayText, undefined, '切り替えはチャットに何も残さない');
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots, []);
  assert.match(r1.text, /いま選んでいる: なし/);

  // 13:00 を押す → 13:00 に ✓。コートが無いので「決定」はまだ無い。15:00 のデータは 13-15、亀戸のデータは 1050_…_13
  const r2 = await buildPostbackReply(env, acts1[2].data, { now: NOW });
  const acts2 = pb(r2);
  assert.deepEqual(acts2.map((a) => a.label), [...HOURS, ...PARKS]);
  assert.ok(texts(r2.flex.contents).includes('時間帯とコートを 1 つ以上ずつ選ぶと「決定」が出るッポ'));
  assert.equal((await verifyAutoData(SECRET, acts2[3].data, NOW)).value, '0_20260916_13-15_0_A');
  assert.equal((await verifyAutoData(SECRET, acts2[7].data, NOW)).value, '1050_20260916_13_0_A');
  // 15:00 → 亀戸 → 大島 の順に押す → 「決定(4 枠)」(2 時間帯 × 2 コート)。まだ KV には書かない
  const r3 = await buildPostbackReply(env, acts2[3].data, { now: NOW });
  const r4 = await buildPostbackReply(env, pb(r3)[7].data, { now: NOW });
  assert.ok(texts(r4.flex.contents).includes('決定(2 枠)'));
  const r5 = await buildPostbackReply(env, pb(r4)[9].data, { now: NOW }); // [9] = 大島(木場が [8] に入った。2026-11-05)
  assert.ok(texts(r5.flex.contents).includes('決定(4 枠)'));
  const acts5 = pb(r5);
  assert.deepEqual(acts5.map((a) => a.label), [...HOURS, ...PARKS, '決定']);
  const confirm = acts5[13];
  assert.deepEqual(await verifyAutoData(SECRET, confirm.data, NOW).then((x) => [x.kind, x.value]), ['c', '1050-1160_20260916_13-15_0_A']);
  assert.match(confirm.displayText, /13:00〜15:00・15:00〜17:00 亀戸中央公園・大島小松川公園 を追加枠に/);
  assert.match(r5.text, /✓13:00〜15:00 ✓15:00〜17:00/);
  assert.match(r5.text, /いま選んでいる: 4 枠/);
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots, []);
  // 13:00 をもう一度押すと外れて「決定(2 枠)」。15:00 も外すと時間帯なしで「決定」が消える
  const r6 = await buildPostbackReply(env, acts5[2].data, { now: NOW });
  assert.ok(texts(r6.flex.contents).includes('決定(2 枠)'));
  assert.equal((await verifyAutoData(SECRET, pb(r6)[13].data, NOW)).value, '1050-1160_20260916_15_0_A');
  const r6b = await buildPostbackReply(env, pb(r6)[3].data, { now: NOW });
  assert.ok(!texts(r6b.flex.contents).some((s) => s.startsWith('決定(')));

  // 「決定」(13:00・15:00 × 亀戸・大島)→ KV の allowSlots に 4 枠入り、設定カードに一覧(⚠)と「解除」(u)。heartbeat / state でも返る
  const r7 = await withPiStatus(pi, () => buildPostbackReply(env, confirm.data, { now: NOW }));
  assert.ok(texts(r7.flex.contents).some((s) => s.includes('9/16(水) 13:00〜17:00 亀戸中央公園・大島小松川公園 の 4 枠を追加枠に入れたッポ') && s.includes('ペナルティ 1 点')));
  const KEYS4 = ['1050|2026-09-16|13:00', '1050|2026-09-16|15:00', '1160|2026-09-16|13:00', '1160|2026-09-16|15:00'];
  const ex7 = await loadExclusions(env, NOW);
  assert.deepEqual(ex7.allowSlots.map(slotKeyOf).sort(), KEYS4);
  assert.deepEqual(ex7.allowSlots.map((s) => [s.end, s.facility]).sort(), [['15:00', '亀戸中央公園'], ['15:00', '大島小松川公園'], ['17:00', '亀戸中央公園'], ['17:00', '大島小松川公園']]);
  const t7 = texts(r7.flex.contents);
  assert.equal(t7.filter((s) => s === '9/16(水)').length, 1, '日ごとにまとめる(日付の行は 1 つ)');
  assert.equal(t7.filter((s) => s === '⚠ 取消にペナルティ').length, 1, 'ペナルティ期間の ⚠ は日付の行に 1 回だけ');
  assert.deepEqual(t7.filter((s) => /^\d{1,2}:00〜\d{1,2}:00 /.test(s)), ['13:00〜15:00 亀戸中央', '13:00〜15:00 大島小松川', '15:00〜17:00 亀戸中央', '15:00〜17:00 大島小松川'], '枠の行は時刻と短い公園名');
  const undoAll = actions(r7.flex.contents).filter((a) => a.type === 'postback' && a.label === '解除');
  assert.equal(undoAll.length, 4, '除外日・除外枠は無いので「解除」は追加した 4 枠ぶん');
  const undoVals = await Promise.all(undoAll.map((a) => verifyAutoData(SECRET, a.data, NOW)));
  assert.deepEqual(undoVals.map((x) => x.kind), ['u', 'u', 'u', 'u']);
  assert.match(r7.text, /追加枠: 9\/16\(水\) 13:00 亀戸中央公園、/);
  const hb = await handleAuto(signed('POST', '/auto/heartbeat', { active: true }, NOW), env, ctx, { now: NOW });
  assert.deepEqual((await hb.json()).allowSlots.map(slotKeyOf).sort(), KEYS4);
  const st = await withPiStatus(pi, () => handleAuto(signed('GET', '/auto/state', undefined, NOW), env, ctx, { now: NOW }));
  assert.deepEqual((await st.json()).allowSlots.map(slotKeyOf).sort(), KEYS4);
  // 亀戸 13:00 以外の 3 つを「解除」→ 亀戸 13:00 だけ残る(以降はこの 1 枠で続ける)
  const keep = undoVals.findIndex((x) => x.value === '1050_20260916_1300');
  for (let k = 0; k < undoAll.length; k++) if (k !== keep) await withPiStatus(pi, () => buildPostbackReply(env, undoAll[k].data, { now: NOW }));
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map(slotKeyOf), ['1050|2026-09-16|13:00']);
  const undo = [undoAll[keep]];

  // 同じ枠がキャンセルで除外枠になったら対象からは外れる。逆に対象に追加したら除外枠からは外れる。除外日とは両立する(その日は除外でも、この枠だけは取る)
  await addExcludedSlots(env, [{ park: '1050', date: '2026-09-16', start: '13:00' }], NOW);
  assert.deepEqual(await loadExclusions(env, NOW).then((e) => [e.slots.map(slotKeyOf), e.allowSlots.map(slotKeyOf)]), [['1050|2026-09-16|13:00'], []]);
  await addAllowedSlots(env, [{ park: '1050', date: '2026-09-16', start: '13:00' }], NOW);
  assert.deepEqual(await loadExclusions(env, NOW).then((e) => [e.slots.map(slotKeyOf), e.allowSlots.map(slotKeyOf)]), [[], ['1050|2026-09-16|13:00']]);
  await addExcludedDate(env, '2026-09-16', NOW);
  assert.deepEqual(await loadExclusions(env, NOW).then((e) => [e.dates, e.allowSlots.map(slotKeyOf)]), [['2026-09-16'], ['1050|2026-09-16|13:00']]);
  // 同じ枠をもう一度足しても 1 つ
  await addAllowedSlots(env, [{ park: '1050', date: '2026-09-16', start: '13:00' }], NOW);
  assert.equal((await loadExclusions(env, NOW)).allowSlots.length, 1);

  // 「解除」→ 消える
  const r8 = await withPiStatus(pi, () => buildPostbackReply(env, undo[0].data, { now: NOW }));
  assert.ok(texts(r8.flex.contents).some((s) => s.includes('9/16(水) 13:00 亀戸中央公園 を追加枠から外したッポ')));
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots, []);

  // 今日(9/14 10:00)を選ぶと、もう始まった 9:00 の行は出ない。36 日先・日なしは断る。今日の枠が全部始まっていれば(20:00)断る
  const rToday = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-14' } });
  assert.deepEqual(pb(rToday).map((a) => a.label), [...HOURS.slice(1), ...PARKS]);
  assert.deepEqual(await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-10-20' } }), { text: MSG_AUTO_BAD_SLOT });
  assert.deepEqual(await buildPostbackReply(env, add.data, { now: NOW, params: null }), { text: MSG_AUTO_BAD_SLOT });
  assert.deepEqual(await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-31' } }), { text: MSG_AUTO_BAD_SLOT }, '実在しない日');
  const evening = NOW + 10 * 3600 * 1000; // 9/14 20:00(add.data は 1 時間で切れるので、その時刻の署名で)
  const addEvening = await signAutoData(SECRET, 'b', '-', Math.floor(evening / 1000) + 3600);
  assert.deepEqual(await buildPostbackReply(env, addEvening, { now: evening, params: { date: '2026-09-14' } }), { text: MSG_AUTO_BAD_SLOT });
  // 切り替え・決定も同じ検査(古いカードから押した: 始まった時間帯は落とす)。知らない公園は落として扱い、残りが無ければ決定できない。期限切れは従来どおり
  const exp1h = Math.floor(NOW / 1000) + 3600;
  const staleT = await signAutoData(SECRET, 't', '1050_20260914_09-11', exp1h);
  const rStaleT = await buildPostbackReply(env, staleT, { now: NOW });
  assert.ok(texts(rStaleT.flex.contents).includes('決定(1 枠)'), '9:00 は落ちて 11:00 × 亀戸の 1 枠');
  const staleC = await signAutoData(SECRET, 'c', '1050_20260914_09', exp1h);
  assert.deepEqual(await buildPostbackReply(env, staleC, { now: NOW }), { text: MSG_AUTO_BAD_SLOT });
  const badPark = await signAutoData(SECRET, 'c', '9999_20260916_13', exp1h);
  assert.deepEqual(await buildPostbackReply(env, badPark, { now: NOW }), { text: MSG_AUTO_BAD_SLOT });
  const none = await signAutoData(SECRET, 'c', '0_20260916_13', exp1h);
  assert.deepEqual(await buildPostbackReply(env, none, { now: NOW }), { text: MSG_AUTO_BAD_SLOT });
  const badHour = await signAutoData(SECRET, 'c', '1050_20260916_10', exp1h);
  assert.deepEqual(await buildPostbackReply(env, badHour, { now: NOW }), { text: MSG_AUTO_BAD_SLOT }, '10 時開始の枠は無い');
  assert.deepEqual(await buildPostbackReply(env, confirm.data, { now: NOW + 2 * 3600 * 1000 }), { text: MSG_AUTO_EXPIRED });

  // 開始時刻を過ぎた枠は読むときに落ちる。古い形(allowDates だけ)の KV でも落ちない
  const raw = { dates: [], slots: [], allowSlots: [{ park: '1040', date: '2026-09-14', start: '09:00', end: '11:00', facility: '猿江恩賜公園' }, { park: '1040', date: '2026-09-14', start: '11:00', end: '13:00', facility: '猿江恩賜公園' }] };
  env.BOOKING_KV.store.set('auto_exclusions', JSON.stringify(raw));
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map(slotKeyOf), ['1040|2026-09-14|11:00']);
  env.BOOKING_KV.store.set('auto_exclusions', JSON.stringify({ dates: [], slots: [], allowDates: ['2026-09-16'] }));
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots, []);
});

test('追加枠(2026-11-03。12-15 から普段の名義の分だけ): 日を選ぶと 普段の名義(A)の都の予約一覧を見て、既に予約がある時間帯は押せない「予約済み」の行にする。以後のカードはその情報を持ち回り、決定でも選べない。一覧が取れなければ注意を添えて全部出す。古い形(3 つ)の値も読める', async () => {
  const env = envOf();
  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  const pi = { mode: 'on', active: true, lastCycle: { at: NOW } };
  const r0 = await withPiStatus(pi, () => buildAutoSettingsReply(env, { now: NOW }));
  const add = actions(r0.flex.contents).filter((a) => a.type === 'datetimepicker')[1];
  const pb = (r) => actions(r.flex.contents).filter((a) => a.type === 'postback');
  // A は 9/16 に 亀戸 13:00-15:00、B は 9/16 に 大島 17:00-19:00 と 9/17 に 9:00-11:00 を持っている → 9/16 は 13:00 だけが予約済み(B は普段の名義でないので見ない)
  const calls = [];
  const fetchResults = async () => {
    calls.push(1);
    return [
      { slot: 'A', label: 'ゆう', reservations: [{ date: '2026-09-16', start: '13:00', end: '15:00', facility: '亀戸中央公園' }] },
      { slot: 'B', label: 'たろ', reservations: [{ date: '2026-09-16', start: '17:00', end: '19:00', facility: '大島小松川公園' }, { date: '2026-09-17', start: '09:00', end: '11:00', facility: '大島小松川公園' }] },
    ];
  };
  const r1 = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-16' }, fetchResults });
  assert.equal(calls.length, 1);
  const t1 = texts(r1.flex.contents);
  assert.equal(t1.filter((x) => x === '予約済み').length, 1, '13:00 の行は「予約済み」');
  assert.ok(t1.includes('13:00〜15:00'), '行自体は出す(押せない)');
  const HOURS_OPEN = ['9:00〜11:00', '11:00〜13:00', '15:00〜17:00', '17:00〜19:00', '19:00〜21:00'];
  const PARKS = ['猿江恩賜公園', '亀戸中央公園', '木場公園', '大島小松川公園', 'ゆう', 'B', 'C']; // 公園コードの昇順(1040・1050・1060・1160)。続けて名義
  assert.deepEqual(pb(r1).map((a) => a.label), [...HOURS_OPEN, ...PARKS], '予約済みの時間帯にはボタンが無い');
  assert.match(r1.text, /×13:00〜15:00\(予約済み\)/);
  assert.ok(!t1.some((x) => x.includes('取れなかった')), '全員分取れたので注意は無い');
  // 押すと、予約済みの情報(13)を持ち回る(サイトへは見に行かない)
  const v1 = await verifyAutoData(SECRET, pb(r1)[0].data, NOW);
  assert.deepEqual([v1.kind, v1.value], ['t', '0_20260916_09_13_A']);
  const r2 = await buildPostbackReply(env, pb(r1)[0].data, { now: NOW, fetchResults });
  assert.equal(calls.length, 1, '切り替えでは予約一覧を見に行かない');
  assert.equal(texts(r2.flex.contents).filter((x) => x === '予約済み').length, 1);
  const r3 = await buildPostbackReply(env, pb(r2)[6].data, { now: NOW, fetchResults }); // 亀戸(時間帯 5 行の次の 2 つ目)
  assert.ok(texts(r3.flex.contents).includes('決定(1 枠)'));
  const confirm = pb(r3).find((a) => a.label === '決定');
  assert.equal((await verifyAutoData(SECRET, confirm.data, NOW)).value, '1050_20260916_09_13_A');
  // 細工して予約済みの 13:00 を選択に入れても、決定では落ちる(9:00 だけ入る)
  const forged = await signAutoData(SECRET, 'c', '1050_20260916_09-13_13', Math.floor(NOW / 1000) + 3600);
  await withPiStatus(pi, () => buildPostbackReply(env, forged, { now: NOW }));
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map(slotKeyOf), ['1050|2026-09-16|09:00']);
  // 古い形(3 つ)の値も今までどおり読める
  const old = await signAutoData(SECRET, 't', '1050_20260916_15', Math.floor(NOW / 1000) + 3600);
  const rOld = await buildPostbackReply(env, old, { now: NOW });
  assert.ok(texts(rOld.flex.contents).includes('決定(1 枠)'));
  // まだ始まっていない時間帯が全部予約済みでも、別名義なら選べるのでカードは返す(2026-12-15。以前は断った)
  const allDay = async () => [{ slot: 'A', label: 'ゆう', reservations: [9, 11, 13, 15, 17, 19].map((h) => ({ date: '2026-09-18', start: `${String(h).padStart(2, '0')}:00`, end: `${h + 2}:00`, facility: '猿江恩賜公園' })) }];
  const rFull = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-18' }, fetchResults: allDay });
  assert.ok(texts(rFull.flex.contents).some((x) => x.includes('全部予約済みだッポ。別の名義なら選べるッポ')));
  assert.equal(pb(rFull).filter((a) => a.label.includes('〜')).length, 0, '普段の名義では時間帯を押せない');
  // 普段の名義の一覧が取れなければ、その旨を添えて全部の時間帯を出す。取得自体が落ちても同じ
  const half = async () => [{ slot: 'A', label: 'たろ', error: 'timeout' }, { slot: 'B', label: 'まき', reservations: [] }];
  const rHalf = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-16' }, fetchResults: half });
  assert.ok(texts(rHalf.flex.contents).some((x) => x.includes('たろ(都の予約)が取れなかったから、予約済みの時間帯も出ているッポ')));
  assert.equal(pb(rHalf).filter((a) => a.label.includes('〜')).length, 6);
  const rErr = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-16' }, fetchResults: async () => { throw new Error('down'); } });
  assert.ok(texts(rErr.flex.contents).some((x) => x.includes('都の予約一覧が取れなかったから')));
  // 配線が無ければ(テスト等)全部出す
  const rNone = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-16' } });
  assert.equal(pb(rNone).filter((a) => a.label.includes('〜')).length, 6);
});

test('追加枠の名義(2026-12-15): カードの「名義」で A・B・C を 1 つ選ぶ。別名義では普段の名義の予約済みを効かせない。決定で名義付きで入り、一覧に呼び名が出る。取れた日の削除は名義ごと', async () => {
  const env = { ...envOf(), LABEL_C: 'さき' };
  env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
  const pi = { mode: 'on', active: true, lastCycle: { at: NOW } };
  const r0 = await withPiStatus(pi, () => buildAutoSettingsReply(env, { now: NOW }));
  const add = actions(r0.flex.contents).filter((a) => a.type === 'datetimepicker')[1];
  const pb = (r) => actions(r.flex.contents).filter((a) => a.type === 'postback');
  // A は 9/16 13:00 を持っている → 普段の名義(A)では 13:00 は選べない
  const fetchResults = async () => [{ slot: 'A', label: 'ゆう', reservations: [{ date: '2026-09-16', start: '13:00', end: '15:00', facility: '亀戸中央公園' }] }];
  const r1 = await buildPostbackReply(env, add.data, { now: NOW, params: { date: '2026-09-16' }, fetchResults });
  const names = pb(r1).slice(-3);
  assert.deepEqual(names.map((a) => a.label), ['ゆう', 'B', 'さき'], '名義はコートの下に、呼び名で 3 つ');
  assert.ok(texts(r1.flex.contents).includes('✓ ゆう'), '最初は普段の名義');
  assert.equal((await verifyAutoData(SECRET, names[2].data, NOW)).value, '0_20260916_0_13_C');
  // C に切り替える → 13:00 も選べる(予約済みの行が消える)。説明の行が出る
  const r2 = await buildPostbackReply(env, names[2].data, { now: NOW });
  const t2 = texts(r2.flex.contents);
  assert.ok(t2.includes('✓ さき'));
  assert.ok(!t2.includes('予約済み'));
  assert.ok(t2.some((x) => x.includes('さき の名義で予約するッポ')));
  assert.match(r2.text, /名義: ・ゆう ・B ✓さき/);
  // 13:00 → 亀戸 → 決定
  const r3 = await buildPostbackReply(env, pb(r2)[2].data, { now: NOW });
  const r4 = await buildPostbackReply(env, pb(r3).find((a) => a.label === '亀戸中央公園').data, { now: NOW });
  const confirm = pb(r4).find((a) => a.label === '決定');
  assert.equal((await verifyAutoData(SECRET, confirm.data, NOW)).value, '1050_20260916_13_13_C');
  assert.match(confirm.displayText, /さき の名義で追加枠に/);
  const r5 = await withPiStatus(pi, () => buildPostbackReply(env, confirm.data, { now: NOW }));
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map((a) => [slotKeyOf(a), a.person]), [['1050|2026-09-16|13:00', 'C']]);
  assert.ok(texts(r5.flex.contents).some((x) => x.includes('13:00〜15:00 亀戸中央(さき)')), '一覧に呼び名');
  assert.ok(texts(r5.flex.contents).some((x) => x.includes('さき の名義で追加枠に入れたッポ')));
  // C から A に戻すと、予約済みの 13:00 は選択から外れる
  const back = pb(r3).slice(-3)[0];
  assert.equal((await verifyAutoData(SECRET, back.data, NOW)).value, '0_20260916_0_13_A');
  // 同じ枠を普段の名義で入れ直すと名義が外れる(置き換え)
  await addAllowedSlots(env, [{ park: '1050', date: '2026-09-16', start: '13:00', person: 'A' }], NOW);
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map((a) => a.person), [undefined]);
  // 取れた日の削除: 名義付きの依頼はその名義の枠だけ。名義なしは全部(古い Pi)
  await addAllowedSlots(env, [{ park: '1040', date: '2026-09-16', start: '17:00', person: 'C' }, { park: '1160', date: '2026-09-16', start: '17:00', person: 'B' }], NOW);
  await dropAllowedSlotsAt(env, [{ date: '2026-09-16', person: 'A' }], NOW);
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map((a) => a.person).toSorted(), ['B', 'C']);
  await dropAllowedSlotsAt(env, [{ date: '2026-09-16', person: 'C' }], NOW);
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map((a) => a.person), ['B']);
  await dropAllowedSlotsAt(env, [{ date: '2026-09-16' }], NOW);
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots, []);
});

test('追加枠の名義は A だけ(2026-12-27): カードに名義の行を出さず、B・C の古いカードの決定は受け付けない(A の枠としても入れない)', async () => {
  const before = AUTO_BOOKING.ALLOW_PERSONS;
  AUTO_BOOKING.ALLOW_PERSONS = REAL_ALLOW_PERSONS;
  try {
    assert.deepEqual(REAL_ALLOW_PERSONS, ['A']);
    const env = { ...envOf(), LABEL_C: 'さき' };
    env.BOOKING_KV.store.set('booking_url', 'https://abc.trycloudflare.com');
    const pi = { mode: 'on', active: true, lastCycle: { at: NOW } };
    const exp = Math.floor(NOW / 1000) + 3600;
    const press = async (kind, value) => {
      const data = await signAutoData(SECRET, kind, value, exp);
      return withPiStatus(pi, () => buildPostbackReply(env, data, { now: NOW }));
    };
    const card = await press('t', '1050_20260916_15_0_A');
    const labels = actions(card.flex.contents).map((a) => a.label);
    assert.ok(labels.includes('決定'));
    assert.ok(!texts(card.flex.contents).includes('名義'));
    for (const name of ['ゆう', 'B', 'さき']) assert.ok(!labels.includes(name), name);
    assert.ok(!card.text.includes('名義'));
    for (const p of ['B', 'C']) {
      for (const kind of ['t', 'c']) assert.equal((await press(kind, `1050_20260916_15_0_${p}`)).text, MSG_AUTO_BAD_SLOT);
    }
    assert.deepEqual((await loadExclusions(env, NOW)).allowSlots, []);
    await press('c', '1050_20260916_15_0_A');
    assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map((a) => [slotKeyOf(a), a.person]), [['1050|2026-09-16|15:00', undefined]]);
  } finally {
    AUTO_BOOKING.ALLOW_PERSONS = before;
  }
});

test('API: /auto/exclusions の dropAllowSlots で、予約が取れた日の「追加枠」を消す(2026-10-25 は日時。11-03 から日ごと全部)', async () => {
  const env = envOf();
  for (const park of ['1040', '1050', '1160']) await addAllowedSlots(env, [{ park, date: '2026-09-16', start: '17:00' }], NOW);
  await addAllowedSlots(env, [{ park: '1040', date: '2026-09-16', start: '19:00' }], NOW);
  await addAllowedSlots(env, [{ park: '1040', date: '2026-09-17', start: '17:00' }], NOW);
  assert.equal((await loadExclusions(env, NOW)).allowSlots.length, 5);
  // 古い形(日時指定): 大島 9/16 17:00 が取れた → 9/16 17:00 の 3 公園ぶんが消え、9/16 19:00 と 9/17 17:00 は残る
  const res = await handleAuto(signed('POST', '/auto/exclusions', { dropAllowSlots: [{ date: '2026-09-16', start: '17:00' }] }, NOW), env, ctx, { now: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).allowSlots.map(slotKeyOf), ['1040|2026-09-16|19:00', '1040|2026-09-17|17:00']);
  // 新しい形(2026-11-03。日だけ): その日の追加枠を全部消す。壊れた指定は無視。日時指定と混ざってもよい
  await addAllowedSlots(env, [{ park: '1050', date: '2026-09-16', start: '09:00' }], NOW);
  await dropAllowedSlotsAt(env, [{ date: '2026-09-16' }, null, { date: '2026-09-17', start: '17:00' }], NOW);
  assert.deepEqual((await loadExclusions(env, NOW)).allowSlots.map(slotKeyOf), []);
  await addAllowedSlots(env, [{ park: '1040', date: '2026-09-16', start: '19:00' }], NOW);
  const res2 = await handleAuto(signed('POST', '/auto/exclusions', { dropAllowSlots: [{ date: '2026-09-16' }], addSlots: [{ park: '1160', date: '2026-09-20', start: '09:00' }] }, NOW), env, ctx, { now: NOW });
  const ex2 = await res2.json();
  assert.deepEqual([ex2.allowSlots, ex2.slots.map(slotKeyOf)], [[], ['1160|2026-09-20|09:00']]);
});

test('POST /auto/cancel(2026-11-22 乗り換え): 1 件取り消して除外枠に載せる。ペナルティ期間の日は取り消さない。形式不備は 400、配線なしは 501', async () => {
  const kv = fakeKV();
  const env = envOf(kv);
  const calls = [];
  const cancelSite = async (t) => {
    calls.push(t);
    return { status: 'success', reservation: { id: 'R9', date: t.date, start: t.start, end: '19:00', facility: '亀戸中央公園', index: 0 } };
  };
  const body = { person: 'A', date: '2026-09-27', start: '17:00', park: '1050' };
  const r = await handleAuto(signed('POST', '/auto/cancel', body, NOW), env, ctx, { now: NOW, cancelSite });
  assert.deepEqual(await r.json(), { status: 'success', reservation: { id: 'R9', date: '2026-09-27', start: '17:00', end: '19:00', facility: '亀戸中央公園' } });
  assert.deepEqual(calls, [{ person: 'A', date: '2026-09-27', start: '17:00', park: '1050', id: undefined }]);
  const ex = await loadExclusions(env, NOW);
  assert.deepEqual(ex.slots.map((x) => `${x.park} ${x.date} ${x.start} ${x.reason}`), ['1050 2026-09-27 17:00 cancel']);
  // 今日+3 日(ペナルティ期間)は取り消さない
  const pen = await handleAuto(signed('POST', '/auto/cancel', { ...body, date: '2026-09-17' }, NOW), env, ctx, { now: NOW, cancelSite });
  assert.deepEqual(await pen.json(), { status: 'penalty' });
  assert.equal(calls.length, 1);
  // 取消が例外 → failed(除外枠は増えない)
  const ng = await handleAuto(signed('POST', '/auto/cancel', { ...body, start: '09:00' }, NOW), env, ctx, { now: NOW, cancelSite: async () => { throw new Error('timeout'); } });
  assert.deepEqual(await ng.json(), { status: 'failed' });
  assert.equal((await loadExclusions(env, NOW)).slots.length, 1);
  assert.equal((await handleAuto(signed('POST', '/auto/cancel', { ...body, park: '9999' }, NOW), env, ctx, { now: NOW, cancelSite })).status, 400);
  assert.equal((await handleAuto(signed('POST', '/auto/cancel', { ...body, person: 'C' }, NOW), env, ctx, { now: NOW, cancelSite })).status, 400);
  assert.equal((await handleAuto(signed('POST', '/auto/cancel', body, NOW), env, ctx, { now: NOW })).status, 501);
});

// ---- 取消の「はい」を Pi に任せる(2026-11-24) ----
const yesTokenOf = (over = {}) => {
  const future = new Date(NOW + 10 * 86400000).toISOString().slice(0, 10);
  return signCancelToken(SECRET, { kind: 'y', person: 'A', id: '2026000123', date: future, start: '17:00', end: '19:00', facility: '大島小松川公園', penaltyDay: 3, exp: Math.floor(NOW / 1000) + 600, ...over });
};

test('取消「はい」: Pi が 20 秒以内に終えたら、その結果をそのまま返信する(Worker では取り消さない)', async () => {
  const env = { ...envOf(), CANCEL_ENABLED: '1' };
  const yes = await yesTokenOf();
  let direct = 0;
  const reply = await buildPostbackReply(env, yes, {
    now: NOW,
    cancel: async () => { direct++; return { status: 'success' }; },
    cancelViaPi: async (_env, data) => { assert.equal(data, yes); return { status: 'done', reply: { text: 'キャンセルしたッポ: X', flex: { type: 'flex' } } }; },
  });
  assert.equal(reply.text, 'キャンセルしたッポ: X');
  assert.deepEqual(reply.flex, { type: 'flex' });
  assert.equal(direct, 0);
});

test('取消「はい」: Pi が続けている(pending)/返事が無い(lost)ときは案内だけ返し、Worker では取り消さない', async () => {
  const env = { ...envOf(), CANCEL_ENABLED: '1' };
  const yes = await yesTokenOf();
  let direct = 0;
  const cancel = async () => { direct++; return { status: 'success' }; };
  assert.equal((await buildPostbackReply(env, yes, { now: NOW, cancel, cancelViaPi: async () => ({ status: 'pending' }) })).text, MSG_CANCEL_PENDING);
  assert.equal((await buildPostbackReply(env, yes, { now: NOW, cancel, cancelViaPi: async () => ({ status: 'lost' }) })).text, MSG_CANCEL_RELAY_LOST);
  assert.equal(direct, 0);
});

test('取消「はい」: Pi に届かない(offline)・CANCEL_VIA_PI=0 のときは、従来どおり Worker がその場で取り消す', async () => {
  const env = { ...envOf(), CANCEL_ENABLED: '1' };
  const yes = await yesTokenOf();
  let direct = 0;
  const cancel = async () => { direct++; return { status: 'success', reservation: { id: '2026000123' } }; };
  const r1 = await buildPostbackReply(env, yes, { now: NOW, cancel, cancelViaPi: async () => ({ status: 'offline' }) });
  assert.match(r1.text, /^キャンセルしたッポ/);
  let asked = 0;
  await buildPostbackReply({ ...env, CANCEL_VIA_PI: '0' }, yes, { now: NOW, cancel, cancelViaPi: async () => { asked++; return { status: 'done' }; } });
  assert.equal(asked, 0);
  assert.equal(direct, 2);
});

test('relayCancelToPi: 署名付きで Pi の /cancel に頼む。トンネルの一時エラーはやり直し、待ちきれなければ lost、登録が無い・404 は offline', async () => {
  const kv = fakeKV({ booking_url: 'https://pi.example' });
  const env = envOf(kv);
  const seen = [];
  const piOk = async (url, init) => {
    seen.push(url);
    // Pi 側の検証(lib/auto-client.ts)で通る署名か
    const ok = verifySignedRequest(SECRET, { method: 'POST', path: '/cancel', body: init.body, ts: init.headers['x-booking-ts'], auth: init.headers['x-booking-auth'] });
    assert.equal(ok, true);
    assert.deepEqual(JSON.parse(init.body), { data: 'Y', waitMs: 20000 });
    return seen.length === 1 ? new Response('x', { status: 530 }) : Response.json({ status: 'done', reply: { text: 'ok' } });
  };
  assert.deepEqual(await relayCancelToPi(env, 'Y', { fetchFn: piOk }), { status: 'done', reply: { text: 'ok' } });
  assert.equal(seen.length, 2);
  assert.equal(seen[0], 'https://pi.example/cancel');
  assert.deepEqual(await relayCancelToPi(env, 'Y', { fetchFn: async () => Response.json({ status: 'pending' }) }), { status: 'pending' });
  const timeout = async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; };
  assert.deepEqual(await relayCancelToPi(env, 'Y', { fetchFn: timeout }), { status: 'lost' });
  assert.deepEqual(await relayCancelToPi(env, 'Y', { fetchFn: async () => new Response('not found', { status: 404 }) }), { status: 'offline' });
  assert.deepEqual(await relayCancelToPi(envOf(), 'Y', { fetchFn: piOk }), { status: 'offline' });
});

test('/auto/cancel-line: 「はい」の data で取り消し、結果カードを返す。除外枠にも載る。署名不正の data は reply なし', async () => {
  const env = { ...envOf(), CANCEL_ENABLED: '1' };
  const yes = await yesTokenOf();
  const r = await cancelForLine(env, yes, { now: NOW, cancel: async () => ({ status: 'success', reservation: { id: '2026000123' } }) });
  assert.equal(r.status, 'success');
  assert.match(r.reply.text, /^キャンセルしたッポ/);
  assert.equal(r.reply.flex.type, 'flex');
  assert.equal((await loadExclusions(env, NOW)).slots.length, 1);
  assert.ok(r.after.length >= 1, 'カレンダーの削除を応答の後に回す');

  const bad = await cancelForLine(env, 'x' + yes, { now: NOW });
  assert.deepEqual([bad.status, bad.reply], ['invalid', null]);
  const confirm = await cancelForLine(env, await yesTokenOf({ kind: 'c' }), { now: NOW });
  assert.equal(confirm.status, 'invalid', '確認カード用(c)の data では取り消さない');

  // 入口(署名付き)。cancelLine は index.ts が渡す
  const res = await handleAuto(signed('POST', '/auto/cancel-line', { data: yes }), env, ctx, { cancelLine: async (d) => ({ status: 'success', reply: { text: d.slice(0, 2) }, after: [] }) });
  assert.deepEqual(await res.json(), { status: 'success', reply: { text: yes.slice(0, 2) } });
  const unsigned = await handleAuto(new Request('https://w.example/auto/cancel-line', { method: 'POST', body: JSON.stringify({ data: yes }) }), env, ctx, { cancelLine: async () => assert.fail() });
  assert.equal(unsigned.status, 401);
});

test('署名: Worker の signAutoRequest を Pi(lib/auto-client.ts の verifySignedRequest)で検証できる', async () => {
  const ts = Date.now();
  const h = await signAutoRequest(SECRET, { method: 'POST', path: '/cancel', body: '{"a":1}', ts });
  assert.equal(verifySignedRequest(SECRET, { method: 'POST', path: '/cancel', body: '{"a":1}', ts: h['x-booking-ts'], auth: h['x-booking-auth'] }), true);
  assert.equal(verifySignedRequest(SECRET, { method: 'POST', path: '/cancel', body: '{"a":2}', ts: h['x-booking-ts'], auth: h['x-booking-auth'] }), false);
  assert.equal(verifySignedRequest('other', { method: 'POST', path: '/cancel', body: '{"a":1}', ts: h['x-booking-ts'], auth: h['x-booking-auth'] }), false);
  assert.equal(verifySignedRequest(SECRET, { method: 'POST', path: '/cancel', body: '{"a":1}', ts: String(ts - 10 * 60000), auth: (await signAutoRequest(SECRET, { method: 'POST', path: '/cancel', body: '{"a":1}', ts: ts - 10 * 60000 }))['x-booking-auth'] }), false);
});

test('relayReservationsToPi(2026-12-08): 署名付きで Pi の /reservations に頼む。done・pending・lost・offline は取消と同じ', async () => {
  const kv = fakeKV({ booking_url: 'https://pi.example' });
  const env = envOf(kv);
  const seen = [];
  const piOk = async (url, init) => {
    seen.push(url);
    const ok = verifySignedRequest(SECRET, { method: 'POST', path: '/reservations', body: init.body, ts: init.headers['x-booking-ts'], auth: init.headers['x-booking-auth'] });
    assert.equal(ok, true);
    assert.deepEqual(JSON.parse(init.body), { data: 'R1', waitMs: 20000 });
    return Response.json({ status: 'done', reply: { text: '一覧' } });
  };
  assert.deepEqual(await relayReservationsToPi(env, 'R1', { fetchFn: piOk }), { status: 'done', reply: { text: '一覧' } });
  assert.equal(seen[0], 'https://pi.example/reservations');
  assert.deepEqual(await relayReservationsToPi(env, 'R1', { fetchFn: async () => Response.json({ status: 'pending' }) }), { status: 'pending' });
  assert.deepEqual(await relayReservationsToPi(env, 'R1', { fetchFn: async () => new Response('not found', { status: 404 }) }), { status: 'offline' });
  assert.deepEqual(await relayReservationsToPi(envOf(), 'R1', { fetchFn: piOk }), { status: 'offline' });
});

test('/auto/reservations-line(2026-12-08): 署名付きで一覧を返し、ログアウトは応答の後。署名なしは 401', async () => {
  const env = envOf();
  let loggedOut = 0;
  const waits = [];
  const c = { waitUntil: (p) => waits.push(p) };
  const res = await handleAuto(signed('POST', '/auto/reservations-line', {}), env, c, { reservationsLine: async () => ({ status: 'done', reply: { text: '一覧' }, after: [async () => { loggedOut++; }] }) });
  assert.deepEqual(await res.json(), { status: 'done', reply: { text: '一覧' } });
  await Promise.all(waits);
  assert.equal(loggedOut, 1);
  const unsigned = await handleAuto(new Request('https://w.example/auto/reservations-line', { method: 'POST', body: '{}' }), env, c, { reservationsLine: async () => assert.fail() });
  assert.equal(unsigned.status, 401);
});
