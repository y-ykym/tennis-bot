// ============================================================
// フェーズ3 自動予約の Worker 側(状態の置き場・API・「せってい」コマンドの postback)
//
//   KV(BOOKING_KV):
//     auto_exclusions  { dates: ['YYYY-MM-DD'], slots: [{ park, date, start, end, facility, reason, at }], allowSlots: [{ park, date, start, end, facility, at }] }
//                      除外日・除外枠・追加枠(いずれも A/B 共通。追加枠は 2026-11-03 まで「対象に追加した枠」と呼んでいた)。
//                      allowSlots は 2026-10-25 追加: 普段はペナルティ期間(利用日 ≤ 今日+3 日)の枠を自動予約しないが、本人が「せってい」で
//                      日・開始時刻・公園 を 1 枠ずつ選んで追加した枠は、ペナルティ期間・締切・除外日に関係なく対象にする(取消にペナルティが
//                      付くことを承知のうえ)。選べるのは今日〜今日+MAX_DAYS_AHEAD の、まだ始まっていない枠。開始時刻を過ぎた枠は読むときに落とす。
//                      追加した枠は除外枠から外し、キャンセルで除外枠になった枠はここから外す(同じ枠が両方に入らない)。
//                      2026-10-15〜10-25 は「ペナルティ期間でも予約する日」(allowDates。日単位)だった
//   Pi の生存・モードは KV に書かない(2026-09-16 変更)。1 分ごとに書くと KV 無料枠(書き込み 1 日 1,000 回)を URL 登録と合わせて超え、
//   Worker がエラーを返して Pi が除外一覧を取れなくなった。代わりに、必要なときだけ登録済みの URL(トンネル)越しに Pi の /auto/status を聞く
//
//   API(Pi と Actions から。認証は lib/auto-client.ts と同じ HMAC + 時刻):
//     GET  /auto/state        → { alive, active, mode, lastSeenAt, dates, slots, allowSlots }   Actions が通知を絞る判断に使う(Pi を直接 probe する)
//     POST /auto/heartbeat    { active, mode, ... } → 除外一覧 { dates, slots, allowSlots }     Pi が 1 分おきに呼ぶ(除外一覧の取得。KV には書かない)
//     POST /auto/exclusions   { addSlots: [{ park, date, start, end, facility, reason }], dropAllowSlots: [{ date } | { date, start }] } → 除外一覧
//                             Pi が「手放した枠」を登録 / 予約が取れた日時の「追加枠」を公園を問わず消す(同じ時間に別のコートではできないため。2026-10-25)
//     POST /auto/tennisbear   { person: 'A'|'B' } → { configured, events: [{ date, start, end, park, facility, source:'tennisbear' }] }
//                             Pi が予約直前に呼ぶ(2026-09-24)。その人のテニスベアの今後の予定(tennisbear.ts)を、公園コードを付けて返す。
//                             隣の時間帯に別の場所の予定があれば Pi は自動予約を見送る。TB_EMAIL_*/TB_PASS_* が無い人は configured:false・events:[]。
//                             取得に失敗したら 502(Pi は直近の結果があればそれで判定し、無ければ見送る)。イベント名は返さない・ログにも出さない
//     POST /auto/cancel-line  { data }(LINE の取消「はい」の postback data)→ { status, reply }。Pi が webhook の 30 秒枠の外で取り消すのに使う(2026-11-24)
//     POST /auto/reservations-line {} → { status, reply }。Pi が webhook の 30 秒枠の外で「よやく」の一覧を取るのに使う(2026-12-08)
//     POST /auto/cancel       { person: 'A'|'B', date, start, park(公園コード), id?(予約番号) } → { status, reservation? }
//                             Pi の「乗り換え」(2026-11-22。上位の公園を予約できた後、優先順の低い予約を取り消す)。Worker が都のサイトにログインして
//                             その 1 件を取り消し(site.ts の cancelReservation。取消 POST は 1 回だけ)、成功したら除外枠に載せる(空いた枠を取り直さない)。
//                             取消にペナルティが付く日(利用日 ≤ 今日+3 日)は取り消さず status:'penalty' を返す(Pi 側も見ているが念のため)。
//                             status は success / not_found / mismatch / failed / unknown / penalty / auth_error。取消の関数は index.ts が cancelSite で渡す
//     GET  /auto/plans        → { plans: [{ person, label, source:'site'|'tennisbear', date, start, end, park, facility }], failed: ['太郎(都の予約)', …] }
//                             Actions が空き通知を送る直前に呼ぶ(2026-09-27)。A・B 両方の都の予約(index.ts の fetchAllReservations)と
//                             テニスベアの予定(fetchAllTennisbear)を 1 本の配列にして返す。Actions は時間が重なる枠を通知せず、
//                             接する枠は同じ公園だけ通知する(lib/auto-rules.ts の filterPlaceConflicts)。取れなかった人の分は failed に名前を入れ、
//                             取れた分だけ返す(Actions はその分だけ判定する = 安全側は「通知する」)。取得の関数は index.ts が handleAuto の
//                             オプション(fetchResults / fetchTb)で渡す(auto.ts → index.ts の循環 import を避ける)。配線が無ければ plans:null。
//                             イベント名は返さない・ログにも出さない(/auto/tennisbear と同じ)
//
//   LINE:
//     「せってい」→ 設定メニューのカード(自動予約・空き通知カードの ON/OFF ボタン、除外日・除外枠・追加枠の一覧と「解除」、
//       見出しの右に「＋ 追加」= 日付ピッカー。追加枠はその後に時間帯とコートを選ぶカード)。auto-flex.ts。2026-09-25 まで合言葉は「じどう」
//     「じどうおふ」/「じどうおん」→ 自動予約の一時停止 / 再開(カードの「OFF にする」「ON にする」もこの合言葉を送る。KV auto_switch。Pi は heartbeat の応答で受け取り、次の照会から従う。
//       停止中は Pi が mode='paused' を申告し、Actions は従来どおり全部通知する。Pi 側の .env が dry-run/off のときは LINE から ON にはできない)
//     「つうちおふ」/「つうちおん」→ 空き通知カードを止める / 戻す(カードのボタンも同じ。KV notify_switch)。Actions は /auto/state の notifyEnabled、
//       Pi は heartbeat の応答の notifyEnabled で受け取る。自動予約の結果カード・フェーズ4 の予告・「よやく」の返信は止めない
//     postback 'x|a|-|<exp>.<sig>'(日を追加。params.date に選んだ日)/ 'x|d|YYYYMMDD|<exp>.<sig>'(除外日を解除)/
//              'x|s|<公園コード>_YYYYMMDD_HHMM|<exp>.<sig>'(除外枠を解除)/
//              'x|b|-|<exp>.<sig>'(追加枠を追加: 日付ピッカー。params.date に選んだ日 → 時間帯とコートを選ぶカードを返す)/
//              'x|t|<公園コード>-…_YYYYMMDD_<開始時>-<開始時>…|<exp>.<sig>'(時間帯かコートの選択を切り替えた。値は切り替え後の選択。無しは 0。
//                カードを返すだけで KV には書かない)/ 'x|c|<同じ形>|<exp>.<sig>'(決定 = 選んだ時間帯 × コードの枠をまとめて対象に追加)/
//              'x|u|<公園コード>_YYYYMMDD_HHMM|<exp>.<sig>'(追加枠を解除)。
//              署名は cancel-token.ts と同じ HMAC 先頭 16 バイト
//     キャンセル成功時(index.ts)→ addExcludedSlots() で除外枠に(LINE の返信より先に KV へ書く)
//
//   枠キーは lib/auto-rules.ts と同じ "<公園コード>|<YYYY-MM-DD>|<HH:MM>"。過ぎた除外日・開始時刻を過ぎた除外枠は読むときに落とす
// ============================================================
import { PARK_NAMES, courtByTbCode, courtByFacility } from './courts.ts';
import { buildAutoSettingsFlex, autoSettingsText, buildPickFlex, pickText } from './auto-flex.ts';
import { fetchTennisbearEvents } from './tennisbear.ts';
import { syncGodaiLessons, addGuestCalendarEvent } from './calendar-sync.ts';
import { addGuestBooking, readGuestBooking } from './guest-bookings.ts';
import type { GuestBooking } from './guest-bookings.ts';
import { saveGodaiLessons } from './godai-rest.ts';
import { saveGodaiClasses, saveDateCoaches, saveTransferLeft, loadWatch, dropWatch, TRANSFER_PERSON } from './godai-transfer.ts';
import { watchKey } from '../../lib/godai-transfer.ts';
import { allowPersonOf, personFor } from '../../lib/auto-rules.ts';
import { AUTO_BOOKING } from '../../lib/config.ts';
import type { GodaiSource } from './calendar-sync.ts';
import { errorMessage, errorName, isObject, isRecord, isUnknownArray, kvOf, parseJson, prop, str } from './guard.ts';
import type { HourRow, ParkRow, PersonRow, PickModel, SettingsModel, SlotRow } from './auto-flex.ts';
import type { AllowPerson, Env, FlexMessage, Person, Reply } from './types.ts';

// 設定カードの返信(カードが必ず付く)
export type SettingsReply = Reply & { flex: FlexMessage };

