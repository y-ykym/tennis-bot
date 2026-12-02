import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseReservations, buildCancelForm, isCancelDone, fetchReservations, cancelReservation } from '../src/site.ts';

// 実機の「予約の確認・取消画面」(2026-09-02)を、氏名・利用者番号・予約番号をダミーに置換して保存したもの
const html = readFileSync(new URL('./fixtures/reservation-list.html', import.meta.url), 'utf8');

test('parse: 予約一覧ページから3件を正しく取り出す', () => {
  const list = parseReservations(html);
  assert.deepEqual(list, [
    { id: '2026000001', date: '2026-09-06', start: '19:00', end: '21:00', facility: '猿江恩賜公園', purpose: 'テニス（人工芝）', status: '支払前', index: 0, penaltyDay: 3 },
    { id: '2026000002', date: '2026-09-24', start: '09:00', end: '11:00', facility: '大島小松川公園', purpose: 'テニス（人工芝）', status: '支払前', index: 1, penaltyDay: 3 },
    { id: '2026000003', date: '2026-09-25', start: '09:00', end: '11:00', facility: '大島小松川公園', purpose: 'テニス（人工芝）', status: '支払前', index: 2, penaltyDay: 3 },
  ]);
});

test('parse: 予約が無い(モーダルが無い)ページは空配列', () => {
  const empty = html.replace(/id="rsvDetail\d+"/g, 'id="none"');
  assert.deepEqual(parseReservations(empty), []);
  assert.deepEqual(parseReservations('<!-- prwha1000.jsp --><html><body>予約はありません</body></html>'), []);
});

test('parse: 一覧に載る個人情報(氏名・利用者番号)は結果に含まれない', () => {
  const json = JSON.stringify(parseReservations(html));
  assert.equal(json.includes('山田'), false);
  assert.equal(json.includes('00000000'), false);
});

test('cancel: 取消フォームは hidden 一式 + 対象行の selectCancel=1 + pageNo=cancelPageNo(ブラウザの rsvcancel と同じ)', () => {
  const form = buildCancelForm(html, 1);
  assert.deepEqual(form.getAll('selectCancel'), ['', '1', ''], '2行目だけ 1');
  assert.equal(form.get('pageNo'), form.get('cancelPageNo'));
  assert.equal(form.get('delIRsvJKey'), 'DUMMYKEY');
  assert.equal(form.get('displayNo'), 'prwha1000');
  assert.equal(form.get('procType'), '1');
  assert.equal(form.get('selectIndex'), '-1');
  assert.deepEqual([form.get('useday0'), form.get('stime0'), form.get('penaltyday0')], ['20260906', '1900', '3']);
  // 並び順は画面どおり(useday0 → stime0 → penaltyday0 → selectCancel → useday1 ...)
  const names = [...form.keys()];
  assert.deepEqual(names.slice(0, 8), ['useday0', 'stime0', 'penaltyday0', 'selectCancel', 'useday1', 'stime1', 'penaltyday1', 'selectCancel']);
  // 送信本文に予約番号・氏名は含まれない(行は index で指定する)
  const body = form.toString();
  assert.equal(body.includes('2026000002'), false);
  assert.equal(body.includes('山田'), false);
});

test('cancel: 対象行が無い・delIRsvJKey が無い一覧では組み立てない', () => {
  assert.throws(() => buildCancelForm(html, 3), /対象行 3/);
  assert.throws(() => buildCancelForm(html.replace('name="delIRsvJKey" value="DUMMYKEY"', 'name="delIRsvJKey" value=""'), 0), /delIRsvJKey/);
});

test('cancel: 完了判定は prwga4000.jsp または完了文言', () => {
  assert.equal(isCancelDone('<!doctype html><html lang="ja"><!-- prwga4000.jsp --><head><title>予約取消完了画面</title></head></html>'), true);
  assert.equal(isCancelDone('<html><body><p>予約の取消が完了しました。</p></body></html>'), true);
  assert.equal(isCancelDone(html), false, '一覧画面は完了ではない');
  assert.equal(isCancelDone('<!-- pawab2000.jsp --><html></html>'), false);
});

