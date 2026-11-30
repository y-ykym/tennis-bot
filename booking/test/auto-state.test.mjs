import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAutoState } from '../src/auto-state.ts';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'as-')), 'auto-state.json');

test('初回起動: 状態ファイルが無ければ既知の枠を取り直す(needsBaseline)。保存後の再起動なら差分を続ける', () => {
  const file = tmp();
  let t = 1_000_000;
  const s1 = createAutoState({ file, now: () => t });
  assert.equal(s1.needsBaseline(), true);
  s1.setKnown(['1040|2026-09-25|19:00']);
  s1.markAttempt('k1', 'queued');
  s1.markAttempt('k3', 'taken');
  s1.addOwn({ key: 'k2', person: 'A', date: '2026-09-27' });
  s1.save();
  assert.equal(s1.needsBaseline(), false);

  t += 60_000; // 1 分後に再起動(Docker の作り直し等)
  const s2 = createAutoState({ file, now: () => t });
  assert.equal(s2.needsBaseline(), false, '新しい状態なら既知を引き継ぐ');
  assert.deepEqual([...s2.knownKeys()], ['1040|2026-09-25|19:00']);
  assert.equal(s2.attemptStatus('k1'), null, 'queued/running は再起動で消える(行列はメモリ上)');
  assert.equal(s2.attemptStatus('k3'), 'taken', '結果の付いた試行記録は引き継ぐ');
  assert.equal(s2.own().length, 1);

  t += 11 * 60_000; // 11 分止まっていた
  const s3 = createAutoState({ file, now: () => t });
  assert.equal(s3.needsBaseline(), true, '古い状態なら暴走防止のため既知を取り直す');
  assert.equal(s3.knownKeys().size, 0);
  assert.equal(s3.attemptStatus('k3'), 'taken', '結果の付いた試行記録と自分の予約は引き継ぐ');
});

test('prune: 2 日より古い試行記録と過ぎた自分の予約を落とす。壊れたファイルはまっさら', () => {
  const file = tmp();
  let t = Date.parse('2026-09-14T00:00:00Z');
  const s = createAutoState({ file, now: () => t });
  s.markAttempt('old', 'taken');
  s.addOwn({ key: 'past', person: 'A', date: '2026-09-13' });
  s.addOwn({ key: 'future', person: 'A', date: '2026-09-20' });
  t += 3 * 86400_000;
  s.markAttempt('new', 'taken');
  s.prune('2026-09-17');
  assert.equal(s.attemptStatus('old'), null);
  assert.equal(s.attemptStatus('new'), 'taken');
  assert.deepEqual(s.own().map((o) => o.key), ['future']);
  fs.writeFileSync(file, '{broken');
  const b = createAutoState({ file, now: () => t });
  assert.equal(b.needsBaseline(), true);
});

test('再起動: queued/running の試行は消し、success/taken などの結果は残す(実行中に作り直すと running が永久に残り二度と試さない件。2026-10-25)', () => {
  const file = tmp();
  let t = 1_000_000;
  const s1 = createAutoState({ file, now: () => t });
  s1.markAttempt('a', 'queued');
  s1.markAttempt('b', 'running');
  s1.markAttempt('c', 'success');
  s1.markAttempt('d', 'taken');
  s1.markAttempt('e', 'error');
  s1.save();

  t += 60_000;
  const s2 = createAutoState({ file, now: () => t });
  assert.equal(s2.attemptStatus('a'), null);
  assert.equal(s2.attemptStatus('b'), null);
  assert.equal(s2.attemptStatus('c'), 'success');
  assert.equal(s2.attemptStatus('d'), 'taken');
  assert.equal(s2.attemptStatus('e'), 'error');
});

test('手元の予約一覧(2026-11-30): 保存して読み直せる。その場で書き換えた中身も保存に入る。形が違えば null', () => {
  const file = tmp();
  let t = 1_000_000;
  const s1 = createAutoState({ file, now: () => t });
  assert.equal(s1.siteList(), null);
  const list = { at: t, byPerson: { A: [{ date: '2026-12-05', start: '17:00', end: '19:00', park: '1050', facility: '亀戸中央公園' }] } };
  s1.setSiteList(list);
  list.byPerson.B = [{ date: '2026-12-06', start: '09:00', end: '11:00', park: null, facility: '', addedAt: t }];
  s1.save();
  t += 60 * 60_000; // 1 時間止まっていても(既知の枠は捨てるが)一覧は残す。使うかどうかは auto-runner が取った時刻で決める
  const s2 = createAutoState({ file, now: () => t });
  assert.deepEqual(s2.siteList(), list);
  s2.setSiteList(null);
  s2.save();
  assert.equal(createAutoState({ file, now: () => t }).siteList(), null);
  fs.writeFileSync(file, JSON.stringify({ known: [], siteList: { at: 'x', byPerson: {} } }));
  assert.equal(createAutoState({ file, now: () => t }).siteList(), null);
  fs.writeFileSync(file, JSON.stringify({ known: [], siteList: { at: 1, byPerson: { A: [{ date: 1 }, { date: '2026-12-05', start: '17:00', end: '', park: null, facility: '' }] } } }));
  assert.deepEqual(createAutoState({ file, now: () => t }).siteList()?.byPerson.A.length, 1, '形の違う 1 件は捨てる');
});
