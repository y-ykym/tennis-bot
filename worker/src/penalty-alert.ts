// ============================================================
// フェーズ4 ペナルティ予告アラート(Cloudflare の Cron Trigger。wrangler.toml [triggers])
//
//   目的: 「今日 23:59 までにキャンセルすればペナルティが付かない」予約を取りこぼさないようにする。
//         予約サイトの取消は 利用日 <= 今日 + penaltyday(=3)日 になるとペナルティ 1 点が付く(cancel-token.ts の penaltyApplies)。
//         つまり 利用日 = 今日 + 4 日 の予約は「今日中」が無料で手放せる最後の日。日付が変わると自動的にペナルティ対象になる。
//
//   いつ: 毎朝 9:00 JST(予告)と 毎日 23:35 JST(最終確認)。
//         23:35 は フェーズ3 自動予約の LAST_DAY_DEADLINE(lib/config.ts)と同じ時刻で、
//         「この時刻以降は +4 日の枠を自動では取らない」= 対象の予約がこれ以上増えなくなる瞬間。
//
//   何を: 対象の予約だけを並べた Flex カードを LINE グループに push。各行に「キャンセル」ボタン(フェーズ1.6 と同じ postback)。
//         ボタンの期限は今日の 23:59:59。日付が変わると「時間切れです」になり、うっかり 0 時過ぎに押して
//         ペナルティ付きで取り消す事故を防ぐ(承知のうえで消すときは「よやく」からやり直せば警告付きで消せる)。
//
//   送らない場合: 対象が 0 件なら何も送らない(グループ宛の push は 1 回で 2 通消費し、無料枠は月 200 通)。
//         ただし 23:35 に予約サイトへ繋がらず確認できなかったときだけ、テキスト 1 通で「確認できませんでした」と知らせる
//         (朝 9 時は 23:35 に再挑戦できるので黙っておく)。
//         23:35 の対象が 朝 9:00 に送った内容と同じ(または減っているだけ)なら送らない(2026-09-17 本人決定。通数の節約)。
//         朝に送った予約番号を KV の penalty_alert_sent に控え(1 日 1 回の書き込み)、23:35 は朝に無かった予約があるときだけ送る。
//         朝のカードのボタンは 23:59 まで押せるので、同じ内容をもう一度送る必要はない。
//
//   二重起動: Cloudflare は同じ Cron を同じ分に 2 回起動することがある(2026-09-28 9:00 に実際に起きて 2 通届いた。
//         UTC 0:00 = JST 9:00 は Cron を動かすデータセンターが切り替わる時刻で起きやすい、との報告がコミュニティにある)。
//         対策として、予約一覧を取りに行く前に KV の penalty_alert_run に { date, kind, runId } を書く。
//         既に今日・同じ種類の控えがあれば二重起動とみなして何もしない(1 段目)。
//         2 回がほぼ同時で両方とも書いてしまったときは、一覧を取り終えた後(20 秒ほど後)にもう一度読み、
//         自分の runId でなければ相手に任せて送らない(2 段目)。KV が読めない・書けないときは従来どおり送る
//         (二重に届くより、ペナルティの予告が届かないほうが困る)。
//         手元で `--test-scheduled` を同じ日に 2 回叩くと 2 回目は「起動済み」で止まる。試すときは KV の penalty_alert_run を消す。
//
//   手元で試す: cd worker && npx wrangler dev --test-scheduled
//              curl "http://localhost:8787/__scheduled?cron=0+0+*+*+*"    (朝 9 時ぶん)
//              curl "http://localhost:8787/__scheduled?cron=35+14+*+*+*"  (23:35 ぶん)
// ============================================================
import { pushMessages } from './line.ts';
import { withPushLog } from './push-log.ts';
import { buildPenaltyAlertFlex } from './flex.ts';
import { penaltyApplies } from './cancel-token.ts';
import { formatDate, formatTime } from './format.ts';
import { errorMessage, errorStatus, isObject, isUnknownArray, parseJson } from './guard.ts';
import type { Env, FlexMessage, Message, PushFn, SiteRow } from './types.ts';

// 1 人ぶんの予約一覧の取得結果(取れたら reservations、失敗なら error)
export interface AlertPerson {
  label: string; // 呼び名
  slot?: string | undefined; // 'A' | 'B'
  error?: unknown;
  reservations?: SiteRow[] | null | undefined;
}

// 予告の対象 1 件
export interface AlertRow {
  label: string;
  slot: string | undefined;
  reservation: SiteRow;
}

// attach(キャンセルボタンの署名)に渡す時刻の情報
export interface AttachContext {
  now: number;
  today: string; // JST の "YYYY-MM-DD"
  nowHHMM: string;
  exp: number; // ボタンの期限(unix 秒)
}

