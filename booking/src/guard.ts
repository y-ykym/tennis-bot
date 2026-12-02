// ============================================================
// 外から来た値(ファイルから読んだ JSON・Worker の応答・トークンの中身・catch した値)の中身を、使う前に確かめる関数(booking/ 用)。
//
// 考え方は lib/guard.ts と同じ: まず unknown として受け取り、ここの関数で確かめてから型を付ける
// (`as` で型を言い張るのは禁止。npm run lint が止める)。基本の関数は lib/guard.ts のものをそのまま使う。
//
// 確かめるのは「使う分」だけ。知らない項目が余分に付いていても通す。
// 形が違ったときは、書き換え前に「読めなかった・取れなかった」ときと同じ道へ流す(呼び出し側のコメントを参照)。
//
// ※ ブラウザの中で実行する関数(src/site-inpage.ts)からは使えない(関数ごとブラウザへ送るので、外の関数を呼べない)。
//    そちらは関数の中に同じ確認を書いてある
// ============================================================
import { isArrayOf, isPerson, isRecord, isSlot, isSlotRef, isUnknownArray, toError } from '../../lib/guard.ts';
import type { Slot } from '../../lib/types.ts';
import type { AttemptInfo, AutoStateData, BookingPayload, ExclusionSlot, LineMessage, ListedReservation, OwnEntry, SeenInfo, SiteList } from './types.ts';

export { isArrayOf, isPerson, isRecord, isUnknownArray, toError };

export const isString = (v: unknown): v is string => typeof v === 'string';
const isOptString = (v: unknown): v is string | null | undefined => v == null || typeof v === 'string';

// null ではないオブジェクトか(配列も通す。「項目を読んでも落ちない値か」を見るだけ)
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// 項目を 1 つ読む。オブジェクトでなければ undefined(JavaScript の `v?.key` と同じ)
export function prop(v: unknown, key: string): unknown {
  return isObject(v) ? v[key] : undefined;
}

// 値を文字にする。JavaScript の String(v)・`${v}` と同じ結果。外から来た値(unknown)をこれまでどおりの見え方で文字にしたいときに使う
export function str(v: unknown): string {
  return String(v);
}

// JSON の文字列を unknown として読む(JSON.parse の戻り値は any なので、ここで unknown にする)。壊れていれば例外
export function parseJson(text: string): unknown {
  const v: unknown = JSON.parse(text);
  return v;
}

// catch した値のメッセージ(ログの文に埋め込む用)。JavaScript のときの `${e.message}` と同じ見え方にする:
// Error(や message を持つオブジェクト)ならその message、それ以外(文字列などを throw したとき)は 'undefined'
export function errorMessage(e: unknown): string {
  const m = prop(e, 'message');
  return typeof m === 'string' ? m : String(m);
}

// 文の 1 行目(Playwright のエラーは 2 行目以降に呼び出しの記録が付く)
export function firstLine(text: string): string {
  return text.split('\n')[0] ?? '';
}

// ---- 空き照会のモック(MOCK_SLOTS_FILE) ----

export function isSlotArray(v: unknown): v is Slot[] {
  return isArrayOf(v, isSlot);
}

// ---- Worker の合図(POST /auto/heartbeat)の応答 ----

// 除外枠・追加枠の 1 件(at・reason は中身を確かめない。使う所で数値かどうかを見る)
export function isExclusionSlot(v: unknown): v is ExclusionSlot {
  return isSlotRef(v) && isOptString(prop(v, 'end'));
}

// ---- 状態ファイル(auto-state.json) ----

function isAttemptInfo(v: unknown): v is AttemptInfo {
  return isRecord(v) && typeof v.status === 'string' && typeof v.at === 'number' && (v.errors == null || typeof v.errors === 'number');
}
function isSeenInfo(v: unknown): v is SeenInfo {
  return (
    isRecord(v) &&
    typeof v.at === 'number' &&
    (v.key === undefined || typeof v.key === 'string') &&
    (v.facility === undefined || typeof v.facility === 'string') &&
    (v.date === undefined || typeof v.date === 'string') &&
    (v.time === undefined || typeof v.time === 'string') &&
    (v.baseline === undefined || typeof v.baseline === 'boolean')
  );
}
function isOwnEntry(v: unknown): v is OwnEntry {
  return (
    isRecord(v) &&
    typeof v.key === 'string' &&
    typeof v.date === 'string' &&
    isOptString(v.person) &&
    isOptString(v.id) &&
    isOptString(v.start) &&
    isOptString(v.end) &&
    isOptString(v.park) &&
    isOptString(v.facility) &&
    (v.at == null || typeof v.at === 'number')
  );
}
// 辞書のうち、値が guard を通るものだけを残す
function pickRecord<T>(v: unknown, guard: (item: unknown) => item is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isRecord(v)) return out;
  for (const [k, item] of Object.entries(v)) if (guard(item)) out[k] = item;
  return out;
}

