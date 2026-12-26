// B・C の予約(2026-12-26): 予約サイトに繋ぐのは予約と取消のときだけ。カレンダーと「よやく」は Pi から届いた控えから作る
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleAuto, loadExclusions } from '../src/auto.ts';
import { addGuestCalendarEvent, runCalendarSync, eventBody, jstMs, siteKey } from '../src/calendar-sync.ts';
import { addGuestBooking, loadGuestBookings, readGuestBooking, KV_GUEST_BOOKINGS } from '../src/guest-bookings.ts';
import { buildPostbackReply, buildReservationReply, cancelForLine, configuredPeople } from '../src/index.ts';
import { signCancelToken } from '../src/cancel-token.ts';
import { MSG_CANCEL_NEEDS_PI, MSG_CANCEL_NOT_FOUND } from '../src/messages.ts';
import { signRequest } from '../../lib/auto-client.ts';

const SECRET = 'test-signing-secret';
const NOW = Date.now();
const DAY = new Date(NOW + 9 * 3600000 + 10 * 86400000).toISOString().slice(0, 10);
const fakeKV = () => {
  const store = new Map();
  let puts = 0;
  return { store, puts: () => puts, async get(k) { return store.get(k) ?? null; }, async put(k, v) { puts++; store.set(k, v); }, async delete(k) { store.delete(k); } };
};
// Worker には B・C のパスワードが無い(SITE_USER_B は利用者カード用に残っている)
const envOf = () => ({
  BOOKING_KV: fakeKV(), BOOKING_SIGNING_SECRET: SECRET, CANCEL_ENABLED: '1', SITE_USER_A: 'ua', SITE_PASS_A: 'pa', SITE_USER_B: 'ub', LABEL_A: 'えー', LABEL_B: 'びー', LABEL_C: 'しー',
  GCAL_CLIENT_EMAIL: 'x', GCAL_PRIVATE_KEY: 'x', GCAL_CALENDAR_ID_A: 'a@x', GCAL_CALENDAR_ID_B: 'b@x',
});
const fakeGcal = (calendars = {}) => {
  const cal = (id) => (calendars[id] ||= []);
  return {
    calendars, calls: 0,
    keys: (id) => cal(id).map((e) => e.extendedProperties.private.tennisBotKey),
    async listBotEvents(id, { key } = {}) { return cal(id).filter((e) => !key || e.extendedProperties.private.tennisBotKey === key); },
    async insert(id, body) { cal(id).push({ id: `g${Math.random()}`, ...body }); },
    async patch() { assert.fail('更新は起きないはず'); },
    async remove(id, eid) { calendars[id] = cal(id).filter((e) => e.id !== eid); return true; },
  };
};
const raw = (over = {}) => ({ person: 'B', id: '2026410992', date: DAY, start: '17:00', park: '1160', ...over });
const post = (body) => {
  const text = JSON.stringify(body);
  return new Request('https://w.example/auto/guest-booked', { method: 'POST', body: text, headers: signRequest(SECRET, { method: 'POST', path: '/auto/guest-booked', body: text }) });
};
const yes = (over = {}) => signCancelToken(SECRET, { kind: 'y', person: 'B', id: '2026410992', date: DAY, start: '17:00', end: '19:00', facility: '大島小松川公園', penaltyDay: 3, exp: Math.floor(NOW / 1000) + 600, ...over });

test('POST /auto/guest-booked: B も C も B のカレンダーへ。やり直しで二重に足さない。A・形の違うものは断る', async () => {
  const env = envOf();
  const gcal = fakeGcal();
  const opts = { addGuestEvent: (b) => addGuestCalendarEvent(env, b, { gcal }) };
  const send = async (b) => (await handleAuto(post(b), env, { waitUntil() {} }, opts)).json();
  assert.deepEqual(await send(raw()), { calendar: 'inserted' });
  assert.deepEqual(await send(raw()), { calendar: 'exists' });
  assert.deepEqual(await send(raw({ person: 'C', id: '2026411000', start: '09:00' })), { calendar: 'inserted' });
  assert.deepEqual(gcal.keys('b@x'), ['site:2026410992', 'site:2026411000']);
  assert.deepEqual(gcal.keys('a@x'), []);
  const [b, c] = gcal.calendars['b@x'];
  assert.equal(b.summary, '🎾 大島小松川公園');
  assert.match(b.description, /予約者: びー\n予約番号: 2026410992/);
  assert.match(c.description, /予約者: しー/);
  assert.equal(b.start.dateTime, `${DAY}T17:00:00+09:00`);
  assert.equal(b.end.dateTime, `${DAY}T19:00:00+09:00`);
  assert.equal((await loadGuestBookings(env, NOW)).length, 2);
  for (const bad of [raw({ person: 'A' }), raw({ park: '9999' }), raw({ start: '17' })]) assert.equal((await handleAuto(post(bad), env, { waitUntil() {} }, opts)).status, 400);
});