// 除外枠・追加枠の 1 件(KV に置く形)。date・start は必ずある。ほかは normalizeSlot・addAllowedSlots が補う
// (reason: 'cancel' | 'released'、at: 登録した時刻。読むだけで使わないので中身は確かめない)
export interface ExclusionSlot {
  park?: string | null | undefined; // 公園コード
  date: string; // "YYYY-MM-DD"
  start: string; // "HH:MM"
  end?: string | null | undefined;
  facility?: string | null | undefined; // 公園名
  person?: string | null | undefined; // 追加枠だけ: 予約する名義('A' | 'B' | 'C')。無ければ普段の名義(2026-12-15)
  reason?: unknown;
  at?: unknown;
}
// 除外一覧(KV の auto_exclusions の形。pruneExclusions を通したもの)
export interface Exclusions {
  dates: string[];
  slots: ExclusionSlot[];
  allowSlots: ExclusionSlot[];
}
// 枠キーを作れるもの(公園コードか公園名・日付・開始時刻)
export interface SlotKeyInput {
  park?: string | null | undefined;
  facility?: string | null | undefined;
  date: string;
  start: string;
}
// LINE のスイッチ(KV の auto_switch・notify_switch の形)
export interface SwitchState {
  enabled: boolean;
  at?: unknown;
}
// Pi の状態(autoStatus の戻り値)
export interface AutoStatus {
  registered: boolean; // Pi の URL 登録があるか
  reachable: boolean; // /auto/status が応答したか
  alive: boolean; // 照会ループが動いているか
  active: boolean; // alive かつ mode='on'
  mode: string | null; // 'on' | 'paused' | 'dry-run' | 'off'
  lastSeenAt: number | null;
  startedAt: number | null;
  consecutiveFailures: number | null; // 空き照会の連続失敗回数
  warm: { state: unknown; failures: number; launchFailures: number | null } | null; // 先に起こしてあるブラウザの状態
  reason: string;
}
// 1 人ぶんの都の予約(index.ts の fetchAllReservations の 1 件。取れたら reservations、失敗なら error)
export interface PersonReservations {
  slot: string;
  label?: string | undefined;
  reservations?: readonly { date?: string | null | undefined; start?: string | null | undefined; end?: string | null | undefined; facility?: string | null | undefined }[] | null | undefined;
  error?: unknown;
}
// テニスベアの予定のうち、照合に使う項目
export interface TbPlanInput {
  placeCode?: string | null | undefined;
  facility?: string | null | undefined;
  date: string;
  start: string;
  end?: string | null | undefined;
}
// 1 人ぶんのテニスベアの予定(index.ts の fetchAllTennisbear の 1 件)
export interface PersonTennisbear {
  slot: string;
  events?: readonly TbPlanInput[] | null | undefined;
  error?: unknown;
}
// テニスベアの予定を Pi が照合しやすい形にしたもの
export interface TennisbearPlan {
  source: 'tennisbear';
  date: string;
  start: string;
  end: string;
  park: string | null; // 公園コード。都営以外は null
  facility: string;
}
// A・B の予定 1 件(/auto/plans の応答)
export interface Plan {
  person: string;
  label: string;
  source: 'site' | 'tennisbear';
  date: string;
  start: string;
  end: string;
  park: string | null;
  facility: string;
}
// /auto/cancel の取消関数に渡す対象と、その結果(site.ts の cancelReservation の結果のうち使う分)
export interface AutoCancelTarget {
  person: Person;
  date: string;
  start: string;
  park: string;
  id: string | undefined;
}
export interface AutoCancelResult {
  status: string;
  reservation?: { id: string; date: string | null; start: string | null; end: string | null; facility: string } | undefined;
}
// /auto/cancel-line の取消関数の結果。after = 応答の後に回す処理(ログアウト・カレンダーの削除)
export interface CancelLineResult {
  status: unknown;
  reply: unknown;
  after?: readonly (() => unknown)[] | null | undefined;
}
// /auto/godai-lessons で 1 回に受け取るコマ数の上限(2 か月ぶんで多くても 30 件ほど)
export const MAX_GODAI_LESSONS = 200;
// /auto/calendar-sync の同期関数に渡す指定
export interface SyncRequest {
  persons: Person[] | null;
  dryRun: boolean;
  reason: string;
}
// handleAuto に渡す関数(index.ts が渡す。テストでは差し替え)
export interface HandleAutoOptions {
  now?: number | undefined;
  fetchEvents?: typeof fetchTennisbearEvents | undefined;
  fetchResults?: (() => Promise<PersonReservations[]>) | undefined;
  fetchTb?: (() => Promise<PersonTennisbear[]>) | undefined;
  runSync?: ((req: SyncRequest) => Promise<unknown>) | undefined;
  syncGodai?: ((person: Person, lessons: GodaiSource[], opts: { dryRun: boolean; now: number }) => Promise<unknown>) | undefined;
  cancelSite?: ((target: AutoCancelTarget) => Promise<AutoCancelResult>) | undefined;
  addGuestEvent?: ((booking: GuestBooking) => Promise<string>) | undefined;
  cancelLine?: ((data: string, credentials: unknown) => Promise<CancelLineResult>) | undefined;
  reservationsLine?: (() => Promise<CancelLineResult>) | undefined;
}
// 「せってい」カードの postback data の中身(verifyAutoData の戻り値)
export interface AutoData {
  kind: string;
  value: string;
  exp: number;
  expired: boolean;
}

const isOptString = (v: unknown): v is string | null | undefined => v == null || typeof v === 'string';

import { AUTO_COMMAND_TEXT } from './commands.ts'; // 合言葉の定義は commands.ts(2026-09-25 まで「じどう」)
export { AUTO_COMMAND_TEXT };
export const AUTO_ON_TEXT = 'じどうおん';
export const AUTO_OFF_TEXT = 'じどうおふ';
export const KV_SWITCH = 'auto_switch'; // { enabled: boolean, at }。無ければ有効
export const NOTIFY_ON_TEXT = 'つうちおん';
export const NOTIFY_OFF_TEXT = 'つうちおふ';
export const KV_NOTIFY_SWITCH = 'notify_switch'; // { enabled: boolean, at }。無ければ有効(空き通知カードを送る)
export const AUTO_POSTBACK_PREFIX = 'x|';
export const KV_EXCLUSIONS = 'auto_exclusions';
const KV_URL_KEY = 'booking_url'; // booking.ts と同じ(Pi のトンネル URL)
// Pi の最後の照会がこの時間以内なら「照会ループは生きている」扱い(lib/config.ts の AUTO_BOOKING.ALIVE_WITHIN_MS と同じ値。
// Pi は日中 1 分・深夜 3 分おきに照会するので、その間隔 + 照会の所要でも切れない 5 分)
// 2026-11-01: 2〜6 時の照会が 10 分間隔になったため 5 分 → 12 分(5 分のままだと深夜に Pi が死んだ扱いになり、Actions が全通知・毎時監視が警告する)
export const ALIVE_WITHIN_MS = 12 * 60 * 1000;
// Pi の /auto/status をトンネル越しに聞くときの再試行(瞬断対策)とタイムアウト
export const PROBE_ATTEMPTS = 2;
const PROBE_RETRY_MS = 1500;
const PROBE_TIMEOUT_MS = 8000;
// 署名付きリクエストの時刻のずれの許容(リプレイ防止)
export const AUTH_WINDOW_MS = 5 * 60 * 1000;
// /auto/tennisbear でテニスベアを取るときの上限(Pi 側の待ち 10 秒に収める)
const TENNISBEAR_BUDGET_MS = 8000;
// 「せってい」カードの postback ボタン(解除・日を追加)の有効期限。スイッチのボタンは message アクションなので期限なし
const SETTINGS_BUTTON_TTL_SEC = 60 * 60;
// 除外日に指定できる範囲(今日から)
export const MAX_DAYS_AHEAD = 35;
// ペナルティ日数(サイトの penaltyday)。lib/config.ts の AUTO_BOOKING.PENALTY_DAYS・penalty-alert.ts の DEFAULT_PENALTY_DAYS と同じ値。
// 追加枠の利用日が 今日〜今日+この日数 なら、取消にペナルティが付く旨をカードの注記に添える
export const PENALTY_DAYS = 3;
// サイトの枠の開始時刻(2 時間枠。lib/config.ts の AUTO_BOOKING.HOUR_PRIORITY と同じ 6 つ)。「追加枠を追加」のカードの時間帯の行はこの 6 つ
export const START_HOURS = [9, 11, 13, 15, 17, 19];
const SIG_BYTES = 16;

