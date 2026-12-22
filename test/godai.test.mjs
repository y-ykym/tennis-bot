// テニススクール(GODAI)の受講予定の取得(lib/godai.ts)。通信は偽物で、実物のサイトには行かない
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchGodaiLessons, fetchGodaiVacancies, requestGodaiRest, requestGodaiTransfer, parseCoach, parseVacancies, parseTransferLeft, parseLessons, parseDispMonth, monthsFrom, GodaiAuthError, GodaiError } from '../lib/godai.ts';

const J040 = readFileSync(new URL('./fixtures/godai-j040.html', import.meta.url), 'utf8');
const NOW = Date.parse('2026-12-11T03:00:00Z'); // JST 12/11 12:00
const BASE = 'https://godai.example/kameido/';
const FURIKAE = 'https://godai.example/kameido_furikae/';

const LOGIN_PAGE = '<title>ログイン</title><form><input type="text" id="DN10InputID" name="会員番号" value="" ><input type="password" id="DN10InputPassword" name="パスワード" value="" ></form><input type="hidden" id="kaiinCheckCdPlain" value="" />';
const HOME_PAGE = `<title>お知らせ</title><input type="hidden" id="menuItemUrlWebFurikae" value="${FURIKAE}" /><input type="hidden" id="kaiinCheckCd" value="ENC" /><input type="hidden" id="kaiinCheckCdPlain" value="PLAIN+/==" />`;
const JAN_PAGE = '<title>WEB振替システム(受講カレンダー)</title><form id="J040Form"><input type="hidden" id="J040DispNengetu" name="表示年月" value="202701" /></form>';

// サイトの偽物。呼ばれた通信を calls に残す。overrides で画面を差し替える
function fakeSite(overrides = {}) {
  const calls = [];
  const html = (text, cookies = []) => {
    const res = new Response(text, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    for (const c of cookies) res.headers.append('set-cookie', c);
    return res;
  };
  const redirect = (location) => new Response(null, { status: 302, headers: { location } });
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname + u.search, cookie: init.headers?.cookie || '', body: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null, redirect: init.redirect };
    calls.push(call);
    const key = `${call.method} ${u.pathname}`;
    if (overrides[key]) return overrides[key](call);
    switch (key) {
      case 'GET /kameido/': return html(LOGIN_PAGE, ['ASP.NET_SessionId=sess1; path=/; secure; HttpOnly', 'TS01=abc; Path=/']);
      case 'POST /kameido/DN10': return redirect('/kameido/DO10?checkCD=ENC');
      case 'GET /kameido/DO10': return html(HOME_PAGE);
      case 'POST /kameido/WmpAJ01UpAcd': return Response.json({ result: 'True', accessCd: 'ACD%2b1%3d' });
      case 'GET /kameido_furikae/J010': return redirect('/kameido_furikae/J040?clear=1&checkCD=ENC');
      case 'GET /kameido_furikae/J040': return html(J040);
      case 'POST /kameido_furikae/J040': return html(JAN_PAGE);
      default: return new Response('not found', { status: 404 });
    }
  };
  return { calls, fetchFn };
}

test('godai: 受講カレンダーの HTML → 受講予定(日付・時刻・コース名・コース番号・アイコン)。スマホ用の重複や休講日・凡例は拾わない', () => {
  assert.equal(parseDispMonth(J040), '202612');
  assert.deepEqual(parseLessons(J040), [
    { date: '2026-12-16', start: '20:25', name: '水N2C', course: '3345', getudo: '202610', mark: '○', attending: true },
    { date: '2026-12-17', start: '20:25', name: '木N2C', course: '4345', getudo: '202610', mark: '△', attending: false },
    { date: '2026-12-20', start: '09:00', name: '日M2C', course: '7145', getudo: '202610', mark: '●', attending: true },
  ]);
  // 受講カレンダーでない画面は「月が取れない」「予定 0 件」
  assert.equal(parseDispMonth(LOGIN_PAGE), '');
  assert.deepEqual(parseLessons(LOGIN_PAGE), []);
});

test('godai: 今月から n か月ぶんの年月(JST。年をまたぐ)', () => {
  assert.deepEqual(monthsFrom(NOW, 3), ['202612', '202701', '202702']);
  assert.deepEqual(monthsFrom(Date.parse('2026-11-30T15:30:00Z'), 1), ['202612'], 'UTC では 11/30 でも JST では 12/1');
});

