// src/boot-info.js(起動の記録に載せる、コードの印と設定の控え)のテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeHash, configSnapshot, CONFIG_NAMES } from '../src/boot-info.js';

test('codeHash: 中身が同じなら置き場所が違っても同じ。1 文字変われば変わる。.js / .mjs / .ts 以外と node_modules は見ない', () => {
  const mk = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-'));
    fs.mkdirSync(path.join(d, 'sub'));
    fs.mkdirSync(path.join(d, 'node_modules'));
    fs.writeFileSync(path.join(d, 'a.js'), 'const a = 1;');
    fs.writeFileSync(path.join(d, 'sub', 'b.mjs'), 'export const b = 2;');
    return d;
  };
  const d1 = mk();
  const d2 = mk();
  const h = codeHash([d1]);
  assert.match(h, /^[0-9a-f]{10}$/);
  assert.equal(codeHash([d2]), h);
  fs.writeFileSync(path.join(d2, 'memo.txt'), 'x');
  fs.writeFileSync(path.join(d2, 'node_modules', 'x.js'), 'x');
  assert.equal(codeHash([d2]), h);
  fs.writeFileSync(path.join(d2, 'a.js'), 'const a = 2;');
  assert.notEqual(codeHash([d2]), h);
  assert.match(codeHash([path.join(d1, 'no-such-dir')]), /^[0-9a-f]{10}$/, '無いフォルダでも落ちない');
});

test('configSnapshot: 一覧にある設定だけを拾う。秘密の値(パスワード・鍵・トークン)は一覧に無い', () => {
  const env = { AUTO_BOOKING: 'on', WARM_SEARCH_HTTP: '1', FAST_PATH: '', SITE_PASS_A: 'secret', BOOKING_SIGNING_SECRET: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' };
  assert.deepEqual(configSnapshot(env), { AUTO_BOOKING: 'on', WARM_SEARCH_HTTP: '1' });
  assert.ok(!CONFIG_NAMES.some((n) => /PASS|SECRET|TOKEN|USER|KEY|URL/.test(n)));
});
