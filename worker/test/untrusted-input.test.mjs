// 外から来る値(LINE の webhook・KV から読んだ値・他サービスの応答)の形が違うときのテスト。
// TypeScript にしたときに入れた「中身の確認」が、壊れた値を黙って使わず、決めたとおりの扱い
// (無視する・既定値に戻す・取得の失敗として扱う)になることを確かめる(2026-11-28)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickCommandEvents, pickTextCommandEvents, pickPostbackEvents } from '../src/line.ts';
import { recordPush, pushNote } from '../src/push-log.ts';
import { normalizeEvent, normalizeEvents, fetchTennisbearEvents, TennisbearAuthError } from '../src/tennisbear.ts';
import { attachWeather, fetchForecasts } from '../src/weather.ts';
import { fetchAccessToken, resetTokenCache, GcalError, isGcalAuthError } from '../src/gcal.ts';
import { pruneExclusions, loadAutoSwitch, loadNotifySwitch, loadExclusions } from '../src/auto.ts';
import { trackAuthFailure } from '../src/calendar-sync.ts';
import { runMonitor } from '../src/monitor.ts';
import { loadState } from '../src/event-notify.ts';
import { verifyCancelToken } from '../src/cancel-token.ts';
import { verifyCardSlot } from '../src/card.ts';

const NOW = Date.parse('2026-12-01T00:00:00Z'); // JST 12/1 9:00
const GROUP = 'Cgroup1';
const kvOf = (init = {}) => {
  const store = new Map(Object.entries(init));
  const writes = [];
  return { store, writes, get: async (k) => store.get(k) ?? null, put: async (k, v) => (writes.push([k, v]), void store.set(k, v)), delete: async (k) => void store.delete(k) };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// console.error / console.log を黙らせて実行する(わざと失敗させるテストの出力を汚さない)
async function quiet(fn) {
  const orig = { error: console.error, log: console.log, warn: console.warn };
  const lines = [];
  console.error = (...a) => lines.push(a.join(' '));
  console.log = () => {};
  console.warn = () => {};
  try {
    return { value: await fn(), lines };
  } finally {
    Object.assign(console, orig);
  }
}

test('webhook: JSON でない・events が配列でない本文は、イベント 0 件として扱う', () => {
  for (const body of ['', 'not json', 'null', '5', '[]', '{}', '{"events":null}', '{"events":"x"}', '{"events":{}}']) {
    assert.deepEqual(pickCommandEvents(body, GROUP), []);
    assert.deepEqual(pickTextCommandEvents(body, GROUP, ['よやく']), []);
    assert.deepEqual(pickPostbackEvents(body, GROUP), []);
  }
});

test('webhook: 形の違うイベントは拾わない(形の合うものだけが残る)', () => {
  const good = { type: 'message', replyToken: 'rt', message: { type: 'text', text: ' よやく ' }, source: { type: 'group', groupId: GROUP } };
  const goodPb = { type: 'postback', replyToken: 'rt', postback: { data: 'n' }, source: { type: 'group', groupId: GROUP } };
  const bad = [
    null,
    5,
    'x',
    [],
    { type: 'message' },
    { ...good, message: null },
    { ...good, message: { type: 'text', text: 5 } }, // 本文が文字列でない
    { ...good, message: { type: 'image' } },
    { ...good, replyToken: 5 }, // 返信用のトークンが文字列でない
    { ...good, source: null },
    { ...good, source: { type: 'group' } }, // グループ ID が無い
    { ...good, source: { type: 'group', groupId: 5 } },
    { ...good, source: { type: 'user', userId: 'U1' } }, // 個人チャット
    { ...good, source: { type: 'group', groupId: 'other' } }, // 別のグループ
    { ...goodPb, postback: null },
    { ...goodPb, postback: { data: 5 } }, // data が文字列でない
    { ...goodPb, replyToken: undefined },
  ];
  const body = JSON.stringify({ events: [...bad, good, goodPb] });
  assert.deepEqual(pickCommandEvents(body, GROUP), [good]);
  assert.deepEqual(pickPostbackEvents(body, GROUP), [goodPb]);
  // 対象グループが未設定(undefined)のときは、何も拾わない
  assert.deepEqual(pickCommandEvents(body, undefined), []);
  assert.deepEqual(pickPostbackEvents(body, undefined), []);
});

test('webhook: postback の params は中身を確かめずにそのまま渡す(使う側で確かめる)', () => {
  const ev = (params) => ({ type: 'postback', replyToken: 'rt', postback: { data: 'x|d', params }, source: { type: 'group', groupId: GROUP } });
  for (const params of [{ date: '2026-12-10' }, null, 'x', 5]) {
    const [picked] = pickPostbackEvents(JSON.stringify({ events: [ev(params)] }), GROUP);
    assert.deepEqual(picked.postback.params, params);
  }
});

test('署名つきの値: 文字列でないトークンは通さない', async () => {
  for (const v of [null, undefined, 5, {}, [], '']) {
    assert.equal(await verifyCancelToken('secret', v, NOW), null);
    assert.equal(await verifyCardSlot('secret', 'A', v), false);
  }
  for (const slot of [null, undefined, 5, 'C', 'a', '']) assert.equal(await verifyCardSlot('secret', slot, 'sig'), false);
});

test('push の記録: KV の値の形が違うときは書き足さず、例外も投げない(送信は済んでいるため)', async () => {
  for (const broken of ['5', '"x"', '[]', '{"month":"2026-12"}', '{"entries":"x"}', '{"entries":{}}', '{']) {
    const kv = kvOf({ 'push_log_2026-12': broken });
    const { lines } = await quiet(() => recordPush({ BOOKING_KV: kv }, 'monitor', 'テスト', NOW));
    assert.deepEqual(kv.writes, [], `形違い ${broken} のときは書き込まない`);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /送信の記録に失敗/);
  }
  // 正しい形なら追記する
  const kv = kvOf({ 'push_log_2026-12': JSON.stringify({ month: '2026-12', entries: [{ at: 1, kind: 'x', note: 'y' }] }) });
  await recordPush({ BOOKING_KV: kv }, 'monitor', 'テスト', NOW);
  assert.equal(JSON.parse(kv.writes[0][1]).entries.length, 2);
  // 文面の取り出しは、どんな値でも文字にする
  assert.equal(pushNote(null), '');
  assert.equal(pushNote([{ altText: 5 }]), '5');
  assert.equal(pushNote([null]), '');
});

