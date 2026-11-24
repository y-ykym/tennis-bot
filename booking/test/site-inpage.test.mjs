// src/site-inpage.js の inPageFlow(ブラウザ内 fetch でログイン〜枠選択)のテスト。
// 本来はブラウザで動く自己完結の関数だが、fetch・TextDecoder・URLSearchParams は Node にもあるので、fetch を偽物に差し替えて Node で動かす
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inPageFlow, prefetchInPage } from '../src/site-inpage.js';

// Shift_JIS のバイト列を作る(偽サイトの応答用)。使う日本語は「空き」「予約あり」だけなので表で置き換える
const SJIS = { 空: [0x8b, 0xf3], き: [0x82, 0xab], 予: [0x97, 0x5c], 約: [0x96, 0xf1], あ: [0x82, 0xa0], り: [0x82, 0xe8] };
function sjis(str) {
  const out = [];
  for (const ch of str) {
    if (SJIS[ch]) out.push(...SJIS[ch]);
    else out.push(...new TextEncoder().encode(ch));
  }
  return new Uint8Array(out);
}
const PARK = { code: '1050', name: 'KAMEIDO' };
const TOP = '<!-- pawab2000.jsp --><html><input type="hidden" name="displayNo" value="pawab2000"><a onclick="doAction(form1, gRsvWTransUserAttestationEndAction);">logout</a></html>';
const LOGIN_PAGE = '<!-- pawab2100.jsp --><html><input type="hidden" name="loginJKey" value="JKEY"><input type="hidden" name="displayNo" value="pawab2100"></html>';
const LIST = '<!-- prwha1000.jsp --><html><table id="rsvacceptlist"></table></html>';
const WEEK_PAGE = `<!-- prwrc2000.jsp --><html><input type="hidden" name="selectInstCd" value="10500030"><input type="hidden" name="selectBldCd" value="${PARK.code}"><input type="hidden" name="selectBldName" value="${PARK.name}"><input type="hidden" name="displayNo" value="prwrc2000"></html>`;
const weekJson = (alt, rsvNum) => JSON.stringify({ result: [{ tzoneNo: 20, timeResult: [{ alt, useDay: 20261105, startTime: 1100, endTime: 1300, rsvNum, selectNum: 0 }] }] });

// 偽のサイト。呼ばれた順(path)と送られた form を記録する。respond(path, form) で応答文字列を返す
function fakeFetch(respond) {
  const calls = [];
  globalThis.fetch = async (path, init) => {
    const form = Object.fromEntries(new URLSearchParams(init.body || ''));
    calls.push({ path, form });
    const body = respond(path, form, calls.length);
    return { status: 200, type: 'basic', arrayBuffer: async () => sjis(body).buffer };
  };
  return calls;
}
const defaultRespond = (overrides = {}) => (path, form) => {
  if (overrides[path]) {
    const r = overrides[path](form);
    if (r !== undefined) return r;
  }
  if (path === '/web/rsvWTransUserLoginAction.do') return LOGIN_PAGE;
  if (path === '/web/rsvWUserAttestationLoginAction.do') return TOP;
  if (path === '/web/rsvWGetCancelRsvDataAction.do') return LIST;
  if (path === '/web/rsvWOpeInstSrchVacantAction.do') return WEEK_PAGE;
  if (path === '/web/rsvWOpeInstSrchVacantAjaxAction.do') return weekJson('空き', 3);
  if (path === '/web/rsvWOpeInstReservAjaxAction.do') return JSON.stringify({ divFldFg: 3, selectNum: 1, selectState: 1, akiNum: Number(form.akiNum) - 1 });
  throw new Error(`unexpected ${path}`);
};
const paths = (calls) => calls.map((c) => c.path.replace('/web/', '').replace('.do', ''));
const creds = { userId: '12345678', password: 'pw' };
const slot = { park: PARK.code, date: '2026-11-05', startHour: 11 };