test('godai: ログイン → 合言葉 → 受講カレンダー(今月)→ 翌月、の順に通信し、Cookie を持ち回る。読むだけ', async () => {
  const site = fakeSite();
  const logs = [];
  const lessons = await fetchGodaiLessons({ user: '123456', password: 'pw&=x' }, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, log: (m) => logs.push(m) });
  assert.deepEqual(lessons.map((l) => `${l.date} ${l.start} ${l.name} ${l.attending}`), ['2026-12-16 20:25 水N2C true', '2026-12-17 20:25 木N2C false', '2026-12-20 09:00 日M2C true']);
  assert.deepEqual(site.calls.map((c) => `${c.method} ${c.path}`), [
    'GET /kameido/',
    'POST /kameido/DN10',
    'GET /kameido/DO10?checkCD=ENC',
    'POST /kameido/WmpAJ01UpAcd',
    'GET /kameido_furikae/J010?acd=ACD%2b1%3d',
    'GET /kameido_furikae/J040?clear=1&checkCD=ENC',
    'POST /kameido_furikae/J040',
  ]);
  assert.deepEqual(site.calls[1].body, { 認証コード: '0', 会員番号: '123456', パスワード: 'pw&=x', 次回入力省略フラグ: 'false' });
  assert.deepEqual(site.calls[3].body, { checkCD: 'PLAIN+/==' });
  assert.deepEqual(site.calls[6].body, { チェックコード: 'CHECK+CD/x==', 選択部門: '411', 表示年月: '202701' });
  assert.equal(site.calls[0].cookie, '');
  for (const c of site.calls.slice(1)) assert.equal(c.cookie, 'ASP.NET_SessionId=sess1; TS01=abc');
  for (const c of site.calls) assert.equal(c.redirect, 'manual');
  // ログに会員番号・パスワード・確認コード・合言葉を出さない
  const all = logs.join('\n');
  for (const secret of ['123456', 'pw&=x', 'PLAIN', 'ENC', 'ACD']) assert.equal(all.includes(secret), false, secret);
});

test('godai: ログイン後もログイン画面のままなら認証エラー(その先の通信はしない)', async () => {
  const site = fakeSite({ 'POST /kameido/DN10': () => new Response(LOGIN_PAGE.replace('value="" />', 'value="x" />'), { status: 200 }) });
  await assert.rejects(fetchGodaiLessons({ user: 'u', password: 'bad' }, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn }), GodaiAuthError);
  assert.equal(site.calls.length, 2);
});

test('godai: ログイン画面でもマイページでもない画面(メンテナンスなど)は認証エラーにしない(一時的な失敗。その先の通信はしない)', async () => {
  const site = fakeSite({ 'POST /kameido/DN10': () => new Response('<title>メンテナンス中</title><p>ただいまメンテナンス中です</p>', { status: 200 }) });
  const err = await fetchGodaiLessons({ user: 'u', password: 'pw' }, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn }).catch((e) => e);
  assert.equal(err instanceof GodaiError, true);
  assert.equal(err instanceof GodaiAuthError, false);
  assert.match(err.message, /ログイン後の画面を読めませんでした/);
  assert.equal(site.calls.length, 2);
  // エラー番号で返るメンテナンス(503)も一時的な失敗
  const down = fakeSite({ 'GET /kameido/': () => new Response('Service Unavailable', { status: 503 }) });
  const err2 = await fetchGodaiLessons({ user: 'u', password: 'pw' }, { baseUrl: BASE, now: NOW, fetchFn: down.fetchFn }).catch((e) => e);
  assert.equal(err2 instanceof GodaiError && !(err2 instanceof GodaiAuthError), true);
});

test('godai: 受講カレンダー以外の画面・合言葉なし・HTTP エラー・別サーバーの行き先は例外(空の予定と取り違えない)', async () => {
  const run = (overrides) => fetchGodaiLessons({ user: 'u', password: 'p' }, { baseUrl: BASE, now: NOW, fetchFn: fakeSite(overrides).fetchFn });
  await assert.rejects(run({ 'GET /kameido_furikae/J040': () => new Response('<title>エラー</title>', { status: 200 }) }), /受講カレンダーを開けませんでした/);
  await assert.rejects(run({ 'POST /kameido_furikae/J040': () => new Response(J040, { status: 200 }) }), /202701 の受講カレンダー/);
  await assert.rejects(run({ 'POST /kameido/WmpAJ01UpAcd': () => Response.json({ result: 'False', errorCd: '2' }) }), /合言葉/);
  await assert.rejects(run({ 'POST /kameido/WmpAJ01UpAcd': () => new Response('<html>', { status: 200 }) }), /合言葉/);
  await assert.rejects(run({ 'POST /kameido/WmpAJ01UpAcd': () => Response.json({ result: 'true', accessCd: 'a b&x=1' }) }), /合言葉の形/);
  await assert.rejects(run({ 'GET /kameido/': () => new Response('x', { status: 503 }) }), GodaiError);
  await assert.rejects(run({ 'GET /kameido/DO10': () => new Response(HOME_PAGE.replace(FURIKAE, 'https://evil.example/f/'), { status: 200 }) }), /別のサーバー/);
});