test('fetch: 1 通信の上限は requestTimeoutMs で延ばせる(既定 15 秒は Cron には短い。2026-09-26)', async () => {
  const orig = globalThis.fetch;
  // 応答を返さない予約サイトの真似(abort されたら AbortError / TimeoutError を投げる)
  globalThis.fetch = (_url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  try {
    const started = Date.now();
    await assert.rejects(fetchReservations({ userId: 'u', password: 'p' }, { requestTimeoutMs: 50 }), (e) => e.name === 'TimeoutError');
    assert.ok(Date.now() - started < 2000, '50ms で切れる(既定の 15 秒を待たない)');
  } finally {
    globalThis.fetch = orig;
  }
});

test('fetch: ログイン後に全体の上限で打ち切られたら、ログアウトを待たずに例外を返す(2026-11-24 取消の「はい」・「よやく」が無反応)', async () => {
  const orig = globalThis.fetch;
  const page = (s) => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, arrayBuffer: async () => new TextEncoder().encode(s).buffer });
  const calls = [];
  // 一覧の取得は応答が来ない(中断されるまで待つ)。ログアウトは 2 秒かかる遅いサイトの真似
  globalThis.fetch = (url, { signal }) => {
    const path = String(url).split('/web/')[1];
    calls.push(path);
    if (path === 'index.jsp') return Promise.resolve(page('rsvWTransUserLoginAction'));
    if (path === 'rsvWTransUserLoginAction.do') return Promise.resolve(page('<!-- pawab2100.jsp --><input type="hidden" name="loginJKey" value="k">'));
    if (path === 'rsvWUserAttestationLoginAction.do') return Promise.resolve(page('<!-- pawab2000.jsp --> gRsvWTransUserAttestationEndAction);'));
    if (path === 'rsvWGetCancelRsvDataAction.do') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return new Promise((resolve) => setTimeout(() => resolve(page('')), 2000));
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50);
  const logouts = [];
  try {
    const started = Date.now();
    await assert.rejects(
      fetchReservations({ userId: 'u', password: 'p' }, { signal: controller.signal, deferLogout: (fn) => logouts.push(fn) }),
      (e) => e.name === 'AbortError'
    );
    assert.ok(Date.now() - started < 1000, 'ログアウト(2 秒)を待たずに返る');
    assert.equal(logouts.length, 1, 'ログアウトは後回しの関数として渡される');
    assert.equal(calls.includes('rsvWTransUserAttestationEndAction.do'), false, 'まだログアウトしていない');
    await logouts[0]();
    assert.equal(calls.at(-1), 'rsvWTransUserAttestationEndAction.do', '後から実行するとログアウトする');
  } finally {
    clearTimeout(timer);
    globalThis.fetch = orig;
  }
});


// テスト用の Shift_JIS 変換(site.ts は応答を Shift_JIS として読むため)。TextDecoder の逆引き表を作る
let sjisTable = null;
function toSjis(str) {
  if (!sjisTable) {
    sjisTable = new Map();
    const dec = new TextDecoder('shift_jis');
    for (let hi = 0x81; hi <= 0xfc; hi++) {
      if (hi > 0x9f && hi < 0xe0) continue;
      for (let lo = 0x40; lo <= 0xfc; lo++) {
        const ch = dec.decode(new Uint8Array([hi, lo]));
        if (ch.length === 1 && ch !== '\ufffd' && !sjisTable.has(ch)) sjisTable.set(ch, [hi, lo]);
      }
    }
  }
  const out = [];
  for (const ch of str) {
    const c = ch.codePointAt(0);
    if (c < 0x80) out.push(c);
    else out.push(...(sjisTable.get(ch) ?? [0x3f]));
  }
  return new Uint8Array(out).buffer;
}

