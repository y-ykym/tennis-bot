// src/guard.ts(外から来た値の確認)と、それを使う読み込み口のテスト(2026-11-28 の TypeScript 化で足した確認)。
// 形の違う値を読んだときに「読めなかった・取れなかった」ときと同じ道へ流れることを確かめる
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorMessage, firstLine, isBookingPayload, isExclusionSlot, isLineMessages, isSlotArray, prop, readAutoStateData, readPendingList, str } from '../src/guard.ts';
import { createAutoState } from '../src/auto-state.ts';
import { createLineQueue } from '../src/line-queue.ts';
import { createMorningDigest } from '../src/morning-digest.ts';
import { createAutoRunner, createScraper } from '../src/auto-runner.ts';
import { createBookingQueue } from '../src/booking-queue.ts';
import { createCalendarSyncRequester } from '../src/calendar-sync-request.ts';
import { inPageFlow } from '../src/site-inpage.ts';
import { sign, verify } from '../src/token.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'booking-guard-'));

test('prop / str / errorMessage / firstLine: JavaScript のときと同じ読み方・見え方', () => {
  assert.equal(prop({ a: 1 }, 'a'), 1);
  assert.equal(prop(null, 'a'), undefined);
  assert.equal(prop('text', 'a'), undefined);
  assert.equal(prop([10], '0'), 10);
  assert.equal(str(null), 'null');
  assert.equal(str(12), '12');
  assert.equal(errorMessage(new Error('だめ')), 'だめ');
  assert.equal(errorMessage({ message: 'x' }), 'x');
  assert.equal(errorMessage('文字列を throw'), 'undefined'); // `${e.message}` と同じ
  assert.equal(errorMessage(null), 'undefined');
  assert.equal(firstLine('1 行目\n2 行目'), '1 行目');
  assert.equal(firstLine(''), '');
});

test('readAutoStateData: 正しい状態はそのまま通す(知らない項目も残す)', () => {
  const data = {
    known: ['1040|2026-12-01|19:00'],
    attempted: { '1040|2026-12-01|19:00': { status: 'success', at: 100, errors: 0 }, old: { status: 'taken', at: 50 } },
    own: [{ key: '1040|2026-12-01|19:00', person: 'A', id: '2026000123', date: '2026-12-01', start: '19:00', end: '21:00', park: '1040', facility: '猿江恩賜公園', at: 100 }],
    seen: { '1040|2026-12-01|19:00': { key: '1040|2026-12-01|19:00', at: 90, facility: '猿江恩賜公園', date: '2026-12-01', time: '19:00-21:00', baseline: false } },
    updatedAt: 123,
    extra: { kept: true },
  };
  assert.deepEqual(readAutoStateData(structuredClone(data)), data);
});

test('readAutoStateData: オブジェクトでなければ null、形の違う項目は空に、形の違う 1 件は捨てる', () => {
  assert.equal(readAutoStateData(null), null);
  assert.equal(readAutoStateData('text'), null);
  assert.equal(readAutoStateData(5), null);
  const out = readAutoStateData({
    known: ['a', 1, null, 'b'],
    attempted: { ok: { status: 'error', at: 1, errors: 2 }, noAt: { status: 'error' }, text: 'x', badErrors: { status: 'error', at: 1, errors: 'x' } },
    own: [{ key: 'k', date: '2026-12-01' }, { key: 'k2' }, 'x', null, { key: 'k3', date: '2026-12-02', person: 5 }],
    seen: 'broken',
    updatedAt: '123',
  });
  assert.deepEqual(out, { known: ['a', 'b'], attempted: { ok: { status: 'error', at: 1, errors: 2 } }, own: [{ key: 'k', date: '2026-12-01' }], seen: {}, updatedAt: null });
  // 項目が無いだけなら既定(空)
  assert.deepEqual(readAutoStateData({}), { known: [], attempted: {}, own: [], seen: {}, updatedAt: null });
});

test('auto-state: 壊れた項目のある状態ファイルでも起動でき、読めた分は使う', () => {
  const file = path.join(tmp(), 'auto-state.json');
  const now = () => 1_000_000;
  fs.writeFileSync(file, JSON.stringify({ known: ['k1', 7], attempted: { k1: { status: 'success', at: 999_000, errors: 0 }, k2: 'x', k3: { status: 'running', at: 999_000 } }, own: [{ key: 'k1', date: '2099-01-01', person: 'A' }, 3], seen: null, updatedAt: 999_500 }));
  const state = createAutoState({ file, now });
  assert.equal(state.needsBaseline(), false); // updatedAt が新しいので、既知の枠は引き継ぐ
  assert.deepEqual([...state.knownKeys()], ['k1']);
  assert.equal(state.attemptStatus('k1'), 'success');
  assert.equal(state.attemptStatus('k2'), null);
  assert.equal(state.attemptStatus('k3'), null); // 実行中だった試行は起動時に消す(従来どおり)
  assert.deepEqual(state.own(), [{ key: 'k1', date: '2099-01-01', person: 'A' }]);
  assert.equal(state.seenInfo('k1'), null);
});