test('テニスベア: 形の違う 1 件は飛ばし、配列でない応答は例外(取得の失敗)', async () => {
  for (const v of [null, undefined, 5, 'x']) assert.equal(normalizeEvent(v), null);
  assert.equal(normalizeEvent({}), null); // 日付が読めない
  // 項目の型が違っても落ちず、読めない項目は空にする
  const odd = normalizeEvent({ id: 5, eventTitle: 5, startDatetimeString: '2026-12-05T09:00:00.000+09:00', place: 'x', myInfo: 5, organizer: [], overCard: 'x' });
  assert.deepEqual(odd, { source: 'tennisbear', id: '5', title: 'イベント', date: '2026-12-05', start: '09:00', end: '', facility: '', placeCode: '', lat: null, lng: null, organizer: false, organizerName: '', tbStatus: '', tbStatusType: '' });
  assert.equal(normalizeEvent({ startDatetimeString: '2026-12-05T09:00:00.000+09:00', place: { lat: '35.6', lng: NaN } }).lat, null); // 数値でない緯度は使わない
  for (const v of [null, undefined, 5, 'x', {}, { events: 'x' }, { data: {} }]) assert.throws(() => normalizeEvents(v), /配列ではありません/);
  assert.equal(normalizeEvents([null, 5, {}, { startDatetimeString: '2026-12-05T09:00:00.000+09:00' }]).length, 1);

  // ログインの応答にトークンが無い・文字列でないときは認証エラー(再試行しない)
  const orig = globalThis.fetch;
  try {
    for (const login of [null, 'x', {}, { token: null }, { token: {} }, { token: { accessToken: 5 } }, { token: { accessToken: '' } }]) {
      globalThis.fetch = async () => json(login);
      await assert.rejects(() => fetchTennisbearEvents({ email: 'a@example.com', password: 'p' }), TennisbearAuthError);
    }
  } finally {
    globalThis.fetch = orig;
  }
});

