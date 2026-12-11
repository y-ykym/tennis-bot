// GODAI のお休みボタンの data と文面(lib/godai-rest.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restBody, parseRestData, restClosed, restSlotText, restResultText } from '../lib/godai-rest.ts';

const L = { date: '2026-12-23', start: '20:25', name: '水N2C', course: '3345', getudo: '202610' };

test('godai-rest: data を作って読み戻せる(署名つきでも)。形が違えば null', () => {
  const body = restBody('y', L, 1800000000);
  assert.equal(body, 'g|y|20261223|3345|202610|2025|水N2C|1800000000');
  assert.deepEqual(parseRestData(body), { kind: 'y', ...L, exp: 1800000000 });
  assert.deepEqual(parseRestData(`${body}.SIG_x-1`), { kind: 'y', ...L, exp: 1800000000 });
  for (const bad of [null, 1, '', 'g|n', 'x|y|20261223|3345|202610|2025|水N2C|1', 'g|z|20261223|3345|202610|2025|水N2C|1', 'g|y|2026123|3345|202610|2025|水N2C|1', 'g|y|20261223|3345|202610|2025||1', 'g|y|20261223|3345|202610|2025|水N2C|1|x']) {
    assert.equal(parseRestData(bad), null, String(bad));
  }
  assert.throws(() => restBody('c', { ...L, name: 'a|b' }, 1));
  assert.throws(() => restBody('c', { ...L, name: 'a.b' }, 1));
  assert.throws(() => restBody('c', { ...L, date: '12/23' }, 1));
});

test('godai-rest: 締切は開始 35 分前(読めない時刻は締切扱い)', () => {
  const start = Date.parse('2026-12-23T20:25:00+09:00');
  assert.equal(restClosed(L, start - 36 * 60000), false);
  assert.equal(restClosed(L, start - 34 * 60000), true);
  assert.equal(restClosed({ date: 'x', start: 'y' }, 0), true);
});

test('godai-rest: 文面(日時とコース名が入る。鳩の口調)', () => {
  assert.equal(restSlotText(L), '12/23(水) 20:25 水N2C');
  for (const st of ['done', 'dry', 'not_open', 'not_found', 'no_button', 'unknown', 'closed', 'failed', 'なにか']) {
    const t = restResultText(st, L);
    assert.match(t, /12\/23\(水\) 20:25 水N2C/, st);
    assert.match(t, /ッポ/, st);
  }
  assert.match(restResultText('done', L), /お休みにしたッポ/);
  assert.doesNotMatch(restResultText('dry', L), /お休みにしたッポ/);
});
