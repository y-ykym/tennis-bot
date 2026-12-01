// 確認画面の JS の同時取り寄せ(src/confirm-scripts.ts)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createScriptStash, scriptKey, CONFIRM_SCRIPTS } from '../src/confirm-scripts.ts';

const B = 'https://kouen.sports.metro.tokyo.lg.jp/web/';
const ok = (url) => Promise.resolve({ status: 200, contentType: 'text/javascript', body: Buffer.from(url) });

test('照合はパスで行い、クエリ(?y=)の違いは見ない', () => {
  assert.equal(scriptKey(`${B}js/prwea1000.js?y=20260705`), '/web/js/prwea1000.js');
  assert.equal(scriptKey(`${B}js/prwea1000.js?y=20270101`), '/web/js/prwea1000.js');
  assert.equal(scriptKey('not a url'), null);
});

test('取り寄せたものは 1 回だけ渡し、一覧に無いものは null(ブラウザに読ませる)', async () => {
  const s = createScriptStash(ok);
  s.start(CONFIRM_SCRIPTS.map((p) => B + p));
  const r = await s.take(`${B}js/prwea1000.js?y=20991231`);
  assert.equal(r.status, 200);
  assert.equal(s.take(`${B}js/prwea1000.js?y=20991231`), null);
  assert.equal(s.take(`${B}js/lib/jquery-barcode.min.js`), null);
  const st = s.stats();
  assert.equal(st.started, 6);
  assert.equal(st.used, 1);
  assert.equal(st.failed, 0);
});

test('失敗・200 以外は null を返す(ブラウザがそのまま読み込む)', async () => {
  const s = createScriptStash((url) => (url.includes('bsui') ? Promise.reject(new Error('timeout')) : Promise.resolve({ status: 502, contentType: '', body: Buffer.alloc(0) })));
  s.start([`${B}js/paw_bsui.js`, `${B}js/paw_common.js`]);
  assert.equal(await s.take(`${B}js/paw_bsui.js`), null);
  assert.equal(await s.take(`${B}js/paw_common.js`), null);
  assert.equal(s.stats().failed, 2);
});

test('揃うまでの時間を記録する', async () => {
  let t = 1000;
  const s = createScriptStash(ok, () => t);
  s.start([`${B}js/a.js`, `${B}js/b.js`]);
  assert.equal(s.stats().readyMs, null);
  t = 6500;
  await s.take(`${B}js/a.js`);
  await s.take(`${B}js/b.js`);
  assert.equal(s.stats().readyMs, 5500);
});