// 状態ファイルを読んだ値 → 状態。オブジェクトでなければ null(呼び出し側は「初回、または壊れている」と同じくまっさらにする)。
// 項目ごとに確かめ、形の違う項目は既定(空)に、形の違う 1 件は捨てる(書き換え前は、後で使う所で例外になっていた)。
// 知らない項目はそのまま残す(保存のときも書き戻す。書き換え前と同じ)
export function readAutoStateData(parsed: unknown): AutoStateData | null {
  if (!isObject(parsed)) return null;
  // 項目の並びは書き換え前と同じ(既定の 5 項目 → ファイルにあった他の項目)にする。保存する JSON の並びが変わらないように
  const base: AutoStateData = { known: [], attempted: {}, own: [], seen: {}, updatedAt: null };
  return Object.assign(base, parsed, {
    known: isUnknownArray(parsed.known) ? parsed.known.filter(isString) : [],
    attempted: pickRecord(parsed.attempted, isAttemptInfo),
    own: isUnknownArray(parsed.own) ? parsed.own.filter(isOwnEntry) : [],
    seen: pickRecord(parsed.seen, isSeenInfo),
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null,
  });
}

// 手元の予約一覧(auto-state.json の siteList。2026-11-30)。形が違えば null(一覧が無いのと同じ = 取り直すまでログインして数える)。形の違う 1 件は捨てる
function isListedReservation(v: unknown): v is ListedReservation {
  return (
    isRecord(v) &&
    typeof v.date === 'string' &&
    typeof v.start === 'string' &&
    typeof v.end === 'string' &&
    (v.park === null || typeof v.park === 'string') &&
    typeof v.facility === 'string' &&
    (v.addedAt === undefined || typeof v.addedAt === 'number')
  );
}
export function readSiteList(v: unknown): SiteList | null {
  if (!isRecord(v) || typeof v.at !== 'number' || !isRecord(v.byPerson)) return null;
  const byPerson: Record<string, ListedReservation[]> = {};
  for (const [person, list] of Object.entries(v.byPerson)) if (isUnknownArray(list)) byPerson[person] = list.filter(isListedReservation);
  return { at: v.at, byPerson };
}

// ---- 持ち越しのカード(pending-line.json・pending-morning.json) ----

// 持ち越した 1 件 { at, what, message }。message の中身は送る直前に isLineMessages で確かめる
export interface PendingItem {
  at: number;
  what: string;
  message: unknown;
}
export function isPendingItem(v: unknown): v is PendingItem {
  return isRecord(v) && typeof v.at === 'number' && typeof v.what === 'string';
}
// ファイルを読んだ値 → 持ち越しの一覧。配列でなければ空(書き換え前と同じ)。形の違う 1 件は捨てる
export function readPendingList(parsed: unknown): PendingItem[] {
  return isUnknownArray(parsed) ? parsed.filter(isPendingItem) : [];
}

// LINE に送れるメッセージ(1 件か、その配列)の形か。細かい中身は LINE が確かめる(形が違えば 400 で断られる)
function isLineMessage(v: unknown): v is LineMessage {
  return isRecord(v) && typeof v.type === 'string';
}
export function isLineMessages(v: unknown): v is LineMessage | LineMessage[] {
  return isLineMessage(v) || isArrayOf(v, isLineMessage);
}

// ---- 予約ボタンのトークン(src/token.ts の verify が返す中身) ----

// 予約に使える中身か: 公園コード・日付が文字列、開始時刻が数値か文字列。署名は verify が確かめてある
export function isBookingPayload(v: unknown): v is BookingPayload {
  return isRecord(v) && typeof v.park === 'string' && typeof v.date === 'string' && (typeof v.startHour === 'number' || typeof v.startHour === 'string');
}
