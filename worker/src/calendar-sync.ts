// ============================================================
// フェーズ11: 「よやく」の予定を Google カレンダーに同期する(要件定義書 §21)
//
//   A の予定は A の、B の予定は B のメインカレンダー(GCAL_CALENDAR_ID_A / _B)へ。
//   元は「よやく」と同じ: 都の予約(fetchAllReservations)+ テニスベアの参加予定(fetchAllTennisbear)。
//
//   runCalendarSync(env, { fetchResults, fetchTb, now, push, gcal, persons, dryRun, reason })
//     毎時 0 分の Cron(index.ts の scheduled)と、Pi・Worker からの直後の同期(/auto/calendar-sync)の両方から呼ぶ。
//     人ごとに: 望む予定(wanted)を組み → カレンダーからボットの予定(今日以降)を一覧 → 差分を 追加 / 更新 / 削除。
//     戻り値 { A: { inserted, updated, deleted, remaining, errors, wanted, existing }, B: …, skipped?, authFailed }
//   removeCalendarEvent(env, slot, key)
//     キャンセル完了直後に、その 1 件だけをカレンダーから消す(都のサイトに取りに行かない。通信 3 回)
//
// ルール(本人決定 2026-10-08):
//   - 都の予約は全件。テニスベアは確定した参加・主催のみ(tbStatus が空のもの)。キャンセル待ち・承認待ち・中止は対象外で、
//     いったん載っていた予定がその状態になったら次の同期で消える
//   - 都の予約は、開始の 3 時間前(KEEP_BEFORE_START_MS)を過ぎたら、予約一覧から消えてもカレンダーに残す(本人決定 2026-12-22)。
//     窓口で受付を済ませた予約は一覧から消えるため。直前の電話キャンセルとは見分けられないので、そのときは手で消す。
//     LINE からのキャンセルは removeCalendarEvent が消すので、時刻に関係なく消える
//   - B・C で取った予約(2026-12-26): 予約サイトには取りに行かず、Pi から届いた控え(guest-bookings.ts)から載せる。成立の直後に addGuestCalendarEvent、
//     取消の直後に removeCalendarEvent。どちらかが失敗しても毎時の同期が控えを見て直す。C の予定は B のカレンダーへ
//   - 今日(JST)以降だけ。過去の予定は触らない
//   - タイトル「🎾 公園名」「🐻 イベント名」。場所欄は公園名・会場名。説明欄に予約番号・コート種類 / 主催者・URL
//   - 色は黄色(colorId '5' = Google の「バナナ」。本人決定 2026-10-08)。色が違う予定は次の同期で直す
//   - 予定の目印: extendedProperties.private { tennisBot: '1', tennisBotKey: 'site:<予約番号>' | 'tb:<イベントID>' | 'godai:<YYYYMMDD>:<コース番号>' }。
//     目印の無い予定(手で作ったもの)には触らない
//   - 取得に失敗した元(都 / テニスベア)の予定は、その回は削除しない(誤削除よけ)。追加・更新はする
//   - テニススクール(GODAI)の受講予定(2026-12-11 追加): Worker からは GODAI の振替システムに入れない(NoAccess で拒否される)ので、
//     自宅の Pi が取って POST /auto/godai-lessons で届ける(booking/src/godai-sync.ts。3 時間おき)。届いたら syncGodaiLessons がその人の
//     godai: の予定だけを直す(都・テニスベアの予定には触らない)。毎時の同期(runCalendarSync)は godai: の予定に触らない。
//     受講する予定のコマだけ載せる(お休みにしたコマは次に届いたとき消える)。タイトル「🎾 GODAI コース名」・目印 'godai:<日付>:<コース番号>'
//   - 1 回の同期で直すのは合計 MAX_CALENDAR_CHANGES 件まで(外部通信 50 回/リクエストの枠)。残りは次回
//   - 認証・権限のエラーが ALERT_AFTER_MS 続いたら LINE に ⚠️ を 1 回だけ(KV calendar_sync_state。書き込みは失敗の始まりと終わりだけ)
//   - CALENDAR_SYNC(wrangler.toml [vars]): "on" = 同期する / "dry" = やることをログに出すだけでカレンダーに触らない(初回の確認用。
//     /auto/calendar-sync の結果にも plan が返る)/ "off" = 何もしない
// ============================================================
import { createGcalClient, isGcalAuthError, BOT_MARK_KEY, BOT_MARK_VALUE, BOT_ID_KEY } from './gcal.ts';
import { EVENT_INFO_URL } from './tennisbear.ts';
import { pushText } from './line.ts';
import { withPushLog } from './push-log.ts';
import { errorMessage, isRecord, parseJson, prop, str } from './guard.ts';
import { activeGuests, calendarOwnerOf, hasNumber, loadGuestBookings } from './guest-bookings.ts';
import type { GuestBooking } from './guest-bookings.ts';
import type { GcalClient } from './gcal.ts';
import type { Env, Log, Person, PushFn } from './types.ts';

