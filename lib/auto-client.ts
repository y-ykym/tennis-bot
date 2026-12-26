// ============================================================
// フェーズ3: Worker の自動予約 API(/auto/*)を呼ぶクライアント(Actions と Pi が共通で使う。Node 標準のみ)
//
//   認証: 既存の署名鍵 BOOKING_SIGNING_SECRET を流用した HMAC。/booking/register の x-booking-auth と同じ流儀だが、
//         再生(リプレイ)を防ぐため時刻を混ぜる:
//           x-booking-ts   = 送信時刻(unix ミリ秒)
//           x-booking-auth = base64url( HMAC-SHA256( secret, `${ts}\n${METHOD} ${path}\n${body}` ) )
//         Worker 側(worker/src/auto.ts の verifyAutoRequest)は ts が ±5 分以内であることも確かめる
//
//   fetchAutoState(base, secret)            GET  /auto/state     → { alive, active, lastSeenAt, dates, slots } | null(失敗)
//   sendHeartbeat(base, secret, payload)    POST /auto/heartbeat → { dates, slots }(除外一覧を返す)。失敗は throw
//   addExcludedSlots(base, secret, slots)   POST /auto/exclusions { addSlots }。失敗は throw
//   dropAllowedSlots(base, secret, slots)   POST /auto/exclusions { dropAllowSlots: [{ date, person }] }。予約が取れた日の、その名義の「追加枠」を全部消す(2026-10-25。11-03 に日時 → 日に。12-15 に名義ごとに)
//   fetchTennisbearPlans(base, secret, person) POST /auto/tennisbear { person } → { configured, events:[{ date, start, end, park, facility, source }] }。
//                                           Pi が予約直前に「隣の時間帯に別の場所の予定が無いか」を見るのに使う(2026-09-24)。失敗は throw
//   triggerCalendarSync(base, secret, person, { dryRun }) POST /auto/calendar-sync { person, dryRun, reason } → 同期の結果(人ごとの件数)。
//                                           Pi が予約成立の直後に呼ぶ(フェーズ11。2026-10-08)。Worker が都のサイトとテニスベアに取りに行って
//                                           Google カレンダーと突き合わせるので待ち時間は長め(SYNC_TIMEOUT_MS)。失敗は throw(呼び出し側はログだけ)
//   fetchPlans(base, secret)                GET  /auto/plans     → { plans:[{ person, label, source, date, start, end, park, facility }], failed:[…] } | null(失敗)
//                                           Actions が空き通知を送る直前に A・B の予定(都の予約 + テニスベア)を取り、時間が重なる枠と
//                                           接していて別の公園の枠を通知から外すのに使う(2026-09-27)。Worker が都のサイトにログインするので
//                                           待ち時間は長め(PLANS_TIMEOUT_MS)。失敗は null(呼び出し側は従来どおり全部通知する)
//   fetchPlansOrThrow(base, secret)         同じ GET /auto/plans。失敗は throw(Pi が 1 時間ごとに A・B の都の予約一覧を手元に持つのに使う。2026-11-19)
// ============================================================
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isAutoState, isCancelLineResponse, isCancelResponse, isExclusions, isPlansResponse, isTennisbearPlansResponse, isUnknownArray, toError } from './guard.ts';
import { readWatchSlot } from './godai-transfer.ts';
import type { WatchSlot } from './godai-transfer.ts';
import type { AutoState, CancelLineResponse, CancelResponse, Exclusions, Person, Plan, PlansResponse, SlotRef, TennisbearPlansResponse } from './types.ts';

// 予定の一覧が実際に入っている応答
type PlansResponseWithPlans = PlansResponse & { plans: Plan[] };
function hasPlans(res: PlansResponse): res is PlansResponseWithPlans {
  return isUnknownArray(res.plans);
}

// 署名の材料(ts を省くと今の時刻)
interface SignInput {
  method: string;
  path: string;
  body?: string;
  ts?: number;
}

const TIMEOUT_MS = 10000;
// /auto/plans は Worker が A・B の予約一覧(都のサイト。実測 12 秒前後、遅い夜は 40 秒超)を取ってから返すので長めに待つ
const PLANS_TIMEOUT_MS = 60000;
// /auto/calendar-sync は都の予約(12 秒前後、遅い夜は 40 秒超)+ Google への書き込み(1 件 0.3 秒程度)を待つ
const SYNC_TIMEOUT_MS = 120000;

function signRequest(secret: string, { method, path, body = '', ts = Date.now() }: SignInput): { 'x-booking-ts': string; 'x-booking-auth': string } {
  if (!secret) throw new Error('署名鍵(BOOKING_SIGNING_SECRET)が未設定です');
  const data = `${ts}\n${method.toUpperCase()} ${path}\n${body}`;
  const auth = createHmac('sha256', secret).update(data).digest('base64url');
  return { 'x-booking-ts': String(ts), 'x-booking-auth': auth };
}