test('天気: 応答の形が違うときは天気なしで続行する(例外を外に出さない)', async () => {
  const people = () => [{ label: 'A', reservations: [{ id: '1', date: '2026-12-05', start: '09:00', end: '11:00', facility: '猿江恩賜公園' }] }];
  // time が配列でない = 形が変わっている → 取得の失敗と同じ扱い(天気は付かない)
  for (const payload of [[{ hourly: { time: 'x' } }], [{ hourly: { time: {} } }]]) {
    const p = people();
    const lines = [];
    await attachWeather(p, { today: '2026-12-01', fetchImpl: async () => json(payload), log: (m) => lines.push(m) });
    assert.equal(p[0].reservations[0].weather, undefined);
    assert.ok(lines.some((l) => l.includes('天気なしで続行')));
  }
  // hourly が無い・null の地点は飛ばす(その地点の予定には何も付かない)
  for (const payload of [null, 'x', 5, [], [null], [{}], [{ hourly: null }], [{ hourly: {} }]]) {
    const p = people();
    await attachWeather(p, { today: '2026-12-01', fetchImpl: async () => json(payload), log: () => {} });
    assert.equal(p[0].reservations[0].weather, undefined);
  }
  // 値の列が配列でない・数値でないときは、その値だけ「無い」扱い(気温・降水確率は null、空は不明)
  const out = await fetchForecasts([{ lat: 35.69048, lng: 139.81919 }], { fetchImpl: async () => json({ hourly: { time: ['2026-12-05T09:00', 5, null], temperature_2m: 'x', precipitation_probability: ['30'], weather_code: null } }) });
  const series = out.get('35.6905,139.8192');
  assert.equal(series.size, 1); // 時刻が文字列の行だけ持つ
  assert.deepEqual(series.get('2026-12-05T09:00'), { temp: undefined, pop: '30', code: undefined });
});

test('Google カレンダー: トークンの応答の形が違うときは GcalError(認証の失敗とは別扱い)', async () => {
  const env = { GCAL_CLIENT_EMAIL: 'bot@example.iam.gserviceaccount.com', GCAL_PRIVATE_KEY: await testKeyPem() };
  for (const [body, status] of [['null', 200], ['"x"', 200], ['{}', 200], ['{"access_token":5}', 200], ['<html>', 200], ['{"access_token":""}', 200]]) {
    resetTokenCache();
    const err = await fetchAccessToken(env, { fetchFn: async () => new Response(body, { status }), now: NOW }).catch((e) => e);
    assert.ok(err instanceof GcalError, `応答 ${body}`);
    assert.equal(isGcalAuthError(err), false);
  }
  // 400(鍵・メールの間違い)は権限の問題として扱う(これまでどおり)
  resetTokenCache();
  const denied = await fetchAccessToken(env, { fetchFn: async () => json({ error: 'invalid_grant' }, 400), now: NOW }).catch((e) => e);
  assert.equal(isGcalAuthError(denied), true);
  resetTokenCache();
});
async function testKeyPem() {
  const { generateKeyPairSync } = await import('node:crypto');
  return generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
}

test('除外一覧: 形の違う値は、空として扱うか例外にする(壊れた枠を黙って使わない)', async () => {
  const EMPTY = { dates: [], slots: [], allowSlots: [] };
  // オブジェクトでない・項目が無い → 空の一覧
  for (const v of [null, undefined, 5, 'x', {}, []]) assert.deepEqual(pruneExclusions(v, NOW), EMPTY);
  // 一覧の中の、形の違う日付・日付や開始時刻の無い枠は掃除で落とす
  assert.deepEqual(
    pruneExclusions({ dates: ['2026-12-05', 5, null, 'x', '2026-11-01'], slots: [null, 5, 'x', {}, { date: '2026-12-10' }, { start: '09:00' }, { park: '1040', date: '2026-12-10', start: '09:00' }] }, NOW),
    { dates: ['2026-12-05'], slots: [{ park: '1040', date: '2026-12-10', start: '09:00' }], allowSlots: [] }
  );
  // 一覧が配列でない・枠の項目の型が違う(日付や公園が数値など)→ 例外(= 取得の失敗。Pi には除外一覧が渡らない)
  for (const v of [{ dates: 'x' }, { slots: {} }, { allowSlots: 5 }, { slots: [{ park: '1040', date: 20261210, start: '09:00' }] }, { slots: [{ park: 1040, date: '2026-12-10', start: '09:00' }] }, { allowSlots: [{ park: '1040', date: '2026-12-10', start: '09:00', end: 11 }] }]) {
    assert.throws(() => pruneExclusions(v, NOW), TypeError);
  }
  // KV の値が JSON として壊れているときは、空の一覧として読む(これまでどおり)
  assert.deepEqual(await loadExclusions({ BOOKING_KV: kvOf({ auto_exclusions: '{' }) }, NOW), EMPTY);
});