// カレンダーに載せたい予定 1 件(都の予約・テニスベアの予定から組む)
export interface WantedEvent {
  key: string; // 目印('site:<予約番号>' | 'tb:<イベントID>')
  summary: string;
  location: string;
  description: string;
  startMs: number;
  endMs: number;
}

// 都の予約のうち、予定を組むのに使う項目(site.ts の Reservation や「よやく」の行をそのまま渡せる)
export interface SiteSource {
  id?: string | null | undefined;
  date?: string | null | undefined;
  start?: string | null | undefined;
  end?: string | null | undefined;
  facility?: string | null | undefined;
  purpose?: string | null | undefined;
}

// テニスベアの予定のうち、予定を組むのに使う項目(tennisbear.ts の TbEvent をそのまま渡せる)
export interface TbSource {
  id?: string | null | undefined;
  date?: string | null | undefined;
  start?: string | null | undefined;
  end?: string | null | undefined;
  title?: string | null | undefined;
  facility?: string | null | undefined;
  organizerName?: string | null | undefined;
  tbStatus?: string | null | undefined;
}

// 1 人ぶんの取得結果(index.ts の fetchAllReservations / fetchAllTennisbear の戻り値の 1 件)。失敗なら error
export interface SiteFetchResult {
  slot: string;
  reservations?: (SiteSource | null | undefined)[] | null | undefined;
  error?: unknown;
}
export interface TbFetchResult {
  slot: string;
  events?: (TbSource | null | undefined)[] | null | undefined;
  error?: unknown;
}

// テニススクール(GODAI)の受講予定のうち、予定を組むのに使う項目(lib/godai.ts の GodaiLesson をそのまま渡せる)
export interface GodaiSource {
  date?: string | null | undefined;
  start?: string | null | undefined;
  name?: string | null | undefined;
  course?: string | null | undefined;
  attending?: boolean | null | undefined;
}

// 元ごとに「消してよいか」(取得に失敗した元は false。godai は Pi から届いたとき(syncGodaiLessons)だけ true)
export interface AllowDelete {
  site: boolean;
  tb: boolean;
  godai?: boolean | undefined;
}

// 差分(diffEvents の戻り値)。id・key はカレンダーにある予定から取ったまま(文字列とは限らないので、使うときに文字にする)
export interface EventDiff {
  inserts: WantedEvent[];
  updates: { id: unknown; w: WantedEvent }[];
  deletes: { id: unknown; key: unknown; reason: string }[];
  kept: unknown[]; // 一覧から消えたが、受付済みとみなして残した予定の目印
}

// 1 人ぶんの同期の結果
export interface SyncStats {
  inserted: number;
  updated: number;
  deleted: number;
  errors: number;
  remaining: number; // 上限で次回に回した件数
  wanted: number;
  existing: number;
  dryRun: boolean;
  plan?: { inserts: string[]; updates: string[]; deletes: unknown[] }; // dry-run のとき、やる予定だったこと
  noDelete?: string[]; // 取得に失敗して削除を見送った元
}
// 1 人ぶんの同期が失敗したとき
export interface SyncFailure {
  error: unknown; // 失敗の文面
  auth: boolean; // 認証・権限のエラーか
}

// 同期全体の結果(runCalendarSync の戻り値)
export interface SyncSkipped {
  skipped: 'disabled' | 'no-calendar';
}
export interface SyncOutcome {
  reason: string;
  dryRun: boolean;
  authFailed: boolean;
  A?: SyncStats | SyncFailure;
  B?: SyncStats | SyncFailure;
}

// 認証・権限の失敗の記録(KV calendar_sync_state)
export interface SyncState {
  since: number; // 失敗が始まった時刻(ms)
  alerted?: boolean | undefined; // LINE に知らせたか(無ければ「まだ」)
  alertedAt?: number;
}
function isSyncState(v: unknown): v is SyncState {
  return isRecord(v) && typeof v.since === 'number' && (v.alerted === undefined || typeof v.alerted === 'boolean');
}