test('godai: months: 1 なら今月だけ(翌月は取りに行かない)', async () => {
  const site = fakeSite();
  await fetchGodaiLessons({ user: 'u', password: 'p' }, { baseUrl: BASE, now: NOW, months: 1, fetchFn: site.fetchFn });
  assert.equal(site.calls.some((c) => c.method === 'POST' && c.path.startsWith('/kameido_furikae/J040')), false);
});

// ---- お休みの登録(requestGodaiRest) ----
const J050 = `<title>WEB振替システム(受講内容)</title><form action="/kameido_furikae/J050" id="J050Form" method="post">
<input name="チェックコード" type="hidden" value="CHECK+CD/x==" /><input id="J050SyoriKubunn" name="選択処理" type="hidden" value="0" />
<input name="振替元部門" type="hidden" value="411" /><input name="振替元年月度" type="hidden" value="202610" />
<input name="振替元予定年月日" type="hidden" value="20261216" /><input name="振替元コース" type="hidden" value="3345" />
<input type="button" id="J050BtnFurikae" value="振替" /><input type="button" id="J050BtnOyasumi" value="お休み" /></form>`;
const J090 = `<title>WEB振替システム(お休み確認)</title><form action="/kameido_furikae/J090" id="J090Form" method="post">
<input name="チェックコード" type="hidden" value="CHECK+CD/x==" /><input name="token" type="hidden" value="tok123" />
<h5>2026年 12月 16日(水)</h5><input type="button" id="J090BtnCancel" value="キャンセル" /><input type="button" id="J090BtnRegist" value="登録" /></form>`;
const J040_RESTED = J040.replace('<div>○</div><div>20:25 - 水N2C</div>', '<div>△</div><div>20:25 - 水N2C</div>');
const TARGET = { date: '2026-12-16', course: '3345', getudo: '202610' };
const page = (text) => new Response(text, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
const restSite = (overrides = {}) =>
  fakeSite({
    'GET /kameido_furikae/J050': () => page(J050),
    'POST /kameido_furikae/J050': () => new Response(null, { status: 302, headers: { location: '/kameido_furikae/J090?checkCD=ENC' } }),
    'GET /kameido_furikae/J090': () => page(J090),
    'POST /kameido_furikae/J090': () => page('<title>WEB振替システム(受講カレンダー)</title>'),
    'POST /kameido_furikae/J040': () => page(J040_RESTED),
    ...overrides,
  });
const paths = (calls) => calls.map((c) => `${c.method} ${c.path.split('?')[0]}`);

test('godai: お休みの登録。受講内容 → お休み(選択処理=2)→ 確認画面 → 登録(チェックコードと token だけ)→ 印が ○ でなくなったら done', async () => {
  assert.notEqual(J040_RESTED, J040);
  const site = restSite();
  const r = await requestGodaiRest({ user: 'U', password: 'P' }, TARGET, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn });
  assert.deepEqual(r, { status: 'done', mark: '△' });
  assert.deepEqual(paths(site.calls).slice(6), ['GET /kameido_furikae/J050', 'POST /kameido_furikae/J050', 'GET /kameido_furikae/J090', 'POST /kameido_furikae/J090', 'POST /kameido_furikae/J040']);
  const detail = site.calls.find((c) => c.method === 'GET' && c.path.startsWith('/kameido_furikae/J050'));
  assert.deepEqual(Object.fromEntries(new URL(`https://x${detail.path}`).searchParams), { intBumon: '411', strGetudo: '202610', strDate: '20261216', strCourse: '3345', intDispType: '0', checkCD: 'CHECK+CD/x==' });
  const press = site.calls.find((c) => c.method === 'POST' && c.path.startsWith('/kameido_furikae/J050'));
  assert.deepEqual(press.body, { チェックコード: 'CHECK+CD/x==', 選択処理: '2', 振替元部門: '411', 振替元年月度: '202610', 振替元予定年月日: '20261216', 振替元コース: '3345' });
  const regist = site.calls.find((c) => c.method === 'POST' && c.path.startsWith('/kameido_furikae/J090'));
  assert.deepEqual(regist.body, { チェックコード: 'CHECK+CD/x==', token: 'tok123' });
  assert.equal(site.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/kameido_furikae/J090')).length, 1, '登録は 1 回だけ');
});

test('godai: お休みの dry-run は確認画面で止まる(登録を送らない)', async () => {
  const site = restSite();
  const r = await requestGodaiRest({ user: 'U', password: 'P' }, TARGET, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, dryRun: true });
  assert.deepEqual(r, { status: 'dry' });
  assert.equal(paths(site.calls).includes('POST /kameido_furikae/J090'), false);
});