export interface PenaltyAlertOptions<P extends AlertPerson = AlertPerson> {
  kind?: string | undefined; // 'morning' | 'deadline'
  now?: number | undefined;
  fetchResults?: (() => Promise<P[] | null | undefined>) | undefined; // A・B の予約一覧を取る
  attach?: ((results: P[], ctx: AttachContext) => Promise<unknown> | void) | undefined; // キャンセルボタンの data を各予約に付ける
  push?: PushFn<Message[]> | undefined;
}

export interface PenaltyAlertResult {
  rows: number;
  failed: string[];
  sent: 'flex' | 'text' | null;
  skipped?: string;
}

// 二重起動よけの控え(KV)を取った結果。duplicate = 今日もう起動済みだったときの控え
interface RunClaim {
  runId: string | null;
  duplicate?: Record<string, unknown>;
}

// 9:00 JST = 0:00 UTC / 23:35 JST = 14:35 UTC
export const MORNING_CRON = '0 0 * * *';
export const DEADLINE_CRON = '35 14 * * *';
export const PENALTY_ALERT_CRONS = [MORNING_CRON, DEADLINE_CRON];

// 一覧から penaltyday が取れなかった予約の既定値(サイトの hidden と lib/config.ts の AUTO_BOOKING.PENALTY_DAYS は 3)
export const DEFAULT_PENALTY_DAYS = 3;
// その日に送った予約番号の控え(KV)。{ date: 'YYYY-MM-DD', ids: ['予約番号', ...] }
export const KV_SENT_KEY = 'penalty_alert_sent';
// 二重起動よけ(KV)。{ date: 'YYYY-MM-DD', kind: 'morning'|'deadline', runId, at }。1 時間で消える
export const KV_RUN_KEY = 'penalty_alert_run';
const RUN_LOCK_TTL_SEC = 3600;

const JST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 86400000;

// unix ミリ秒 → JST の "YYYY-MM-DD"
export const jstDayIso = (ms: number): string => new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
// unix ミリ秒 → JST の今日 23:59:59 の unix 秒(キャンセルボタンの期限)
export function endOfJstDaySec(ms: number): number {
  const startOfDayMs = Math.floor((ms + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS;
  return Math.floor((startOfDayMs + DAY_MS) / 1000) - 1;
}
// ヘッダー右上の「9/17 23:35 現在」
const asOfText = (ms: number): string => {
  const jst = new Date(ms + JST_OFFSET_MS).toISOString();
  const [, m, d] = jst.slice(0, 10).split('-').map(Number);
  return `${m}/${d} ${jst.slice(11, 16)} 現在`;
};

// 今日はペナルティ対象でないが、明日になると対象になる = 今日 23:59 が無料キャンセルの期限
export function isFreeCancelDeadlineToday(r: { date?: string | null | undefined; penaltyDay?: number | null | undefined } | null | undefined, today: string, tomorrow: string): boolean {
  if (!r?.date) return false;
  const days = r.penaltyDay ?? DEFAULT_PENALTY_DAYS;
  return !penaltyApplies(r.date, days, today) && penaltyApplies(r.date, days, tomorrow);
}

// results: buildReservationReply と同じ形 [{ slot, label, reservations } | { slot, label, error }]
// 戻り値 { rows: [{ label, slot, reservation }](日付・開始時刻順), failed: [label] }
export function pickDeadlineToday(results: AlertPerson[], { today, tomorrow }: { today: string; tomorrow: string }): { rows: AlertRow[]; failed: string[] } {
  const rows: AlertRow[] = [];
  const failed: string[] = [];
  for (const p of results) {
    if (p.error) {
      failed.push(p.label);
      continue;
    }
    for (const r of p.reservations || []) {
      if (isFreeCancelDeadlineToday(r, today, tomorrow)) rows.push({ label: p.label, slot: p.slot, reservation: r });
    }
  }
  rows.sort(
    (a, b) =>
      (a.reservation.date || '').localeCompare(b.reservation.date || '') ||
      (a.reservation.start || '').localeCompare(b.reservation.start || '') ||
      (a.slot || '').localeCompare(b.slot || '')
  );
  return { rows, failed };
}

// Flex が 400(形式不備)で弾かれたときのテキスト版
export function alertText(rows: AlertRow[], { deadline }: { deadline: boolean }): string {
  const lines = [
    deadline
      ? '⏰ まもなく期限だッポ。今日 23:59 までにキャンセルすればペナルティは付かないッポ'
      : '⏰ 今日 23:59 までにキャンセルすればペナルティが付かない予約があるッポ',
  ];
  for (const { label, reservation: r } of rows) {
    lines.push(`・${label}  ${r.date ? formatDate(r.date) : '日付不明'} ${formatTime(r.start)}-${formatTime(r.end)} ${r.facility}`);
  }
  lines.push('「よやく」と送ると一覧からキャンセルできるッポ');
  return lines.join('\n');
}

export const MSG_ALERT_FETCH_FAILED = (labels: string[]): string =>
  `⏰ 今日 23:59 が無料キャンセルの期限だけど、予約サイトに繋がらず${labels.length ? `${labels.join('・')}の` : ''}予約を確認できなかったッポ…\n心当たりがあれば予約サイトで確認してほしいクル`;

// Flex を push し、形式不備(400)ならテキストで送り直す
async function pushFlexOrText(env: Env, flex: FlexMessage, fallbackText: string, push: PushFn<Message[]>): Promise<'flex' | 'text'> {
  try {
    await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, [flex]);
    return 'flex';
  } catch (e) {
    if (errorStatus(e) !== 400) throw e;
    console.error(`[alert] Flex の push が 400 のためテキストで再送: ${errorMessage(e)}`);
    await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, [{ type: 'text', text: fallbackText }]);
    return 'text';
  }
}