test('auto-state: 配列や文字列だけのファイルは「壊れている」と同じくまっさら', () => {
  for (const body of ['"text"', '5', 'null', '{ こわれた']) {
    const file = path.join(tmp(), 'auto-state.json');
    fs.writeFileSync(file, body);
    const state = createAutoState({ file, now: () => 1 });
    assert.equal(state.needsBaseline(), true);
    assert.deepEqual(state.snapshot(), { known: [], attempted: {}, own: [], seen: {}, updatedAt: null });
  }
});

test('readPendingList: 配列でなければ空、{ at, what } の無い 1 件は捨てる。message の中身はここでは見ない', () => {
  assert.deepEqual(readPendingList({ at: 1 }), []);
  assert.deepEqual(readPendingList(null), []);
  const ok = { at: 1, what: '結果カード', message: { type: 'flex' } };
  assert.deepEqual(readPendingList([ok, { what: 'x' }, 'text', null, { at: '1', what: 'x' }, { at: 2, what: 'y', message: 123 }]), [ok, { at: 2, what: 'y', message: 123 }]);
});

test('line-queue: 持ち越しファイルの形の違う 1 件は捨て、正しい分は再送する', async () => {
  const file = path.join(tmp(), 'pending-line.json');
  fs.writeFileSync(file, JSON.stringify([{ at: 1000, what: '結果カード', message: { type: 'text', text: 'a' } }, { broken: true }, 'x']));
  const sent = [];
  const q = createLineQueue({ file, push: async (m) => void sent.push(m), now: () => 2000 });
  assert.equal(q.pending(), 1);
  assert.deepEqual(await q.flush(), { sent: 1, kept: 0, dropped: 0 });
  assert.deepEqual(sent, [{ type: 'text', text: 'a' }]);
  assert.equal(fs.existsSync(file), false);
});

test('morning-digest: 溜めたファイルが配列でなければ「何も溜まっていない」扱い', async () => {
  const file = path.join(tmp(), 'pending-morning.json');
  fs.writeFileSync(file, JSON.stringify({ at: 1 }));
  const sent = [];
  const noon = Date.UTC(2026, 10, 28, 3, 0, 0); // 12:00 JST
  const d = createMorningDigest({ file, send: async (m) => void sent.push(m), now: () => noon, timers: { setTimeout: () => 1, clearTimeout: () => {} } });
  assert.deepEqual(d.status(), { held: 0, nextFlushAt: null });
  assert.equal(await d.flush(), 0);
  assert.deepEqual(sent, []);
});

test('isLineMessages: type を持つオブジェクトか、その配列だけ通す', () => {
  assert.equal(isLineMessages({ type: 'flex', altText: 'x', contents: {} }), true);
  assert.equal(isLineMessages([{ type: 'text', text: 'a' }, { type: 'flex' }]), true);
  assert.equal(isLineMessages([]), true);
  assert.equal(isLineMessages(null), false);
  assert.equal(isLineMessages('text'), false);
  assert.equal(isLineMessages({ text: 'type が無い' }), false);
  assert.equal(isLineMessages([{ type: 'text' }, 5]), false);
});

test('isBookingPayload: 公園・日付が文字列、開始時刻が数値か文字列のときだけ通す', () => {
  assert.equal(isBookingPayload({ park: '1040', date: '2026-12-01', startHour: 19, people: 2, person: 'A', exp: 1 }), true);
  assert.equal(isBookingPayload({ park: '1040', date: '2026-12-01', startHour: '19' }), true);
  assert.equal(isBookingPayload({ park: 1040, date: '2026-12-01', startHour: 19 }), false);
  assert.equal(isBookingPayload({ park: '1040', startHour: 19 }), false);
  assert.equal(isBookingPayload({ park: '1040', date: '2026-12-01' }), false);
  assert.equal(isBookingPayload([]), false);
  assert.equal(isBookingPayload(null), false);
});