test('godai: お休みにできないときは登録を送らない(コマが無い・○ でない・ボタンが無い・別のコマの画面・確認画面が出ない)', async () => {
  const run = async (target, overrides) => {
    const site = restSite(overrides);
    const r = await requestGodaiRest({ user: 'U', password: 'P' }, target, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn });
    assert.equal(paths(site.calls).includes('POST /kameido_furikae/J090'), false, r.status);
    return r;
  };
  assert.deepEqual(await run({ ...TARGET, date: '2026-12-18' }), { status: 'not_found' });
  assert.deepEqual(await run({ date: '2026-12-17', course: '4345', getudo: '202610' }), { status: 'not_open', mark: '△' });
  assert.deepEqual(await run(TARGET, { 'GET /kameido_furikae/J050': () => page(J050.replace(/<input type="button" id="J050BtnOyasumi"[^>]*>/, '')) }), { status: 'no_button' });
  assert.deepEqual(await run(TARGET, { 'GET /kameido_furikae/J050': () => page(J050.replace('value="20261216"', 'value="20261223"')) }), { status: 'failed' });
  assert.deepEqual(await run(TARGET, { 'GET /kameido_furikae/J090': () => page(J090.replace('お休み確認', '振替確認')) }), { status: 'failed' });
  assert.deepEqual(await run(TARGET, { 'GET /kameido_furikae/J090': () => page(J090.replace('12月 16日', '12月 23日')) }), { status: 'failed' });
  await assert.rejects(() => run({ ...TARGET, course: 'x' }), GodaiError);
});

test('godai: 登録を送った後、印が ○ のままなら failed・確かめられなければ unknown(やり直さない)', async () => {
  const run = async (overrides) => {
    const site = restSite(overrides);
    const r = await requestGodaiRest({ user: 'U', password: 'P' }, TARGET, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn });
    assert.equal(site.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/kameido_furikae/J090')).length, 1);
    return r;
  };
  assert.deepEqual(await run({ 'POST /kameido_furikae/J040': () => page(J040) }), { status: 'failed', mark: '○' });
  assert.deepEqual(await run({ 'POST /kameido_furikae/J040': () => new Response('x', { status: 500 }) }), { status: 'unknown' });
  // 登録の応答が 500 でも、印が変わっていれば done
  assert.deepEqual(await run({ 'POST /kameido_furikae/J090': () => new Response('x', { status: 500 }) }), { status: 'done', mark: '△' });
});

test('godai: withCoach のときは各コマの受講内容も開いてコーチ名を付ける(取れないコマは名前なし。受講予定は返す)', async () => {
  assert.equal(parseCoach('<div class="col-4 bg-warning">コーチ</div>\r\n    <div class="col-8">山田　太郎</div>'), '山田 太郎');
  assert.equal(parseCoach('<div class="col-4">コーチ</div><div class="col-8">-</div>'), '');
  assert.equal(parseCoach(J040), '');
  const seen = [];
  const site = fakeSite({
    'GET /kameido_furikae/J050': (call) => {
      const q = new URL(`https://x${call.path}`).searchParams;
      seen.push(`${q.get('strDate')}:${q.get('strCourse')}:${q.get('intDispType')}`);
      if (q.get('strCourse') === '4345') return new Response('x', { status: 500 });
      return page(`<div class="col-4 bg-warning">コーチ</div><div class="col-8">山田　太郎</div><div class="col-4 bg-warning">アシスタント1</div><div class="col-8">鈴木　花子</div>`);
    },
  });
  const lessons = await fetchGodaiLessons({ user: 'U', password: 'P' }, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, months: 1, withCoach: true });
  assert.deepEqual(seen, ['20261216:3345:0', '20261217:4345:1', '20261220:7145:2']);
  assert.deepEqual(lessons.map((l) => l.coach), ['山田 太郎', undefined, '山田 太郎']);
  // 頼まなければ開かない
  const plain = fakeSite();
  await fetchGodaiLessons({ user: 'U', password: 'P' }, { baseUrl: BASE, now: NOW, fetchFn: plain.fetchFn, months: 1 });
  assert.equal(plain.calls.some((c) => c.path.includes('J050')), false);
});