test('毎時の同期: 控えの予約を B のカレンダーに補い、取り消した印のある予定は消す。B・C で予約サイトには行かない', async () => {
  const env = envOf();
  assert.deepEqual(configuredPeople(env).map((p) => p.slot), ['A'], 'Worker が自分でログインできるのは A だけ');
  await addGuestBooking(env, readGuestBooking(raw({ person: 'C' }), NOW), NOW);
  const other = { id: 'old', ...eventBody({ key: 'site:other', summary: 'x', location: '', description: '', startMs: jstMs(DAY, '09:00'), endMs: jstMs(DAY, '11:00') }) };
  const gcal = fakeGcal({ 'b@x': [other] });
  const run = () => runCalendarSync(env, { fetchResults: async () => [{ slot: 'A', reservations: [] }], fetchTb: async () => [], now: NOW, gcal });
  const out = await run();
  assert.deepEqual([out.A.inserted, out.B.inserted, out.B.deleted], [0, 1, 0]);
  await run();
  assert.deepEqual(gcal.keys('b@x'), ['site:other', 'site:2026410992'], '2 回目は何も変えない');
  // 取消の直後のカレンダーの削除が失敗しても、次の同期が消す
  await cancelForLine(env, await yes({ person: 'C' }), { now: NOW, credentials: { userId: 'uc', password: 'pc' }, cancel: async () => ({ status: 'success' }) });
  assert.equal((await run()).B.deleted, 1);
  assert.deepEqual(gcal.keys('b@x'), ['site:other']);
  // 控えが壊れていても、B のカレンダーの予定は消さない
  env.BOOKING_KV.store.set(KV_GUEST_BOOKINGS, '{}');
  assert.equal((await run()).B.deleted, 0);
});

test('「よやく」: B・C の予約が控えから出て、「キャンセル」が付く。A の一覧が取れなくても出る', async () => {
  const env = envOf();
  await addGuestBooking(env, readGuestBooking(raw(), NOW), NOW);
  await addGuestBooking(env, readGuestBooking(raw({ person: 'C', id: '2026411000', start: '09:00' }), NOW), NOW);
  const asked = [];
  const reply = await buildReservationReply(env, { fetchSite: async () => (asked.push('A'), [{ slot: 'A', label: 'えー', error: new Error('timeout') }]), fetchTb: async () => [], addWeather: async () => {} });
  const flex = JSON.stringify(reply.flex);
  assert.ok(reply.text.includes('びー') && reply.text.includes('しー'), reply.text);
  assert.ok(flex.includes('c|B|2026410992|') && flex.includes('c|C|2026411000|'), flex);
  assert.deepEqual(asked, ['A']);
});

test('取消: 確認カードを出し、「はい」は Pi に任せる。Pi に繋がらなければ送っていないと伝える', async () => {
  const env = envOf();
  const confirm = await buildPostbackReply(env, await yes({ kind: 'c' }), { now: NOW, cancelViaPi: async () => assert.fail() });
  assert.ok(JSON.stringify(confirm.flex).includes('びー'));
  const noDirect = { now: NOW, cancel: async () => assert.fail('Worker だけでは取り消さない') };
  assert.deepEqual(await buildPostbackReply({ ...env, CANCEL_VIA_PI: '0' }, await yes(), { ...noDirect, cancelViaPi: async () => ({ status: 'done', reply: { text: 'ok' } }) }), { text: 'ok' });
  assert.deepEqual(await buildPostbackReply(env, await yes(), { ...noDirect, cancelViaPi: async () => ({ status: 'offline' }) }), { text: MSG_CANCEL_NEEDS_PI });
});

test('取消の実行: Pi から届いた利用者情報でログインし、控え・除外枠・カレンダーに反映する。情報が無ければ実行しない', async () => {
  const env = envOf();
  await addGuestBooking(env, readGuestBooking(raw(), NOW), NOW);
  const none = await cancelForLine(env, await yes(), { now: NOW, cancel: async () => assert.fail() });
  assert.equal(none.status, 'disabled');
  let used;
  const r = await cancelForLine(env, await yes(), { now: NOW, credentials: { userId: 'ub', password: 'pb' }, cancel: async (c, t) => { used = [c, t.id, t.matchFacility('No.1大島小松川公園')]; return { status: 'success' }; } });
  assert.deepEqual(used, [{ userId: 'ub', password: 'pb' }, '2026410992', true]);
  assert.match(r.reply.text, /びー/);
  assert.equal(r.after.length, 1, 'カレンダーの削除を応答の後に回す');
  assert.equal((await loadExclusions(env, NOW)).slots.length, 1);
  assert.ok((await loadGuestBookings(env, NOW))[0].cancelledAt);
  assert.ok(![...env.BOOKING_KV.store.values()].join().includes('"pb"'), 'パスワードを KV に残さない');
});

test('取消で「見つからない」: 開始の 3 時間前までなら控えとカレンダーから外す。過ぎていれば受付済みかもしれないので残す', async () => {
  const run = async (now) => {
    const env = envOf();
    await addGuestBooking(env, readGuestBooking(raw({ id: '' }), NOW), NOW);
    const [g] = await loadGuestBookings(env, NOW);
    let id = 'x';
    const r = await cancelForLine(env, await yes({ id: g.id, exp: Math.floor(now / 1000) + 600 }), { now, credentials: { userId: 'u', password: 'p' }, cancel: async (_c, t) => { id = t.id; return { status: 'not_found' }; } });
    assert.equal(id, undefined, '予約番号が無ければ日時と公園で探す');
    assert.equal(r.reply.text, MSG_CANCEL_NOT_FOUND);
    return [r.after.length, (await loadGuestBookings(env, now))[0].cancelledAt !== undefined];
  };
  assert.deepEqual(await run(NOW), [1, true]);
  assert.deepEqual(await run(jstMs(DAY, '15:00')), [0, false]);
  assert.equal(siteKey('1'), 'site:1');
});