// Cron から呼ばれる本体。
//   kind         'morning'(9:00)| 'deadline'(23:35)
//   fetchResults A・B の予約一覧を取ってくる関数(index.ts の fetchAllReservations を渡す)
//   attach       予約に「キャンセル」ボタンの署名付き data を付ける関数(index.ts の attachCancelData)
// 戻り値 { rows, failed, sent }(sent: 'flex' | 'text' | null)
export async function runPenaltyAlert<P extends AlertPerson = AlertPerson>(env: Env, { kind = 'morning', now = Date.now(), fetchResults, attach, push = pushMessages }: PenaltyAlertOptions<P> = {}): Promise<PenaltyAlertResult> {
  push = withPushLog(env, 'penalty', push); // 送った push を KV に控える(src/push-log.ts)
  const started = Date.now();
  const today = jstDayIso(now);
  const tomorrow = jstDayIso(now + DAY_MS);
  const deadline = kind === 'deadline';

  // 二重起動よけ 1 段目: 今日・同じ種類の起動が既に控えてあれば何もしない(予約サイトにも行かない)
  const claim = await claimRun(env, { today, kind, now });
  if (claim.duplicate) {
    const at = claim.duplicate.at; // 控えを書いた時刻(数値でなければ今の時刻で代える)
    console.log(`[alert] ${kind}: 今日はもう起動済み(${asOfText(typeof at === 'number' ? at : now)})→ Cloudflare の二重起動とみなして送信なし`);
    return { rows: 0, failed: [], sent: null, skipped: 'duplicate_run' };
  }

  let results: P[] | null | undefined;
  try {
    if (!fetchResults) throw new TypeError('fetchResults is not a function');
    results = await fetchResults();
  } catch (e) {
    console.error(`[alert] 予約一覧の取得に失敗: ${errorMessage(e)}`);
    results = null;
  }

  // 二重起動よけ 2 段目: 2 回がほぼ同時に起動して両方とも控えを書いたときは、後から書いたほうだけが送る
  if (await lostRun(env, { today, kind, runId: claim.runId })) {
    console.log(`[alert] ${kind}: 同時に起動したもう 1 つの実行が担当するため送信なし (${Date.now() - started}ms)`);
    return { rows: 0, failed: [], sent: null, skipped: 'duplicate_run' };
  }
  if (!results || results.length === 0) {
    if (deadline) {
      await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, [{ type: 'text', text: MSG_ALERT_FETCH_FAILED([]) }]);
      return { rows: 0, failed: [], sent: 'text' };
    }
    return { rows: 0, failed: [], sent: null };
  }

  // ボタンの期限は今日の 23:59:59(日付が変わるとペナルティ対象になるため、それ以降は押せなくする)
  if (attach) {
    try {
      await attach(results, { now, today, nowHHMM: new Date(now + JST_OFFSET_MS).toISOString().slice(11, 16), exp: endOfJstDaySec(now) });
    } catch (e) {
      console.error(`[alert] キャンセルボタンの署名に失敗(ボタン無しで続行): ${errorMessage(e)}`);
    }
  }

  const { rows, failed } = pickDeadlineToday(results, { today, tomorrow });

  // 23:35: 朝 9:00 に送った内容と同じ(または減っているだけ)なら送らない。朝のカードのボタンは 23:59 まで使える
  const sentToday = await loadSentToday(env, today);
  if (deadline && rows.length > 0 && sentToday) {
    const newOnes = rows.filter((r) => !sentToday.ids.includes(r.reservation.id));
    if (newOnes.length === 0) {
      console.log(`[alert] ${kind}: 対象 ${rows.length} 件はすべて朝 9:00 に送った内容と同じ → 送信なし (${Date.now() - started}ms)`);
      return { rows: rows.length, failed, sent: null, skipped: 'same_as_morning' };
    }
  }

  if (rows.length === 0) {
    // 対象なしは送らない(通数の節約)。ただし 23:35 に「確認できなかった」ときだけは知らせる
    if (deadline && failed.length > 0) {
      await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, [{ type: 'text', text: MSG_ALERT_FETCH_FAILED(failed) }]);
      console.log(`[alert] ${kind}: 対象 0 件 / 取得失敗 ${failed.length} 人 → 確認できなかった旨を送信 (${Date.now() - started}ms)`);
      return { rows: 0, failed, sent: 'text' };
    }
    console.log(`[alert] ${kind}: 対象 0 件${failed.length ? ` / 取得失敗 ${failed.length} 人` : ''} → 送信なし (${Date.now() - started}ms)`);
    return { rows: 0, failed, sent: null };
  }

  const flex = buildPenaltyAlertFlex({ rows, kind, failedLabels: failed });
  const sent = await pushFlexOrText(env, flex, alertText(rows, { deadline }), push);
  console.log(`[alert] ${kind}: 対象 ${rows.length} 件を ${sent} で送信${failed.length ? ` / 取得失敗 ${failed.length} 人` : ''} (${Date.now() - started}ms)`);
  await saveSentToday(env, today, [...(sentToday?.ids || []), ...rows.map((r) => r.reservation.id)]);
  return { rows: rows.length, failed, sent };
}