// ---- 空き状況と振替(fetchGodaiVacancies / requestGodaiTransfer) ----
const panel = (row, date, course, label) => `<td><div id="calendarPanel__${row}" class="x bg-primary" >\r\n <div>${label}</div>\r\n</div><div id="calendarPanelMobile__${row}" class="y"><div>13:00</div></div>
<input type="hidden" id="calendarPanelDispType__${row}" value="0" /><input type="hidden" id="calendarPanelGetudo__${row}"   value="202610" /><input type="hidden" id="calendarPanelDate__${row}"     value="${date}" /><input type="hidden" id="calendarPanelCourse__${row}"   value="${course}" /></td>`;
const J060 = (ym, panels) => `<title>WEB振替システム(空き状況検索)</title><form id="J060Form"><input type="hidden" id="J060DispNengetu" name="表示年月" value="${ym}" />${panels}</form>`;
const J060_DEC = J060('202612', panel('12_0', '20261212', '6225', '13:00 - 土D1C(2)') + panel('25_1', '20261225', '5345', '20:25 - 金N2C(3)') + panel('26_0', '20261226', '6225', '13:00 - 土D1C(0)'));

test('godai: 空き状況の HTML → 空きのある枠(人数つき。0 人・形の違うものは拾わない)', () => {
  assert.deepEqual(parseVacancies(J060_DEC), [
    { date: '2026-12-12', start: '13:00', name: '土D1C', course: '6225', getudo: '202610', vacancy: 2 },
    { date: '2026-12-25', start: '20:25', name: '金N2C', course: '5345', getudo: '202610', vacancy: 3 },
  ]);
  assert.deepEqual(parseVacancies(J040), [], '受講カレンダー(人数なし)は拾わない');
});

test('godai: 空き状況は月ごとに 1 通信。hold を渡すとログインを持ち回し、切れていたら 1 回だけ入り直す', async () => {
  let expired = false;
  const site = fakeSite({
    'POST /kameido_furikae/J060': (call) => (expired ? page('<title>View</title>') : page(call.body.表示年月 === '202612' ? J060_DEC : J060(call.body.表示年月, ''))),
  });
  const hold = {};
  const opts = { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, months: 2, hold };
  const first = await fetchGodaiVacancies({ user: 'U', password: 'P' }, opts);
  assert.equal(first.length, 2);
  assert.equal(site.calls.length, 8, 'ログイン 6 + 空き状況 2');
  assert.deepEqual(site.calls.at(-1).body, { チェックコード: 'CHECK+CD/x==', 選択部門: '411', コースレベル条件: '16', コーチ条件: '0', コーチ条件変更フラグ: 'false', 開始時刻条件: '', 開始時刻条件変更フラグ: 'false', 表示年月: '202701' });
  await fetchGodaiVacancies({ user: 'U', password: 'P' }, opts);
  assert.equal(site.calls.length, 10, '2 回目はログインしない');
  // ログイン切れ: 1 回失敗 → 入り直して読む
  expired = true;
  const p = fetchGodaiVacancies({ user: 'U', password: 'P' }, opts);
  await assert.rejects(p, GodaiError);
  assert.equal(hold.f, undefined, '読めなかった通信係は捨てる');
  expired = false;
  assert.equal((await fetchGodaiVacancies({ user: 'U', password: 'P' }, opts)).length, 2);
});

