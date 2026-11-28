// lib/(Pi と GitHub Actions が使う部品)と worker/src/ に分けて持っている「同じ値」が、ずれていないことの見張り。
//
// 1 か所にまとめたもの(ボタン一覧 = commands.test.mjs、確認の基本の関数 = guard.test.mjs)はここでは見ない。
// ここで見るのは、わざと分けたままにしているもの:
//   - 公園の台帳(worker/src/courts.ts の COURTS と lib/config.ts の PARKS。持っている項目が違う)
//   - 枠キー(worker/src/auto.ts の slotKeyOf と lib/auto-rules.ts の slotKey。除外枠・追加枠の照合に使うので、ずれると効かなくなる)
//   - 同じ値の定数(Pi が生きているとみなす時間・ペナルティ日数・枠の開始時刻)
// ずれたらこのテストが落ちるので、落ちたら両方を同じ値に直す。
// (署名は auto.test.mjs が Worker ↔ lib の両向きで確かめている)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COURTS, PARK_NAMES } from '../src/courts.ts';
import { slotKeyOf, parkCodeOf, ALIVE_WITHIN_MS, PENALTY_DAYS, START_HOURS } from '../src/auto.ts';
import { DEFAULT_PENALTY_DAYS } from '../src/penalty-alert.ts';
import { PARKS, AUTO_BOOKING } from '../../lib/config.ts';
import { slotKey, parkOf } from '../../lib/auto-rules.ts';

test('公園の台帳: Worker の COURTS と lib の PARKS は、同じ公園コードと同じ公園名を持つ', () => {
  const byCode = (rows) => rows.toSorted((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(byCode(COURTS.map((c) => [c.parkCode, c.name])), byCode(PARKS.map((p) => [p.code, p.name])));
  // 公園コードも公園名も重複しない
  assert.equal(new Set(COURTS.map((c) => c.parkCode)).size, COURTS.length);
  assert.equal(new Set(PARKS.map((p) => p.code)).size, PARKS.length);
  assert.equal(Object.keys(PARK_NAMES).length, COURTS.length);
});

test('公園の引き当て: 公園コード・公園名・コート名つきの表記のどれでも、Worker と lib が同じ公園コードを返す', () => {
  for (const c of COURTS) {
    // 都サイトの表記・テニスベアの表記(末尾に全角のコート名)・番号つき
    for (const text of [c.parkCode, c.name, `${c.name}Ａ`, `${c.name} No.1`, `都立${c.name}テニスコート`]) {
      assert.equal(parkCodeOf(text), c.parkCode, `Worker: ${text}`);
      assert.equal(parkOf(text)?.code, c.parkCode, `lib: ${text}`);
    }
  }
  // 知らない公園はどちらも「無い」
  for (const text of ['9999', '有明テニスの森公園', '', null, undefined]) {
    assert.equal(parkCodeOf(text), null, `Worker: ${text}`);
    assert.equal(parkOf(text), null, `lib: ${text}`);
  }
});

test('枠キー: 同じ枠なら Worker(slotKeyOf)と lib(slotKey)が同じキーを作る', () => {
  for (const c of COURTS) {
    for (const start of START_HOURS.map((h) => `${String(h).padStart(2, '0')}:00`)) {
      const expected = `${c.parkCode}|2026-12-05|${start}`;
      // KV に置く形(公園コード + 公園名)・公園コードだけ・公園名だけ
      for (const s of [
        { park: c.parkCode, facility: c.name, date: '2026-12-05', start },
        { park: c.parkCode, date: '2026-12-05', start },
        { facility: c.name, date: '2026-12-05', start },
        { park: null, facility: `${c.name}Ａ`, date: '2026-12-05', start },
      ]) {
        assert.equal(slotKeyOf(s), expected);
        assert.equal(slotKey(s), expected);
      }
    }
  }
  // 知らない公園は、渡された文字をそのままキーに入れる(どちらも同じ)
  const unknown = { park: '9999', date: '2026-12-05', start: '09:00' };
  assert.equal(slotKeyOf(unknown), '9999|2026-12-05|09:00');
  assert.equal(slotKey(unknown), slotKeyOf(unknown));
});

test('同じ値の定数: Pi が生きているとみなす時間・ペナルティ日数・枠の開始時刻', () => {
  assert.equal(ALIVE_WITHIN_MS, AUTO_BOOKING.ALIVE_WITHIN_MS);
  assert.equal(PENALTY_DAYS, AUTO_BOOKING.PENALTY_DAYS);
  assert.equal(DEFAULT_PENALTY_DAYS, AUTO_BOOKING.PENALTY_DAYS);
  // 開始時刻は並びが違う(Worker は早い順、lib は優先順)ので、中身だけ比べる
  assert.deepEqual(START_HOURS, AUTO_BOOKING.HOUR_PRIORITY.toSorted((a, b) => a - b));
});