export interface SyncOptions {
  fetchResults?: ((slots: Person[]) => Promise<SiteFetchResult[]>) | undefined;
  fetchTb?: ((slots: Person[]) => Promise<TbFetchResult[]>) | undefined;
  now?: number | undefined;
  push?: PushFn<string> | undefined;
  gcal?: GcalClient | undefined;
  persons?: string[] | null | undefined; // この人だけ同期する(無ければ全員)
  dryRun?: boolean | undefined;
  reason?: string | undefined;
  maxChanges?: number | undefined;
}

const PEOPLE: Person[] = ['A', 'B'];

export const MAX_CALENDAR_CHANGES = 20;
// 終了時刻が取れないときの長さ(都のコートは 2 時間単位)
export const DEFAULT_DURATION_MIN = 120;
// GODAI のレッスンの長さ(受講カレンダーには開始時刻しか無い。受講内容の画面は 20:25-21:45 = 80 分)
export const GODAI_LESSON_MIN = 80;
export const GODAI_LOCATION = 'GODAI亀戸';
export const GODAI_DESCRIPTION = 'テニススクール(GODAI亀戸)\n自動登録: テニス予約ボット(GODAI のマイページの受講予定を映しています。お休み・振替にすると次の同期で変わります)';
// 一覧を取る範囲(今日 0:00 JST からこの日数先まで。都の予約は最長 1 か月強、テニスベアは数か月先もありうる)
export const LOOKAHEAD_DAYS = 180;
// 都の予約の予定を、一覧から消えても残し始める時刻(開始の何ミリ秒前から)。受付で一覧から消えたのは早くて開始の 1〜2 時間前(2026-12 の記録)
export const KEEP_BEFORE_START_MS = 3 * 60 * 60 * 1000;
export const KV_SYNC_STATE = 'calendar_sync_state';
export const ALERT_AFTER_MS = 6 * 60 * 60 * 1000;
export const MSG_CALENDAR_ALERT =
  '⚠️ Google カレンダーへの同期が 6 時間以上失敗しているッポ(認証または権限のエラー)。サービスアカウントの共有設定(「予定の変更」)と Worker の GCAL_* の Secrets を確認してほしいクル。直るまでこの知らせは繰り返さないッポ';
export const DESCRIPTION_FOOTER = '自動登録: テニス予約ボット(手で消しても次の同期で戻ります。消すなら LINE の「よやく」からキャンセル)';
// 予定の色。Google の予定の色は 1〜11 の番号で、'5' が黄色(「バナナ」)。カレンダー自体の色とは別
export const EVENT_COLOR_ID = '5';

const JST_MS = 9 * 60 * 60 * 1000;
export const jstTodayIso = (now: number = Date.now()): string => new Date(now + JST_MS).toISOString().slice(0, 10);
export const jstMs = (dateIso: string, hhmm: string): number => Date.parse(`${dateIso}T${hhmm}:00+09:00`);
// ミリ秒 → "YYYY-MM-DDTHH:MM:SS+09:00"(Google に渡す形)
export const toJstIso = (ms: number): string => `${new Date(ms + JST_MS).toISOString().slice(0, 19)}+09:00`;

// 'on' | 'dry' | 'off'(不明な値は on)
export function calendarSyncMode(env: Env): 'on' | 'dry' | 'off' {
  const v = String(env.CALENDAR_SYNC || 'on').trim().toLowerCase();
  return v === 'off' || v === 'dry' ? v : 'on';
}
export function calendarSyncEnabled(env: Env): boolean {
  if (calendarSyncMode(env) === 'off') return false;
  return !!(env.GCAL_CLIENT_EMAIL && env.GCAL_PRIVATE_KEY);
}
// 書き先が登録されている人だけ(B が未登録なら A だけ)
export function configuredCalendars(env: Env): { slot: Person; calendarId: string }[] {
  return PEOPLE.flatMap((slot) => {
    const calendarId = env[`GCAL_CALENDAR_ID_${slot}` as const];
    return calendarId ? [{ slot, calendarId }] : [];
  });
}

export const siteKey = (id: string): string => `site:${id}`;
export const tbKey = (id: string): string => `tb:${id}`;
export const godaiKey = (dateIso: string, course: string): string => `godai:${dateIso.replaceAll('-', '')}:${course}`;
const sourceOfKey = (key: unknown): 'tb' | 'site' | 'godai' => {
  const k = str(key || '');
  return k.startsWith('tb:') ? 'tb' : k.startsWith('godai:') ? 'godai' : 'site';
};