const J070 = `<title>WEB振替システム(空き状況内容)</title><form action="/kameido_furikae/J070" id="J070Form" method="post"><input type="button" id="J070BtnFurikae" value="振替" />
<input type="hidden" name="振替先部門" value="411" /><input type="hidden" name="振替先年月度" value="202610" /><input type="hidden" name="振替先日付" value="20261225" /><input type="hidden" name="振替先コース" value="5345" />
<input type="hidden" name="振替先キャンセル待ち操作" value="0" /><input type="hidden" name="チェックコード" value="CHECK+CD/x==" /></form>`;
const srcForm = (n, ymd, kind, mark = kind === '1' ? '△' : '○') => `<tr><td rowspan="3"><form action="/kameido_furikae/J080/Redirect" id="J080Form__${n}" method="post"><input type="button" id="J080BtnSelect__${n}" class="J080_btn_select" value="選択" />
<input type="hidden" name="振替元部門" value="411" /><input type="hidden" name="振替元予定年月日" value="${ymd}" /><input type="hidden" name="振替元振替種類" value="${kind}" /><input type="hidden" name="振替元コース" value="3345" /><input type="hidden" name="チェックコード" value="CHECK+CD/x==" /></form></td>
<td class="text-center"> <div class="px-1 text-center ns_w_4 bg-dark">${mark}</div> </td></tr><tr class="ns_h_0"></tr>`;
const J080 = `<title>WEB振替システム(振替元一覧)</title><form id="J080Form"><input type="hidden" name="チェックコード" value="x" /></form>${srcForm(0, '20261125', '1')}${srcForm(1, '20261118', '1')}${srcForm(2, '20261216', '0')}`;
const J090T = `<title>WEB振替システム(振替確認)</title><form action="/kameido_furikae/J090" id="J090Form" method="post"><input name="チェックコード" type="hidden" value="CHECK+CD/x==" /><input name="token" type="hidden" value="tok9" />
<h5>2026年 11月 18日(水)</h5><h5>2026年 12月 25日(金)</h5><input type="button" id="J090BtnRegist" value="登録" /></form>`;
const J040_MOVED = J040.replace('<div>●</div><div>09:00 - 日M2C</div>', '<div>●</div><div>20:25 - 金N2C</div>').replace('id="calendarPanelDate__17_1" value="20261220"', 'id="calendarPanelDate__17_1" value="20261225"').replace('id="calendarPanelCourse__17_1" value="7145"', 'id="calendarPanelCourse__17_1" value="5345"');
const MOVE = { date: '2026-12-25', course: '5345', getudo: '202610' };
const moveSite = (overrides = {}) =>
  fakeSite({
    'GET /kameido_furikae/J070': () => page(J070),
    'POST /kameido_furikae/J070': () => new Response(null, { status: 302, headers: { location: '/kameido_furikae/J080?checkCD=ENC' } }),
    'GET /kameido_furikae/J080': () => page(J080),
    'POST /kameido_furikae/J080/Redirect': () => new Response(null, { status: 302, headers: { location: '/kameido_furikae/J090?checkCD=ENC' } }),
    'GET /kameido_furikae/J090': () => page(J090T),
    'POST /kameido_furikae/J090': () => page('<title>x</title>'),
    'POST /kameido_furikae/J040': () => page(J040_MOVED),
    ...overrides,
  });
const posts = (site, path) => site.calls.filter((c) => c.method === 'POST' && c.path.split('?')[0] === path);

test('godai: 振替の登録。空き状況内容 → 振替 → 振替元一覧(お休み済みの一番古い回)→ 確認 → 登録 → 受講予定に入ったら done', async () => {
  assert.notEqual(J040_MOVED, J040);
  const site = moveSite();
  const r = await requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn });
  assert.deepEqual(r, { status: 'done', source: '2026-11-18' });
  const detail = site.calls.find((c) => c.method === 'GET' && c.path.startsWith('/kameido_furikae/J070'));
  assert.deepEqual(Object.fromEntries(new URL(`https://x${detail.path}`).searchParams), { intBumon: '411', strGetudo: '202610', strDate: '20261225', strCourse: '5345', checkCD: 'CHECK+CD/x==' });
  assert.equal(posts(site, '/kameido_furikae/J070')[0].body.振替先日付, '20261225');
  assert.deepEqual(posts(site, '/kameido_furikae/J080/Redirect')[0].body, { 振替元部門: '411', 振替元予定年月日: '20261118', 振替元振替種類: '1', 振替元コース: '3345', チェックコード: 'CHECK+CD/x==' });
  assert.deepEqual(posts(site, '/kameido_furikae/J090').map((c) => c.body), [{ チェックコード: 'CHECK+CD/x==', token: 'tok9' }], '登録は 1 回だけ');
});