const enc = new TextEncoder();
const b64u = (bytes: Uint8Array): string => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function hmac(secret: string | undefined, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ---- 日付(JST) ----
export const jstTodayIso = (now: number = Date.now()): string => new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
// (欠けた部分は NaN として計算する。JavaScript が undefined を数値にしたときと同じ結果)
export function jstDateTimeMs(iso: string, hhmm: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  const [hh, mm] = String(hhmm).split(':').map(Number);
  return Date.UTC(y ?? NaN, (m ?? NaN) - 1, d ?? NaN, (hh ?? NaN) - 9, mm || 0, 0);
}
function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y ?? NaN, (m ?? NaN) - 1, (d ?? NaN) + days)).toISOString().slice(0, 10);
}
// 利用日がペナルティ期間(今日〜今日+PENALTY_DAYS)か
function isPenaltyPeriod(dateIso: string, todayIso: string): boolean {
  return dateIso >= todayIso && dateIso <= addDaysIso(todayIso, PENALTY_DAYS);
}
const endOfStart = (start: string): string => `${String(Number(start.slice(0, 2)) + 2).padStart(2, '0')}:00`;
const hhmmOf = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;
// 開始時(9, 11, …)の並びを「13:00〜19:00」「9:00〜11:00・15:00〜17:00」のように、続いている枠はまとめて表す(カードの注記用)
export function hoursRangeText(hours: number[]): string {
  const sorted = [...new Set(hours)].toSorted((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    // (?? NaN は型のため。i・j は必ず配列の範囲内なので使われない)
    while (j + 1 < sorted.length && sorted[j + 1] === (sorted[j] ?? NaN) + 2) j++;
    parts.push(`${sorted[i]}:00〜${(sorted[j] ?? NaN) + 2}:00`);
    i = j + 1;
  }
  return parts.join('・');
}

// ---- 枠キー(lib/auto-rules.ts と同じ形式) ----
export function parkCodeOf(facilityOrCode: unknown): string | null {
  const s = str(facilityOrCode ?? '');
  if (PARK_NAMES[s]) return s;
  const hit = Object.entries(PARK_NAMES).find(([, name]) => s.includes(name.replace(/公園$/, '')));
  return hit ? hit[0] : null;
}
export function slotKeyOf(s: SlotKeyInput): string {
  const code = parkCodeOf(s.park ?? s.facility) ?? String(s.park ?? s.facility ?? '?');
  return `${code}|${s.date}|${s.start}`;
}
// 除外枠を保存する形に揃える(公園コード・公園名・終了時刻を補う)
// s は外から来る値(Pi のリクエスト本文・LINE のトークン)なので、項目を確かめながら読む。枠として読めなければ null
function normalizeSlot(s: unknown, now: number): ExclusionSlot | null {
  // null・undefined は項目を読めない(JavaScript のときも s.park で例外になっていた)
  if (s == null) throw new TypeError('除外枠の指定が空です');
  const date = prop(s, 'date');
  const start = prop(s, 'start');
  const rawEnd = prop(s, 'end');
  const park = parkCodeOf(prop(s, 'park') ?? prop(s, 'facility'));
  if (!park || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof start !== 'string' || !/^\d{2}:\d{2}$/.test(start)) return null;
  const end = typeof rawEnd === 'string' && /^\d{2}:\d{2}$/.test(rawEnd) ? rawEnd : `${String(Number(start.slice(0, 2)) + 2).padStart(2, '0')}:00`;
  return { park, date, start, end, facility: PARK_NAMES[park], reason: prop(s, 'reason') === 'released' ? 'released' : 'cancel', at: prop(s, 'at') ?? now };
}

// ---- 除外一覧 ----
// 一覧の項目(無ければ空)。配列でない値が入っていたら壊れているので例外(JavaScript のときも .filter で例外になっていた)
function listOf(v: unknown): unknown[] {
  if (!v) return [];
  if (!isUnknownArray(v)) throw new TypeError('除外一覧の形が違います(配列ではありません)');
  return v;
}
// 枠 1 件の形(日付・開始時刻が文字列で、公園・終了時刻は文字列か無いか)
function isExclusionSlot(v: unknown): v is ExclusionSlot {
  return isRecord(v) && typeof v.date === 'string' && typeof v.start === 'string' && isOptString(v.park) && isOptString(v.facility) && isOptString(v.end) && isOptString(v.person);
}
// ex は KV から読んだ値・テストの値なので、中身を確かめながら読む(この関数が除外一覧の「中身の確認」を兼ねる)。
// 日付・開始時刻が無い枠は掃除で落とす。あるのに形が違う枠(文字列でない など)は壊れているので例外
export function pruneExclusions(ex: unknown, now: number = Date.now()): Exclusions {
  const today = jstTodayIso(now);
  const dates = [...new Set(listOf(prop(ex, 'dates')).filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today))].toSorted();
  // 開始時刻を過ぎた枠は落とし、同じ枠は 1 つに(除外枠・追加枠とも)
  const futureUnique = (list: unknown): ExclusionSlot[] => {
    const seen = new Set<string>();
    const out: ExclusionSlot[] = [];
    for (const s of listOf(list)) {
      if (!prop(s, 'date') || !prop(s, 'start')) continue;
      if (!isExclusionSlot(s)) throw new TypeError('除外一覧の枠の形が違います');
      if (jstDateTimeMs(s.date, s.start) <= now) continue;
      const k = slotKeyOf(s);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(s);
    }
    out.sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
    return out;
  };
  const slots = futureUnique(prop(ex, 'slots'));
  const allowSlots = futureUnique(prop(ex, 'allowSlots'));
  return { dates, slots, allowSlots };
}
export async function loadExclusions(env: Env, now: number = Date.now()): Promise<Exclusions> {
  let raw: unknown = null;
  try {
    raw = parseJson((await kvOf(env).get(KV_EXCLUSIONS)) || 'null');
  } catch {
    raw = null;
  }
  return pruneExclusions(raw || { dates: [], slots: [], allowSlots: [] }, now);
}
async function saveExclusions(env: Env, ex: Exclusions, now: number = Date.now()): Promise<Exclusions> {
  const pruned = pruneExclusions(ex, now);
  await kvOf(env).put(KV_EXCLUSIONS, JSON.stringify(pruned));
  return pruned;
}
// 除外枠を追加(キャンセル成功時・Pi からの「手放し」登録)。戻り値は保存後の一覧
export async function addExcludedSlots(env: Env, slots: readonly unknown[] | null | undefined, now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  const keys = new Set(ex.slots.map(slotKeyOf));
  let added = 0;
  for (const raw of slots || []) {
    const s = normalizeSlot(raw, now);
    if (!s) continue;
    const k = slotKeyOf(s);
    if (keys.has(k)) continue;
    keys.add(k);
    ex.slots.push(s);
    added++;
    ex.allowSlots = ex.allowSlots.filter((a) => slotKeyOf(a) !== k); // 手放した枠は「追加枠」からも外す
  }
  if (added) console.log(`[auto] 除外枠を ${added} 件追加(合計 ${ex.slots.length} 件)`);
  return saveExclusions(env, ex, now);
}
export async function addExcludedDate(env: Env, dateIso: string, now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  if (!ex.dates.includes(dateIso)) ex.dates.push(dateIso);
  return saveExclusions(env, ex, now);
}
// 追加枠を追加・解除(2026-10-25)。追加したら除外枠からは外す(本人が改めて取ると決めた枠)。複数まとめて KV 書き込み 1 回
//   person = 予約する名義(2026-12-15)。普段の名義なら持たせない。同じ枠が既にあれば名義だけ置き換える
export async function addAllowedSlots(env: Env, list: readonly { park: string; date: string; start: string; person?: AllowPerson | undefined }[], now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  for (const { park, date, start, person } of list) {
    const guest = person && person !== personFor(date) ? person : null;
    const slot: ExclusionSlot = { park, date, start, end: endOfStart(start), facility: PARK_NAMES[park], ...(guest ? { person: guest } : {}), at: now };
    const k = slotKeyOf(slot);
    ex.allowSlots = [...ex.allowSlots.filter((a) => slotKeyOf(a) !== k), slot];
    ex.slots = ex.slots.filter((s) => slotKeyOf(s) !== k);
  }
  return saveExclusions(env, ex, now);
}
export const addAllowedSlot = (env: Env, slot: { park: string; date: string; start: string }, now: number = Date.now()): Promise<Exclusions> => addAllowedSlots(env, [slot], now);
export async function removeAllowedSlot(env: Env, key: string, now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  ex.allowSlots = ex.allowSlots.filter((a) => slotKeyOf(a) !== key);
  return saveExclusions(env, ex, now);
}
// 予約が取れた日の「追加枠」を消す(2026-10-25 は同じ日時だけ。2026-11-03 本人指示で「同じ日は 1 件取れたら残りの追加枠を全部消す」に)。
//   slots の要素: { date } → その日の追加枠を公園・時間帯を問わず全部消す(Pi と server.ts はこちら)。{ date, start } → その日時だけ(古い Pi からの互換)
//   person があれば、その名義の追加枠だけを消す(名義ごとに 1 件。2026-12-15)。無ければ名義を問わず消す(古い Pi からの互換)
export async function dropAllowedSlotsAt(env: Env, slots: readonly unknown[] | null | undefined, now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  // slots は Pi のリクエスト本文なので、項目を確かめながら読む(date・start は「あるかどうか」だけを見る)
  const who = (s: unknown): string => str(prop(s, 'person') || '*');
  const dates = new Set((slots || []).filter((s) => prop(s, 'date') && !prop(s, 'start')).map((s) => `${str(prop(s, 'date'))} ${who(s)}`));
  const at = new Set((slots || []).filter((s) => prop(s, 'date') && prop(s, 'start')).map((s) => `${str(prop(s, 'date'))} ${str(prop(s, 'start'))}`));
  const hitDate = (a: ExclusionSlot): boolean => dates.has(`${a.date} *`) || dates.has(`${a.date} ${allowPersonOf(a)}`);
  const before = ex.allowSlots.length;
  ex.allowSlots = ex.allowSlots.filter((a) => !hitDate(a) && !at.has(`${a.date} ${a.start}`));
  if (before === ex.allowSlots.length) return ex; // 消すものが無ければ KV に書かない(書き込みは無料枠 1 日 1,000 回)
  console.log(`[auto] 予約が取れた日の追加枠を ${before - ex.allowSlots.length} 件消しました(${[...dates, ...at].join(', ')}。* は名義を問わない)`);
  return saveExclusions(env, ex, now);
}
export async function removeExcludedDate(env: Env, dateIso: string, now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  ex.dates = ex.dates.filter((d) => d !== dateIso);
  return saveExclusions(env, ex, now);
}
export async function removeExcludedSlot(env: Env, key: string, now: number = Date.now()): Promise<Exclusions> {
  const ex = await loadExclusions(env, now);
  ex.slots = ex.slots.filter((s) => slotKeyOf(s) !== key);
  return saveExclusions(env, ex, now);
}

