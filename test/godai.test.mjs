// テニススクール(GODAI)の受講予定の取得(lib/godai.ts)。通信は偽物で、実物のサイトには行かない
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchGodaiLessons, parseLessons, parseDispMonth, monthsFrom, GodaiAuthError, GodaiError } from '../lib/godai.ts';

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