test('godai: 振替元に、もう振り替えた先の受講予定(●)は選ばない(種類は同じ 1。2026-12-22 に 12/24 △ でなく古い 12/23 分の ● を選んで失敗した)', async () => {
  const list = (...rows) => page(`<title>WEB振替システム(振替元一覧)</title>${rows.join('')}`);
  const site = moveSite({ 'GET /kameido_furikae/J080': () => list(srcForm(0, '20261118', '1'), srcForm(1, '20261111', '1', '●')) });
  assert.deepEqual(await requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn }), { status: 'done', source: '2026-11-18' });
  assert.equal(posts(site, '/kameido_furikae/J080/Redirect')[0].body.振替元予定年月日, '20261118');
  // ● しか無ければ振り替えない(次の行の印を読み違えない)
  const none = moveSite({ 'GET /kameido_furikae/J080': () => list(srcForm(0, '20261111', '1', '●'), srcForm(1, '20261216', '0')) });
  assert.deepEqual(await requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { baseUrl: BASE, now: NOW, fetchFn: none.fetchFn }), { status: 'no_source' });
  assert.equal(posts(none, '/kameido_furikae/J080/Redirect').length, 0);
});

test('godai: 振替の dry-run は確認画面で止まる。登録できない場面では登録を送らない', async () => {
  const run = async (overrides, target = MOVE, extra = {}) => {
    const site = moveSite(overrides);
    const r = await requestGodaiTransfer({ user: 'U', password: 'P' }, target, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, ...extra });
    assert.equal(posts(site, '/kameido_furikae/J090').length, 0, r.status);
    return r;
  };
  assert.deepEqual(await run({}, MOVE, { dryRun: true }), { status: 'dry', source: '2026-11-18' });
  // もう受講予定にある枠(12/16 水N2C)
  assert.deepEqual(await run({}, { date: '2026-12-16', course: '3345', getudo: '202610' }), { status: 'already' });
  assert.deepEqual(await run({ 'GET /kameido_furikae/J070': () => page(J070.replace(/<input type="button" id="J070BtnFurikae"[^>]*>/, '')) }), { status: 'full' });
  assert.deepEqual(await run({ 'GET /kameido_furikae/J070': () => page(J070.replace('value="20261225"', 'value="20261218"')) }), { status: 'failed' });
  assert.deepEqual(await run({ 'GET /kameido_furikae/J080': () => page('<title>WEB振替システム(空き状況内容)</title>') }), { status: 'full' });
  assert.deepEqual(await run({ 'GET /kameido_furikae/J080': () => page(`<title>WEB振替システム(振替元一覧)</title>${srcForm(0, '20261216', '0')}`) }), { status: 'no_source' });
  assert.deepEqual(await run({ 'GET /kameido_furikae/J090': () => page(J090T.replace('11月 18日', '11月 25日')) }), { status: 'failed' });
  assert.deepEqual(await run({ 'GET /kameido_furikae/J090': () => page(J090T.replace('振替確認', 'お休み確認')) }), { status: 'failed' });
});

test('godai: 振替の登録を送った後、受講予定に無ければ failed・確かめられなければ unknown', async () => {
  const run = async (overrides) => {
    const site = moveSite(overrides);
    const r = await requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn });
    assert.equal(posts(site, '/kameido_furikae/J090').length, 1);
    return r;
  };
  assert.deepEqual(await run({ 'POST /kameido_furikae/J040': () => page(J040) }), { status: 'failed', source: '2026-11-18' });
  assert.deepEqual(await run({ 'POST /kameido_furikae/J040': () => new Response('x', { status: 500 }) }), { status: 'unknown', source: '2026-11-18' });
});

test('godai: coachCache を渡すと、枠(日付 + コース)ごとに 1 回だけ空き状況内容を開いてコーチ欄を付ける(2 回目は通信しない)', async () => {
  const site = fakeSite({
    'POST /kameido_furikae/J060': () => page(J060('202612', panel('18_0', '20261218', '5345', '20:25 - 金N2C(1)') + panel('25_1', '20261225', '5345', '20:25 - 金N2C(3)') + panel('12_0', '20261212', '6225', '13:00 - 土D1C(2)'))),
    'GET /kameido_furikae/J070': (call) => page(`<div class="col-4 bg-warning">コーチ</div><div class="col-8">${call.path.includes('strCourse=5345') ? '山田　太郎' : '-'}</div>`),
  });
  const coachCache = new Map();
  const opts = { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, months: 1, hold: {}, coachCache };
  const got = await fetchGodaiVacancies({ user: 'U', password: 'P' }, opts);
  assert.deepEqual(got.map((v) => v.coach), [undefined, '山田 太郎', '山田 太郎']);
  const lookups = () => site.calls.filter((c) => c.path.includes('J070')).length;
  assert.equal(lookups(), 3, '日付ごとに 1 回(代講は日によって違う)');
  await fetchGodaiVacancies({ user: 'U', password: 'P' }, opts);
  assert.equal(lookups(), 3);
});