function endMsOf(startMs: number, dateIso: string, end: string | null | undefined): number {
  const hhmm = end || '';
  if (/^\d{2}:\d{2}$/.test(hhmm)) {
    const ms = jstMs(dateIso, hhmm);
    if (Number.isFinite(ms) && ms > startMs) return ms;
  }
  return startMs + DEFAULT_DURATION_MIN * 60 * 1000;
}

// 都の予約 → 望む予定。予約番号が無いもの・日付や時刻が壊れているもの・過去のものは飛ばす
export function wantedFromSite(reservations: (SiteSource | null | undefined)[] | null | undefined = [], { now = Date.now() }: { now?: number | undefined } = {}): WantedEvent[] {
  const today = jstTodayIso(now);
  const out: WantedEvent[] = [];
  for (const r of reservations || []) {
    // 日付・開始時刻は、形を確かめた文字列(date・start)を以降で使う
    const date = r?.date || '';
    const start = r?.start || '';
    if (!r?.id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start)) continue;
    if (date < today) continue;
    const startMs = jstMs(date, start);
    if (!Number.isFinite(startMs)) continue;
    const facility = String(r.facility || '').trim();
    out.push({
      key: siteKey(r.id),
      summary: facility ? `🎾 ${facility}` : '🎾 テニス',
      location: facility,
      description: [`予約番号: ${r.id}`, r.purpose ? String(r.purpose).trim() : '', DESCRIPTION_FOOTER].filter(Boolean).join('\n'),
      startMs,
      endMs: endMsOf(startMs, date, r.end),
    });
  }
  return out;
}

// B・C で取った予約(控え)→ 望む予定。受付で誰の利用者カードを出すか分かるように、説明欄に予約者を入れる
export function wantedFromGuests(guests: GuestBooking[], env: Env, { now = Date.now() }: { now?: number | undefined } = {}): WantedEvent[] {
  return guests.flatMap((g) => {
    const label = (g.person === 'A' ? env.LABEL_A : g.person === 'B' ? env.LABEL_B : env.LABEL_C) || g.person;
    return wantedFromSite([g], { now }).map((w) => ({
      ...w,
      description: [`予約者: ${label}`, hasNumber(g.id) ? `予約番号: ${g.id}` : '', DESCRIPTION_FOOTER].filter(Boolean).join('\n'),
    }));
  });
}

// テニスベアの予定 → 望む予定。確定した参加・主催(tbStatus が空)だけ。キャンセル待ち・承認待ち・中止は入れない
export function wantedFromTennisbear(events: (TbSource | null | undefined)[] | null | undefined = [], { now = Date.now() }: { now?: number | undefined } = {}): WantedEvent[] {
  const today = jstTodayIso(now);
  const out: WantedEvent[] = [];
  for (const ev of events || []) {
    const date = ev?.date || '';
    const start = ev?.start || '';
    if (!ev?.id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start)) continue;
    if (ev.tbStatus) continue;
    if (date < today) continue;
    const startMs = jstMs(date, start);
    if (!Number.isFinite(startMs)) continue;
    const title = String(ev.title || '').trim() || 'イベント';
    out.push({
      key: tbKey(ev.id),
      summary: `🐻 ${title}`,
      location: String(ev.facility || '').trim(),
      description: [ev.organizerName ? `主催: ${ev.organizerName}` : '', EVENT_INFO_URL(ev.id), DESCRIPTION_FOOTER].filter(Boolean).join('\n'),
      startMs,
      endMs: endMsOf(startMs, date, ev.end),
    });
  }
  return out;
}

// GODAI の受講予定 → 望む予定。受講するコマ(attending)だけ。お休みにしたコマ・過去のコマは入れない
export function wantedFromGodai(lessons: (GodaiSource | null | undefined)[] | null | undefined = [], { now = Date.now() }: { now?: number | undefined } = {}): WantedEvent[] {
  const today = jstTodayIso(now);
  const out: WantedEvent[] = [];
  for (const l of lessons || []) {
    const date = l?.date || '';
    const start = l?.start || '';
    if (!l?.course || !l.attending || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start)) continue;
    if (date < today) continue;
    const startMs = jstMs(date, start);
    if (!Number.isFinite(startMs)) continue;
    const name = String(l.name || '').trim();
    out.push({
      key: godaiKey(date, l.course),
      summary: name ? `🎾 GODAI ${name}` : '🎾 GODAI',
      location: GODAI_LOCATION,
      description: GODAI_DESCRIPTION,
      startMs,
      endMs: startMs + GODAI_LESSON_MIN * 60 * 1000,
    });
  }
  return out;
}