test('面数と時間帯番号が分かっていれば週データを取らず、枠選択 → 予約一覧 の順に進む', async () => {
  const calls = fakeFetch(defaultRespond());
  const r = await inPageFlow({ slot: { ...slot, vacant: 3, tzoneNo: '20' }, credentials: creds, withList: true });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(paths(calls), ['rsvWTransUserLoginAction', 'rsvWUserAttestationLoginAction', 'rsvWOpeInstSrchVacantAction', 'rsvWOpeInstReservAjaxAction', 'rsvWGetCancelRsvDataAction']);
  const sel = calls[3].form;
  assert.deepEqual({ startTime: sel.startTime, endTime: sel.endTime, tzoneNo: sel.tzoneNo, akiNum: sel.akiNum, selectNum: sel.selectNum, useDay: sel.useDay }, { startTime: '1100', endTime: '1300', tzoneNo: '20', akiNum: '3', selectNum: '0', useDay: '20261105' });
  assert.equal(r.skippedWeek, true);
  assert.equal(r.vacant, 3);
  assert.equal(r.facility, PARK.name);
  assert.equal(r.listHtml, LIST);
  assert.equal(r.applyFields.applyFlg, '1');
  assert.equal(r.applyFields.selectSize, '1');
  assert.equal(r.applyFields.selectInstCd, '10500030');
  // 通信ごとの所要は、実際に行った通信の分だけ入る(週データは飛ばしたので無い)
  assert.deepEqual(Object.keys(r.steps), ['loginPage', 'login', 'search', 'select', 'list']);
  for (const v of Object.values(r.steps)) assert.ok(Number.isFinite(v) && v >= 0);
});

test('枠選択が断られたら(空きでないセルの応答)taken。予約一覧は取らない', async () => {
  const calls = fakeFetch(defaultRespond({ '/web/rsvWOpeInstReservAjaxAction.do': () => JSON.stringify({ divFldFg: 3, selectNum: 0, selectState: 0, akiNum: 0 }) }));
  const r = await inPageFlow({ slot: { ...slot, vacant: 2, tzoneNo: '20' }, credentials: creds, withList: true });
  assert.deepEqual(Object.keys(r.steps || {}), ['loginPage', 'login', 'search', 'select'], '失敗でも、そこまでの通信の所要を返す');
  assert.equal(r.ok, false);
  assert.equal(r.status, 'taken');
  assert.ok(!paths(calls).includes('rsvWGetCancelRsvDataAction'));
  assert.ok(!paths(calls).includes('rsvWOpeInstSrchVacantAjaxAction'));
});

test('枠選択の応答が JSON でない・想定外なら error(やり直しの対象)', async () => {
  fakeFetch(defaultRespond({ '/web/rsvWOpeInstReservAjaxAction.do': () => '<!-- pawfa1000.jsp --><html>error</html>' }));
  const r = await inPageFlow({ slot: { ...slot, vacant: 2, tzoneNo: '20' }, credentials: creds, withList: true });
  assert.equal(r.status, 'error');
  fakeFetch(defaultRespond({ '/web/rsvWOpeInstReservAjaxAction.do': () => JSON.stringify({ selectNum: 2, selectState: 1, akiNum: 1 }) }));
  assert.equal((await inPageFlow({ slot: { ...slot, vacant: 2, tzoneNo: '20' }, credentials: creds })).status, 'error');
});

test('面数が無ければ(手動の「よやく」)従来どおり週データで空きを確かめてから選ぶ', async () => {
  const calls = fakeFetch(defaultRespond());
  const r = await inPageFlow({ slot, credentials: creds, withList: true });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(paths(calls), ['rsvWTransUserLoginAction', 'rsvWUserAttestationLoginAction', 'rsvWOpeInstSrchVacantAction', 'rsvWOpeInstSrchVacantAjaxAction', 'rsvWOpeInstReservAjaxAction', 'rsvWGetCancelRsvDataAction']);
  assert.equal(r.skippedWeek, false);
  assert.equal(calls[4].form.tzoneNo, '20');
  assert.equal(calls[4].form.akiNum, '3');
});

test('面数が無く週データで空きでなければ taken(枠選択も一覧もしない)', async () => {
  const calls = fakeFetch(defaultRespond({ '/web/rsvWOpeInstSrchVacantAjaxAction.do': () => weekJson('予約あり', 0) }));
  const r = await inPageFlow({ slot, credentials: creds, withList: true });
  assert.equal(r.status, 'taken');
  assert.equal(paths(calls).at(-1), 'rsvWOpeInstSrchVacantAjaxAction');
});

