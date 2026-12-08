import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  slotKey, isPenaltyPeriod, isFreeCancelLastDay, isPastLastDayDeadline, personFor, classifySlot, sortCandidates, planAutoBooking, splitForNotification, shouldSkipPolling, maxPerDayFor,
  findPlaceConflict, filterPlaceConflicts, pickUpgradeVictim, pickConflictVictims,
} from '../lib/auto-rules.ts';
import { AUTO_BOOKING } from '../lib/config.ts';
import { jstEndOfDaySec, daysBetween, addDaysIso, jstTodayIso } from '../lib/date.ts';
import { buildFlexMessage, formatMessage } from '../lib/notify.ts';

// 2026-12-02 から本番の予約者は平日・土日祝とも A(lib/config.ts)。ここの試験は A・B 2 名義の仕組み
// (名義を替えた乗り換え・B 未設定の見送りなど)を確かめるため、従来の割り当て(平日 B・土日祝 A)で動かす
const PRODUCTION_PERSON_BY_DAY = { ...AUTO_BOOKING.PERSON_BY_DAY };
AUTO_BOOKING.PERSON_BY_DAY = { weekday: 'B', holiday: 'A' };

test('本番の予約者は平日・土日祝とも A(2026-12-02 本人決定。B は使わない)', () => {
  assert.deepEqual(PRODUCTION_PERSON_BY_DAY, { weekday: 'A', holiday: 'A' });
});

const TODAY = '2026-09-14'; // 月曜
const slot = (facility, date, time, count = 1) => ({ facility, date, time, count });

test('枠キー: 空き枠・予約一覧の行・予約指示のどれからでも同じキーになる(公園コード|日付|開始)', () => {
  const key = '1160|2026-09-27|13:00';
  assert.equal(slotKey(slot('大島小松川公園', '2026-09-27', '13:00-15:00')), key);
  assert.equal(slotKey({ facility: 'No.1大島小松川公園', date: '2026-09-27', start: '13:00' }), key);
  assert.equal(slotKey({ park: '1160', date: '2026-09-27', startHour: 13 }), key);
  assert.equal(slotKey(slot('猿江恩賜公園', '2026-09-25', '09:00-11:00')), '1040|2026-09-25|09:00');
});

test('ペナルティ境界: 今日+3 は対象外(ペナルティ期間)、今日+4 は対象。+4 は無料キャンセル最終日', () => {
  assert.equal(AUTO_BOOKING.PENALTY_DAYS, 3);
  assert.equal(isPenaltyPeriod('2026-09-17', TODAY), true, '+3');
  assert.equal(isPenaltyPeriod('2026-09-18', TODAY), false, '+4');
  assert.equal(isPenaltyPeriod('2026-09-14', TODAY), true, '当日');
  assert.equal(isFreeCancelLastDay('2026-09-18', TODAY), true);
  assert.equal(isFreeCancelLastDay('2026-09-19', TODAY), false);
  assert.equal(daysBetween(TODAY, '2026-09-18'), 4);
  assert.equal(addDaysIso(TODAY, 4), '2026-09-18');
});

test('予約者: 利用日が平日なら B、土日祝なら A(祝日は japanese-holidays)', () => {
  assert.equal(personFor('2026-09-25'), 'B', '金曜');
  assert.equal(personFor('2026-09-26'), 'A', '土曜');
  assert.equal(personFor('2026-09-27'), 'A', '日曜');
  assert.equal(personFor('2026-09-21'), 'A', '敬老の日(祝)');
  assert.equal(personFor('2026-09-23'), 'A', '秋分の日(祝)');
});