// Google に渡す予定の本体
export function eventBody(w: WantedEvent) {
  return {
    summary: w.summary,
    location: w.location || '',
    description: w.description || '',
    start: { dateTime: toJstIso(w.startMs), timeZone: 'Asia/Tokyo' },
    end: { dateTime: toJstIso(w.endMs), timeZone: 'Asia/Tokyo' },
    colorId: EVENT_COLOR_ID,
    extendedProperties: { private: { [BOT_MARK_KEY]: BOT_MARK_VALUE, [BOT_ID_KEY]: w.key } },
  };
}

// カレンダーにある予定(Google の応答。形は確かめていないので、項目は 1 つずつ確かめながら読む)
const keyOf = (e: unknown): unknown => prop(prop(prop(e, 'extendedProperties'), 'private'), BOT_ID_KEY) || '';
const sameEvent = (w: WantedEvent, e: unknown): boolean =>
  (prop(e, 'summary') || '') === w.summary &&
  (prop(e, 'location') || '') === (w.location || '') &&
  (prop(e, 'description') || '') === (w.description || '') &&
  (prop(e, 'colorId') || '') === EVENT_COLOR_ID &&
  Date.parse(str(prop(prop(e, 'start'), 'dateTime') || '')) === w.startMs &&
  Date.parse(str(prop(prop(e, 'end'), 'dateTime') || '')) === w.endMs;

// 望む予定とカレンダーにある予定の差分。allowDelete: 元ごとに「消してよいか」(取得に失敗した元は false)。
//   都の予約は、開始の KEEP_BEFORE_START_MS 前を過ぎていれば消さずに kept へ入れる
//   戻り値 { inserts: [w], updates: [{ id, w }], deletes: [{ id, key }], kept: [key] }。同じ目印が 2 件以上あれば 1 件を残して他は削除に回す
//   cancelledKeys: LINE から取り消したと分かっている予定の目印(B・C の控え)。allowDelete や開始時刻に関係なく消す
export function diffEvents(
  wanted: WantedEvent[],
  existing: unknown[] | null | undefined,
  { allowDelete = { site: true, tb: true, godai: true }, now = Date.now(), cancelledKeys = new Set() }: { allowDelete?: AllowDelete | undefined; now?: number | undefined; cancelledKeys?: ReadonlySet<unknown> | undefined } = {}
): EventDiff {
  const byKey = new Map<unknown, unknown>();
  const deletes: EventDiff['deletes'] = [];
  const kept: EventDiff['kept'] = [];
  for (const e of existing || []) {
    const key = keyOf(e);
    if (!key) continue;
    if (byKey.has(key)) deletes.push({ id: prop(e, 'id'), key, reason: 'duplicate' });
    else byKey.set(key, e);
  }
  const inserts: WantedEvent[] = [];
  const updates: EventDiff['updates'] = [];
  const wantedKeys = new Set<unknown>();
  for (const w of wanted) {
    wantedKeys.add(w.key);
    const e = byKey.get(w.key);
    if (!e) inserts.push(w);
    else if (!sameEvent(w, e)) updates.push({ id: prop(e, 'id'), w });
  }
  for (const [key, e] of byKey) {
    if (wantedKeys.has(key)) continue;
    if (cancelledKeys.has(key)) {
      deletes.push({ id: prop(e, 'id'), key, reason: 'cancelled' });
      continue;
    }
    const source = sourceOfKey(key);
    if (!allowDelete[source]) continue;
    // 開始時刻が読めない予定は NaN との比較で false になり、従来どおり消す
    if (source === 'site' && now >= Date.parse(str(prop(prop(e, 'start'), 'dateTime') || '')) - KEEP_BEFORE_START_MS) {
      kept.push(key);
      continue;
    }
    deletes.push({ id: prop(e, 'id'), key, reason: 'gone' });
  }
  return { inserts, updates, deletes, kept };
}