test('token.verify: 署名が合えば中身をそのまま返す(項目の型は見ない)。配列の中身も従来どおり通す', () => {
  const secret = 'test-secret';
  assert.deepEqual(verify(sign({ park: 1040, date: null }, secret), secret), { park: 1040, date: null });
  assert.deepEqual(verify(sign([1, 2], secret), secret), [1, 2]);
  assert.equal(verify(sign('text', secret), secret), null);
  // 署名が合っていても、予約に使える形でなければ server は無効なトークンとして扱う(isBookingPayload)
  assert.equal(isBookingPayload(verify(sign({ park: 1040, date: null }, secret), secret)), false);
});

test('isExclusionSlot / isSlotArray', () => {
  assert.equal(isExclusionSlot({ park: '1040', date: '2026-12-01', start: '19:00', end: '21:00', reason: 'cancel', at: 5 }), true);
  assert.equal(isExclusionSlot({ date: '2026-12-01', at: 'text でも通す(使う所で数値かどうかを見る)' }), true);
  assert.equal(isExclusionSlot({ park: '1040' }), false);
  assert.equal(isExclusionSlot({ date: '2026-12-01', end: 21 }), false);
  assert.equal(isExclusionSlot(null), false);
  assert.equal(isSlotArray([{ facility: '猿江恩賜公園', date: '2026-12-01', time: '19:00-21:00', count: 1 }]), true);
  assert.equal(isSlotArray([{ facility: '猿江恩賜公園', date: '2026-12-01', time: '19:00-21:00' }]), false);
  assert.equal(isSlotArray({}), false);
});

test('createScraper: MOCK_SLOTS_FILE の中身が空き枠の一覧でなければ例外(= 空き照会の失敗)', async () => {
  const dir = tmp();
  const good = path.join(dir, 'good.json');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(good, JSON.stringify([{ facility: '猿江恩賜公園', date: '2026-12-01', time: '19:00-21:00', count: 1 }]));
  fs.writeFileSync(bad, JSON.stringify({ slots: [] }));
  assert.equal((await createScraper({ mockFile: good })()).length, 1);
  await assert.rejects(createScraper({ mockFile: bad })(), /空き枠の一覧の形ではありません/);
});

// 自動予約の最小の組み立て(Worker の合図の応答だけ差し替える)
function runnerWith(heartbeat, logs) {
  const file = path.join(tmp(), 'auto-state.json');
  return createAutoRunner({
    mode: 'on',
    scrape: async () => [],
    queue: createBookingQueue(),
    state: createAutoState({ file }),
    worker: { heartbeat, addExcludedSlots: async () => {} },
    book: async () => ({ status: 'error' }),
    credentialsFor: () => null,
    log: (m) => logs.push(m),
  });
}

test('auto-runner: Worker の合図の応答の除外一覧が約束の形なら受け取る(at・reason など余分な項目は残す)', async () => {
  const logs = [];
  const slot = { park: '1040', date: '2026-12-01', start: '19:00', end: '21:00', facility: '猿江恩賜公園', reason: 'cancel', at: 5 };
  const runner = runnerWith(async () => ({ enabled: false, notifyEnabled: false, dates: ['2026-12-02'], slots: [slot], allowSlots: [{ park: '1160', date: '2026-12-03', start: '13:00' }] }), logs);
  await runner.tick();
  assert.deepEqual(runner.exclusions().dates, ['2026-12-02']);
  assert.deepEqual(runner.exclusions().slots, [slot]);
  assert.equal(runner.exclusions().allowSlots.length, 1);
  assert.equal(runner.remoteEnabled(), false);
  assert.equal(runner.remoteNotify(), false);
});

test('auto-runner: 除外一覧の中身の形が違えば、Worker に繋がらなかったときと同じ扱い(除外一覧は更新しない)', async () => {
  for (const bad of [{ dates: [1], slots: [] }, { dates: [], slots: [null] }, { dates: [], slots: [{ park: '1040' }] }, { dates: [], slots: [], allowSlots: ['x'] }]) {
    const logs = [];
    const runner = runnerWith(async () => bad, logs);
    await runner.tick();
    assert.equal(runner.exclusions(), null);
    assert.ok(logs.some((m) => m.includes('Worker への合図に失敗') && m.includes('除外一覧の形が想定外')), JSON.stringify(logs));
  }
});

test('auto-runner: 応答に除外一覧が無い(配列でない)ときは、従来どおり黙って読み飛ばす。スイッチの型が違えば無視する', async () => {
  for (const res of [null, 'text', {}, { dates: 'x', slots: [] }, { enabled: 'no', notifyEnabled: 0 }]) {
    const logs = [];
    const runner = runnerWith(async () => res, logs);
    await runner.tick();
    assert.equal(runner.exclusions(), null);
    assert.equal(runner.remoteEnabled(), true);
    assert.equal(runner.remoteNotify(), true);
    assert.ok(!logs.some((m) => m.includes('Worker への合図に失敗')), JSON.stringify(logs));
  }
});