// ---- LINE からの一時停止スイッチ(既定は有効) ----
// スイッチの形か(enabled が真偽値)。違えば既定(有効)に戻す
function isSwitchState(v: unknown): v is SwitchState {
  return isObject(v) && typeof v.enabled === 'boolean';
}
export async function loadAutoSwitch(env: Env): Promise<SwitchState> {
  try {
    const v = parseJson((await kvOf(env).get(KV_SWITCH)) || 'null');
    return isSwitchState(v) ? v : { enabled: true, at: null };
  } catch {
    return { enabled: true, at: null };
  }
}
export async function setAutoSwitch(env: Env, enabled: boolean, now: number = Date.now()): Promise<SwitchState> {
  const v = { enabled: !!enabled, at: now };
  await kvOf(env).put(KV_SWITCH, JSON.stringify(v));
  console.log(`[auto] LINE から自動予約を ${enabled ? 'ON' : 'OFF'} にしました`);
  return v;
}

// ---- 空き通知のスイッチ(既定は有効) ----
export async function loadNotifySwitch(env: Env): Promise<SwitchState> {
  try {
    const v = parseJson((await kvOf(env).get(KV_NOTIFY_SWITCH)) || 'null');
    return isSwitchState(v) ? v : { enabled: true, at: null };
  } catch {
    return { enabled: true, at: null };
  }
}
export async function setNotifySwitch(env: Env, enabled: boolean, now: number = Date.now()): Promise<SwitchState> {
  const v = { enabled: !!enabled, at: now };
  await kvOf(env).put(KV_NOTIFY_SWITCH, JSON.stringify(v));
  console.log(`[auto] LINE から空き通知を ${enabled ? 'ON' : 'OFF'} にしました`);
  return v;
}

// ---- Pi の生存(KV ではなく、登録済みの URL 越しに Pi の /auto/status を聞く) ----
// 戻り値: { registered, reachable, alive, active, mode, lastSeenAt, startedAt, consecutiveFailures, warm, reason }
//   registered  Pi の URL 登録があるか(無ければ Pi・Docker・回線のどれかが止まっている)
//   reachable   /auto/status が応答したか
//   alive       reachable かつ照会ループが動いている(mode が on/dry-run で、最後の照会が ALIVE_WITHIN_MS 以内)
//   active      alive かつ mode='on'(このときだけ Actions は対象期間の枠を通知しない)
//   consecutiveFailures  空き照会の連続失敗回数(Pi の auto-check.sh が ⚠ を出すのと同じ値。毎時の監視が見る)
//   warm        先に起こしてあるブラウザの状態 { state, failures }(同上)
export async function autoStatus(env: Env, now: number = Date.now(), { attempts = PROBE_ATTEMPTS, retryMs = PROBE_RETRY_MS }: { attempts?: number | undefined; retryMs?: number | undefined } = {}): Promise<AutoStatus> {
  const base: AutoStatus = { registered: false, reachable: false, alive: false, active: false, mode: null, lastSeenAt: null, startedAt: null, consecutiveFailures: null, warm: null, reason: '' };
  const registered = await kvOf(env).get(KV_URL_KEY);
  if (!registered) return { ...base, reason: 'Pi からの URL 登録がありません' };
  let reason = '';
  for (let n = 1; n <= attempts; n++) {
    try {
      const res = await fetch(`${registered}/auto/status`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!res.ok) {
        reason = `HTTP ${res.status}`;
      } else {
        // Pi の応答は外から来る値なので、項目を確かめながら読む
        const st: unknown = await res.json();
        // null は項目を読めない(JavaScript のときも st.mode で例外になり、下の catch で「届かない」扱いになっていた)
        if (st == null) throw new TypeError('Pi の応答が空です');
        const rawMode = prop(st, 'mode');
        const rawLast = prop(prop(st, 'lastCycle'), 'at');
        const rawStarted = prop(st, 'startedAt');
        const rawFailures = prop(st, 'consecutiveFailures');
        const rawWarm = prop(st, 'warm');
        const warmFailures = prop(rawWarm, 'failures');
        const warmLaunch = prop(rawWarm, 'launchFailures');
        const mode = typeof rawMode === 'string' ? rawMode : 'off'; // 'on' | 'paused'(LINE で OFF) | 'dry-run' | 'off'
        const lastSeenAt = typeof rawLast === 'number' ? rawLast : null;
        const looping = mode === 'on' || mode === 'dry-run' || mode === 'paused';
        const alive = looping && lastSeenAt != null && now - lastSeenAt <= ALIVE_WITHIN_MS;
        return {
          registered: true,
          reachable: true,
          alive,
          active: alive && mode === 'on',
          mode,
          lastSeenAt,
          startedAt: typeof rawStarted === 'number' ? rawStarted : null,
          consecutiveFailures: typeof rawFailures === 'number' ? rawFailures : null,
          warm: isObject(rawWarm) ? { state: rawWarm.state ?? null, failures: typeof warmFailures === 'number' ? warmFailures : 0, launchFailures: typeof warmLaunch === 'number' ? warmLaunch : null } : null,
          reason: '',
        };
      }
    } catch (e) {
      reason = errorName(e) === 'TimeoutError' ? 'タイムアウト' : errorMessage(e);
    }
    if (n < attempts) await new Promise((r) => setTimeout(r, retryMs));
  }
  return { ...base, registered: true, reason: `Pi に届きません(${reason})` };
}

// ---- 署名付きリクエストの作成(Worker → Pi。Pi 側は lib/auto-client.ts の verifySignedRequest で検証。2026-11-24) ----
export async function signAutoRequest(secret: string | undefined, { method, path, body = '', ts = Date.now() }: { method: string; path: string; body?: string | undefined; ts?: number | undefined }): Promise<{ 'x-booking-ts': string; 'x-booking-auth': string }> {
  const auth = b64u(await hmac(secret, `${ts}\n${method.toUpperCase()} ${path}\n${body}`));
  return { 'x-booking-ts': String(ts), 'x-booking-auth': auth };
}

// ---- 署名付きリクエストの検証(lib/auto-client.ts の signRequest と対) ----
export async function verifyAutoRequest(secret: string | undefined, { method, path, body = '', ts, auth }: { method: string; path: string; body?: string | undefined; ts: string | number | null | undefined; auth: string | null | undefined }, now: number = Date.now()): Promise<boolean> {
  if (!secret || !ts || !auth) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(now - t) > AUTH_WINDOW_MS) return false;
  const expected = b64u(await hmac(secret, `${ts}\n${method.toUpperCase()} ${path}\n${body}`));
  return safeEqual(expected, auth);
}

// ---- テニスベアの予定(Pi が予約直前の隣接判定に使う。2026-09-24) ----
// テニスベアのイベントを Pi が照合しやすい形に。公園コードは place.code(courts.ts の台帳)→ コート名の順で引き、都営以外は park:null
export function tennisbearPlanOf(ev: TbPlanInput): TennisbearPlan {
  const court = courtByTbCode(ev.placeCode) || courtByFacility(ev.facility);
  return { source: 'tennisbear', date: ev.date, start: ev.start, end: ev.end || '', park: court ? court.parkCode : null, facility: ev.facility || '' };
}
export async function fetchTennisbearPlans(
  env: Env,
  person: unknown,
  { fetchEvents = fetchTennisbearEvents, budgetMs = TENNISBEAR_BUDGET_MS }: { fetchEvents?: typeof fetchTennisbearEvents | undefined; budgetMs?: number | undefined } = {}
): Promise<{ person: Person; configured: boolean; events: TennisbearPlan[] }> {
  const p = str(person || '').toUpperCase();
  if (p !== 'A' && p !== 'B') throw new Error('person は A か B');
  const email = p === 'A' ? env.TB_EMAIL_A : env.TB_EMAIL_B;
  const password = p === 'A' ? env.TB_PASS_A : env.TB_PASS_B;
  if (!email || !password) return { person: p, configured: false, events: [] };
  const events = await fetchEvents({ email, password }, { signal: AbortSignal.timeout(budgetMs), log: (msg) => console.log(`[tb:${p}] ${msg}`) });
  return { person: p, configured: true, events: events.map(tennisbearPlanOf) };
}