// 1 人ぶんの同期。削除 → 追加 → 更新の順に、合計 maxChanges 件まで。認証・権限のエラーは投げ、それ以外は errors に数えて続ける
export async function syncPerson(
  gcal: GcalClient,
  {
    slot,
    calendarId,
    wanted,
    allowDelete,
    cancelledKeys,
    now = Date.now(),
    maxChanges = MAX_CALENDAR_CHANGES,
    dryRun = false,
    log = () => {},
  }: { slot: string; calendarId: string; wanted: WantedEvent[]; allowDelete?: AllowDelete | undefined; cancelledKeys?: ReadonlySet<unknown> | undefined; now?: number | undefined; maxChanges?: number | undefined; dryRun?: boolean | undefined; log?: Log | undefined }
): Promise<SyncStats> {
  const todayMs = jstMs(jstTodayIso(now), '00:00');
  const existing = await gcal.listBotEvents(calendarId, { timeMin: toJstIso(todayMs), timeMax: toJstIso(todayMs + LOOKAHEAD_DAYS * 86400000) });
  const d = diffEvents(wanted, existing, { allowDelete, now, cancelledKeys });
  const stats: SyncStats = { inserted: 0, updated: 0, deleted: 0, errors: 0, remaining: 0, wanted: wanted.length, existing: existing.length, dryRun };
  if (d.kept.length) log(`[gcal:${slot}] 予約一覧から消えたが開始の 3 時間前を過ぎているので残します(受付済みとみなす): ${d.kept.map((k) => str(k)).join('・')}`);
  const total = d.deletes.length + d.inserts.length + d.updates.length;
  if (dryRun) {
    stats.remaining = total;
    stats.plan = { inserts: d.inserts.map((w) => w.key), updates: d.updates.map((u) => u.w.key), deletes: d.deletes.map((x) => x.key) };
    log(`[gcal:${slot}] dry-run: 追加 ${d.inserts.length} / 更新 ${d.updates.length} / 削除 ${d.deletes.length}(カレンダーには触らない)`);
    return stats;
  }
  let budget = maxChanges;
  const run = async (fn: () => Promise<unknown>, field: 'deleted' | 'inserted' | 'updated'): Promise<void> => {
    if (budget <= 0) return;
    budget -= 1;
    try {
      await fn();
      stats[field] += 1;
    } catch (e) {
      if (isGcalAuthError(e)) throw e;
      stats.errors += 1;
      log(`[gcal:${slot}] ${field} に失敗: ${errorMessage(e)}`);
    }
  };
  for (const x of d.deletes) await run(() => gcal.remove(calendarId, str(x.id)), 'deleted');
  for (const w of d.inserts) await run(() => gcal.insert(calendarId, eventBody(w)), 'inserted');
  for (const u of d.updates) await run(() => gcal.patch(calendarId, str(u.id), eventBody(u.w)), 'updated');
  stats.remaining = Math.max(0, total - (maxChanges - budget));
  log(`[gcal:${slot}] 追加 ${stats.inserted} / 更新 ${stats.updated} / 削除 ${stats.deleted}${stats.errors ? ` / 失敗 ${stats.errors}` : ''}${stats.remaining ? ` / 残り ${stats.remaining} 件は次回` : ''}(望む ${stats.wanted} 件・カレンダー ${stats.existing} 件)`);
  return stats;
}

// 認証・権限の失敗が続いたら 1 回だけ知らせる。KV の書き込みは「失敗の始まり」「知らせた」「直った」の 3 回だけ
export async function trackAuthFailure(env: Env, failing: boolean, { now = Date.now(), push = pushText }: { now?: number | undefined; push?: PushFn<string> | undefined } = {}): Promise<SyncState | null> {
  push = withPushLog(env, 'calendar', push); // 送った push を KV に控える(src/push-log.ts)
  if (!env.BOOKING_KV) return null;
  const raw = await env.BOOKING_KV.get(KV_SYNC_STATE);
  const st: unknown = raw ? parseJson(raw) : null;
  if (!failing) {
    if (st) await env.BOOKING_KV.delete(KV_SYNC_STATE);
    return null;
  }
  if (!st) {
    const next: SyncState = { since: now, alerted: false };
    await env.BOOKING_KV.put(KV_SYNC_STATE, JSON.stringify(next));
    return next;
  }
  // KV の値がこのファイルの書いた形でなければ、何もしない(知らせない・書き換えない。直ったときに消える)
  if (!isSyncState(st)) return null;
  if (!st.alerted && now - st.since >= ALERT_AFTER_MS) {
    if (env.LINE_CHANNEL_ACCESS_TOKEN && env.LINE_GROUP_ID) await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, MSG_CALENDAR_ALERT);
    const next: SyncState = { ...st, alerted: true, alertedAt: now };
    await env.BOOKING_KV.put(KV_SYNC_STATE, JSON.stringify(next));
    return next;
  }
  return st;
}