test('振り分け: 除外枠 > ペナルティ > 除外日 > 対象', () => {
  const ex = { dates: ['2026-09-27'], slots: [{ park: '1160', date: '2026-09-27', start: '13:00' }, { facility: '猿江恩賜公園', date: '2026-09-16', start: '19:00' }] };
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-25', '19:00-21:00'), { today: TODAY, exclusions: ex }).kind, 'auto');
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-16', '19:00-21:00'), { today: TODAY, exclusions: ex }).kind, 'excluded_slot', '除外枠はペナルティ期間でも除外枠');
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-17', '19:00-21:00'), { today: TODAY, exclusions: ex }).kind, 'penalty');
  assert.equal(classifySlot(slot('大島小松川公園', '2026-09-27', '09:00-11:00'), { today: TODAY, exclusions: ex }).kind, 'excluded_date');
  assert.equal(classifySlot(slot('大島小松川公園', '2026-09-27', '13:00-15:00'), { today: TODAY, exclusions: ex }).kind, 'excluded_slot');
  assert.equal(classifySlot(slot('日比谷公園', '2026-09-27', '13:00-15:00'), { today: TODAY, exclusions: ex }).kind, 'unknown_park');
});

test('並べ替え: 日付 → 公園の優先順(大島 > 木場 > 猿江 > 亀戸)→ 時間帯(11 > 9 > 15 > 13 > 17 > 19)', () => {
  const sorted = sortCandidates([
    slot('猿江恩賜公園', '2026-09-27', '13:00-15:00'),
    slot('大島小松川公園', '2026-09-27', '15:00-17:00'),
    slot('亀戸中央公園', '2026-09-27', '17:00-19:00'),
    slot('大島小松川公園', '2026-09-27', '09:00-11:00'),
    slot('大島小松川公園', '2026-09-27', '13:00-15:00'),
    slot('亀戸中央公園', '2026-09-26', '15:00-17:00'),
    slot('大島小松川公園', '2026-09-27', '17:00-19:00'),
  ]).map((s) => `${s.date} ${s.facility} ${s.time.slice(0, 5)}`);
  assert.deepEqual(sorted, [
    '2026-09-26 亀戸中央公園 15:00',
    '2026-09-27 大島小松川公園 09:00',
    '2026-09-27 大島小松川公園 15:00',
    '2026-09-27 大島小松川公園 13:00',
    '2026-09-27 大島小松川公園 17:00',
    '2026-09-27 猿江恩賜公園 13:00',
    '2026-09-27 亀戸中央公園 17:00',
  ]);
  assert.deepEqual(AUTO_BOOKING.HOUR_PRIORITY, [11, 9, 15, 13, 17, 19]);
  assert.equal(AUTO_BOOKING.MAX_PER_DAY, 1);
  assert.equal(AUTO_BOOKING.MAX_PER_DAY_HOLIDAY, 2);
  assert.equal(maxPerDayFor('2026-09-25'), 1, '金曜');
  assert.equal(maxPerDayFor('2026-09-26'), 2, '土曜');
  assert.equal(maxPerDayFor('2026-09-23'), 2, '祝日(秋分の日)');
});

test('計画: 利用日ごとに候補を並べ、予約者を付け、対象外は理由付きで見送る', () => {
  const { byDate, skipped } = planAutoBooking(
    [
      slot('猿江恩賜公園', '2026-09-27', '13:00-15:00'),
      slot('大島小松川公園', '2026-09-27', '09:00-11:00'),
      slot('大島小松川公園', '2026-09-27', '13:00-15:00'),
      slot('猿江恩賜公園', '2026-09-25', '19:00-21:00'),
      slot('猿江恩賜公園', '2026-09-16', '19:00-21:00'),
      slot('猿江恩賜公園', '2026-09-30', '19:00-21:00'),
    ],
    { today: TODAY, exclusions: { dates: ['2026-09-30'], slots: [] } }
  );
  assert.deepEqual([...byDate.keys()], ['2026-09-25', '2026-09-27']);
  assert.deepEqual(byDate.get('2026-09-27').map((c) => [c.park, c.startHour, c.person, c.key]), [
    ['1160', 9, 'A', '1160|2026-09-27|09:00'],
    ['1160', 13, 'A', '1160|2026-09-27|13:00'],
    ['1040', 13, 'A', '1040|2026-09-27|13:00'],
  ]);
  assert.deepEqual(byDate.get('2026-09-25').map((c) => [c.park, c.startHour, c.person]), [['1040', 19, 'B']]);
  assert.deepEqual(skipped.map((s) => [s.slot.date, s.kind]), [['2026-09-16', 'penalty'], ['2026-09-30', 'excluded_date']]);
});