test('面数が 0 や文字列なら週データの経路に戻る', async () => {
  let calls = fakeFetch(defaultRespond());
  assert.equal((await inPageFlow({ slot: { ...slot, vacant: 0, tzoneNo: '20' }, credentials: creds })).skippedWeek, false);
  assert.ok(paths(calls).includes('rsvWOpeInstSrchVacantAjaxAction'));
  calls = fakeFetch(defaultRespond());
  assert.equal((await inPageFlow({ slot: { ...slot, vacant: 3 }, credentials: creds })).skippedWeek, false, '時間帯番号が無いときも');
});

test('予約一覧が本物の画面でなければ error(枠は選んだ後)', async () => {
  const calls = fakeFetch(defaultRespond({ '/web/rsvWGetCancelRsvDataAction.do': () => '<!-- pawab2000.jsp --><html>home</html>' }));
  const r = await inPageFlow({ slot: { ...slot, vacant: 3, tzoneNo: '20' }, credentials: creds, withList: true });
  assert.equal(r.status, 'error');
  assert.match(r.message, /予約一覧画面が想定外/);
  assert.equal(paths(calls).at(-1), 'rsvWGetCancelRsvDataAction');
});

const LOGIN_FIELDS = { loginJKey: 'JKEY-PRE', displayNo: 'pawab2100' };
const SEARCH_PRE = { park: PARK.code, instCd: '10500030', facility: PARK.name, fields: { selectInstCd: '10500030', selectBldCd: PARK.code, displayNo: 'prwrc2000', daystart: '2026-10-25' }, date: '2026-10-25' };

test('先取りしたログイン画面と同じ公園の検索があれば、どちらも飛ばしていきなりログイン → 週データ → 枠選択', async () => {
  const calls = fakeFetch(defaultRespond());
  const r = await inPageFlow({ slot, credentials: creds, withList: true, prefetched: { loginFields: LOGIN_FIELDS, loginRecaptcha: false, search: SEARCH_PRE } });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(paths(calls), ['rsvWUserAttestationLoginAction', 'rsvWOpeInstSrchVacantAjaxAction', 'rsvWOpeInstReservAjaxAction', 'rsvWGetCancelRsvDataAction']);
  assert.equal(calls[0].form.loginJKey, 'JKEY-PRE', '先取りした鍵でログインを送る');
  assert.equal(calls[2].form.instCd, '10500030', '先取りした施設コードで枠を選ぶ');
  assert.equal(r.skippedLoginPage, true);
  assert.equal(r.skippedSearch, true);
  assert.equal(r.facility, PARK.name);
  assert.equal(r.applyFields.daystart, '2026-11-05', '確認画面への POST の日付は枠の日付(先取りの日付ではない)');
  assert.equal(r.applyFields.selectInstCd, '10500030');
});

test('先取りの検索が別の公園なら検索はやり直す(ログイン画面だけ飛ばす)', async () => {
  const calls = fakeFetch(defaultRespond());
  const r = await inPageFlow({ slot, credentials: creds, prefetched: { loginFields: LOGIN_FIELDS, search: { ...SEARCH_PRE, park: '1040' } } });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(paths(calls), ['rsvWUserAttestationLoginAction', 'rsvWOpeInstSrchVacantAction', 'rsvWOpeInstSrchVacantAjaxAction', 'rsvWOpeInstReservAjaxAction']);
  assert.equal(r.skippedLoginPage, true);
  assert.equal(r.skippedSearch, false);
});

test('先取りのログイン画面で reCAPTCHA が有効なら、従来どおり error で止まる', async () => {
  fakeFetch(defaultRespond());
  const r = await inPageFlow({ slot, credentials: creds, prefetched: { loginFields: LOGIN_FIELDS, loginRecaptcha: true } });
  assert.equal(r.status, 'error');
  assert.match(r.message, /reCAPTCHA/);
});

test('prefetchInPage: 検索 → ログイン画面 の順に取り、鍵と検索の値を返す', async () => {
  const calls = fakeFetch(defaultRespond());
  const r = await prefetchInPage({ park: PARK.code, date: '2026-10-25' });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(paths(calls), ['rsvWOpeInstSrchVacantAction', 'rsvWTransUserLoginAction']);
  assert.equal(calls[0].form.selectAreaBcd, PARK.code);
  assert.equal(calls[0].form.daystart, '2026-10-25');
  assert.equal(r.loginFields.loginJKey, 'JKEY');
  assert.equal(r.loginRecaptcha, false);
  assert.deepEqual({ park: r.search.park, instCd: r.search.instCd, facility: r.search.facility }, { park: PARK.code, instCd: '10500030', facility: PARK.name });
  assert.equal(r.search.fields.selectBldCd, PARK.code);
});

