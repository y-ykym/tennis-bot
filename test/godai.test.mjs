// テニススクール(GODAI)の受講予定の取得(lib/godai.ts)。通信は偽物で、実物のサイトには行かない
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchGodaiLessons, requestGodaiRest, parseCoach, parseLessons, parseDispMonth, monthsFrom, GodaiAuthError, GodaiError } from '../lib/godai.ts';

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