test('calendar-sync-request: Worker の応答がどんな形でも落ちない(読めない項目は「-」)', async () => {
  for (const res of [null, 'text', 5, { A: null }, { A: 'x' }, { A: { inserted: 1 } }]) {
    const logs = [];
    const request = createCalendarSyncRequester({ trigger: async () => res, log: (m) => logs.push(m), timers: { setTimeout: () => 1, clearTimeout: () => {} } });
    await request('A', 'booked');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /追加 (1|-) \/ 更新 - \/ 削除 -/);
  }
});

// ブラウザの中で動く関数(inPageFlow)が、サイトの JSON の形違いを error として返すこと
function fakeSite({ weekJson, selectJson }) {
  const enc = (s) => new TextEncoder().encode(s).buffer; // テストの本文は ASCII だけなので Shift_JIS でも同じバイト列
  const hidden = (o) => Object.entries(o).map(([k, v]) => `<input type="hidden" name="${k}" value="${v}">`).join('');
  return async (url) => {
    let body = '';
    if (url.includes('rsvWTransUserLoginAction')) body = `<!-- pawab2100.jsp -->${hidden({ loginJKey: 'k' })}`;
    else if (url.includes('rsvWUserAttestationLoginAction')) body = '<!-- pawab2000.jsp --> gRsvWTransUserAttestationEndAction);';
    else if (url.includes('rsvWOpeInstSrchVacantAction')) body = `<!-- prwrc2000.jsp -->${hidden({ selectBldCd: '1040', selectInstCd: '10400010', selectBldName: 'Sarue' })}`;
    else if (url.includes('rsvWOpeInstSrchVacantAjaxAction')) body = weekJson;
    else if (url.includes('rsvWOpeInstReservAjaxAction')) body = selectJson;
    return { status: 200, type: 'basic', arrayBuffer: async () => enc(body) };
  };
}
const flowArgs = { slot: { park: '1040', date: '2026-12-01', startHour: 19 }, credentials: { userId: '12345678', password: 'pw' } };
// 面数と時間帯番号を渡すと週データは取らない(自動予約と同じ)。枠の選択の応答だけを確かめるのに使う
const flowArgsNoWeek = { ...flowArgs, slot: { ...flowArgs.slot, vacant: 1, tzoneNo: '60' } };

test('site-inpage: 週データの形が違う(null・result が配列でない・行が壊れている)ときは error', async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  for (const weekJson of ['null', '{"result":"x"}', '{"result":{}}', '[]', '"text"']) {
    globalThis.fetch = fakeSite({ weekJson, selectJson: '{"selectNum":1}' });
    const r = await inPageFlow(flowArgs);
    assert.equal(r.ok, false, weekJson);
    assert.equal(r.status, 'error', weekJson);
  }
  // 壊れた行・枠に当たったら、そこで error(飛ばして先へ進まない。書き換え前も例外 → error だった)
  for (const weekJson of ['{"result":[null]}', '{"result":[{"timeResult":[null]}]}', '{"result":[{"timeResult":{}}]}']) {
    globalThis.fetch = fakeSite({ weekJson, selectJson: '{"selectNum":1}' });
    const r = await inPageFlow(flowArgs);
    assert.equal(r.status, 'error', weekJson);
    assert.match(r.message, /週データの形が想定外/, weekJson);
  }
  // 数値や文字列の行・枠は、書き換え前と同じく読み飛ばして「対象の枠が無い」error
  globalThis.fetch = fakeSite({ weekJson: '{"result":[5,{"timeResult":"x"},{"timeResult":["y",7]}]}', selectJson: '{"selectNum":1}' });
  const r = await inPageFlow(flowArgs);
  assert.equal(r.status, 'error');
  assert.match(r.message, /週データにありません/);
});

test('site-inpage: 枠の選択の応答の形が違う(null・配列・文字列)ときは error、正しければ進む', async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  for (const selectJson of ['null', '[1]', '"1"', '{}']) {
    globalThis.fetch = fakeSite({ weekJson: 'null', selectJson });
    const r = await inPageFlow(flowArgsNoWeek);
    assert.equal(r.ok, false, selectJson);
    assert.equal(r.status, 'error', selectJson);
    assert.match(r.message, /枠の選択が反映されませんでした/);
  }
  globalThis.fetch = fakeSite({ weekJson: 'null', selectJson: '{"selectNum":1,"selectState":1}' });
  const ok = await inPageFlow(flowArgsNoWeek);
  assert.equal(ok.ok, true);
  assert.equal(ok.vacant, 1);
  assert.equal(ok.applyFields.selectSize, '1');
});