test('スイッチ(自動予約・空き通知): 形の違う値は既定(ON)に戻す', async () => {
  for (const v of ['5', '"x"', 'null', '[]', '{', '{"enabled":"no"}', '{"enabled":1}', '{}']) {
    assert.deepEqual(await loadAutoSwitch({ BOOKING_KV: kvOf({ auto_switch: v }) }), { enabled: true, at: null }, `auto_switch = ${v}`);
    assert.deepEqual(await loadNotifySwitch({ BOOKING_KV: kvOf({ notify_switch: v }) }), { enabled: true, at: null }, `notify_switch = ${v}`);
  }
  assert.deepEqual(await loadAutoSwitch({ BOOKING_KV: kvOf({ auto_switch: '{"enabled":false,"at":1}' }) }), { enabled: false, at: 1 });
  assert.deepEqual(await loadNotifySwitch({ BOOKING_KV: kvOf() }), { enabled: true, at: null });
});

test('カレンダー同期の失敗の記録: 形の違う値のときは知らせず、書き換えもしない', async () => {
  const run = async (state, failing) => {
    const kv = kvOf(state === undefined ? {} : { calendar_sync_state: state });
    const sent = [];
    const r = await trackAuthFailure({ BOOKING_KV: kv, LINE_GROUP_ID: 'g', LINE_CHANNEL_ACCESS_TOKEN: 't' }, failing, { now: NOW, push: async (a, b, text) => void sent.push(text) });
    return { r, sent: sent.length, writes: kv.writes.length };
  };
  // 記録が無い → 失敗の始まりを書く。2 時間以上続いていれば 1 回だけ知らせる
  assert.deepEqual(await run(undefined, true), { r: { since: NOW, alerted: false }, sent: 0, writes: 1 });
  const long = await run(JSON.stringify({ since: NOW - 3 * 86400 * 1000, alerted: false }), true);
  assert.equal(long.sent, 1);
  assert.equal(long.r.alerted, true);
  // alerted が無い記録は「まだ知らせていない」として扱う(これまでどおり)
  assert.equal((await run(JSON.stringify({ since: NOW - 3 * 86400 * 1000 }), true)).sent, 1);
  // 形が違う(since が数値でない・オブジェクトでない)→ 何もしない
  for (const v of ['5', '"x"', '[]', '{"since":"1","alerted":false}', '{"since":1,"alerted":"no"}']) {
    assert.deepEqual(await run(v, true), { r: null, sent: 0, writes: 0 }, `calendar_sync_state = ${v}`);
  }
});

test('毎時の監視: 状態(monitor_state)の形が違っても監視は続ける', async () => {
  const run = async (state) => {
    const kv = kvOf({ monitor_state: state, booking_url: JSON.stringify({ url: 'https://pi.example', at: NOW }) });
    const sent = [];
    const r = await runMonitor(
      { BOOKING_KV: kv, LINE_GROUP_ID: 'g', LINE_CHANNEL_ACCESS_TOKEN: 't' },
      {
        now: NOW,
        probe: async () => ({ ok: true, registered: true }),
        status: async () => ({ reachable: true, alive: true, active: true, registered: true, mode: 'on', reason: '', lastSeenAt: NOW, startedAt: NOW - 1e6, consecutiveFailures: 0, warm: null }),
        quota: async () => ({ usage: 1, limit: 200 }),
        push: async (a, b, c) => void sent.push(c),
        pushCard: async (a, b, c) => void sent.push(c),
      }
    );
    return { ok: r.ok, saved: r.saved, sent: sent.length };
  };
  // 数値・文字・配列・項目の型が違う値は「項目が何も無い」のと同じ扱い(知らせは送らず、正しい形で保存し直す)
  for (const v of ['5', '"x"', '[]', '{}', '{"fails":"x","alerted":"yes","since":"x","pending":"x"}']) {
    assert.deepEqual(await run(v), { ok: true, saved: true, sent: 0 }, `monitor_state = ${v}`);
  }
  // 壊れた JSON と null は例外(これまでどおり。入口の scheduled() がログに出す)
  await assert.rejects(() => run('{'), SyntaxError);
  await assert.rejects(() => run('null'), TypeError);
});

test('イベント通知の控え: 形の違う値は「控えなし」(= 初回と同じ。通知せず覚えるだけ)として扱う', async () => {
  for (const v of ['5', '"x"', '[]', 'null', '{', '{"ids":"x"}', '{"ids":[]}']) {
    const { value } = await quiet(() => loadState({ BOOKING_KV: kvOf({ tb_event_notify: v }) }, '2026-12-01'));
    assert.equal(value, null, `tb_event_notify = ${v}`);
  }
});