// ---- A・B の予定を 1 本にする(Actions の空き通知の絞り込み用。2026-09-27) ----
// results: index.ts の fetchAllReservations の戻り値 [{ slot, label, reservations } | { slot, label, error }]
// tb:      index.ts の fetchAllTennisbear の戻り値 [{ slot, events } | { slot, error }]
// 戻り値 { plans: [{ person, label, source, date, start, end, park, facility }], failed: ['太郎(都の予約)', …] }
//   都の予約は公園コードを courts.ts の台帳で引く(監視対象外の公園は park:null = 別の場所)。テニスベアは tennisbearPlanOf と同じ
export function buildPlans(results: readonly PersonReservations[] | null = [], tb: readonly PersonTennisbear[] | null = []): { plans: Plan[]; failed: string[] } {
  const plans: Plan[] = [];
  const failed: string[] = [];
  const labelOf = (slot: string): string => (results || []).find((p) => p.slot === slot)?.label || slot;
  for (const p of results || []) {
    if (p.error) {
      failed.push(`${p.label || p.slot}(都の予約)`);
      continue;
    }
    for (const r of p.reservations || []) {
      const date = r?.date;
      const start = r?.start;
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof start !== 'string' || !/^\d{2}:\d{2}$/.test(start)) continue;
      const court = courtByFacility(r.facility);
      plans.push({ person: p.slot, label: p.label || p.slot, source: 'site', date, start, end: r.end || '', park: court ? court.parkCode : null, facility: r.facility || '' });
    }
  }
  for (const t of tb || []) {
    if (t.error) {
      failed.push(`${labelOf(t.slot)}(テニスベアの予定)`);
      continue;
    }
    for (const ev of t.events || []) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ev?.date || '') || !/^\d{2}:\d{2}$/.test(ev?.start || '')) continue;
      plans.push({ person: t.slot, label: labelOf(t.slot), ...tennisbearPlanOf(ev) });
    }
  }
  plans.sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
  return { plans, failed };
}
// fetchResults / fetchTb(index.ts が渡す。テストでは差し替え)を並行して呼び、buildPlans にかける。
// どちらかが例外で落ちても、取れた方だけで返す(failed にその旨)。両方とも配線が無ければ plans:null
export async function fetchAllPlans({ fetchResults, fetchTb }: Pick<HandleAutoOptions, 'fetchResults' | 'fetchTb'> = {}): Promise<{ plans: Plan[] | null; failed: string[] }> {
  if (typeof fetchResults !== 'function' && typeof fetchTb !== 'function') return { plans: null, failed: ['取得の配線が無い'] };
  const started = Date.now();
  const [results, tb] = await Promise.all([
    fetchResults
      ? fetchResults().catch((e: unknown) => {
          console.error(`[auto] 都の予約の取得に失敗: ${errorMessage(e)}`);
          return null;
        })
      : Promise.resolve([]),
    fetchTb
      ? fetchTb().catch((e: unknown) => {
          console.error(`[auto] テニスベアの予定の取得に失敗: ${errorMessage(e)}`);
          return null;
        })
      : Promise.resolve([]),
  ]);
  const out = buildPlans(results || [], tb || []);
  if (results === null) out.failed.unshift('都の予約');
  if (tb === null) out.failed.push('テニスベアの予定');
  console.log(`[auto] /auto/plans: 予定 ${out.plans.length} 件${out.failed.length ? ` / 取れなかった分: ${out.failed.join('、')}` : ''} (${Date.now() - started}ms)`);
  return out;
}

// このモジュールが扱うパス(/auto/*)なら Response、それ以外は null
//   fetchEvents: /auto/tennisbear のテニスベア取得(テストで差し替え)。fetchResults / fetchTb: /auto/plans の A・B の予定の取得(index.ts が渡す)
//   runSync: /auto/calendar-sync(フェーズ11。Pi が予約成立の直後に呼ぶ・手動の確認にも使う)の同期関数(index.ts が渡す。{ persons, dryRun, reason } を受ける)
//   cancelSite: /auto/cancel の取消関数(index.ts が渡す。{ person, date, start, park, id } を受けて site.ts の cancelReservation の結果を返す)
export async function handleAuto(request: Request, env: Env, ctx: Pick<ExecutionContext, 'waitUntil'> | null | undefined, { now = Date.now(), fetchEvents, fetchResults, fetchTb, runSync, syncGodai, addGuestEvent, cancelSite, cancelLine, reservationsLine }: HandleAutoOptions = {}): Promise<Response | null> {
  const url = new URL(request.url);
  const p = url.pathname;
  if (!p.startsWith('/auto/')) return null;
  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return new Response('server misconfigured', { status: 500 });
  const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
  const ok = await verifyAutoRequest(
    env.BOOKING_SIGNING_SECRET,
    { method: request.method, path: p, body, ts: request.headers.get('x-booking-ts'), auth: request.headers.get('x-booking-auth') },
    now
  );
  if (!ok) {
    console.warn(`[auto] 認証に失敗: ${request.method} ${p}`);
    return new Response('unauthorized', { status: 401 });
  }
  // 本文は外から来る値なので unknown で受け、使う項目だけ field() で確かめながら読む
  let json: unknown = {};
  if (body) {
    try {
      json = parseJson(body);
    } catch {
      return new Response('bad request', { status: 400 });
    }
  }
  const field = (key: string): unknown => {
    // 本文が null だと項目を読めない(JavaScript のときも json.xxx で例外になっていた)
    if (json == null) throw new TypeError('リクエストの本文が null です');
    return prop(json, key);
  };

  if (p === '/auto/state' && request.method === 'GET') {
    const [status, ex, sw, ns] = await Promise.all([autoStatus(env, now), loadExclusions(env, now), loadAutoSwitch(env), loadNotifySwitch(env)]);
    return Response.json({ ...status, ...ex, enabled: sw.enabled, notifyEnabled: ns.enabled });
  }
  if (p === '/auto/heartbeat' && request.method === 'POST') {
    // KV には何も書かない(書き込みは無料枠 1 日 1,000 回。生存は /auto/state が Pi を直接 probe して判定する)
    const [ex, sw, ns] = await Promise.all([loadExclusions(env, now), loadAutoSwitch(env), loadNotifySwitch(env)]);
    return Response.json({ ...ex, enabled: sw.enabled, notifyEnabled: ns.enabled, serverTime: now });
  }
  if (p === '/auto/exclusions' && request.method === 'POST') {
    const dropAllowSlots = field('dropAllowSlots');
    const addSlots = field('addSlots');
    if (isUnknownArray(dropAllowSlots) && dropAllowSlots.length) await dropAllowedSlotsAt(env, dropAllowSlots, now);
    const ex = await addExcludedSlots(env, isUnknownArray(addSlots) ? addSlots : [], now);
    return Response.json(ex);
  }
  // LINE の取消「はい」を Pi 経由で(2026-11-24)。{ data: postback data } → { status, reply: { text, flex? } | null }。
  // webhook の 30 秒枠の外で取り消すため、Pi が呼んで最後まで待つ(取消・除外枠の登録はここ。ログアウトとカレンダーの削除は応答の後)
  if (p === '/auto/cancel-line' && request.method === 'POST') {
    if (typeof cancelLine !== 'function') return new Response('not implemented', { status: 501 });
    const data = field('data');
    if (typeof data !== 'string' || !data) return new Response('bad request', { status: 400 });
    const r = await cancelLine(data, field('credentials')); // credentials は B・C の取消のときだけ Pi が添える(ログに出さない)
    if (r.after?.length) {
      const done = Promise.allSettled(r.after.map((fn) => fn()));
      if (ctx?.waitUntil) ctx.waitUntil(done);
    }
    return Response.json({ status: r.status, reply: r.reply });
  }
  // 「よやく」を Pi 経由で(2026-12-08)。{} → { status: 'done', reply: { text, flex? } }。webhook の 30 秒枠の外で一覧を最後まで取る
  // (Pi が呼んで待つ。ログアウトは応答の後)
  if (p === '/auto/reservations-line' && request.method === 'POST') {
    if (typeof reservationsLine !== 'function') return new Response('not implemented', { status: 501 });
    const r = await reservationsLine();
    if (r.after?.length) {
      const done = Promise.allSettled(r.after.map((fn) => fn()));
      if (ctx?.waitUntil) ctx.waitUntil(done);
    }
    return Response.json({ status: r.status, reply: r.reply });
  }
  if (p === '/auto/cancel' && request.method === 'POST') {
    if (typeof cancelSite !== 'function') return new Response('not implemented', { status: 501 });
    const person = field('person');
    const date = field('date');
    const start = field('start');
    const park = field('park');
    const rawId = field('id');
    const id = typeof rawId === 'string' && rawId ? rawId : undefined;
    if ((person !== 'A' && person !== 'B') || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof start !== 'string' || !/^\d{2}:\d{2}$/.test(start) || typeof park !== 'string' || !PARK_NAMES[park]) {
      return new Response('bad request', { status: 400 });
    }
    const today = jstTodayIso(now);
    if (date < today || isPenaltyPeriod(date, today)) {
      console.warn(`[auto] /auto/cancel: ${date} は取消にペナルティが付く期間(または過去)のため取り消しません`);
      return Response.json({ status: 'penalty' });
    }
    let result: AutoCancelResult;
    try {
      result = await cancelSite({ person, date, start, park, id });
    } catch (e) {
      console.error(`[auto] /auto/cancel に失敗: ${errorMessage(e)}`);
      return Response.json({ status: errorName(e) === 'AuthError' ? 'auth_error' : 'failed' });
    }
    console.log(`[auto] /auto/cancel(乗り換え): ${result.status} ${person} ${date} ${start} ${PARK_NAMES[park]}`);
    if (result.status === 'success') {
      try {
        await addExcludedSlots(env, [{ park, date, start, reason: 'cancel' }], now);
      } catch (e) {
        console.error(`[auto] 除外枠の登録に失敗(取消自体は成功): ${errorMessage(e)}`);
      }
    }
    const r = result.reservation;
    return Response.json({ status: result.status, ...(r ? { reservation: { id: r.id, date: r.date, start: r.start, end: r.end, facility: r.facility } } : {}) });
  }
  // B・C で予約が取れた(2026-12-26)。{ person, id, date, start, park } → 控えに足し、カレンダーに載せる(C は B のカレンダー)。予約サイトには行かない。
  // Pi は calendar が 'failed' か、返事が無ければやり直す(同じ予約は二重に足さない)
  if (p === '/auto/guest-booked' && request.method === 'POST') {
    const booking = readGuestBooking(json, now);
    if (!booking) return new Response('bad request', { status: 400 });
    await addGuestBooking(env, booking, now);
    const calendar = await (addGuestEvent ? addGuestEvent(booking) : addGuestCalendarEvent(env, booking, { now }));
    console.log(`[auto] /auto/guest-booked: ${booking.person} ${booking.date} ${booking.start} ${booking.facility} カレンダー ${calendar}`);
    return Response.json({ calendar });
  }
  if (p === '/auto/plans' && request.method === 'GET') {
    return Response.json(await fetchAllPlans({ fetchResults, fetchTb }));
  }
  if (p === '/auto/calendar-sync' && request.method === 'POST') {
    if (typeof runSync !== 'function') return new Response('not implemented', { status: 501 });
    const person = field('person');
    const reason = field('reason');
    if (person !== undefined && person !== 'A' && person !== 'B') return new Response('bad request', { status: 400 });
    try {
      return Response.json(await runSync({ persons: person ? [person] : null, dryRun: field('dryRun') === true, reason: typeof reason === 'string' ? reason.slice(0, 20) : 'manual' }));
    } catch (e) {
      console.error(`[gcal] /auto/calendar-sync に失敗: ${errorMessage(e)}`);
      return Response.json({ error: 'カレンダーの同期に失敗しました' }, { status: 502 });
    }
  }
  // Pi が取った GODAI の受講予定を受け取り、その人のカレンダーの godai: の予定だけを直す(2026-12-11。calendar-sync.ts の syncGodaiLessons)
  if (p === '/auto/godai-lessons' && request.method === 'POST') {
    const person = field('person');
    const raw = field('lessons');
    if ((person !== 'A' && person !== 'B') || !isUnknownArray(raw) || raw.length > MAX_GODAI_LESSONS) return new Response('bad request', { status: 400 });
    // 使う項目だけを、形を確かめて写す(余分な項目は捨てる)
    const optStr = (v: unknown): string | null => (typeof v === 'string' ? v.slice(0, 40) : null);
    const lessons: GodaiSource[] = raw.map((l) => ({ date: optStr(prop(l, 'date')), start: optStr(prop(l, 'start')), name: optStr(prop(l, 'name')), course: optStr(prop(l, 'course')), attending: prop(l, 'attending') === true }));
    const sync = syncGodai ?? ((who, ls, opts) => syncGodaiLessons(env, who, ls, opts));
    const dryRun = field('dryRun') === true;
    // LINE の「おやすみ」の一覧に使うので、KV にも控える(godai-rest.ts。失敗してもカレンダーの同期は続ける)
    if (!dryRun && env.BOOKING_KV) await saveGodaiLessons(env, person, raw, now).catch((e: unknown) => console.error(`[godai] 受講予定を KV に控えられませんでした: ${errorMessage(e)}`));
    // 「ふりかえ」で選べるクラスの一覧も貯める(godai-transfer.ts。空き枠 vacancies は Pi が一緒に届ける。無くてもよい)
    const vacancies = field('vacancies');
    if (!dryRun && env.BOOKING_KV) await saveGodaiClasses(env, person, [...raw, ...(isUnknownArray(vacancies) ? vacancies.slice(0, MAX_GODAI_LESSONS) : [])]).catch((e: unknown) => console.error(`[godai] クラスの一覧を KV に控えられませんでした: ${errorMessage(e)}`));
    const left = field('transferLeft');
    if (!dryRun && env.BOOKING_KV && typeof left === 'number') await saveTransferLeft(env, person, left).catch((e: unknown) => console.error(`[godai] 振替残回数を KV に控えられませんでした: ${errorMessage(e)}`));
    if (!dryRun && env.BOOKING_KV && isUnknownArray(vacancies)) await saveDateCoaches(env, person, vacancies.slice(0, MAX_GODAI_LESSONS), now).catch((e: unknown) => console.error(`[godai] コーチ名を KV に控えられませんでした: ${errorMessage(e)}`));
    return Response.json({ [person]: await sync(person, lessons, { dryRun, now }) });
  }
  // GODAI の「空いたら振替」の見張り(2026-12-11。godai-transfer.ts)。Pi が 9 分おきに一覧を読み、振替できたら(またはあきらめたら)外す
  if (p === '/auto/godai-watch' && request.method === 'GET') {
    return Response.json({ watch: await loadWatch(env, TRANSFER_PERSON, now) });
  }
  if (p === '/auto/godai-watch-done' && request.method === 'POST') {
    const date = field('date');
    const course = field('course');
    if (typeof date !== 'string' || typeof course !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,8}$/.test(course)) return new Response('bad request', { status: 400 });
    return Response.json({ dropped: await dropWatch(env, TRANSFER_PERSON, watchKey({ date, course }), now) });
  }
  if (p === '/auto/tennisbear' && request.method === 'POST') {
    const person = field('person');
    if (person !== 'A' && person !== 'B') return new Response('bad request', { status: 400 });
    try {
      return Response.json(await fetchTennisbearPlans(env, person, fetchEvents ? { fetchEvents } : {}));
    } catch (e) {
      console.error(`[tb:${person}] 自動予約向けの取得に失敗: ${errorMessage(e)}`);
      return Response.json({ error: `テニスベアの予定を取得できませんでした(${errorName(e) === 'TennisbearAuthError' ? '認証エラー' : errorName(e) === 'TimeoutError' ? 'タイムアウト' : 'エラー'})` }, { status: 502 });
    }
  }
  return new Response('not found', { status: 404 });
}

