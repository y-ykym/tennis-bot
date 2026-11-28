// lib/guard.ts(外から来た値の中身を確かめる関数)と、それを使う lib/auto-client.ts の応答の確認のテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toError, isRecord, isSlot, isSlotRef, isPlan, isExclusions, isAutoState, isPlansResponse, isTennisbearPlansResponse, isCancelResponse, isCancelLineResponse } from '../lib/guard.ts';
import { fetchAutoState, sendHeartbeat, fetchPlans, fetchPlansOrThrow, fetchTennisbearPlans, cancelReservationViaWorker } from '../lib/auto-client.ts';

test('toError: Error はそのまま返す(目印も付いたまま)。Error でない値は Error に包む', () => {
  const e = Object.assign(new Error('x'), { siteNotice: true });
  assert.equal(toError(e), e);
  assert.equal(toError(e).siteNotice, true);
  assert.equal(toError('文字列').message, '文字列');
  const wrapped = toError({ code: 1 });
  assert.ok(wrapped instanceof Error);
  assert.deepEqual(wrapped.cause, { code: 1 });
  // 通信の打ち切り(AbortSignal.timeout)で投げられる値も Error として扱える
  assert.equal(toError(new DOMException('timeout', 'TimeoutError')).name, 'TimeoutError');
});

test('isRecord: ふつうのオブジェクトだけ true', () => {
  assert.equal(isRecord({}), true);
  for (const v of [null, undefined, [], 'a', 1, true]) assert.equal(isRecord(v), false);
});

test('isSlot / isSlotRef: 必要な項目の型を確かめる。余分な項目は通す', () => {
  assert.equal(isSlot({ facility: '猿江恩賜公園', date: '2026-12-05', time: '09:00-11:00', count: 1, extra: 'x' }), true);
  assert.equal(isSlot({ facility: '猿江恩賜公園', date: '2026-12-05', time: '09:00-11:00' }), false, '面数が無い');
  assert.equal(isSlot({ facility: '猿江恩賜公園', date: 20261205, time: '09:00-11:00', count: 1 }), false, '日付が数値');
  // Worker が保存している除外枠の形(reason・at は余分な項目)
  assert.equal(isSlotRef({ park: '1040', date: '2026-12-05', start: '09:00', end: '11:00', facility: '猿江恩賜公園', reason: 'cancel', at: 1 }), true);
  assert.equal(isSlotRef({ park: null, date: '2026-12-05' }), true, 'null は「無い」と同じ扱い');
  assert.equal(isSlotRef({ park: '1040', start: '09:00' }), false, '日付が無い');
  assert.equal(isSlotRef({ park: 1040, date: '2026-12-05' }), false, '公園コードが数値');
});

test('isPlan: 公園が分からない予定(park: null)・日付が読めなかった予定も通す。型が違う項目は通さない', () => {
  assert.equal(isPlan({ source: 'tennisbear', date: '2026-12-05', start: '09:00', end: '', park: null, facility: '' }), true);
  assert.equal(isPlan({ source: 'tennisbear', end: '', park: null, facility: '' }), true);
  assert.equal(isPlan({ date: '2026-12-05', start: 900 }), false);
  assert.equal(isPlan('2026-12-05'), false);
});

test('Worker の応答の形: 余分な項目は通す。配列であるべき項目が違う型なら通さない', () => {
  const ex = { dates: ['2026-12-06'], slots: [{ park: '1040', date: '2026-12-05', start: '09:00' }], allowSlots: [] };
  assert.equal(isExclusions(ex), true);
  assert.equal(isExclusions({}), true, '項目が無いのは空と同じ');
  assert.equal(isExclusions({ ...ex, dates: '2026-12-06' }), false);
  assert.equal(isExclusions({ ...ex, slots: [{ start: '09:00' }] }), false);
  assert.equal(isAutoState({ ...ex, registered: true, alive: true, active: true, mode: 'on', lastSeenAt: 1, enabled: true, notifyEnabled: true }), true);
  assert.equal(isAutoState({ ...ex, alive: 'yes' }), false);
  assert.equal(isPlansResponse({ plans: null, failed: ['取得の配線が無い'] }), true);
  assert.equal(isPlansResponse({ plans: [{ date: '2026-12-05', start: '09:00' }], failed: [] }), true);
  assert.equal(isPlansResponse({ plans: 'x' }), false);
  assert.equal(isTennisbearPlansResponse({ person: 'A', configured: false, events: [] }), true);
  assert.equal(isTennisbearPlansResponse({ configured: true, events: [1] }), false);
  assert.equal(isCancelResponse({ status: 'success', reservation: { id: 'x' } }), true);
  assert.equal(isCancelResponse({}), false);
  assert.equal(isCancelLineResponse({ status: 'success', reply: null }), true);
  assert.equal(isCancelLineResponse({ status: 'success', reply: 'x' }), false);
});

// fetch を差し替えて、Worker が body を返したことにする
async function withFetch(body, fn, { status = 200 } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => (status === 204 ? new Response(null, { status }) : Response.json(body, { status }));
  const realLog = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
    console.log = realLog;
  }
}

test('auto-client: 形どおりの応答は、余分な項目も含めてそのまま返す', async () => {
  const state = { registered: true, alive: true, active: true, mode: 'on', dates: [], slots: [], allowSlots: [], enabled: true, notifyEnabled: true };
  assert.deepEqual(await withFetch(state, () => fetchAutoState('https://w.invalid', 'k')), state);
  const hb = { dates: ['2026-12-06'], slots: [], allowSlots: [], enabled: true, notifyEnabled: true, serverTime: 1 };
  assert.deepEqual(await withFetch(hb, () => sendHeartbeat('https://w.invalid', 'k', {})), hb);
  const tb = { person: 'A', configured: true, events: [{ source: 'tennisbear', date: '2026-12-05', start: '09:00', end: '', park: null, facility: '' }] };
  assert.deepEqual(await withFetch(tb, () => fetchTennisbearPlans('https://w.invalid', 'k', 'A')), tb);
  const noWiring = { plans: null, failed: ['取得の配線が無い'] };
  assert.deepEqual(await withFetch(noWiring, () => fetchPlansOrThrow('https://w.invalid', 'k')), noWiring, 'plans が null でもそのまま返す(呼び出し側が判断する)');
  assert.equal(await withFetch(noWiring, () => fetchPlans('https://w.invalid', 'k')), null, 'fetchPlans は予定の配列が無ければ null');
});

test('auto-client: 形が違う応答は通信の失敗と同じ扱い(throw する関数は throw、null を返す関数は null)', async () => {
  assert.equal(await withFetch({ slots: 'x' }, () => fetchAutoState('https://w.invalid', 'k')), null);
  assert.equal(await withFetch(null, () => fetchAutoState('https://w.invalid', 'k'), { status: 204 }), null);
  assert.equal(await withFetch({ plans: 'x' }, () => fetchPlans('https://w.invalid', 'k')), null);
  await assert.rejects(withFetch({ dates: 'x' }, () => sendHeartbeat('https://w.invalid', 'k', {})), /応答の形が想定外.*\/auto\/heartbeat/);
  await assert.rejects(withFetch({ plans: 'x' }, () => fetchPlansOrThrow('https://w.invalid', 'k')), /応答の形が想定外/);
  await assert.rejects(withFetch({ ok: true }, () => cancelReservationViaWorker('https://w.invalid', 'k', {})), /応答の形が想定外/);
});
