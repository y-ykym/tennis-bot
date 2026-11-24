// src/poll-stats.js(照会の所要を 1 時間ごとにまとめる)のテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPollStats, median } from '../src/poll-stats.js';

const H = 3_600_000;

test('median: 奇数個は真ん中、偶数個は真ん中 2 つの平均、空は null', () => {
  assert.equal(median([1, 5, 9]), 5);
  assert.equal(median([1, 5, 7, 9]), 6);
  assert.equal(median([]), null);
});

test('1 時間が変わったら前の 1 時間ぶんを 1 回だけ書き出す。失敗・一部だけ・照会間隔も数える', () => {
  const out = [];
  const s = createPollStats({ emit: (o) => out.push(o) });
  const base = 100 * H;
  for (const [i, ms] of [5000, 7000, 6000, 30000, 4000].entries()) s.add({ at: base + i * 60_000, ms, ok: true, partial: i === 1, intervalMs: i < 3 ? 60_000 : 30_000 });
  s.add({ at: base + 10 * 60_000, ms: 9000, ok: false, intervalMs: 60_000 });
  assert.equal(out.length, 0);
  s.add({ at: base + H + 1, ms: 1000, ok: true, intervalMs: 600_000 });
  assert.deepEqual(out, [{ hourAt: base, n: 6, ok: 5, failed: 1, partial: 1, medMs: 6000, p90Ms: 30000, maxMs: 30000, intervalSec: [30, 60] }]);
  s.flush();
  assert.deepEqual(out[1], { hourAt: base + H, n: 1, ok: 1, failed: 0, partial: 0, medMs: 1000, p90Ms: 1000, maxMs: 1000, intervalSec: [600] });
  s.flush();
  assert.equal(out.length, 2, '空のときは何も書かない');
});

test('書き出しが失敗しても例外を外へ出さない(照会を止めない)', () => {
  const s = createPollStats({
    emit: () => {
      throw new Error('disk full');
    },
  });
  s.add({ at: 0, ms: 1, ok: true });
  assert.doesNotThrow(() => s.flush());
});
