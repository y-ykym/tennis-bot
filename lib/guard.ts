// ============================================================
// 外から来た値(JSON・Worker の応答・catch した値)の中身を、使う前に確かめる関数。
//
// TypeScript の型は「書いた人の約束」でしかなく、実行時には消える。ファイルや通信で受け取った値は
// 約束どおりとは限らないので、まず unknown として受け取り、ここの関数で確かめてから型を付ける
// (`as` で型を言い張るのは禁止。npm run lint が止める)。
//
// 確かめるのは「型に書いた分」だけ。知らない項目が余分に付いていても通す(Worker が項目を足しても壊れない)。
// 省略できる項目は、無い・null のどちらも通す(JSON では「無い」を null で表すことがあるため)。
//
// isRecord・isUnknownArray・isArrayOf は Worker(worker/src/guard.ts)も読む。Worker が束ねて読むので、
// このファイルは Node 専用の機能(fs・crypto など)を使わない(型の import だけにする)。
// ============================================================
import type {
  AutoState,
  CancelLineResponse,
  CancelResponse,
  Exclusions,
  Person,
  Plan,
  PlansResponse,
  SiteError,
  Slot,
  SlotRef,
  TennisbearPlansResponse,
} from './types.ts';

// catch した値を Error として扱う。Error ならそのまま返す(目印 siteNotice などは付いたまま)
export function toError(e: unknown): SiteError {
  if (e instanceof Error) return e;
  return new Error(typeof e === 'string' ? e : 'Error ではない値が throw されました', { cause: e });
}

// 配列でも null でもない、ふつうのオブジェクトか
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// 文字列か数値か(都サイトの JSON は同じ項目が数値のことも文字列のこともある)
export function isScalar(v: unknown): v is string | number {
  return typeof v === 'string' || typeof v === 'number';
}

// 配列か(中身は unknown のまま。Array.isArray だと中身が any になってしまうため)
export function isUnknownArray(v: unknown): v is unknown[] {
  return Array.isArray(v);
}

export function isArrayOf<T>(v: unknown, guard: (item: unknown) => item is T): v is T[] {
  return isUnknownArray(v) && v.every(guard);
}

// 名義(A / B)か
export function isPerson(v: unknown): v is Person {
  return v === 'A' || v === 'B';
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isOptString = (v: unknown): v is string | null | undefined => v == null || typeof v === 'string';
const isOptNumber = (v: unknown): v is number | null | undefined => v == null || typeof v === 'number';
const isOptBoolean = (v: unknown): v is boolean | null | undefined => v == null || typeof v === 'boolean';
// 無い・null、または要素が全部 guard を通る配列
function isOptArrayOf<T>(v: unknown, guard: (item: unknown) => item is T): v is T[] | null | undefined {
  return v == null || isArrayOf(v, guard);
}

// 空き枠(都サイトから取った結果・state.json・モックデータ)
export function isSlot(v: unknown): v is Slot {
  return isRecord(v) && isString(v.facility) && isString(v.date) && isString(v.time) && typeof v.count === 'number';
}

// 枠キーを作れるだけの項目があるか(state.json の古い記録の照合用)
export function isSlotKeyFields(v: unknown): v is Pick<Slot, 'facility' | 'date' | 'time'> {
  return isRecord(v) && isString(v.facility) && isString(v.date) && isString(v.time);
}

// 枠を指すもの(除外枠・追加枠)
export function isSlotRef(v: unknown): v is SlotRef {
  return isRecord(v) && isString(v.date) && isOptString(v.park) && isOptString(v.facility) && isOptString(v.time) && isOptString(v.start) && isOptNumber(v.startHour);
}

// 予定(都の予約・テニスベアのイベント)
export function isPlan(v: unknown): v is Plan {
  return (
    isRecord(v) &&
    isOptString(v.date) &&
    isOptString(v.start) &&
    isOptString(v.end) &&
    isOptString(v.park) &&
    isOptString(v.facility) &&
    isOptString(v.source) &&
    isOptString(v.label) &&
    isOptString(v.person)
  );
}

// 除外一覧(Worker の POST /auto/heartbeat の応答など)
export function isExclusions(v: unknown): v is Exclusions {
  return isRecord(v) && isOptArrayOf(v.dates, isString) && isOptArrayOf(v.slots, isSlotRef) && isOptArrayOf(v.allowSlots, isSlotRef);
}

// Worker の GET /auto/state の応答
export function isAutoState(v: unknown): v is AutoState {
  return isExclusions(v) && isRecord(v) && isOptBoolean(v.alive) && isOptBoolean(v.active) && isOptBoolean(v.notifyEnabled) && isOptString(v.mode);
}

// Worker の GET /auto/plans の応答(plans は取得の配線が無いとき null)
export function isPlansResponse(v: unknown): v is PlansResponse {
  return isRecord(v) && isOptArrayOf(v.plans, isPlan) && (v.failed == null || isUnknownArray(v.failed));
}

// Worker の POST /auto/tennisbear の応答
export function isTennisbearPlansResponse(v: unknown): v is TennisbearPlansResponse {
  return isRecord(v) && isOptBoolean(v.configured) && isOptArrayOf(v.events, isPlan);
}

// Worker の POST /auto/cancel の応答
export function isCancelResponse(v: unknown): v is CancelResponse {
  return isRecord(v) && isString(v.status);
}

// Worker の POST /auto/cancel-line の応答
export function isCancelLineResponse(v: unknown): v is CancelLineResponse {
  return isRecord(v) && isString(v.status) && (v.reply == null || isRecord(v.reply));
}