// 同期の本体。fetchResults(slots) / fetchTb(slots) は index.ts が渡す(Cron と /auto/calendar-sync で待ち時間が違うため)
export async function runCalendarSync(
  env: Env,
  { fetchResults, fetchTb, now = Date.now(), push = pushText, gcal, persons = null, dryRun = false, reason = 'cron', maxChanges = MAX_CALENDAR_CHANGES }: SyncOptions = {}
): Promise<SyncSkipped | SyncOutcome> {
  if (!calendarSyncEnabled(env)) return { skipped: 'disabled' };
  const cals = configuredCalendars(env).filter((c) => !persons || persons.includes(c.slot));
  if (cals.length === 0) return { skipped: 'no-calendar' };
  if (calendarSyncMode(env) === 'dry') dryRun = true;
  const slots = cals.map((c) => c.slot);
  const started = Date.now();
  const [results, tb] = await Promise.all([
    typeof fetchResults === 'function'
      ? fetchResults(slots).catch((e: unknown) => {
          console.error(`[gcal] 都の予約の取得に失敗: ${errorMessage(e)}`);
          return null;
        })
      : Promise.resolve([]),
    typeof fetchTb === 'function'
      ? fetchTb(slots).catch((e: unknown) => {
          console.error(`[gcal] テニスベアの予定の取得に失敗: ${errorMessage(e)}`);
          return null;
        })
      : Promise.resolve([]),
  ]);
  // B・C で取った予約の控え(予約サイトには行かない)。読めなければ、その回は足しも消しもしない
  const guests = await loadGuestBookings(env, now).catch((e: unknown): GuestBooking[] => {
    console.error(`[gcal] B・C の予約の控えを読めませんでした: ${errorMessage(e)}`);
    return [];
  });
  const client = gcal || createGcalClient(env, { log: (m) => console.log(`[gcal] ${m}`) });
  const out: SyncOutcome = { reason, dryRun, authFailed: false };
  for (const c of cals) {
    const site = Array.isArray(results) ? results.find((r) => r.slot === c.slot) : null;
    const t = Array.isArray(tb) ? tb.find((x) => x.slot === c.slot) : null;
    // 都: その人の結果が無い(未設定)か error なら「取れなかった」。テニスベア: 全体が落ちた(null)か error なら「取れなかった」。
    //     テニスベアの登録が無い人(配列にいない)は「予定 0 件」として扱い、残っている tb: の予定は消してよい
    const siteOk = !!site && !site.error;
    const tbOk = Array.isArray(tb) && (!t || !t.error);
    const siteWanted = siteOk ? wantedFromSite(site.reservations, { now }) : [];
    const mine = guests.filter((g) => calendarOwnerOf(g.person) === c.slot);
    const wanted = [
      ...siteWanted,
      ...wantedFromGuests(activeGuests(mine), env, { now }).filter((w) => !siteWanted.some((s) => s.key === w.key)),
      ...(tbOk ? wantedFromTennisbear(t?.events || [], { now }) : []),
    ];
    try {
      const stats = await syncPerson(client, {
        slot: c.slot,
        calendarId: c.calendarId,
        wanted,
        // GODAI の予定(godai:)は毎時の同期では触らない(Pi から届いたときに syncGodaiLessons が直す)
        allowDelete: { site: siteOk, tb: tbOk, godai: false },
        cancelledKeys: new Set(mine.filter((g) => g.cancelledAt !== undefined).map((g) => siteKey(g.id))),
        now,
        maxChanges,
        dryRun,
        log: (m) => console.log(m),
      });
      out[c.slot] = stats;
      if (!siteOk || !tbOk) stats.noDelete = [!siteOk ? 'site' : '', !tbOk ? 'tb' : ''].filter(Boolean);
    } catch (e) {
      const auth = isGcalAuthError(e);
      if (auth) out.authFailed = true;
      out[c.slot] = { error: prop(e, 'message'), auth };
      console.error(`[gcal:${c.slot}] 同期に失敗(${auth ? '認証・権限' : 'エラー'}): ${errorMessage(e)}`);
    }
  }
  try {
    await trackAuthFailure(env, out.authFailed, { now, push });
  } catch (e) {
    console.error(`[gcal] 失敗の記録に失敗: ${errorMessage(e)}`);
  }
  console.log(`[gcal] 同期 ${reason}${dryRun ? '(dry-run)' : ''}: ${slots.join('・')} / Google への通信 ${client.calls} 回 (${Date.now() - started}ms)`);
  return out;
}