// Worker → Pi の署名付きリクエストを検証する(Worker 側は worker/src/auto.ts の signAutoRequest。2026-11-24 取消の「はい」を Pi に頼む POST /cancel)
const AUTH_WINDOW_MS = 5 * 60 * 1000;
function verifySignedRequest(
  secret: string,
  { method, path, body = '', ts, auth }: { method: string; path: string; body?: string; ts?: string | number | null; auth?: string | null },
  now: number = Date.now()
): boolean {
  if (!secret || !ts || !auth) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(now - t) > AUTH_WINDOW_MS) return false;
  const expected = Buffer.from(signRequest(secret, { method, path, body, ts: t })['x-booking-auth']);
  const given = Buffer.from(String(auth));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// 応答の形は呼び出す API ごとに違うので、ここでは unknown で返す。下の各関数が expectShape で中身を確かめてから型を付ける
async function call(base: string, secret: string, method: string, path: string, payload?: unknown, { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<unknown> {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const headers: Record<string, string> = { ...signRequest(secret, { method, path, body }) };
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(`${String(base).replace(/\/$/, '')}${path}`, {
    method,
    headers,
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Worker HTTP ${res.status} ${path}`);
  if (res.status === 204) return null;
  const data: unknown = await res.json();
  return data;
}

// Worker の応答が約束の形か確かめる。違えば通信の失敗と同じく throw(呼び出し側の「失敗したとき」の動きに任せる)
function expectShape<T>(data: unknown, guard: (v: unknown) => v is T, path: string): T {
  if (!guard(data)) throw new Error(`Worker の応答の形が想定外です ${path}`);
  return data;
}

async function fetchAutoState(base: string, secret: string): Promise<AutoState | null> {
  try {
    return expectShape(await call(base, secret, 'GET', '/auto/state'), isAutoState, '/auto/state');
  } catch (err) {
    const e = toError(err);
    console.log(`自動予約の状態を取得できませんでした(Pi は止まっている扱いで全部通知します): ${e.message}`);
    return null;
  }
}

async function sendHeartbeat(base: string, secret: string, payload: unknown): Promise<Exclusions> {
  return expectShape(await call(base, secret, 'POST', '/auto/heartbeat', payload), isExclusions, '/auto/heartbeat');
}

function addExcludedSlots(base: string, secret: string, slots: SlotRef[]): Promise<unknown> {
  return call(base, secret, 'POST', '/auto/exclusions', { addSlots: slots });
}

function dropAllowedSlots(base: string, secret: string, slots: { date: string; person?: string }[]): Promise<unknown> {
  return call(base, secret, 'POST', '/auto/exclusions', { dropAllowSlots: slots });
}

// 乗り換え(2026-11-22): 上位の公園を予約できた後、Pi が古い予約の取消を頼む。POST /auto/cancel { person, date, start, park, id? }
// → { status: 'success'|'not_found'|'mismatch'|'failed'|'unknown'|'penalty'|'auth_error', reservation? }。Worker が都のサイトにログインして取り消し、
// 成功したら除外枠にも載せる。通信の失敗は throw(呼び出し側 booking/src/auto-runner.ts が 1 回だけやり直す)
const CANCEL_TIMEOUT_MS = 60000;
async function cancelReservationViaWorker(base: string, secret: string, target: unknown): Promise<CancelResponse> {
  return expectShape(await call(base, secret, 'POST', '/auto/cancel', target, { timeoutMs: CANCEL_TIMEOUT_MS }), isCancelResponse, '/auto/cancel');
}

// LINE の取消「はい」(2026-11-24): Pi が Worker に取消を頼み、最後まで待つ。POST /auto/cancel-line { data } → { status, reply: { text, flex? } | null }。
// Worker 側の上限は 100 秒(都サイトが混む夜でも見届ける)。通信の失敗は throw
const CANCEL_LINE_TIMEOUT_MS = 150000;
// credentials: B・C の取消のときだけ渡す利用者情報(Worker は B・C のパスワードを持たない。2026-12-26)
async function cancelLineViaWorker(base: string, secret: string, data: unknown, credentials?: { userId: string; password: string }): Promise<CancelLineResponse> {
  return expectShape(await call(base, secret, 'POST', '/auto/cancel-line', { data, ...(credentials ? { credentials } : {}) }, { timeoutMs: CANCEL_LINE_TIMEOUT_MS }), isCancelLineResponse, '/auto/cancel-line');
}

// 「よやく」(2026-12-08): Pi が Worker に予約一覧を頼み、最後まで待つ。POST /auto/reservations-line {} → { status, reply: { text, flex? } }。
// Worker 側は全体 90 秒まで待つ。通信の失敗は throw
async function reservationsLineViaWorker(base: string, secret: string): Promise<CancelLineResponse> {
  return expectShape(await call(base, secret, 'POST', '/auto/reservations-line', {}, { timeoutMs: CANCEL_LINE_TIMEOUT_MS }), isCancelLineResponse, '/auto/reservations-line');
}

async function fetchTennisbearPlans(base: string, secret: string, person: Person): Promise<TennisbearPlansResponse> {
  return expectShape(await call(base, secret, 'POST', '/auto/tennisbear', { person }), isTennisbearPlansResponse, '/auto/tennisbear');
}

function triggerCalendarSync(base: string, secret: string, person: Person, { dryRun = false, reason = 'booked' }: { dryRun?: boolean; reason?: string } = {}): Promise<unknown> {
  return call(base, secret, 'POST', '/auto/calendar-sync', { person, dryRun, reason }, { timeoutMs: SYNC_TIMEOUT_MS });
}

// B・C で予約が取れたことを知らせる(2026-12-26)。Worker が控えて、カレンダーと「よやく」に載せる。→ { calendar: 'inserted'|'exists'|'skipped'|'failed' }
const GUEST_TIMEOUT_MS = 30000;
function reportGuestBooked(base: string, secret: string, booking: { person: string; id: string; date: string; start: string; park: string }): Promise<unknown> {
  return call(base, secret, 'POST', '/auto/guest-booked', booking, { timeoutMs: GUEST_TIMEOUT_MS });
}

// Pi が取った GODAI の受講予定を Worker へ届ける(Worker がその人のカレンダーの GODAI の予定だけを直す。2026-12-11)。
// 応答は { [person]: 同期の結果 }。中身は呼ぶ側が確かめながら読む
// vacancies(空き枠。あれば)は、LINE の「ふりかえ」で選べるクラスの一覧を Worker が貯めるのに使う
function sendGodaiLessons(base: string, secret: string, person: Person, lessons: readonly unknown[], { dryRun = false, vacancies, transferLeft }: { dryRun?: boolean; vacancies?: readonly unknown[] | undefined; transferLeft?: number | undefined } = {}): Promise<unknown> {
  return call(base, secret, 'POST', '/auto/godai-lessons', { person, lessons, dryRun, ...(vacancies ? { vacancies } : {}), ...(transferLeft === undefined ? {} : { transferLeft }) }, { timeoutMs: SYNC_TIMEOUT_MS });
}

// GODAI の「空いたら振替」の見張りの一覧(Worker の KV)を読む / 1 枠外す(2026-12-11)。通信の失敗・形の違いは throw
async function fetchGodaiWatch(base: string, secret: string): Promise<WatchSlot[]> {
  const data = await call(base, secret, 'GET', '/auto/godai-watch');
  const list: unknown = typeof data === 'object' && data !== null ? Reflect.get(data, 'watch') : undefined;
  if (!isUnknownArray(list)) throw new Error('Worker の応答の形が想定外です /auto/godai-watch');
  return list.map(readWatchSlot).filter((s): s is WatchSlot => s !== null);
}
function dropGodaiWatch(base: string, secret: string, slot: { date: string; course: string }): Promise<unknown> {
  return call(base, secret, 'POST', '/auto/godai-watch-done', { date: slot.date, course: slot.course });
}

async function fetchPlans(base: string, secret: string): Promise<PlansResponseWithPlans | null> {
  try {
    const res = await fetchPlansOrThrow(base, secret);
    if (!res || !hasPlans(res)) {
      console.log('A・B の予定が取れませんでした(Worker に取得の配線が無い)。重なりの判定はせず、従来どおり通知します');
      return null;
    }
    return res;
  } catch (err) {
    const e = toError(err);
    console.log(`A・B の予定を取得できませんでした(重なりの判定はせず、従来どおり通知します): ${e.message}`);
    return null;
  }
}

// fetchPlans と同じ GET /auto/plans だが、失敗は throw する(Pi が A・B の都の予約一覧を手元に持つのに使う。2026-11-19。
// 呼び出し側 booking/src/auto-runner.ts の refreshSiteList が理由をログに出して、従来どおりログインして数える動きに戻る)
// 応答が空(null)のときは null のまま返す(呼び出し側が「予定が返らなかった」として扱う)
async function fetchPlansOrThrow(base: string, secret: string): Promise<PlansResponse | null> {
  const data = await call(base, secret, 'GET', '/auto/plans', undefined, { timeoutMs: PLANS_TIMEOUT_MS });
  return data == null ? null : expectShape(data, isPlansResponse, '/auto/plans');
}

export { signRequest, verifySignedRequest, cancelLineViaWorker, reportGuestBooked, reservationsLineViaWorker, fetchAutoState, sendHeartbeat, addExcludedSlots, dropAllowedSlots, fetchTennisbearPlans, fetchPlans, fetchPlansOrThrow, triggerCalendarSync, sendGodaiLessons, fetchGodaiWatch, dropGodaiWatch, cancelReservationViaWorker };