// 二重起動よけ 1 段目。今日・同じ種類の控えが既にあれば { duplicate } を、無ければ自分の runId で控えを書いて { runId } を返す。
// KV が無い・読めない・書けないときは { runId: null }(チェックせず従来どおり送る)
async function claimRun(env: Env, { today, kind, now }: { today: string; kind: string; now: number }): Promise<RunClaim> {
  if (!env.BOOKING_KV) return { runId: null };
  try {
    const prev = parseJson((await env.BOOKING_KV.get(KV_RUN_KEY)) || 'null');
    if (isObject(prev) && prev.date === today && prev.kind === kind) return { runId: null, duplicate: prev };
    const runId = crypto.randomUUID();
    await env.BOOKING_KV.put(KV_RUN_KEY, JSON.stringify({ date: today, kind, runId, at: now }), { expirationTtl: RUN_LOCK_TTL_SEC });
    return { runId };
  } catch (e) {
    console.error(`[alert] 二重起動よけの控えを読み書きできませんでした(チェックせずに続行): ${errorMessage(e)}`);
    return { runId: null };
  }
}
// 二重起動よけ 2 段目。控えが今日・同じ種類で、runId が自分のものでなければ true(相手に任せる)。読めなければ false
async function lostRun(env: Env, { today, kind, runId }: { today: string; kind: string; runId: string | null }): Promise<boolean> {
  if (!env.BOOKING_KV || !runId) return false;
  try {
    const cur = parseJson((await env.BOOKING_KV.get(KV_RUN_KEY)) || 'null');
    return !!(isObject(cur) && cur.date === today && cur.kind === kind && cur.runId && cur.runId !== runId);
  } catch {
    return false;
  }
}

// 今日送った予約番号の控えを読む(無い・別の日・KV なし → null)
async function loadSentToday(env: Env, today: string): Promise<{ ids: unknown[] } | null> {
  if (!env.BOOKING_KV) return null;
  try {
    const v = parseJson((await env.BOOKING_KV.get(KV_SENT_KEY)) || 'null');
    return isObject(v) && v.date === today && isUnknownArray(v.ids) ? { ids: v.ids } : null;
  } catch {
    return null;
  }
}
// 送った予約番号を控える(KV の書き込みは 1 日 1〜2 回。失敗しても送信自体には影響させない)
async function saveSentToday(env: Env, today: string, ids: unknown[]): Promise<void> {
  if (!env.BOOKING_KV) return;
  try {
    await env.BOOKING_KV.put(KV_SENT_KEY, JSON.stringify({ date: today, ids: [...new Set(ids.filter(Boolean))] }), { expirationTtl: 2 * 86400 });
  } catch (e) {
    console.error(`[alert] 送信済みの控えを保存できませんでした(次回は同じ内容でも送る): ${errorMessage(e)}`);
  }
}