// Pi から届いた GODAI の受講予定で、その人のカレンダーの godai: の予定だけを直す(都・テニスベアの予定には触らない)。
// 戻り値: 同期の結果(SyncStats)/ 止めてある・書き先が無い(skipped)/ 失敗({ error, auth })。例外は投げない
export async function syncGodaiLessons(
  env: Env,
  slot: Person,
  lessons: (GodaiSource | null | undefined)[],
  { now = Date.now(), gcal, dryRun = false }: { now?: number | undefined; gcal?: GcalClient | undefined; dryRun?: boolean | undefined } = {}
): Promise<SyncSkipped | SyncStats | SyncFailure> {
  if (!calendarSyncEnabled(env)) return { skipped: 'disabled' };
  const cal = configuredCalendars(env).find((c) => c.slot === slot);
  if (!cal) return { skipped: 'no-calendar' };
  const client = gcal || createGcalClient(env, { log: (m) => console.log(`[gcal] ${m}`) });
  try {
    return await syncPerson(client, {
      slot: `${slot}:godai`,
      calendarId: cal.calendarId,
      wanted: wantedFromGodai(lessons, { now }),
      allowDelete: { site: false, tb: false, godai: true },
      now,
      dryRun: dryRun || calendarSyncMode(env) === 'dry',
      log: (m) => console.log(m),
    });
  } catch (e) {
    const auth = isGcalAuthError(e);
    console.error(`[gcal:${slot}:godai] 同期に失敗(${auth ? '認証・権限' : 'エラー'}): ${errorMessage(e)}`);
    return { error: prop(e, 'message'), auth };
  }
}

// B・C で予約が取れた直後に、その 1 件だけをカレンダーに載せる(予約サイトには行かない。通信 2〜3 回)。もう載っていれば何もしない。例外は投げない
export async function addGuestCalendarEvent(env: Env, booking: GuestBooking, { gcal, now = Date.now() }: { gcal?: GcalClient | undefined; now?: number | undefined } = {}): Promise<'inserted' | 'exists' | 'skipped' | 'failed'> {
  const owner = calendarOwnerOf(booking.person);
  const cal = configuredCalendars(env).find((c) => c.slot === owner);
  const w = wantedFromGuests([booking], env, { now })[0];
  if (calendarSyncMode(env) !== 'on' || !calendarSyncEnabled(env) || !cal || !w) {
    console.warn(`[gcal:${owner}] ${booking.person} の予約をカレンダーに載せません(同期が止まっている・書き先が無い・過去の予約)`);
    return 'skipped';
  }
  const client = gcal || createGcalClient(env, { log: (m) => console.log(`[gcal] ${m}`) });
  try {
    if ((await client.listBotEvents(cal.calendarId, { key: w.key })).length) return 'exists';
    await client.insert(cal.calendarId, eventBody(w));
    console.log(`[gcal:${owner}] ${booking.person} の予約を追加: ${booking.date} ${booking.start} ${booking.facility}`);
    return 'inserted';
  } catch (e) {
    console.error(`[gcal:${owner}] ${booking.person} の予約を追加できませんでした(次の毎時の同期で載ります): ${errorMessage(e)}`);
    return 'failed';
  }
}

// キャンセル完了直後に、その予約の予定だけをカレンダーから消す(都のサイトには行かない)。失敗してもログだけ。戻り値: 消した件数
export async function removeCalendarEvent(env: Env, slot: string, key: string, { gcal }: { gcal?: GcalClient | undefined } = {}): Promise<number> {
  if (!calendarSyncEnabled(env)) return 0;
  const cal = configuredCalendars(env).find((c) => c.slot === slot);
  if (!cal) return 0;
  if (calendarSyncMode(env) === 'dry') {
    console.log(`[gcal:${slot}] dry-run: キャンセル直後の削除はしない`);
    return 0;
  }
  const client = gcal || createGcalClient(env, { log: (m) => console.log(`[gcal] ${m}`) });
  try {
    const items = await client.listBotEvents(cal.calendarId, { key });
    let n = 0;
    for (const it of items) if (await client.remove(cal.calendarId, str(prop(it, 'id')))) n += 1;
    console.log(`[gcal:${slot}] キャンセル直後の削除: ${n} 件`);
    return n;
  } catch (e) {
    console.error(`[gcal:${slot}] キャンセル直後の削除に失敗(開始の 3 時間前までなら次の同期で消えます): ${errorMessage(e)}`);
    return 0;
  }
}