test('通知の振り分け: Pi が生きていれば対象期間の枠は通知せず、ペナルティ期間は通知。除外日・除外枠は常に通知しない', () => {
  const slots = [
    slot('猿江恩賜公園', '2026-09-16', '19:00-21:00'), // ペナルティ期間 → 通知
    slot('猿江恩賜公園', '2026-09-25', '19:00-21:00'), // 対象 → Pi が生きていれば通知しない
    slot('大島小松川公園', '2026-09-27', '09:00-11:00'), // 除外日 → 通知しない
    slot('大島小松川公園', '2026-09-28', '13:00-15:00'), // 除外枠 → 通知しない
  ];
  const state = { alive: true, active: true, dates: ['2026-09-27'], slots: [{ park: '1160', date: '2026-09-28', start: '13:00' }] };
  const r = splitForNotification(slots, { today: TODAY, autoState: state });
  assert.equal(r.piAlive, true);
  assert.deepEqual(r.notify.map((s) => s.date), ['2026-09-16']);
  assert.deepEqual(r.suppressed.map((s) => [s.slot.date, s.kind]), [['2026-09-25', 'auto'], ['2026-09-27', 'excluded_date'], ['2026-09-28', 'excluded_slot']]);

  // Pi が死んでいる(または dry-run で active=false)→ 対象期間も通知。除外日・除外枠は通知しない
  for (const dead of [{ ...state, alive: false }, { ...state, active: false }]) {
    const d = splitForNotification(slots, { today: TODAY, autoState: dead });
    assert.equal(d.piAlive, false);
    assert.deepEqual(d.notify.map((s) => s.date), ['2026-09-16', '2026-09-25']);
  }
  // Worker に繋がらない(null)→ 全部通知(安全側)
  const u = splitForNotification(slots, { today: TODAY, autoState: null });
  assert.equal(u.notify.length, 4);
  assert.equal(u.piAlive, false);
});

test('その日の終わりの時刻(JST 23:59:59 の unix 秒)', () => {
  assert.equal(jstEndOfDaySec('2026-09-14'), Math.floor(Date.parse('2026-09-14T14:59:59Z') / 1000));
});