// ---- 「せってい」カードの postback data(短い署名付き) ----
const POSTBACK_KINDS = ['a', 'd', 's', 'b', 't', 'c', 'u']; // a 除外日を追加 / d 除外日を解除 / s 除外枠を解除 / b 対象枠を追加(日付ピッカー) / t 時間帯・コートの選択を切り替え / c 決定(まとめて追加) / u 対象枠を解除
export async function signAutoData(secret: string | undefined, kind: string, value: string | null | undefined, exp: number): Promise<string> {
  if (!secret) throw new Error('署名鍵が未設定です');
  if (!POSTBACK_KINDS.includes(kind)) throw new Error('kind が不正です');
  const v = String(value || '-');
  if (/[|.]/.test(v)) throw new Error('値に使えない文字');
  const body = `x|${kind}|${v}|${exp}`;
  const sig = b64u((await hmac(secret, body)).slice(0, SIG_BYTES));
  return `${body}.${sig}`;
}
export async function verifyAutoData(secret: string | undefined, data: unknown, now: number = Date.now()): Promise<AutoData | null> {
  if (!secret || typeof data !== 'string' || !data.startsWith(AUTO_POSTBACK_PREFIX)) return null;
  const dot = data.lastIndexOf('.');
  if (dot < 0) return null;
  const body = data.slice(0, dot);
  const expected = b64u((await hmac(secret, body)).slice(0, SIG_BYTES));
  if (!safeEqual(expected, data.slice(dot + 1))) return null;
  const f = body.split('|');
  const [, kind, value, exp] = f;
  // (4 つあることを見たうえで、型の上でも「全部ある」と分かるように undefined も確かめる)
  if (f.length !== 4 || kind === undefined || value === undefined || exp === undefined || !POSTBACK_KINDS.includes(kind) || !/^\d+$/.test(exp)) return null;
  return { kind, value, exp: Number(exp), expired: Number(exp) * 1000 < now };
}

// 「じどうおん」「じどうおふ」への返信。スイッチを KV に保存し、状態カードに結果を添えて返す
export async function handleAutoSwitchCommand(env: Env, enabled: boolean, { now = Date.now() }: { now?: number | undefined } = {}): Promise<SettingsReply> {
  await setAutoSwitch(env, enabled, now);
  const status = await autoStatus(env, now);
  let note: string;
  if (enabled) {
    note = '自動予約を ON にしたッポ。Pi は次の照会(1〜3 分以内)から予約を再開するッポ';
    if (status.reachable && status.mode !== 'on' && status.mode !== 'paused') {
      note += `。ただし Pi 側の設定が ${status.mode}(.env の AUTO_BOOKING)だから、Pi の設定を on にするまで実際には予約しないッポ`;
    } else if (!status.reachable) {
      note += '(いま Pi に届いていないッポ。Pi が動いていれば、復帰後に反映されるッポ)';
    }
  } else {
    note = '自動予約を OFF にしたッポ。Pi は次の照会(1〜3 分以内)から予約せず、空きは従来どおり通知カードで届くッポ。再開は「ON にする」だッポ';
  }
  return buildAutoSettingsReply(env, { now, note });
}

// 「つうちおん」「つうちおふ」への返信。空き通知カードのスイッチを KV に保存し、状態カードに結果を添えて返す
export async function handleNotifySwitchCommand(env: Env, enabled: boolean, { now = Date.now() }: { now?: number | undefined } = {}): Promise<SettingsReply> {
  await setNotifySwitch(env, enabled, now);
  const note = enabled
    ? '空き通知を ON にしたッポ。次の空きチェック(3 分以内)から、新しい空きのカードが届くッポ'
    : '空き通知を OFF にしたッポ。新しい空きのカードは届かないッポ(自動予約と、その結果カード・予告カード・「よやく」は動くッポ)。戻すのは「ON にする」だッポ';
  return buildAutoSettingsReply(env, { now, note });
}

