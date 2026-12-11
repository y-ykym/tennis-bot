// LINE の「おやすみ」→「はい」を Pi が引き受ける部分(src/godai-rest.ts)。GODAI への通信は偽物
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGodaiRest } from '../src/godai-rest.ts';
import { restBody } from '../../lib/godai-rest.ts';

const L = { date: '2026-12-23', start: '20:25', name: '水N2C', course: '3345', getudo: '202610' };
const NOW = Date.parse('2026-12-11T12:00:00+09:00');
const yes = (exp = NOW / 1000 + 600, kind = 'y', l = L) => `${restBody(kind, l, exp)}.sig`;
const tick = () => new Promise((r) => setImmediate(r));

function setup({ result = { status: 'done', mark: '△' }, mode = 'on', fail = null } = {}) {
  const calls = [];
  let resyncs = 0;
  const logs = [];
  const run = createGodaiRest({
    rest: async (target, opts) => {
      calls.push([target, opts]);
      if (fail) throw fail;
      return result;
    },
    resync: () => {
      resyncs += 1;
    },
    mode,
    log: (m) => logs.push(m),
    now: () => NOW,
  });
  return { run, calls, logs, resyncs: () => resyncs };
}

test('godai-rest(Pi): 「はい」→ そのコマを 1 回だけ頼み、できたら受講予定を取り直す', async () => {
  const s = setup();
  const r = await s.run(yes());
  assert.equal(r.status, 'done');
  assert.match(r.reply.text, /お休みにしたッポ\n12\/23\(水\) 20:25 水N2C/);
  assert.deepEqual(s.calls, [[{ date: '2026-12-23', course: '3345', getudo: '202610' }, { dryRun: false }]]);
  await tick();
  assert.equal(s.resyncs(), 1);
});

test('godai-rest(Pi): dry は確認画面まで(取り直さない)・off は何も頼まない', async () => {
  const dry = setup({ mode: 'dry', result: { status: 'dry' } });
  const r = await dry.run(yes());
  assert.equal(r.status, 'dry');
  assert.deepEqual(dry.calls[0][1], { dryRun: true });
  await tick();
  assert.equal(dry.resyncs(), 0);
  const off = setup({ mode: 'off' });
  assert.equal((await off.run(yes())).status, 'off');
  assert.equal(off.calls.length, 0);
});

test('godai-rest(Pi): 期限切れ・確認用の data・壊れた data・締切後は頼まない', async () => {
  const s = setup();
  assert.deepEqual(await s.run(yes(NOW / 1000 - 1)), { status: 'invalid', reply: null });
  assert.deepEqual(await s.run(yes(NOW / 1000 + 600, 'c')), { status: 'invalid', reply: null });
  assert.deepEqual(await s.run('g|y|x'), { status: 'invalid', reply: null });
  const soon = await s.run(yes(NOW / 1000 + 600, 'y', { ...L, date: '2026-12-11', start: '12:30' }));
  assert.equal(soon.status, 'closed');
  assert.equal(s.calls.length, 0);
});

test('godai-rest(Pi): 失敗の言い分け(認証エラー・例外・サイトの結果)。ログに余計なものを出さない', async () => {
  const auth = setup({ fail: Object.assign(new Error('ログインできませんでした'), { name: 'GodaiAuthError' }) });
  assert.equal((await auth.run(yes())).status, 'auth');
  const boom = setup({ fail: new Error('HTTP 500') });
  const r = await boom.run(yes());
  assert.equal(r.status, 'failed');
  assert.match(r.reply.text, /お休みにできなかったッポ/);
  const closed = setup({ result: { status: 'no_button' } });
  assert.match((await closed.run(yes())).reply.text, /締切を過ぎたかもしれない/);
  await tick();
  assert.equal(closed.resyncs(), 0);
  // 結果が不明のときも、取り直して確かめる
  const unknown = setup({ result: { status: 'unknown' } });
  assert.equal((await unknown.run(yes())).status, 'unknown');
  await tick();
  assert.equal(unknown.resyncs(), 1);
});