// JST の時刻 → unix ミリ秒(2026-09-14 基準)
const jst = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+09:00`);

test('締切: 利用日 = 今日+4 日は 23:35 以降は対象外(deadline)。23:34 は対象。+5 日には締切なし。日付が変わると +3 日 = ペナルティ', () => {
  assert.equal(AUTO_BOOKING.LAST_DAY_DEADLINE, '23:35');
  const s4 = slot('猿江恩賜公園', '2026-09-18', '19:00-21:00'); // 今日 9/14 の +4 日
  const s5 = slot('猿江恩賜公園', '2026-09-19', '09:00-11:00');
  assert.equal(classifySlot(s4, { now: jst('2026-09-14', '23:34') }).kind, 'auto');
  assert.equal(classifySlot(s4, { now: jst('2026-09-14', '23:35') }).kind, 'deadline');
  assert.equal(classifySlot(s4, { now: jst('2026-09-14', '23:59') }).kind, 'deadline');
  assert.equal(classifySlot(s4, { now: jst('2026-09-15', '00:01') }).kind, 'penalty', '日付が変わって +3 日');
  assert.equal(classifySlot(s5, { now: jst('2026-09-14', '23:59') }).kind, 'auto', '+5 日には締切なし');
  assert.equal(classifySlot(s5, { now: jst('2026-09-15', '00:01') }).kind, 'auto', '翌日には +4 日で、まだ 00:01 なので対象');
  assert.equal(isPastLastDayDeadline('2026-09-18', jst('2026-09-14', '23:35')), true);
  assert.equal(isPastLastDayDeadline('2026-09-18', jst('2026-09-14', '23:34')), false);
  assert.equal(isPastLastDayDeadline('2026-09-19', jst('2026-09-14', '23:59')), false);
  // now を渡さないときは today で判定(締切は実時刻)
  assert.equal(classifySlot(s4, { today: TODAY, now: jst('2026-09-14', '10:00') }).kind, 'auto');
});

test('通知の振り分け: 締切後の +4 日の枠は Pi が生きていても通知する(Pi は予約しない)', () => {
  const state = { alive: true, active: true, dates: [], slots: [] };
  const s4 = slot('猿江恩賜公園', '2026-09-18', '19:00-21:00');
  assert.deepEqual(splitForNotification([s4], { now: jst('2026-09-14', '23:34'), autoState: state }).notify, []);
  assert.deepEqual(splitForNotification([s4], { now: jst('2026-09-14', '23:40'), autoState: state }).notify, [s4]);
  const plan = planAutoBooking([s4], { now: jst('2026-09-14', '23:40'), exclusions: { dates: [], slots: [] } });
  assert.equal(plan.byDate.size, 0);
  assert.equal(plan.skipped[0].kind, 'deadline');
});

test('空き通知カード: ペナルティ期間(今日+3 日以内)の日には「⚠ 取消にペナルティ」が付き、それ以降には付かない', () => {
  const today = jstTodayIso();
  const near = addDaysIso(today, 2);
  const far = addDaysIso(today, 10);
  const m = buildFlexMessage([slot('猿江恩賜公園', near, '19:00-21:00'), slot('猿江恩賜公園', far, '19:00-21:00')]);
  const json = JSON.stringify(m.contents);
  assert.equal((json.match(/⚠ 取消にペナルティ/g) || []).length, 1, '近い日だけ');
  const text = formatMessage([slot('猿江恩賜公園', near, '19:00-21:00'), slot('猿江恩賜公園', far, '19:00-21:00')]);
  const lines = text.split('\n').filter((l) => l.startsWith('📅'));
  assert.match(lines[0], /取消にペナルティ/);
  assert.doesNotMatch(lines[1], /取消にペナルティ/);
});

test('通知の振り分け: LINE の「つうちおふ」(notifyEnabled=false)なら空き通知は全部止める', () => {
  const slots = [slot('猿江恩賜公園', '2026-09-16', '19:00-21:00'), slot('猿江恩賜公園', '2026-09-25', '19:00-21:00')];
  const r = splitForNotification(slots, { today: TODAY, autoState: { alive: false, active: false, dates: [], slots: [], notifyEnabled: false } });
  assert.deepEqual(r.notify, []);
  assert.deepEqual(r.suppressed.map((s) => s.kind), ['notify_off', 'notify_off']);
  const on = splitForNotification(slots, { today: TODAY, autoState: { alive: false, active: false, dates: [], slots: [], notifyEnabled: true } });
  assert.equal(on.notify.length, 2);
});

test('隣接の判定(2026-09-24): 時間が重なる予定は場所を問わず見送り。接する予定は別の公園なら見送り、同じ公園なら問題なし。離れている・別の日は問題なし', () => {
  const cand = { park: '1040', date: '2026-09-27', startHour: 13 }; // 猿江 13:00-15:00
  // 直前(11-13)に別の公園の都の予約
  const before = findPlaceConflict(cand, [{ date: '2026-09-27', start: '11:00', end: '13:00', facility: '亀戸中央公園' }]);
  assert.equal(before?.relation, 'before');
  assert.match(before.reason, /直前に別の場所の予約/);
  // 直後(15-17)に別の公園のテニスベアの予定(公園コード付き)
  const after = findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '15:00', end: '17:00', park: '1160', facility: '大島小松川公園Ａ' }]);
  assert.equal(after?.relation, 'after');
  assert.match(after.reason, /直後に別の場所のテニスベアの予定/);
  // 時間が重なる(14-16)別の場所(都営以外 = 公園が分からない)
  const overlap = findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '14:00', end: '16:00', park: null, facility: '有明テニスの森' }]);
  assert.equal(overlap?.relation, 'overlap');
  // overlapOnly(追加枠。2026-11-03): 接する別の場所の予定は見ず、重なる予定だけ見送り
  assert.equal(findPlaceConflict(cand, [{ date: '2026-09-27', start: '11:00', end: '13:00', facility: '亀戸中央公園' }], { overlapOnly: true }), null);
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '14:00', end: '16:00', park: null, facility: '有明テニスの森' }], { overlapOnly: true })?.relation, 'overlap');
  assert.match(overlap.reason, /時間が重なるテニスベアの予定/);
  // 時間が重なるなら同じ公園でも見送り(同時に 2 面はできない)
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '13:00', end: '15:00', park: '1040', facility: '猿江恩賜公園' }])?.relation, 'overlap');
  assert.equal(findPlaceConflict(cand, [{ date: '2026-09-27', start: '13:00', end: '15:00', facility: '猿江恩賜公園' }])?.relation, 'overlap');
  // 接するだけなら同じ公園は問題なし
  assert.equal(findPlaceConflict(cand, [{ date: '2026-09-27', start: '11:00', end: '13:00', facility: '猿江恩賜公園' }]), null);
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '15:00', end: '17:00', park: '1040', facility: '猿江恩賜公園' }]), null);
  // 離れている(9-11 と 13-15 の間に 2 時間)・別の日 は問題なし
  assert.equal(findPlaceConflict(cand, [{ date: '2026-09-27', start: '09:00', end: '11:00', facility: '亀戸中央公園' }]), null);
  assert.equal(findPlaceConflict(cand, [{ date: '2026-09-28', start: '11:00', end: '13:00', facility: '亀戸中央公園' }]), null);
  // 終了時刻が無いテニスベアの予定は 2 時間と仮定(11:00 開始 → 13:00 終了 = 接する)。11:30 開始なら 13:30 終了で重なる
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '11:00', end: '', park: null, facility: 'どこか' }])?.relation, 'before');
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '11:30', end: '', park: null, facility: 'どこか' }])?.relation, 'overlap');
  // 間の空きの許容(既定 0 分): 12:30 終了なら 30 分空くので問題なし。gapMinutes を 30 にすれば見送り
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '10:30', end: '12:30', park: null, facility: 'どこか' }]), null);
  assert.equal(findPlaceConflict(cand, [{ source: 'tennisbear', date: '2026-09-27', start: '10:30', end: '12:30', park: null, facility: 'どこか' }], { gapMinutes: 30 })?.relation, 'before');
  assert.equal(AUTO_BOOKING.ADJACENT_GAP_MINUTES, 0);
  // 空き枠の形(facility + time)の候補でも判定できる
  assert.equal(findPlaceConflict(slot('猿江恩賜公園', '2026-09-27', '13:00-15:00'), [{ date: '2026-09-27', start: '15:00', end: '17:00', facility: '亀戸中央公園' }])?.relation, 'after');
});

test('空き通知の絞り込み(2026-09-27): A・B の予定と時間が重なる枠は通知しない。接する枠は別の公園なら通知せず、同じ公園なら通知。予定が取れなければ全部通知', () => {
  const slots = [
    slot('猿江恩賜公園', '2026-09-27', '13:00-15:00'), // A の都の予約(猿江 13-15)と重なる → 通知しない
    slot('亀戸中央公園', '2026-09-27', '15:00-17:00'), // A の予約(猿江 13-15)の直後で別の公園 → 通知しない
    slot('猿江恩賜公園', '2026-09-27', '15:00-17:00'), // 同じ公園に接しているだけ → 通知する
    slot('大島小松川公園', '2026-09-27', '09:00-11:00'), // 離れている → 通知する
    slot('亀戸中央公園', '2026-09-28', '19:00-21:00'), // B のテニスベアの予定(別の場所 18-20)と重なる → 通知しない
    slot('大島小松川公園', '2026-09-29', '11:00-13:00'), // 予定なしの日 → 通知する
  ];
  const plans = [
    { person: 'A', label: '太郎', source: 'site', date: '2026-09-27', start: '13:00', end: '15:00', park: '1040', facility: '猿江恩賜公園' },
    { person: 'B', label: '花子', source: 'tennisbear', date: '2026-09-28', start: '18:00', end: '20:00', park: null, facility: '有明テニスの森' },
  ];
  const r = filterPlaceConflicts(slots, plans);
  assert.deepEqual(r.notify.map((s) => `${s.date} ${s.time} ${s.facility}`), [
    '2026-09-27 15:00-17:00 猿江恩賜公園',
    '2026-09-27 09:00-11:00 大島小松川公園',
    '2026-09-29 11:00-13:00 大島小松川公園',
  ]);
  assert.deepEqual(r.suppressed.map((s) => [s.slot.date, s.slot.facility, s.kind]), [
    ['2026-09-27', '猿江恩賜公園', 'conflict'],
    ['2026-09-27', '亀戸中央公園', 'conflict'],
    ['2026-09-28', '亀戸中央公園', 'conflict'],
  ]);
  // 理由には誰の予定かが入る(呼び名付き)
  assert.match(r.suppressed[0].reason, /^時間が重なる太郎の予約がある\(13:00-15:00 猿江恩賜公園\)/);
  assert.match(r.suppressed[1].reason, /^直前に別の場所の太郎の予約がある/);
  assert.match(r.suppressed[2].reason, /^時間が重なる花子のテニスベアの予定がある\(18:00-20:00 有明テニスの森\)/);
  // 予定が取れなかった(null / undefined)→ 何も落とさない。予定が 0 件でも同じ
  assert.equal(filterPlaceConflicts(slots, null).notify.length, 6);
  assert.equal(filterPlaceConflicts(slots, undefined).suppressed.length, 0);
  assert.equal(filterPlaceConflicts(slots, []).notify.length, 6);
  // 呼び名が無い予定(Pi 側の形)では従来どおりの文言
  assert.match(findPlaceConflictReason(slots[0], [{ date: '2026-09-27', start: '13:00', end: '15:00', facility: '猿江恩賜公園' }]), /^時間が重なる予約がある/);
  function findPlaceConflictReason(s, p) {
    return findPlaceConflict(s, p).reason;
  }
});

test('追加枠(2026-10-25。11-03 までは「対象に追加した枠」): allowSlots の枠はペナルティ期間・締切後・除外日でも auto。除外枠だけ優先。掃除で始まった枠は落ちる', () => {
  const ex = {
    dates: ['2026-09-20'],
    slots: [{ park: '1040', date: '2026-09-17', start: '19:00' }],
    allowSlots: [
      { park: '1040', date: '2026-09-17', start: '09:00' }, // +3 日(ペナルティ期間)
      { park: '1040', date: '2026-09-17', start: '19:00' }, // 除外枠と同じ(安全側の確認用)
      { park: '1160', date: '2026-09-18', start: '09:00' }, // +4 日(締切の確認用)
      { park: '1160', date: '2026-09-20', start: '09:00' }, // 除外日の枠
    ],
  };
  // 9/17(+3 日)の 9:00 は allowSlots にあるので対象。reason でペナルティ期間だと分かる。同じ日の別の枠は従来どおり penalty
  const c = classifySlot(slot('猿江恩賜公園', '2026-09-17', '09:00-11:00'), { today: TODAY, exclusions: ex });
  assert.equal(c.kind, 'auto');
  assert.match(c.reason, /追加枠.*ペナルティ/);
  assert.equal(c.allowed, true, 'Pi が 1 日の上限・場所の判定を掛けないための印(2026-11-03)');
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-18', '09:00-11:00'), { today: TODAY, exclusions: ex }).allowed, undefined, '普段の枠には付かない');
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-17', '11:00-13:00'), { today: TODAY, exclusions: ex }).kind, 'penalty');
  // 除外枠と両方に入っていたら除外枠が勝つ(Worker 側で両立しないようにしているが、安全側)
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-17', '19:00-21:00'), { today: TODAY, exclusions: ex }).kind, 'excluded_slot');
  // 除外日でも、追加した枠は auto(その日は除外でもこの枠だけは取る)。同じ日の別の枠は excluded_date
  const d = classifySlot(slot('大島小松川公園', '2026-09-20', '09:00-11:00'), { today: TODAY, exclusions: ex });
  assert.equal(d.kind, 'auto');
  assert.match(d.reason, /追加枠/);
  assert.doesNotMatch(d.reason, /ペナルティ/);
  assert.equal(classifySlot(slot('大島小松川公園', '2026-09-20', '11:00-13:00'), { today: TODAY, exclusions: ex }).kind, 'excluded_date');
  // +4 日の 23:35 以降(締切後)でも追加した枠は auto
  const late = Date.parse('2026-09-14T14:40:00Z'); // JST 9/14 23:40
  assert.equal(classifySlot(slot('大島小松川公園', '2026-09-18', '09:00-11:00'), { now: late, exclusions: ex }).kind, 'auto');
  assert.equal(classifySlot(slot('大島小松川公園', '2026-09-18', '11:00-13:00'), { now: late, exclusions: ex }).kind, 'deadline');
  // allowSlots が無い古い形の一覧でも動く(日単位だった allowDates は見ない)
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-17', '09:00-11:00'), { today: TODAY, exclusions: { dates: [], slots: [] } }).kind, 'penalty');
  assert.equal(classifySlot(slot('猿江恩賜公園', '2026-09-17', '09:00-11:00'), { today: TODAY, exclusions: { dates: [], slots: [], allowDates: ['2026-09-17'] } }).kind, 'penalty');

  // 計画: 予約者も付く(9/17 は木曜 → B)。追加した枠だけが候補になる
  const { byDate, skipped } = planAutoBooking(
    [slot('猿江恩賜公園', '2026-09-17', '19:00-21:00'), slot('猿江恩賜公園', '2026-09-17', '09:00-11:00'), slot('猿江恩賜公園', '2026-09-17', '11:00-13:00')],
    { now: Date.parse('2026-09-14T01:00:00Z'), exclusions: ex },
  );
  assert.deepEqual([...byDate.keys()], ['2026-09-17']);
  assert.deepEqual(byDate.get('2026-09-17').map((c) => [c.startHour, c.person]), [[9, 'B']]);
  assert.deepEqual(skipped.map((s) => s.kind).sort(), ['excluded_slot', 'penalty']);

  // 通知の振り分け: Pi が生きていれば追加した枠は通知しない(Pi が予約する)。Pi が死んでいれば通知
  const state = { alive: true, active: true, dates: [], slots: [], allowSlots: [{ park: '1040', date: '2026-09-17', start: '09:00' }] };
  const slots = [slot('猿江恩賜公園', '2026-09-17', '09:00-11:00'), slot('猿江恩賜公園', '2026-09-17', '11:00-13:00')];
  assert.deepEqual(splitForNotification(slots, { today: TODAY, autoState: state }).notify.map((s) => s.time), ['11:00-13:00']);
  assert.deepEqual(splitForNotification(slots, { today: TODAY, autoState: { ...state, alive: false } }).notify.map((s) => s.time), ['09:00-11:00', '11:00-13:00']);
});

test('乗り換えで取り消す予約の選び方(2026-11-22): 優先順の低い公園・時間が重ならない・テニスベアと重ならない・残りと場所がぶつからない', () => {
  const D = '2026-09-27';
  const cand = { park: '1160', date: D, startHour: 13 }; // 大島 13:00-15:00
  const kameido17 = { date: D, start: '17:00', end: '19:00', park: '1050' };
  const sarue9 = { date: D, start: '09:00', end: '11:00', facility: '猿江恩賜公園' };
  assert.equal(pickUpgradeVictim(cand, [kameido17]), kameido17);
  assert.equal(pickUpgradeVictim(cand, [sarue9, kameido17]), kameido17, '優先順のいちばん低い公園を選ぶ');
  assert.equal(pickUpgradeVictim(cand, [{ date: D, start: '17:00', end: '19:00', park: '1160' }]), null, '同じ公園は乗り換えない');
  assert.equal(pickUpgradeVictim({ park: '1050', date: D, startHour: 13 }, [sarue9]), null, '候補の方が下位');
  assert.equal(pickUpgradeVictim(cand, [{ date: D, start: '13:00', end: '15:00', park: '1050' }]), null, '同じ時間は先に予約できない');
  assert.equal(pickUpgradeVictim(cand, [{ date: '2026-09-26', start: '17:00', end: '19:00', park: '1050' }]), null, '別の日');
  assert.equal(pickUpgradeVictim(cand, [{ date: D, start: '17:00', end: '19:00', park: null, facility: '有明テニスの森公園' }]), null, '公園が分からない予約は対象外');
  assert.equal(pickUpgradeVictim(cand, [kameido17], { protectedPlans: [{ source: 'tennisbear', date: D, start: '18:00', end: '' }] }), null, 'テニスベアの予定と重なる予約は取り消さない');
  assert.equal(pickUpgradeVictim(cand, [kameido17], { protectedPlans: [{ source: 'tennisbear', date: D, start: '09:00', end: '11:00' }] }), kameido17);
  // 残りの予約(猿江 11:00-13:00)が候補(大島 13:00)に接して別の公園 → 亀戸を取り消しても成り立たないので、猿江の方を取り消す
  const sarue11 = { date: D, start: '11:00', end: '13:00', park: '1040' };
  assert.equal(pickUpgradeVictim(cand, [sarue11, kameido17]), sarue11);
});

test('上限前の乗り換え(2026-11-30): pickConflictVictims は候補とぶつかる下位の予約を全部選ぶ。1 件でも取り消せなければ null', () => {
  const D = '2026-09-27';
  const cand = { park: '1160', date: D, startHour: 17 }; // 大島 17:00-19:00
  const kameido15 = { date: D, start: '15:00', end: '17:00', park: '1050' }; // 直前・別の公園
  const kiba19 = { date: D, start: '19:00', end: '21:00', park: '1060' }; // 直後・別の公園
  const sarue17 = { date: D, start: '17:00', end: '19:00', park: '1040' }; // 同じ時間
  const kameido9 = { date: D, start: '09:00', end: '11:00', park: '1050' }; // 離れている
  assert.deepEqual(pickConflictVictims(cand, []), [], 'ぶつかる予約なし');
  assert.deepEqual(pickConflictVictims(cand, [kameido9]), [], '離れた予約はぶつからない');
  assert.deepEqual(pickConflictVictims(cand, [kameido15, kiba19, kameido9]), [kameido15, kiba19], '前後 2 件とも選ぶ');
  assert.deepEqual(pickConflictVictims(cand, [sarue17]), [sarue17], '時間が重なる予約も選ぶ');
  assert.deepEqual(pickConflictVictims(cand, [{ date: D, start: '15:00', end: '17:00', park: '1160' }]), [], '同じ公園に接するだけならぶつからない');
  assert.equal(pickConflictVictims(cand, [{ date: D, start: '17:00', end: '19:00', park: '1160' }]), null, '同じ公園の同じ時間は取り消さない');
  assert.equal(pickConflictVictims({ park: '1040', date: D, startHour: 17 }, [kameido15, { date: D, start: '19:00', end: '21:00', park: '1160' }]), null, '上位の予約が 1 件でもぶつかれば乗り換えない');
  assert.equal(pickConflictVictims(cand, [{ date: D, start: '15:00', end: '17:00', facility: '都営以外' }]), null, '公園が分からない予約は取り消さない');
  const tb = [{ source: 'tennisbear', date: D, start: '19:00', end: '21:00' }];
  assert.equal(pickConflictVictims(cand, [kameido15, kiba19], { protectedPlans: tb }), null, 'テニスベアの予定がある予約は取り消さない');
  assert.deepEqual(pickConflictVictims(cand, [kameido15], { protectedPlans: tb }), [kameido15]);
});

test('照会を飛ばすか(2026-12-08): 「つうちおふ」中で Pi の自動予約が生きて動いているときだけ飛ばす。Pi が止まっている・状態が取れないときは照会する', () => {
  const base = { dates: [], slots: [] };
  assert.equal(shouldSkipPolling({ ...base, alive: true, active: true, notifyEnabled: false }), true);
  assert.equal(shouldSkipPolling({ ...base, alive: true, active: true, notifyEnabled: true }), false);
  assert.equal(shouldSkipPolling({ ...base, alive: true, active: true }), false); // 古い Worker(項目なし)は照会する
  assert.equal(shouldSkipPolling({ ...base, alive: false, active: false, notifyEnabled: false }), false); // Pi が止まっている → 受け皿として照会
  assert.equal(shouldSkipPolling({ ...base, alive: true, active: false, notifyEnabled: false }), false); // 自動予約が停止中
  assert.equal(shouldSkipPolling(null), false); // 状態が取れない
});
