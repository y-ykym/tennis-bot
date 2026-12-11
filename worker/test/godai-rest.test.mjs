// GODAI のお休み(LINE の「おやすみ」)。KV・Pi への中継は偽物
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRestListReply, handleRestPostback, saveGodaiLessons, loadGodaiLessons, REST_NO, MSG_REST_NO_DATA, MSG_REST_EMPTY, MSG_REST_EXPIRED, MSG_REST_DECLINED, MSG_REST_PENDING, MSG_REST_LOST, MSG_REST_OFFLINE, MSG_REST_UNAVAILABLE } from '../src/godai-rest.ts';
import { buildPostbackReply } from '../src/index.ts';
import { parseRestData } from '../../lib/godai-rest.ts';

const NOW = Date.parse('2026-12-11T12:00:00+09:00');
const SECRET = 'test-signing-secret';
const LESSONS = [
  { date: '2026-12-10', start: '20:25', name: '木N2C', course: '4345', getudo: '202610', mark: '○', attending: true }, // 過ぎた
  { date: '2026-12-11', start: '12:20', name: '金D1C', course: '5111', getudo: '202610', mark: '○', attending: true }, // 締切後
  { date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', getudo: '202610', mark: '○', attending: true },
  { date: '2026-12-17', start: '20:25', name: '木N2C', course: '4345', getudo: '202610', mark: '△', attending: false },
  { date: '2026-12-20', start: '09:00', name: '日M2C', course: '7145', getudo: '202610', mark: '●', attending: true },
];
function fakeKv() {
  const map = new Map();
  let puts = 0;
  return { get: async (k) => map.get(k) ?? null, put: async (k, v) => (puts++, map.set(k, v), undefined), puts: () => puts };
}
const makeEnv = () => ({ BOOKING_SIGNING_SECRET: SECRET, BOOKING_KV: fakeKv() });
// 行(日付タイルの右の 1 件ぶんの箱)を、出てくる順にすべて
const walk = (c) => (c.type !== 'box' ? [] : [...(c.layout === 'horizontal' && c.alignItems === 'center' && c.flex === 1 ? [c] : []), ...(c.contents ?? []).flatMap(walk)]);
const rowsOf = (flex) => walk(flex.contents.body);
const texts = (c) => (c.type === 'text' ? [c.text] : (c.contents ?? []).flatMap(texts));

test('godai-rest: 受講予定を KV に控える(使う項目だけ・形の違うものは捨てる・同じ中身なら書かない)', async () => {
  const env = makeEnv();
  await saveGodaiLessons(env, 'A', [...LESSONS, { date: 'x' }, null], NOW);
  const got = await loadGodaiLessons(env, 'A');
  assert.equal(got.at, NOW);
  assert.equal(got.lessons.length, 5);
  assert.deepEqual(got.lessons[2], { date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', getudo: '202610', mark: '○' });
  await saveGodaiLessons(env, 'A', LESSONS, NOW + 1000);
  assert.equal(env.BOOKING_KV.puts(), 1);
  await saveGodaiLessons(env, 'A', LESSONS.slice(0, 4), NOW + 2000);
  assert.equal(env.BOOKING_KV.puts(), 2);
  assert.equal(await loadGodaiLessons(makeEnv(), 'A'), null);
});

test('godai-rest: 「おやすみ」→ これからのコマのカード。お休みにできるのは ○ で締切前のコマだけ', async () => {
  const env = makeEnv();
  assert.deepEqual(await buildRestListReply(env, { now: NOW }), { text: MSG_REST_NO_DATA });
  assert.deepEqual(await buildRestListReply({}, { now: NOW }), { text: MSG_REST_UNAVAILABLE });
  await saveGodaiLessons(env, 'A', LESSONS, NOW);
  const reply = await buildRestListReply(env, { now: NOW });
  const rows = rowsOf(reply.flex);
  assert.equal(rows.length, 4, '過ぎたコマは出さない');
  assert.deepEqual(rows.map((r) => !!r.action), [false, true, false, false]);
  assert.equal(reply.text, '12/11(金) 12:20 金D1C(締切)\n12/16(水) 20:25 水N2C\n12/17(木) 20:25 木N2C(お休み)\n12/20(日) 09:00 日M2C(振替)');
  const data = rows[1].action.data;
  assert.equal(rows[1].action.type, 'postback');
  assert.deepEqual(parseRestData(data), { kind: 'c', date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', getudo: '202610', exp: NOW / 1000 + 86400 });
  assert.ok(data.length <= 300);
  await saveGodaiLessons(env, 'A', LESSONS.slice(0, 1), NOW);
  assert.deepEqual(await buildRestListReply(env, { now: NOW }), { text: MSG_REST_EMPTY });
});

test('godai-rest: 行をタップ → 確認カード →「はい」で Pi に頼む(確認だけでは頼まない)', async () => {
  const env = makeEnv();
  await saveGodaiLessons(env, 'A', LESSONS, NOW);
  const pick = rowsOf((await buildRestListReply(env, { now: NOW })).flex)[1].action.data;
  const relayed = [];
  const relay = async (_env, data) => (relayed.push(data), { status: 'done', reply: { text: 'お休みにしたッポ' } });
  const confirm = await handleRestPostback(env, pick, { now: NOW, relay });
  assert.equal(relayed.length, 0);
  assert.match(confirm.flex.altText, /お休みの確認: 12\/16\(水\) 20:25 水N2C/);
  const [yes, no] = confirm.flex.contents.footer.contents.map((b) => b.action);
  assert.equal(no.data, REST_NO);
  assert.deepEqual(parseRestData(yes.data), { kind: 'y', date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', getudo: '202610', exp: NOW / 1000 + 600 });
  // 入口(buildPostbackReply)からも同じ所へ来る
  assert.deepEqual(await buildPostbackReply(env, yes.data, { now: NOW, restViaPi: relay }), { text: 'お休みにしたッポ' });
  assert.deepEqual(relayed, [yes.data]);
  assert.deepEqual(await buildPostbackReply(env, REST_NO, { now: NOW, restViaPi: relay }), { text: MSG_REST_DECLINED });
  // Pi の返事ごとの文面
  const via = (r) => handleRestPostback(env, yes.data, { now: NOW, relay: async () => r });
  assert.deepEqual(await via({ status: 'pending' }), { text: MSG_REST_PENDING });
  assert.deepEqual(await via({ status: 'lost' }), { text: MSG_REST_LOST });
  assert.deepEqual(await via({ status: 'offline' }), { text: MSG_REST_OFFLINE });
  assert.match((await via({ status: 'done' })).text, /お休みにできなかったッポ/);
});

test('godai-rest: 署名が違う・期限切れ・締切後は Pi に頼まない', async () => {
  const env = makeEnv();
  await saveGodaiLessons(env, 'A', LESSONS, NOW);
  const pick = rowsOf((await buildRestListReply(env, { now: NOW })).flex)[1].action.data;
  let n = 0;
  const relay = async () => (n++, { status: 'done', reply: { text: 'x' } });
  const yes = (await handleRestPostback(env, pick, { now: NOW, relay })).flex.contents.footer.contents[0].action.data;
  assert.equal(await handleRestPostback(env, yes.replace('|3345|', '|4345|'), { now: NOW, relay }), null);
  assert.equal(await handleRestPostback(env, `${yes}x`, { now: NOW, relay }), null);
  assert.equal(await handleRestPostback({ ...env, BOOKING_SIGNING_SECRET: 'other' }, yes, { now: NOW, relay }), null);
  assert.deepEqual(await handleRestPostback(env, yes, { now: NOW + 11 * 60000, relay }), { text: MSG_REST_EXPIRED });
  // 一覧カードが古くても(24 時間有効)、締切を過ぎたコマは確認カードを出さない
  const late = Date.parse('2026-12-16T19:55:00+09:00');
  const old = rowsOf((await buildRestListReply(env, { now: late - 3600000 })).flex).find((r) => r.action).action.data;
  assert.match((await handleRestPostback(env, old, { now: late, relay })).text, /締切\(開始の 30 分前\)を過ぎている/);
  assert.equal(n, 0);
});

test('godai-rest: コーチ名が届いていれば、一覧の行と確認カードに出す(無ければ出さない)', async () => {
  const env = makeEnv();
  await saveGodaiLessons(env, 'A', LESSONS.map((l) => (l.course === '3345' ? { ...l, coach: '山田 太郎' } : l)), NOW);
  assert.equal((await loadGodaiLessons(env, 'A')).lessons[2].coach, '山田 太郎');
  assert.equal('coach' in (await loadGodaiLessons(env, 'A')).lessons[3], false);
  const rows = rowsOf((await buildRestListReply(env, { now: NOW })).flex);
  assert.deepEqual(texts(rows[1]), ['20:25', '山田 太郎', 'お休みにする']);
  assert.deepEqual(texts(rows[2]), ['20:25', 'お休み', '木N2C'], 'お休みにできない回は、時刻の右に理由の札(ピルは無い)');
  assert.deepEqual(texts((await buildRestListReply(env, { now: NOW })).flex.contents.body).slice(0, 2), ['12/11', '金'], '左は日付タイル');
  const confirm = await handleRestPostback(env, rows[1].action.data, { now: NOW, relay: async () => ({ status: 'offline' }) });
  assert.match(JSON.stringify(confirm.flex.contents.body), /"コーチ".*"山田 太郎"/);
  assert.doesNotMatch(JSON.stringify(confirm.flex.contents.body), /水N2C/);
  // 署名を外した data は無視する
  const plain = await handleRestPostback(env, rows[1].action.data.replace(/\..*$/, ''), { now: NOW, relay: async () => ({ status: 'offline' }) });
  assert.equal(plain, null);
  assert.doesNotMatch(rows[1].action.data, /山田/);
});

test('godai-rest: 代講の日は、代わりのコーチの名前を出す(コーチ欄「普段 → 代わり」。未定「→ -」なら普段のコーチ)', async () => {
  const kv = new Map();
  const env = { BOOKING_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) } };
  const base = { start: '20:25', name: '水N2C', course: '3345', getudo: '202610', mark: '○' };
  await saveGodaiLessons(env, 'A', [{ ...base, date: '2026-12-16', coach: '山田 太郎 → 鈴木 一郎' }, { ...base, date: '2026-12-23', coach: '山田 太郎 → -' }], 0);
  assert.deepEqual((await loadGodaiLessons(env, 'A')).lessons.map((l) => l.coach), ['鈴木 一郎', '山田 太郎']);
});
