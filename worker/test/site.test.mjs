import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseReservations, buildCancelForm, isCancelDone, fetchReservations } from '../src/site.js';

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
