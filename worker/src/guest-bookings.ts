// ============================================================
// 普段の名義(A)でない名義(B・C)で取った予約の控え(2026-12-26)
//
// B・C で予約サイトに繋ぐのは「予約するとき」「取り消すとき」だけ(本人決定)。一覧を取りに行かないので、
// 予約が取れたときに Pi から届く内容(POST /auto/guest-booked)を KV に控え、
//   - Google カレンダー(B の予定は B、C の予定も B のカレンダーへ。calendar-sync.ts)
//   - 「よやく」の一覧と「キャンセル」ボタン(index.ts)
// はこの控えから作る。きっかけは、B で取れた 12/26 の予約がどちらにも出ず、気づけなかったこと。
//
// 取り消した予約はすぐには消さず cancelledAt を付けて残す(カレンダーの削除に失敗しても、毎時の同期がこの印を見て消せるように)。
// 利用日を過ぎた分は次に書くときに落とす。予約サイトで直接取り消した分は、ここからは分からない
// (「よやく」からキャンセルを押すと「見つからない」と分かり、控えとカレンダーから外れる)
// ============================================================
import { PARK_NAMES } from './courts.ts';
import { isRecord, isUnknownArray, parseJson } from './guard.ts';
import type { AllowPerson, Env, Person } from './types.ts';

export interface GuestBooking {
  person: AllowPerson;
  id: string; // 予約番号。取れなかったときは NO_NUMBER_PREFIX で始まる代わりの印
  date: string; // "YYYY-MM-DD"
  start: string; // "HH:MM"
  end: string; // "HH:MM"
  park: string; // 公園コード
  facility: string;
  at: number;
  cancelledAt?: number;
}

export const KV_GUEST_BOOKINGS = 'guest_bookings';
// 予約番号が読めなかった予約の印。取り消すときは日時と公園で一覧の行を探す
export const NO_NUMBER_PREFIX = 'nonum-';
export const hasNumber = (id: string): boolean => !id.startsWith(NO_NUMBER_PREFIX);

const JST_MS = 9 * 60 * 60 * 1000;
const todayOf = (now: number): string => new Date(now + JST_MS).toISOString().slice(0, 10);

// 予定を載せるカレンダーの持ち主。C の予定は B へ(本人決定 2026-12-26)
export const calendarOwnerOf = (person: AllowPerson): Person => (person === 'C' ? 'B' : person);

const isAllowPerson = (v: unknown): v is AllowPerson => v === 'A' || v === 'B' || v === 'C';
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isTime = (v: unknown): v is string => typeof v === 'string' && /^\d{2}:\d{2}$/.test(v);

function isGuestBooking(v: unknown): v is GuestBooking {
  return (
    isRecord(v) && isAllowPerson(v.person) && typeof v.id === 'string' && !!v.id && isDate(v.date) && isTime(v.start) && isTime(v.end) &&
    typeof v.park === 'string' && typeof v.facility === 'string' && typeof v.at === 'number' && (v.cancelledAt === undefined || typeof v.cancelledAt === 'number')
  );
}

// Pi から届いた内容(外から来る値)を控えの形にする。使えなければ null
export function readGuestBooking(raw: unknown, now: number): GuestBooking | null {
  if (!isRecord(raw)) return null;
  const { person, id, date, start, park } = raw;
  if ((person !== 'B' && person !== 'C') || !isDate(date) || !isTime(start) || typeof park !== 'string') return null;
  const facility = PARK_NAMES[park];
  if (!facility) return null;
  const number = typeof id === 'string' && /^\d{1,20}$/.test(id) ? id : `${NO_NUMBER_PREFIX}${date}-${start.replace(':', '')}-${park}`;
  const end = `${String(Number(start.slice(0, 2)) + 2).padStart(2, '0')}:${start.slice(3)}`;
  return { person, id: number, date, start, end, park, facility, at: now };
}

// 今日以降の控え(取り消した分も含む)。KV が壊れていれば例外(「予約なし」と読み違えない)
export async function loadGuestBookings(env: Env, now: number = Date.now()): Promise<GuestBooking[]> {
  const raw = await env.BOOKING_KV?.get(KV_GUEST_BOOKINGS);
  if (!raw) return [];
  const list = parseJson(raw);
  if (!isUnknownArray(list)) throw new TypeError('B・C の予約の控えの形が違います');
  const today = todayOf(now);
  return list.filter(isGuestBooking).filter((b) => b.date >= today);
}
export const activeGuests = (list: GuestBooking[]): GuestBooking[] => list.filter((b) => b.cancelledAt === undefined);

const same = (a: GuestBooking, b: { person: string; id: string }): boolean => a.person === b.person && a.id === b.id;

async function save(env: Env, list: GuestBooking[]): Promise<void> {
  if (!env.BOOKING_KV) throw new Error('BOOKING_KV が未設定です');
  await env.BOOKING_KV.put(KV_GUEST_BOOKINGS, JSON.stringify(list));
}

// 控えに足す。同じ予約がもうあれば書かない(Pi のやり直し)
export async function addGuestBooking(env: Env, booking: GuestBooking, now: number = Date.now()): Promise<void> {
  const list = await loadGuestBookings(env, now);
  if (list.some((b) => same(b, booking))) return;
  await save(env, [...list, booking]);
}

// 取り消した印を付ける。控えに無ければ何もしない
export async function markGuestCancelled(env: Env, target: { person: string; id: string }, now: number = Date.now()): Promise<boolean> {
  const list = await loadGuestBookings(env, now);
  if (!list.some((b) => same(b, target) && b.cancelledAt === undefined)) return false;
  await save(env, list.map((b) => (same(b, target) ? { ...b, cancelledAt: now } : b)));
  return true;
}