// 「せってい」への返信(設定メニューのカード)。戻り値 { flex, text }
export async function buildAutoSettingsReply(env: Env, { now = Date.now(), note = null }: { now?: number | undefined; note?: string | null | undefined } = {}): Promise<SettingsReply> {
  const [piStatus, ex, sw, ns] = await Promise.all([autoStatus(env, now), loadExclusions(env, now), loadAutoSwitch(env), loadNotifySwitch(env)]);
  const status = { ...piStatus, enabled: sw.enabled, notifyEnabled: ns.enabled };
  const today = jstTodayIso(now);
  const exp = Math.floor(now / 1000) + SETTINGS_BUTTON_TTL_SEC;
  const secret = env.BOOKING_SIGNING_SECRET;
  const dates: SettingsModel['dates'] = [];
  for (const d of ex.dates) dates.push({ date: d, removeData: await signAutoData(secret, 'd', d.replace(/-/g, ''), exp) });
  const slots: SlotRow[] = [];
  for (const s of ex.slots) {
    slots.push({ ...s, removeData: await signAutoData(secret, 's', `${s.park}_${s.date.replace(/-/g, '')}_${s.start.replace(':', '')}`, exp) });
  }
  const addData = await signAutoData(secret, 'a', '-', exp);
  // 追加枠(2026-10-25)。各行に「解除」(u)、見出しの右に「＋ 追加」(b。日付ピッカー → 時間帯とコートを選ぶカード)
  const allowSlots: SlotRow[] = [];
  for (const s of ex.allowSlots) {
    const who = allowPersonOf(s);
    allowSlots.push({ ...s, penalty: isPenaltyPeriod(s.date, today), personLabel: who === personFor(s.date) ? null : personLabelOf(env, who), removeData: await signAutoData(secret, 'u', slotValueOf(s), exp) });
  }
  const addSlotData = await signAutoData(secret, 'b', '-', exp);
  const model: SettingsModel = { status, dates, slots, allowSlots, addData, addSlotData, today, maxDate: addDaysIso(today, MAX_DAYS_AHEAD), note };
  return { flex: buildAutoSettingsFlex(model), text: autoSettingsText(model) };
}
// postback の値。解除(u)は 1 枠 "<公園コード>_YYYYMMDD_HHMM"。選択の切り替え(t)・決定(c)は "<公園コード>-…_YYYYMMDD_<開始時>-…_<予約済みの開始時>-…"
// (公園・時間帯とも無ければ "0"。開始時は 2 桁)。例 "1050-1160_20261026_13-15-17_09"
//   4 つ目の「予約済みの開始時」は 2026-11-03 追加: 日を選んだときに A・B の都の予約一覧を見て決め、以後のカードはこれを持ち回る
//   (押すたびにサイトへ見に行かない)。この時間帯は選べない。古い形(3 つ)のカードも受け付ける
//   5 つ目の名義(A・B・C)は 2026-12-15 追加。無ければ普段の名義。予約済みの開始時(4 つ目)は普段の名義の分なので、別名義のときは使わない
// 追加枠で選べる名義(2026-12-15)。2026-12-27 から設定(lib/config.ts の ALLOW_PERSONS)で決める
const isAllowPerson = (v: unknown): v is AllowPerson => AUTO_BOOKING.ALLOW_PERSONS.some((p) => p === v);
// 名義の呼び名(LABEL_A ほか)。無ければ A・B・C のまま
function personLabelOf(env: Env, p: string): string {
  const label = p === 'A' ? env.LABEL_A : p === 'B' ? env.LABEL_B : p === 'C' ? env.LABEL_C : undefined;
  return label || p;
}
const slotValueOf = (s: ExclusionSlot): string => `${s.park}_${s.date.replace(/-/g, '')}_${s.start.replace(':', '')}`;
const hoursValueOf = (hours: number[]): string => (hours.length ? hours.toSorted((a, b) => a - b).map((h) => String(h).padStart(2, '0')).join('-') : '0');
const pickValueOf = (parks: string[], hours: number[], date: string, blocked: number[] = [], person: AllowPerson = 'A'): string =>
  `${parks.length ? parks.toSorted().join('-') : '0'}_${date.replace(/-/g, '')}_${hoursValueOf(hours)}_${hoursValueOf(blocked)}_${person}`;