// 取消 POST の後の一覧の開き直し(2026-11-24 23:42 に成否不明で「できませんでした」と返したが、実際は取消されていた件)
async function runCancel({ cancelPost, listAfter, abortAfterMs }) {
  const orig = globalThis.fetch;
  const page = (str) => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, arrayBuffer: async () => toSjis(str) });
  const calls = [];
  let lists = 0;
  globalThis.fetch = (url, { signal } = {}) => {
    const path = String(url).split('/web/')[1];
    calls.push(path);
    if (path === 'index.jsp') return Promise.resolve(page('rsvWTransUserLoginAction'));
    if (path === 'rsvWTransUserLoginAction.do') return Promise.resolve(page('<!-- pawab2100.jsp --><input type="hidden" name="loginJKey" value="k">'));
    if (path === 'rsvWUserAttestationLoginAction.do') return Promise.resolve(page('<!-- pawab2000.jsp --> gRsvWTransUserAttestationEndAction);'));
    if (path === 'rsvWGetCancelRsvDataAction.do') return Promise.resolve(page(lists++ === 0 ? html : listAfter));
    if (path === 'rsvWCancelRsvAction.do') return cancelPost(signal);
    return Promise.resolve(page(''));
  };
  const controller = new AbortController();
  const timer = abortAfterMs ? setTimeout(() => controller.abort(), abortAfterMs) : null;
  const logs = [];
  try {
    const result = await cancelReservation(
      { userId: 'u', password: 'p' },
      { id: '2026000002', date: '2026-09-24', start: '09:00', facility: '大島小松川公園' },
      { signal: controller.signal, log: (m) => logs.push(m) }
    );
    return { result, calls, logs };
  } finally {
    if (timer) clearTimeout(timer);
    globalThis.fetch = orig;
  }
}
const pageOf = (str) => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, arrayBuffer: async () => toSjis(str) });
const withoutRow2 = html.replace(/2026000002/g, '2026009999');

test('cancel: 返事が完了画面でなくても、一覧を開き直して予約が消えていれば success', async () => {
  const { result, calls } = await runCancel({ cancelPost: () => Promise.resolve(pageOf('<!-- pawab2000.jsp --><html></html>')), listAfter: withoutRow2 });
  assert.equal(result.status, 'success');
  assert.equal(result.verifiedByList, true);
  assert.equal(calls.filter((c) => c === 'rsvWCancelRsvAction.do').length, 1, '取消 POST は 1 回だけ');
  assert.equal(calls.filter((c) => c === 'rsvWGetCancelRsvDataAction.do').length, 2, '一覧を 1 回開き直す');
});

test('cancel: 一覧を開き直して予約が残っていれば failed のまま', async () => {
  const { result } = await runCancel({ cancelPost: () => Promise.resolve(pageOf('<!-- pawab2000.jsp --><html></html>')), listAfter: html });
  assert.equal(result.status, 'failed');
});

test('cancel: 完了画面でないとき、サイトが埋め込んだ文言をログに残す(2026-12-02 21:24 は理由が分からなかった)', async () => {
  const refused = html.replace('<body', '<body onload="javascript:msgHide();javascript:errorMsg(&quot;キャンセルできませんでした。&quot;, 0);"');
  const { result, logs } = await runCancel({ cancelPost: () => Promise.resolve(pageOf(refused)), listAfter: html });
  assert.equal(result.status, 'failed');
  assert.ok(logs.some((l) => l.includes('prwha1000.jsp') && l.includes('サイトの文言「キャンセルできませんでした。」')), logs.join('\n'));
});

test('cancel: 文言が無ければ「サイトの文言なし」と残す', async () => {
  const { logs } = await runCancel({ cancelPost: () => Promise.resolve(pageOf('<!-- pawab2000.jsp --><html></html>')), listAfter: html });
  assert.ok(logs.some((l) => l.includes('サイトの文言なし')), logs.join('\n'));
});

test('cancel: 取消 POST が通信エラーでも、時間が残っていれば一覧で確かめる', async () => {
  const { result } = await runCancel({ cancelPost: () => Promise.reject(new Error('network')), listAfter: withoutRow2 });
  assert.equal(result.status, 'success');
});

test('cancel: 一覧の開き直しが想定外の画面なら取消済みとは言わない(unknown のまま)', async () => {
  const { result } = await runCancel({ cancelPost: () => Promise.reject(new Error('network')), listAfter: '<!-- pawab2000.jsp --><html></html>' });
  assert.equal(result.status, 'unknown');
});

test('cancel: 全体の上限で取消 POST が打ち切られたら、開き直さず unknown', async () => {
  const { result, calls } = await runCancel({
    cancelPost: (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    listAfter: withoutRow2,
    abortAfterMs: 50,
  });
  assert.equal(result.status, 'unknown');
  assert.equal(calls.filter((c) => c === 'rsvWGetCancelRsvDataAction.do').length, 1, '打ち切り後は一覧を開き直さない');
});