test('prefetchInPage: 公園が無ければログイン画面だけ。ログイン画面が想定外なら ok=false', async () => {
  let calls = fakeFetch(defaultRespond());
  let r = await prefetchInPage({ park: null, date: '2026-10-25' });
  assert.equal(r.ok, true);
  assert.equal(r.search, null);
  assert.deepEqual(paths(calls), ['rsvWTransUserLoginAction']);
  calls = fakeFetch(defaultRespond({ '/web/rsvWTransUserLoginAction.do': () => '<!-- pawfa1000.jsp --><html>error</html>' }));
  r = await prefetchInPage({ park: PARK.code, date: '2026-10-25' });
  assert.equal(r.ok, false);
  assert.match(r.message, /ログイン画面が想定外/);
  assert.ok(r.search, '検索の方は取れている');
});

test('prefetchInPage: 複数の公園を順に検索して searches に公園ごとに入れる(search は最後の公園)。先取りした公園ならどれでも検索を飛ばせる(2026-11-01)', async () => {
  const weekFor = (form) => (form.selectAreaBcd === '1040' ? WEEK_PAGE.replaceAll(PARK.code, '1040').replaceAll(PARK.name, 'SARUE') : WEEK_PAGE);
  let calls = fakeFetch(defaultRespond({ '/web/rsvWOpeInstSrchVacantAction.do': weekFor }));
  const pre = await prefetchInPage({ parks: [PARK.code, '1040'], date: '2026-10-25' });
  assert.equal(pre.ok, true, pre.message);
  assert.deepEqual(paths(calls), ['rsvWOpeInstSrchVacantAction', 'rsvWOpeInstSrchVacantAction', 'rsvWTransUserLoginAction']);
  assert.deepEqual(calls.slice(0, 2).map((c) => c.form.selectAreaBcd), [PARK.code, '1040']);
  assert.deepEqual(Object.keys(pre.searches).sort(), ['1040', PARK.code].sort());
  assert.equal(pre.search.park, '1040', 'search は最後に取れた公園(従来の使い方との互換)');
  assert.equal(pre.searches[PARK.code].fields.selectBldCd, PARK.code);
  // 最後の検索が 1040 でも、先取りした PARK の分で検索を飛ばして枠選択へ
  calls = fakeFetch(defaultRespond());
  const r = await inPageFlow({ slot, credentials: creds, prefetched: { loginFields: LOGIN_FIELDS, loginRecaptcha: false, searches: pre.searches } });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.skippedSearch, true);
  assert.ok(!paths(calls).includes('rsvWOpeInstSrchVacantAction'));
  assert.equal(r.applyFields.selectBldCd, PARK.code);
  // 先取りに無い公園なら検索する
  calls = fakeFetch(defaultRespond({ '/web/rsvWOpeInstSrchVacantAction.do': () => WEEK_PAGE.replaceAll(PARK.code, '1160') }));
  const r2 = await inPageFlow({ slot: { ...slot, park: '1160' }, credentials: creds, prefetched: { loginFields: LOGIN_FIELDS, searches: pre.searches } });
  assert.equal(r2.ok, true, r2.message);
  assert.equal(r2.skippedSearch, false);
  assert.ok(paths(calls).includes('rsvWOpeInstSrchVacantAction'));
  // 1 公園だけ取れなかったときは、その公園だけ無い(ok は維持)
  calls = fakeFetch(defaultRespond({ '/web/rsvWOpeInstSrchVacantAction.do': (form) => (form.selectAreaBcd === '1040' ? '<!-- pawfa1000.jsp --><html>error</html>' : undefined) }));
  const pre2 = await prefetchInPage({ parks: [PARK.code, '1040'], date: '2026-10-25' });
  assert.equal(pre2.ok, true);
  assert.deepEqual(Object.keys(pre2.searches), [PARK.code]);
  assert.match(pre2.message, /公園 1040/);
});
