// worker/src/guard.ts(外から来た値の中身を確かめる関数)のテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as libGuard from '../../lib/guard.ts';
import { toError, errorMessage, errorName, errorStatus, isRecord, isObject, isUnknownArray, isArrayOf, isString, str, parseJson, isFlexMessage, kvOf, prop } from '../src/guard.ts';

test('guard: toError は Error をそのまま返し、それ以外は Error に包む', () => {
  const e = new RangeError('x');
  assert.equal(toError(e), e);
  assert.equal(toError('文字で throw').message, '文字で throw');
  // Error ではないが message を持つ値(打ち切りの例外など)は message と name を引き継ぐ
  const like = toError({ name: 'TimeoutError', message: 'timed out' });
  assert.ok(like instanceof Error);
  assert.equal(like.message, 'timed out');
  assert.equal(like.name, 'TimeoutError');
  // どれでもない値は、決まった文の Error になり、元の値は cause に残る
  for (const v of [undefined, null, 5, {}, []]) {
    const err = toError(v);
    assert.ok(err instanceof Error);
    assert.equal(err.message, 'Error ではない値が throw されました');
    assert.equal(err.cause, v);
  }
});

test('guard: errorMessage / errorName / errorStatus は、何が throw されても落ちずに読む', () => {
  const e = Object.assign(new Error('失敗'), { status: 400 });
  assert.equal(errorMessage(e), '失敗');
  assert.equal(errorName(e), 'Error');
  assert.equal(errorStatus(e), 400);
  // JavaScript のときの `${e.message}` と同じ見え方(message が無ければ 'undefined')
  for (const v of ['文字', 5, null, undefined, {}]) {
    assert.equal(errorMessage(v), 'undefined');
    assert.equal(errorName(v), undefined);
    assert.equal(errorStatus(v), undefined);
  }
  assert.equal(errorMessage({ message: 5 }), '5');
  assert.equal(errorName({ name: 'AbortError' }), 'AbortError');
});

test('guard: オブジェクト・配列の見分け', () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord({ a: 1 }), true);
  for (const v of [null, undefined, [], 'x', 5, true]) assert.equal(isRecord(v), false);
  // isObject は配列も通す(項目を読んでも落ちない値か、だけを見る)
  assert.equal(isObject([]), true);
  assert.equal(isObject({}), true);
  for (const v of [null, undefined, 'x', 5]) assert.equal(isObject(v), false);
  assert.equal(isUnknownArray([]), true);
  assert.equal(isUnknownArray({ length: 0 }), false);
  assert.equal(isArrayOf(['a', 'b'], isString), true);
  assert.equal(isArrayOf(['a', 5], isString), false);
  assert.equal(isArrayOf('ab', isString), false);
  assert.equal(isArrayOf([], isString), true);
});

test('guard: 基本の 3 つは lib/guard.ts のものそのもの(写しを持たない)。toError だけは Worker 版が別にある', () => {
  assert.equal(isRecord, libGuard.isRecord);
  assert.equal(isUnknownArray, libGuard.isUnknownArray);
  assert.equal(isArrayOf, libGuard.isArrayOf);
  assert.notEqual(toError, libGuard.toError);
  // 違いは 1 つだけ: Error ではないが message を持つ値を、Worker 版は message・name ごと引き継ぐ
  assert.equal(toError({ name: 'TimeoutError', message: 'timed out' }).message, 'timed out');
  assert.equal(libGuard.toError({ name: 'TimeoutError', message: 'timed out' }).message, 'Error ではない値が throw されました');
});

test('guard: str は JavaScript の String() と同じ結果', () => {
  for (const v of ['x', 5, 0, null, undefined, true, [1, 2], {}, NaN]) assert.equal(str(v), String(v));
});

test('guard: parseJson は読めた値を返し、壊れていれば例外', () => {
  assert.deepEqual(parseJson('{"a":[1,null]}'), { a: [1, null] });
  assert.equal(parseJson('null'), null);
  assert.throws(() => parseJson('{'), SyntaxError);
  assert.throws(() => parseJson(''), SyntaxError);
});

test('guard: prop はオブジェクトの項目だけを読む(それ以外は undefined)', () => {
  assert.equal(prop({ a: 1 }, 'a'), 1);
  assert.equal(prop({ a: 1 }, 'b'), undefined);
  assert.equal(prop([10], '0'), 10);
  // 文字列・数値・null・undefined は読まない(JavaScript の v?.key が undefined になる場面と同じ)
  for (const v of [null, undefined, 5, true]) assert.equal(prop(v, 'a'), undefined);
  assert.equal(prop('abc', 'name'), undefined);
});

test('guard: isFlexMessage は type・altText・contents がそろったものだけ通す', () => {
  assert.equal(isFlexMessage({ type: 'flex', altText: 'a', contents: { type: 'bubble' } }), true);
  assert.equal(isFlexMessage({ type: 'flex', altText: 'a', contents: { type: 'bubble' }, quickReply: {} }), true); // 余分な項目は通す
  for (const v of [null, 'x', [], {}, { type: 'text', text: 'a' }, { type: 'flex', contents: {} }, { type: 'flex', altText: 5, contents: {} }, { type: 'flex', altText: 'a' }, { type: 'flex', altText: 'a', contents: [] }]) {
    assert.equal(isFlexMessage(v), false);
  }
});

test('guard: kvOf は KV が無ければ例外', () => {
  const kv = { get: async () => null };
  assert.equal(kvOf({ BOOKING_KV: kv }), kv);
  assert.throws(() => kvOf({}), /BOOKING_KV/);
});
