// ============================================================
// 外から来た値(LINE の webhook・KV から読んだ JSON・他サービスの応答・catch した値)の中身を、使う前に確かめる関数。
//
// 考え方は lib/guard.ts と同じ: まず unknown として受け取り、ここの関数で確かめてから型を付ける
// (`as` で型を言い張るのは禁止。npm run lint が止める)。
// Worker は lib/ を読まない作り(courts.ts の説明を参照)なので、基本の関数だけ同じものをここにも置いている。
//
// 確かめるのは「使う分」だけ。知らない項目が余分に付いていても通す。
// ============================================================

import type { Env, FlexMessage } from './types.ts';

// catch した値を Error として扱う。Error ならそのまま返す(name・status などの目印は付いたまま)
export function toError(e: unknown): Error {
  if (e instanceof Error) return e;
  // Error ではないが message を持つ値(実行環境によっては打ち切りの例外がこの形)は、message と name を引き継ぐ
  if (isObject(e) && typeof e.message === 'string') {
    const err = new Error(e.message, { cause: e });
    if (typeof e.name === 'string') err.name = e.name;
    return err;
  }
  return new Error(typeof e === 'string' ? e : 'Error ではない値が throw されました', { cause: e });
}

// catch した値のメッセージ(ログの文に埋め込む用)。JavaScript のときの `${e.message}` と同じ見え方にする:
// Error(や message を持つオブジェクト)ならその message、それ以外(文字列などを throw したとき)は 'undefined'
export function errorMessage(e: unknown): string {
  const m = isObject(e) ? e.message : undefined;
  return typeof m === 'string' ? m : String(m);
}

// catch した値の name(AbortError・TimeoutError の見分け用)。無ければ undefined
export function errorName(e: unknown): unknown {
  return isObject(e) ? e.name : undefined;
}

// catch した値の status(LINE・Google の応答の HTTP ステータスを Error に持たせている)。無ければ undefined
export function errorStatus(e: unknown): unknown {
  return isObject(e) ? e.status : undefined;
}

// 配列でも null でもない、ふつうのオブジェクトか
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// null ではないオブジェクトか(配列も通す。「項目を読んでも落ちない値か」を見るだけ)
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// 配列か(中身は unknown のまま。Array.isArray だと中身が any になってしまうため)
export function isUnknownArray(v: unknown): v is unknown[] {
  return Array.isArray(v);
}

export function isArrayOf<T>(v: unknown, guard: (item: unknown) => item is T): v is T[] {
  return isUnknownArray(v) && v.every(guard);
}

export const isString = (v: unknown): v is string => typeof v === 'string';

// 値を文字にする。JavaScript の String(v) と同じ結果(数値・null・オブジェクトでもそのまま文字にする)。
// 外から来た値(unknown)を、これまでどおりの見え方で文字にしたいときに使う
export function str(v: unknown): string {
  return String(v);
}

// JSON の文字列を unknown として読む(JSON.parse の戻り値は any なので、ここで unknown にする)。壊れていれば例外
export function parseJson(text: string): unknown {
  const v: unknown = JSON.parse(text);
  return v;
}

// カード(Flex Message)として LINE に送れる形か。KV や Pi から読み戻したカードの確認用(細かい中身は LINE が確かめる)
export function isFlexMessage(v: unknown): v is FlexMessage {
  return isRecord(v) && v.type === 'flex' && typeof v.altText === 'string' && isRecord(v.contents);
}

// KV(BOOKING_KV)。つながっていなければ例外(JavaScript のときも、無いまま env.BOOKING_KV.get(…) を呼んで例外になっていた)
export function kvOf(env: Env): KVNamespace {
  if (!env.BOOKING_KV) throw new TypeError('BOOKING_KV が未設定です');
  return env.BOOKING_KV;
}

// 項目を 1 つ読む。オブジェクトでなければ undefined(JavaScript の `v?.key` と同じ。文字列などの項目は読まない)
export function prop(v: unknown, key: string): unknown {
  return isObject(v) ? v[key] : undefined;
}