test('godai: 振替元に受ける回を指定すると、振替元一覧でその日の受講予定(○)の行を選ぶ。無ければ no_source', async () => {
  const confirm = J090T.replace('11月 18日(水)', '12月 16日(水)');
  const site = moveSite({ 'GET /kameido_furikae/J090': () => page(confirm) });
  const opts = { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn };
  assert.deepEqual(await requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { ...opts, source: '2026-12-16' }), { status: 'done', source: '2026-12-16' });
  assert.deepEqual(posts(site, '/kameido_furikae/J080/Redirect')[0].body, { 振替元部門: '411', 振替元予定年月日: '20261216', 振替元振替種類: '0', 振替元コース: '3345', チェックコード: 'CHECK+CD/x==' });
  assert.equal(posts(site, '/kameido_furikae/J090').length, 1);
  // お休み済みの日(11/18)を「受ける回」として指定しても選ばない
  const none = moveSite();
  assert.deepEqual(await requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { baseUrl: BASE, now: NOW, fetchFn: none.fetchFn, source: '2026-11-18' }), { status: 'no_source' });
  assert.equal(posts(none, '/kameido_furikae/J090').length, 0);
  await assert.rejects(requestGodaiTransfer({ user: 'U', password: 'P' }, MOVE, { ...opts, source: '12/16' }), GodaiError);
});

test('godai: 画面の「振替残回数」を読む(期の名前や期間の数字は数えない)。空き状況を読むと hold.left に入る', async () => {
  const box = (n) => `<fieldset><legend>\t振替残回数</legend><div>テニス第４３期</div><div>(2026/10/01－2026/12/31)</div><div>${n}</div></fieldset>`;
  assert.equal(parseTransferLeft(box('2回')), 2);
  assert.equal(parseTransferLeft(box('0回')), 0);
  assert.equal(parseTransferLeft(box('1回') + '<div>3回</div>'), 1, '枠の外は数えない');
  assert.equal(parseTransferLeft(box('')), undefined);
  assert.equal(parseTransferLeft('<title>x</title>'), undefined);
  const site = fakeSite({ 'POST /kameido_furikae/J060': (call) => page(J060(call.body.表示年月, '') + box('2回')) });
  const hold = { left: 9 };
  await fetchGodaiVacancies({ user: 'U', password: 'P' }, { baseUrl: BASE, now: NOW, fetchFn: site.fetchFn, months: 1, hold });
  assert.equal(hold.left, 2);
  // 期(3 か月)ごとの数しか出ない(2026-12-22 に確認)。0 回なら前の期も見て、前の期を読めなければ「分からない」
  const leftOf = async (byMonth, months = 1) => {
    const seen = [];
    const st = fakeSite({
      'POST /kameido_furikae/J060': (call) => {
        const ym = call.body.表示年月;
        seen.push(ym);
        return byMonth[ym] === undefined ? page('<title>x</title>') : page(J060(ym, '') + box(byMonth[ym]));
      },
    });
    const h = {};
    await fetchGodaiVacancies({ user: 'U', password: 'P' }, { baseUrl: BASE, now: Date.parse('2027-01-31T23:00:00+09:00'), fetchFn: st.fetchFn, months, hold: h });
    return [h.left, seen];
  };
  assert.deepEqual(await leftOf({ 202701: '0回', 202610: '1回' }), [1, ['202701', '202610']]);
  assert.deepEqual(await leftOf({ 202701: '0回', 202610: '0回' }), [0, ['202701', '202610']]);
  assert.deepEqual(await leftOf({ 202701: '0回' }), [undefined, ['202701', '202610']]);
  assert.deepEqual(await leftOf({ 202701: '2回', 202702: '0回' }, 2), [2, ['202701', '202702']]);
});
