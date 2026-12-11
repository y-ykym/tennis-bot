// GODAI の「空いたら振替」(LINE の「ふりかえ」)。KV は偽物
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTransferListReply, handleTransferPostback, saveDateCoaches, loadDateCoaches, saveGodaiClasses, loadGodaiClasses, loadWatch, addWatch, dropWatch, MSG_TRANSFER_EXPIRED, MSG_TRANSFER_UNAVAILABLE } from '../src/godai-transfer.ts';
import { saveGodaiLessons } from '../src/godai-rest.ts';
import { buildPostbackReply } from '../src/index.ts';
import { handleAuto } from '../src/auto.ts';
import { signRequest } from '../../lib/auto-client.ts';
import { watchClosed, cancelPaid, coachShown, transferResultText } from '../../lib/godai-transfer.ts';

const NOW = Date.parse('2026-12-11T12:00:00+09:00');
const SECRET = 'test-signing-secret';
function fakeKv() {
  const map = new Map();
  let puts = 0;
  return { get: async (k) => map.get(k) ?? null, put: async (k, v) => (puts++, map.set(k, v), undefined), puts: () => puts };
}
const makeEnv = () => ({ BOOKING_SIGNING_SECRET: SECRET, BOOKING_KV: fakeKv() });
const VACANCIES = [
  { date: '2026-12-18', start: '19:00', name: '金N1C', course: '5325', getudo: '202610', vacancy: 2 },
  { date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345', getudo: '202610', vacancy: 3 },
  { date: '2026-12-12', start: '13:00', name: '土D1C', course: '6225', getudo: '202610', vacancy: 2 },
];
const LESSONS = [{ date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', getudo: '202610', mark: '○' }];
const boxes = (flex) => flex.contents.body.contents.filter((c) => c.type === 'box');
const picker = (flex) => flex.contents.body.contents.find((c) => c.type === 'button').action;

test('godai-transfer: 見張りの締切は開始の 1 時間前。前日の 0 時からは取消が有料。文面は知らせる結果だけ', () => {
  const s = { date: '2026-12-25', start: '20:25' };
  assert.equal(watchClosed(s, Date.parse('2026-12-25T19:25:00+09:00')), false);
  assert.equal(watchClosed(s, Date.parse('2026-12-25T19:26:00+09:00')), true);
  assert.equal(watchClosed({ date: 'x', start: 'y' }, 0), true);
  assert.equal(cancelPaid(s, Date.parse('2026-12-23T23:59:00+09:00')), false);
  assert.equal(cancelPaid(s, Date.parse('2026-12-24T00:00:00+09:00')), true);
  const slot = { date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345' };
  assert.equal(transferResultText('done', slot, '2026-11-18'), '🔁 空きが出たから振替したッポ\n12/25(金) 20:25 金N2C\n11/18(水) のお休みの分を使ったッポ\nカレンダーにも載せておくッポ。見張りは外したッポ');
  assert.match(transferResultText('done', slot, '', { paid: true }), /⚠ この振替を取り消すと 330 円かかるッポ/);
  assert.equal(transferResultText('full', slot), '');
  for (const st of ['dry', 'already', 'no_source', 'unknown', 'failed']) assert.match(transferResultText(st, slot), /12\/25\(金\) 20:25 金N2C/, st);
});

test('godai-transfer: クラスの一覧は空き枠と受講予定から貯める(曜日ごと。増えたときだけ書く)', async () => {
  const env = makeEnv();
  await saveGodaiClasses(env, 'A', [...LESSONS, ...VACANCIES, { date: 'x' }, null]);
  assert.deepEqual(await loadGodaiClasses(env, 'A'), [
    { dow: 3, start: '20:25', name: '水N2C', course: '3345' },
    { dow: 5, start: '19:00', name: '金N1C', course: '5325' },
    { dow: 5, start: '20:25', name: '金N2C', course: '5345' },
    { dow: 6, start: '13:00', name: '土D1C', course: '6225' },
  ]);
  await saveGodaiClasses(env, 'A', VACANCIES.slice(0, 1));
  assert.equal(env.BOOKING_KV.puts(), 1, '同じ中身なら書かない(満員で空き枠に出なくなっても消さない)');
});

test('godai-transfer: 「ふりかえ」→ 日付を選ぶ → クラスを選ぶ → 見張りに入る → 解除', async () => {
  const env = makeEnv();
  assert.deepEqual(await buildTransferListReply({}, { now: NOW }), { text: MSG_TRANSFER_UNAVAILABLE });
  await saveGodaiClasses(env, 'A', [...LESSONS, ...VACANCIES]);
  await saveGodaiLessons(env, 'A', LESSONS, NOW);
  const list = await buildTransferListReply(env, { now: NOW });
  assert.match(list.text, /見張り中の枠:\nなし/);
  const pick = picker(list.flex);
  assert.deepEqual([pick.type, pick.mode, pick.min, pick.max], ['datetimepicker', 'date', '2026-12-11', '2027-02-09']);
  // 日付を選ぶ(金曜)→ 金曜のクラス 2 つ
  const classes = await buildPostbackReply(env, pick.data, { now: NOW, params: { date: '2026-12-25' } });
  assert.equal(classes.text, '19:00 金N1C\n20:25 金N2C');
  const rows = boxes(classes.flex);
  // 追加
  const added = await handleTransferPostback(env, rows[1].action.data, null, { now: NOW });
  assert.match(added.text, /^12\/25\(金\) 20:25 金N2C を見張るッポ\n見張り中の枠:\n12\/25\(金\) 20:25 金N2C$/);
  assert.deepEqual(await loadWatch(env, 'A', NOW), [{ date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345' }]);
  assert.match((await handleTransferPostback(env, rows[1].action.data, null, { now: NOW })).text, /もう見張っている/);
  // 解除
  const drop = boxes(added.flex)[0].action;
  assert.match(drop.displayText, /12\/25\(金\) 20:25 の見張りを解除/);
  assert.match((await handleTransferPostback(env, drop.data, null, { now: NOW })).text, /^見張りを解除したッポ\n見張り中の枠:\nなし$/);
  assert.match((await handleTransferPostback(env, drop.data, null, { now: NOW })).text, /もう見張っていない/);
});

test('godai-transfer: 見張れない日・自分の受講日・署名違い・期限切れ・上限', async () => {
  const env = makeEnv();
  await saveGodaiClasses(env, 'A', [...LESSONS, ...VACANCIES]);
  await saveGodaiLessons(env, 'A', LESSONS, NOW);
  const pick = picker((await buildTransferListReply(env, { now: NOW })).flex).data;
  const at = (date) => handleTransferPostback(env, pick, { date }, { now: NOW });
  // 明日(土)も選べる。前日・当日なので有料の注意が付く
  const tomorrow = await at('2026-12-12');
  assert.equal(tomorrow.text, '13:00 土D1C');
  assert.match(JSON.stringify(tomorrow.flex), /⚠ 前日・当日の枠だッポ。振替したあとに取り消すと 330 円かかるッポ/);
  assert.doesNotMatch(JSON.stringify(await at('2026-12-25').then((r) => r.flex)), /330 円/);
  // 当日: 開始の 1 時間前を過ぎたクラスは出さない(12:00 の時点で 金N1C 19:00 は出る)
  assert.equal((await at('2026-12-11')).text, '19:00 金N1C\n20:25 金N2C');
  assert.match((await handleTransferPostback(env, pick, { date: '2026-12-11' }, { now: Date.parse('2026-12-11T19:30:00+09:00') })).text, /もう見張れないッポ/);
  assert.match((await at('2026-12-16')).text, /選べるクラスが無い/, '自分が受ける水N2C は出さない');
  assert.match((await at('2026-12-14')).text, /選べるクラスが無い/, '月曜のクラスはまだ知らない');
  assert.match((await handleTransferPostback(env, pick, null, { now: NOW })).text, /日付を読めなかった/);
  assert.equal(await handleTransferPostback(env, `${pick}x`, { date: '2026-12-25' }, { now: NOW }), null);
  assert.deepEqual(await handleTransferPostback(env, pick, { date: '2026-12-25' }, { now: NOW + 25 * 3600000 }), { text: MSG_TRANSFER_EXPIRED });
  // 過ぎた枠は一覧から落ちる。上限は 10 枠
  for (let i = 0; i < 10; i++) assert.equal(await addWatch(env, 'A', { date: '2026-12-25', start: '20:25', name: 'x', course: String(1000 + i) }, NOW), 'added');
  assert.equal(await addWatch(env, 'A', { date: '2026-12-25', start: '20:25', name: 'x', course: '2000' }, NOW), 'full');
  assert.equal((await loadWatch(env, 'A', Date.parse('2026-12-24T00:00:00+09:00'))).length, 10, '前日でも見張りは続く');
  assert.equal((await loadWatch(env, 'A', Date.parse('2026-12-25T19:30:00+09:00'))).length, 0, '開始の 1 時間前を過ぎたら落ちる');
  assert.equal(await dropWatch(env, 'A', '2026-12-25:1000', NOW), true);
  assert.equal(await dropWatch(env, 'A', '2026-12-25:1000', NOW), false);
});

test('godai-transfer: Pi 向けの受け口(見張りの一覧・外す・受講予定と一緒にクラスを貯める)は署名つき', async () => {
  const env = makeEnv();
  const call = async (method, path, payload, secret = SECRET) => {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const headers = { ...signRequest(secret, { method, path, body, ts: NOW }), ...(body ? { 'content-type': 'application/json' } : {}) };
    return handleAuto(new Request(`https://w.example${path}`, { method, headers, ...(body ? { body } : {}) }), env, { waitUntil() {} }, { now: NOW, syncGodai: async () => ({ inserted: 0 }) });
  };
  assert.equal((await call('POST', '/auto/godai-lessons', { person: 'A', lessons: LESSONS, vacancies: VACANCIES })).status, 200);
  assert.equal((await loadGodaiClasses(env, 'A')).length, 4);
  await addWatch(env, 'A', { date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345' }, NOW);
  assert.deepEqual(await (await call('GET', '/auto/godai-watch')).json(), { watch: [{ date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345' }] });
  assert.equal((await call('GET', '/auto/godai-watch', undefined, 'wrong')).status, 401);
  assert.equal((await call('POST', '/auto/godai-watch-done', { date: '12/25', course: '5345' })).status, 400);
  assert.deepEqual(await (await call('POST', '/auto/godai-watch-done', { date: '2026-12-25', course: '5345' })).json(), { dropped: true });
  assert.deepEqual(await (await call('GET', '/auto/godai-watch')).json(), { watch: [] });
});

test('godai-transfer: コーチ名を出す。代講の日は代わりのコーチ、その日の名前が分からなければ普段のコーチ、それも無ければコース名', async () => {
  assert.deepEqual(['山田 太郎', '山田 太郎 → 鈴木 一郎', '山田 太郎 → -', ' - ', 5].map(coachShown), ['山田 太郎', '鈴木 一郎', '山田 太郎', '', '']);
  const env = makeEnv();
  // 12/25 は代講(鈴木)。12/18 の金N1C は代わりが未定
  const sent = [{ ...VACANCIES[1], coach: '山田 太郎 → 鈴木 一郎' }, { ...VACANCIES[0], coach: '佐藤 花子 → -' }];
  await saveGodaiClasses(env, 'A', sent);
  await saveDateCoaches(env, 'A', sent, NOW);
  await saveGodaiClasses(env, 'A', [VACANCIES[1]]);
  assert.equal((await loadGodaiClasses(env, 'A')).find((c) => c.course === '5345').coach, '山田 太郎', 'クラスには普段のコーチ。届かなくなっても残す');
  const pick = picker((await buildTransferListReply(env, { now: NOW })).flex).data;
  const at = (date) => handleTransferPostback(env, pick, { date }, { now: NOW });
  assert.equal((await at('2026-12-25')).text, '19:00 佐藤 花子\n20:25 鈴木 一郎', '12/25 は代わりのコーチ');
  assert.equal((await at('2026-12-18')).text, '19:00 佐藤 花子\n20:25 山田 太郎', '代わりが未定の日・名前の無い日は普段のコーチ');
  const rows = boxes((await at('2026-12-25')).flex);
  assert.deepEqual(rows[1].contents[0].contents.map((c) => c.text), ['20:25', '鈴木 一郎']);
  const added = await handleTransferPostback(env, rows[1].action.data, null, { now: NOW });
  assert.match(added.text, /^12\/25\(金\) 20:25 鈴木 一郎 を見張るッポ/);
  assert.deepEqual(boxes(added.flex)[0].contents[0].contents.map((c) => c.text), ['12/25(金) 20:25', '鈴木 一郎']);
  assert.match(transferResultText('done', (await loadWatch(env, 'A', NOW))[0]), /12\/25\(金\) 20:25 鈴木 一郎/);
  // 過ぎた日の名前は捨てる
  await saveDateCoaches(env, 'A', [], Date.parse('2026-12-20T12:00:00+09:00'));
  assert.deepEqual([...(await loadDateCoaches(env, 'A')).keys()], ['2026-12-25:5345']);
});