// 戻り値 { park, date, start } | null
function parseSlotValue(value: string): { park: string; date: string; start: string } | null {
  const m = String(value).match(/^(\d{4})_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})$/);
  if (!m) return null;
  // 一致したときは 6 つの ( ) が必ず入っている(既定値の '' は型のためで、使われない)
  const [, park = '', y = '', mo = '', d = '', hh = '', mi = ''] = m;
  if (!PARK_NAMES[park]) return null;
  return { park, date: `${y}-${mo}-${d}`, start: `${hh}:${mi}` };
}
// 戻り値 { parks: ['1040', …], hours: [13, 15, …], blocked: [9, …], date, person } | null。知らない公園コード・無い開始時は落とす。
//   blocked は普段の名義の予約済み。別名義を選んでいるときは、選べない時間帯にしない(hours からも落とさない)
function parsePickValue(value: string): { parks: string[]; hours: number[]; blocked: number[]; date: string; person: AllowPerson } | null {
  const m = String(value).match(/^(0|\d{4}(?:-\d{4})*)_(\d{4})(\d{2})(\d{2})_(0|\d{2}(?:-\d{2})*)(?:_(0|\d{2}(?:-\d{2})*))?(?:_([A-Z]))?$/);
  if (!m) return null;
  // 一致したときは前の 5 つの ( ) が必ず入っている(既定値の '' は型のためで、使われない)。6 つ目(予約済み)・7 つ目(名義)は古いカードには無い
  const [, parksRaw = '', y = '', mo = '', d = '', hoursRaw = '', blockedRaw, personRaw] = m;
  const date = `${y}-${mo}-${d}`;
  const parks = parksRaw === '0' ? [] : [...new Set(parksRaw.split('-'))].filter((p) => PARK_NAMES[p]);
  const hoursOf = (v: string | undefined): number[] => (!v || v === '0' ? [] : [...new Set(v.split('-').map(Number))].filter((h) => START_HOURS.includes(h)));
  // 使わなくした名義の古いカードは受け付けない(黙って A で予約しない。2026-12-27)
  if (personRaw !== undefined && !isAllowPerson(personRaw)) return null;
  const person: AllowPerson = personRaw ?? 'A';
  const blocked = hoursOf(blockedRaw);
  const active = person === personFor(date) ? blocked : [];
  return { parks, hours: hoursOf(hoursRaw).filter((h) => !active.includes(h)), blocked, date, person };
}
// その日に A・B のどちらかが既に取っている都の予約と時間が重なる開始時(2026-11-03)。results = fetchAllReservations の戻り値。
// 戻り値 { blocked: [9, …], failed: ['太郎(都の予約)', …] }(failed があれば、その人の分は分からない)
//   person を渡すとその名義の予約だけを見る(追加枠の名義は普段の名義を渡す。2026-12-15)
export function blockedHoursOf(results: readonly PersonReservations[] | null, date: string, person: string | null = null): { blocked: number[]; failed: string[] } {
  const { plans, failed } = buildPlans(person && results ? results.filter((r) => r.slot === person) : results, []);
  // 開始時刻は buildPlans が "HH:MM" と確かめているので、読めない(null)ことはない。?? 0 は型のため(JavaScript の比較・足し算でも null は 0 として扱われていた)
  const startMin = (p: Plan): number => minutesOf(p.start) ?? 0;
  const blocked = START_HOURS.filter((h) => plans.some((p) => p.date === date && startMin(p) < (h + 2) * 60 && h * 60 < (minutesOf(p.end) ?? startMin(p) + 120)));
  return { blocked, failed };
}
const minutesOf = (hhmm: string | null | undefined): number | null => {
  const m = String(hhmm ?? '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
// 指定できる日か(実在する日で、今日〜今日+MAX_DAYS_AHEAD)
const isPickableDate = (date: string, today: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(date) && addDaysIso(date, 0) === date && date >= today && date <= addDaysIso(today, MAX_DAYS_AHEAD);
// その日のうち、まだ始まっていない枠の開始時
const futureHours = (date: string, now: number): number[] => START_HOURS.filter((h) => jstDateTimeMs(date, hhmmOf(h)) > now);
// 時間帯とコートを選ぶカード(複数選択。2026-10-25)。hours/parks = いま選んでいるもの。各行のボタンには「押した後の選択」を載せ、「決定」には今の選択を載せる。
//   blocked = 既に予約がある開始時(押せない行「予約済み」として出す。2026-11-03)。warn = カードに添える注意(予約一覧が取れなかった等)
async function buildPickReply(
  env: Env,
  {
    date,
    hours,
    parks,
    blocked = [],
    person = 'A',
    today,
    now,
    warn = null,
  }: { date: string; hours: number[]; parks: string[]; blocked?: number[] | undefined; person?: AllowPerson | undefined; today: string; now: number; warn?: string | null | undefined }
): Promise<SettingsReply> {
  const exp = Math.floor(now / 1000) + SETTINGS_BUTTON_TTL_SEC;
  const secret = env.BOOKING_SIGNING_SECRET;
  const main = personFor(date);
  // 予約済みの時間帯(blocked)は普段の名義の分。別名義のときは選べる行のまま(Pi が予約の直前にその名義の一覧で重なりを見る)
  const active = person === main ? blocked : [];
  const pv = (p: string[], h: number[], who: AllowPerson = person): string => pickValueOf(p, h, date, blocked, who);
  const hourRows: HourRow[] = [];
  for (const h of futureHours(date, now)) {
    if (active.includes(h)) {
      hourRows.push({ hour: h, label: `${h}:00〜${h + 2}:00`, selected: false, blocked: true, data: null });
      continue;
    }
    const on = hours.includes(h);
    const next = on ? hours.filter((x) => x !== h) : [...hours, h];
    hourRows.push({ hour: h, label: `${h}:00〜${h + 2}:00`, selected: on, data: await signAutoData(secret, 't', pv(parks, next), exp) });
  }
  const parkRows: ParkRow[] = [];
  for (const [park, name] of Object.entries(PARK_NAMES)) {
    const on = parks.includes(park);
    const next = on ? parks.filter((p) => p !== park) : [...parks, park];
    parkRows.push({ park, name, selected: on, data: await signAutoData(secret, 't', pv(next, hours), exp) });
  }
  // 名義(2026-12-15)。押すとその名義に切り替わる(1 つだけ選ぶ)。別名義から普段の名義に戻すと、予約済みの時間帯の選択は外す
  const personRows: PersonRow[] = [];
  const choices = AUTO_BOOKING.ALLOW_PERSONS;
  for (const p of choices.length > 1 ? choices : []) {
    const keep = p === main ? hours.filter((h) => !blocked.includes(h)) : hours;
    personRows.push({ person: p, label: personLabelOf(env, p), selected: p === person, data: await signAutoData(secret, 't', pv(parks, keep, p), exp) });
  }
  const count = hours.length * parks.length;
  const confirmData = count ? await signAutoData(secret, 'c', pv(parks, hours), exp) : null;
  const guest = person !== main ? personLabelOf(env, person) : null;
  const model: PickModel = { date, penalty: isPenaltyPeriod(date, today), hours: hourRows, parks: parkRows, persons: personRows, guest, count, confirmData, warn: guest ? null : warn };
  return { flex: buildPickFlex(model), text: pickText(model) };
}

export const MSG_AUTO_EXPIRED = '時間切れだッポ… 「せってい」からやり直してほしいクル';
export const MSG_AUTO_BAD_DATE = 'その日は指定できないッポ(今日から 35 日先まで)。「せってい」からやり直してほしいクル';
export const MSG_AUTO_BAD_SLOT = 'その枠は指定できないッポ(今日から 35 日先までの、まだ始まっていない枠だけ)。「せってい」からやり直してほしいクル';

// 「せってい」カードのボタン(postback)を処理する。戻り値 { flex, text } | { text } | null(無視)
//   fetchResults: A・B の都の予約一覧の取得(index.ts の fetchAllReservations。追加枠の日を選んだとき、予約済みの時間帯を選べなくするのに使う。2026-11-03)。
//   無ければ(テスト等)全部の時間帯を出す
export async function handleAutoPostback(
  env: Env,
  data: unknown,
  params: unknown,
  { now = Date.now(), fetchResults = null }: { now?: number | undefined; fetchResults?: (() => Promise<PersonReservations[]>) | null | undefined } = {}
): Promise<Reply | null> {
  const t = await verifyAutoData(env.BOOKING_SIGNING_SECRET, data, now);
  if (!t) {
    console.warn('[auto] 署名不正の postback を無視しました');
    return null;
  }
  if (t.expired) return { text: MSG_AUTO_EXPIRED };
  const today = jstTodayIso(now);
  const fmt = (iso: string): string => {
    const [y, m, d] = iso.split('-').map(Number);
    return `${m}/${d}(${'日月火水木金土'[new Date(Date.UTC(y ?? NaN, (m ?? NaN) - 1, d ?? NaN)).getUTCDay()]})`;
  };
  let note: string;
  if (t.kind === 'a') {
    // params は LINE の日付ピッカーが付ける値(外から来る)。date が "YYYY-MM-DD" の文字列かを確かめる
    const picked = prop(params, 'date');
    if (typeof picked !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(picked) || picked < today || picked > addDaysIso(today, MAX_DAYS_AHEAD)) return { text: MSG_AUTO_BAD_DATE };
    await addExcludedDate(env, picked, now);
    note = `${fmt(picked)} を除外日に追加したッポ(この日は自動予約せず、空き通知もしないッポ)`;
    console.log(`[auto] 除外日を追加: ${picked}`);
  } else if (t.kind === 'd') {
    const iso = `${t.value.slice(0, 4)}-${t.value.slice(4, 6)}-${t.value.slice(6, 8)}`;
    await removeExcludedDate(env, iso, now);
    note = `${fmt(iso)} の除外を解除したッポ(この日も自動予約の対象になるッポ)`;
    console.log(`[auto] 除外日を解除: ${iso}`);
  } else if (t.kind === 'b') {
    // 日付ピッカーで日を選んだ → 時間帯とコートを選ぶカードを返す(まだ KV には書かない)。その日の枠が全部始まっていれば断る
    const date = str(prop(params, 'date') || '');
    if (!isPickableDate(date, today) || !futureHours(date, now).length) return { text: MSG_AUTO_BAD_SLOT };
    // A・B の都の予約一覧を見て、既に予約がある時間帯は選べない行にする(2026-11-03)。取れなかった人がいれば注意を添えて全部出す
    let blocked: number[] = [];
    let warn: string | null = null;
    if (typeof fetchResults === 'function') {
      try {
        const r = blockedHoursOf(await fetchResults(), date, personFor(date));
        blocked = r.blocked;
        if (r.failed.length) warn = `${r.failed.join('・')}が取れなかったから、予約済みの時間帯も出ているッポ`;
      } catch (e) {
        console.warn(`[auto] 追加枠: 予約一覧が取れませんでした(${errorMessage(e)})`);
        warn = '都の予約一覧が取れなかったから、予約済みの時間帯も出ているッポ';
      }
    }
    const open = futureHours(date, now).filter((h) => !blocked.includes(h));
    console.log(`[auto] 追加枠: ${date} の時間帯とコートを選ぶカードを返す(予約済み ${blocked.length} 時間帯${warn ? `。${warn}` : ''})`);
    // 全部予約済みでも、別名義に切り替えれば選べるのでカードは返す(2026-12-15)
    if (!open.length) warn = `${warn ? `${warn}。` : ''}普段の名義はまだ始まっていない時間帯が全部予約済みだッポ${AUTO_BOOKING.ALLOW_PERSONS.length > 1 ? '。別の名義なら選べるッポ' : ''}`;
    return buildPickReply(env, { date, hours: [], parks: [], blocked, today, now, warn });
  } else if (t.kind === 't' || t.kind === 'c') {
    // 時間帯・コートの選択を切り替えた(t。カードを返すだけ)/ 決定(c。選んだ時間帯 × コートの枠をまとめて追加)。
    // 古いカードから押して、もう始まった時間帯は落とす。日が範囲外・残る枠が無ければ受け付けない
    const s = parsePickValue(t.value);
    if (!s || !isPickableDate(s.date, today)) return { text: MSG_AUTO_BAD_SLOT };
    const hours = s.hours.filter((h) => futureHours(s.date, now).includes(h));
    if (t.kind === 't') {
      if (!futureHours(s.date, now).length) return { text: MSG_AUTO_BAD_SLOT };
      return buildPickReply(env, { date: s.date, hours, parks: s.parks, blocked: s.blocked, person: s.person, today, now });
    }
    if (!hours.length || !s.parks.length) return { text: MSG_AUTO_BAD_SLOT };
    const toAdd: { park: string; date: string; start: string; person: AllowPerson }[] = [];
    for (const park of s.parks) for (const h of hours) toAdd.push({ park, date: s.date, start: hhmmOf(h), person: s.person });
    await addAllowedSlots(env, toAdd, now);
    const added = toAdd.map((a) => `${a.park}|${a.date}|${a.start}`);
    const names = s.parks.map((p) => PARK_NAMES[p]).join('・');
    const guest = s.person !== personFor(s.date) ? personLabelOf(env, s.person) : null;
    note = `${fmt(s.date)} ${hoursRangeText(hours)} ${names} の ${added.length} 枠を${guest ? ` ${guest} の名義で` : ''}追加枠に入れたッポ(空きが出れば自動予約するッポ${isPenaltyPeriod(s.date, today) ? '。ペナルティ期間だから、取り消すとペナルティ 1 点が付くッポ' : ''}${guest ? `。取れたら「よやく」とカレンダーに載るッポ` : ''})`;
    console.log(`[auto] 追加枠を追加: ${added.join(', ')}${guest ? ` (名義 ${s.person})` : ''}`);
  } else if (t.kind === 'u') {
    const s = parseSlotValue(t.value);
    if (!s) return { text: MSG_AUTO_BAD_SLOT };
    const key = `${s.park}|${s.date}|${s.start}`;
    await removeAllowedSlot(env, key, now);
    note = `${fmt(s.date)} ${s.start.replace(/^0/, '')} ${PARK_NAMES[s.park]} を追加枠から外したッポ(普段の判定に戻るッポ)`;
    console.log(`[auto] 追加枠を解除: ${key}`);
  } else {
    const [park = '', ymd, hhmm] = t.value.split('_');
    // 値は自分で署名したものなので 3 つに分かれる。分かれなければ壊れている(JavaScript のときも ymd.slice で例外になっていた)
    if (ymd === undefined || hhmm === undefined) throw new TypeError('除外枠の値の形が違います');
    const key = `${park}|${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}|${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`;
    await removeExcludedSlot(env, key, now);
    note = `${fmt(key.split('|')[1] ?? '')} ${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)} ${PARK_NAMES[park] || park} の除外を解除したッポ(空きが出れば自動予約の対象になるッポ)`;
    console.log(`[auto] 除外枠を解除: ${key}`);
  }
  return buildAutoSettingsReply(env, { now, note });
}
