import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCancelRelay } from '../src/cancel-relay.ts';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
// runCancel を外から終わらせられるようにする
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

test('cancel-relay: 待ち時間内に終われば done と結果を返し、push はしない', async () => {
  const pushed = [];
  const relay = createCancelRelay({ runCancel: async () => ({ status: 'success', reply: { text: 'キャンセルしました', flex: { type: 'flex' } } }), push: async (m) => pushed.push(m) });
  assert.deepEqual(await relay.request('Y', 1000), { status: 'done', reply: { text: 'キャンセルしました', flex: { type: 'flex' } } });
  await tick(10);
  assert.equal(pushed.length, 0);
});

test('cancel-relay: 待ち時間内に終わらなければ pending を返し、終わったら結果カード(flex)を push する', async () => {
  const pushed = [];
  const d = deferred();
  const relay = createCancelRelay({ runCancel: () => d.promise, push: async (m) => pushed.push(m) });
  assert.deepEqual(await relay.request('Y', 20), { status: 'pending' });
  assert.equal(pushed.length, 0);
  d.resolve({ status: 'success', reply: { text: 't', flex: { type: 'flex', altText: 'a' } } });
  await tick(10);
  assert.deepEqual(pushed, [[{ type: 'flex', altText: 'a' }]]);
});

test('cancel-relay: 同じ「はい」の依頼は 1 回だけ取り消し、push も 1 回', async () => {
  const pushed = [];
  let runs = 0;
  const d = deferred();
  const relay = createCancelRelay({ runCancel: () => { runs++; return d.promise; }, push: async (m) => pushed.push(m) });
  const [a, b] = await Promise.all([relay.request('Y', 20), relay.request('Y', 20)]);
  assert.deepEqual([a.status, b.status], ['pending', 'pending']);
  d.resolve({ status: 'not_found', reply: { text: '見つかりませんでした' } });
  await tick(10);
  assert.equal(runs, 1);
  assert.deepEqual(pushed, [[{ type: 'text', text: '見つかりませんでした' }]], 'flex が無ければ文字で送る');
  // 終わった後にもう一度押されたら、同じ結果を返す(取り消し直さない)
  assert.deepEqual(await relay.request('Y', 20), { status: 'done', reply: { text: '見つかりませんでした' } });
  assert.equal(runs, 1);
});

test('cancel-relay: Worker への依頼が失敗したら「結果がわからない」を返す/送る', async () => {
  const relay = createCancelRelay({ runCancel: async () => { throw new Error('Worker HTTP 500'); }, push: async () => {} });
  const r = await relay.request('Y', 1000);
  assert.equal(r.status, 'done');
  assert.match(r.reply.text, /結果がわからないッポ…/);
});

test('cancel-relay: 署名不正など reply が null のときは何も送らない', async () => {
  const pushed = [];
  const d = deferred();
  const relay = createCancelRelay({ runCancel: () => d.promise, push: async (m) => pushed.push(m) });
  assert.deepEqual(await relay.request('Y', 10), { status: 'pending' });
  d.resolve({ status: 'invalid', reply: null });
  await tick(10);
  assert.equal(pushed.length, 0);
  assert.deepEqual(await relay.request('Y', 10), { status: 'invalid' });
});

test('cancel-relay: 返事を受け取ってもらえなかったとき(wantPush)は、終わった結果を push する', async () => {
  const pushed = [];
  const relay = createCancelRelay({ runCancel: async () => ({ status: 'success', reply: { text: 'ok' } }), push: async (m) => pushed.push(m) });
  await relay.request('Y', 1000);
  relay.wantPush('Y');
  relay.wantPush('Y');
  await tick(10);
  assert.equal(pushed.length, 1);
});

test('cancel-relay: 終わった依頼は 10 分で忘れる', async () => {
  let t = 0;
  let runs = 0;
  const relay = createCancelRelay({ runCancel: async () => { runs++; return { status: 'success', reply: { text: 'ok' } }; }, push: async () => {}, now: () => t });
  await relay.request('Y', 100);
  t = 11 * 60 * 1000;
  await relay.request('Y', 100);
  assert.equal(runs, 2);
});

test('cancel-relay(「よやく」2026-12-08): 名前・push の名目・失敗時の文面を差し替えられる', async () => {
  const pushed = [];
  const relay = createCancelRelay({ runCancel: async () => { throw new Error('down'); }, push: async (m, what) => pushed.push(what), name: '予約一覧', pushWhat: '予約一覧', failText: '繋がりませんでした' });
  assert.deepEqual(await relay.request('R1', 1000), { status: 'done', reply: { text: '繋がりませんでした' } });
  const d = deferred();
  const slow = createCancelRelay({ runCancel: () => d.promise, push: async (m, what) => pushed.push(what), pushWhat: '予約一覧' });
  assert.deepEqual(await slow.request('R2', 20), { status: 'pending' });
  d.resolve({ status: 'done', reply: { text: '一覧' } });
  await tick(10);
  assert.deepEqual(pushed, ['予約一覧']);
});
