// ============================================================
// 自宅の予約サーバー(Pi)の生存監視。Cloudflare の Cron Trigger(wrangler.toml [triggers])で 1 時間ごとに動く。
//
//   見るもの: (1) Pi が Worker に登録した URL が KV にあるか(registrar が 4 分ごとに登録、TTL 10 分。無い = Pi か Docker が止まっている、
//                 または Pi から外に出られない)
//             (2) あれば、その URL の /warmup がトンネル越しに応答するか(トンネルが死んでいないか)。
//                 トンネルの数秒〜10 秒の切断や、コンテナの作り直し(20〜30 秒)で鳴らさないよう、20 秒おきに 4 回(約 1 分幅)試して
//                 全部ダメなら失敗とする(2026-09-13 21:00 の初回は 10 秒幅でデプロイの瞬間に当たり誤報した)
//             (3) 応答すれば、/auto/status で自動予約が働いているか(照会ループ・空き照会の連続失敗・ブラウザの起動。autoIssue())
//             (4) LINE の今月の通数(今月の上限に迫っていないか。fetchLineQuota())
//             (3)(4) は 2026-11-01 まで毎月 1 日の LINE のお知らせで本人に手で確認してもらっていたもの。異常のときだけ知らせる形に置き換えた
//   知らせ方: 失敗したら LINE グループに 1 回だけ「止まっています」を push(1 時間間隔なので初回で知らせる)。
//             復帰したら「復帰しました」を 1 回 push。連続失敗中に毎回鳴らさない
//   状態:     KV の monitor_state に { fails, alerted, since, autoAlerted, quotaWarnedMonth, quotaEndedMonth, pending } を保存(Worker は毎回まっさらで起きるため)
//   順番:     **状態を保存してから送る**。逆(送ってから保存)にすると、
//             (a) KV が書けないとき「知らせた」記録が残らず、毎時同じ警報を送り続ける
//             (b) LINE が失敗すると例外で保存まで届かず、次の回も同じ判定をやり直し、停止時間が実態より長く出る
//             2026-09-16 に (a)(b) が同時に起き、⚠️ を夜通し連投 → LINE の通数上限 → 復帰通知が 6 時間遅れ、
//             「停止 約960分」(実際は約10時間)と表示された。送れなかった知らせは pending に積んで次の回に再送する
//
// 手元で試す: wrangler dev --test-scheduled → curl "http://localhost:8787/__scheduled?cron=0+*+*+*+*"
// ============================================================
import { pushText, pushMessages } from './line.ts';
import { withPushLog } from './push-log.ts';
import { buildQuotaWarnFlex, buildQuotaEndFlex, quotaWarnText, quotaEndText, quotaResumeLabel } from './quota-flex.ts';
import { autoStatus } from './auto.ts';
import { errorMessage, errorName, errorStatus, isFlexMessage, isRecord, isUnknownArray, kvOf, parseJson, prop } from './guard.ts';
import type { Env, Message, PushFn } from './types.ts';

// 今月の LINE の通数(消費と上限)
export interface LineQuota {
  usage: number;
  limit: number;
}

// 予約サーバーの確認の結果(probeBookingServer)
export interface ProbeResult {
  ok: boolean;
  reason?: string;
}

// Pi の /auto/status のうち、監視が見る項目(auto.ts の autoStatus の戻り値をそのまま渡せる)
export interface AutoProbe {
  reachable?: boolean | undefined;
  mode?: string | null | undefined;
  lastSeenAt?: number | null | undefined;
  startedAt?: number | null | undefined;
  consecutiveFailures?: number | null | undefined;
  warm?: { failures: number; launchFailures?: number | null | undefined } | null | undefined;
}

// 自動予約が働いていない理由(autoIssue の戻り値)
export interface AutoIssue {
  kind: 'stalled' | 'scrape_failing' | 'browser_failing';
  text: string;
}

// 送る知らせ 1 件。送れなかったぶんは KV に持ち越す。flex は KV から読み戻した値のこともあるので、送る直前に形を確かめる
interface PendingMessage {
  at: number; // 知らせを作った時刻(ms)
  text: string;
  flex?: unknown;
}

// 監視の状態(KV monitor_state)
interface MonitorState {
  fails: number; // 予約サーバーに連続で繋がらなかった回数
  alerted: boolean; // 繋がらないことを知らせたか
  since: number | null; // 繋がらなくなった時刻(ms)
  autoAlerted: boolean; // 自動予約が働いていないことを知らせたか
  quotaWarnedMonth: string | null; // 通数の ⚠️ を送った月('YYYY-MM')
  quotaEndedMonth: string | null; // 「今月の通知はここまで」を送った月
  pending?: PendingMessage[]; // 送れずに持ち越した知らせ
}

export interface MonitorResult {
  ok: boolean;
  fails: number;
  notified: 'down' | 'up' | null;
  autoNotified: AutoIssue['kind'] | 'resumed' | null;
  quotaNotified: number | null;
  sent: number;
  pending: number;
  saved: boolean;
}

export interface MonitorOptions {
  now?: number | undefined;
  probe?: ((env: Env) => Promise<ProbeResult>) | undefined;
  status?: ((env: Env, now: number) => Promise<AutoProbe>) | undefined;
  quota?: ((accessToken: string | undefined) => Promise<number | LineQuota>) | undefined;
  push?: PushFn<string> | undefined;
  pushCard?: PushFn<Message[]> | undefined;
}

// 持ち越した知らせとして読める形か(文面と時刻があるもの)
function isPendingMessage(m: unknown): m is PendingMessage {
  return isRecord(m) && typeof m.text === 'string' && typeof m.at === 'number';
}

// KV から読んだ監視の状態を、型の付いた形にする。このファイルが書いた形でない項目は「無い」ものとして扱う
// (数でない fails は JavaScript の数値変換と同じに読む)。
// null は例外(JavaScript のときも項目を読めず例外になっていた)。数値・文字・配列は「項目が何も無い」のと同じ扱い(これも前と同じ。監視を止めない)
function readState(raw: unknown): MonitorState & { rawPending: unknown } {
  if (raw === null) throw new TypeError('KV の監視の状態(monitor_state)が null です');
  const v = isRecord(raw) ? raw : {};
  return {
    fails: Number(v.fails),
    alerted: v.alerted === true,
    since: typeof v.since === 'number' ? v.since : null,
    autoAlerted: v.autoAlerted === true,
    quotaWarnedMonth: typeof v.quotaWarnedMonth === 'string' && v.quotaWarnedMonth ? v.quotaWarnedMonth : null,
    quotaEndedMonth: typeof v.quotaEndedMonth === 'string' && v.quotaEndedMonth ? v.quotaEndedMonth : null,
    rawPending: v.pending,
  };
}

// LINE の通数の見張り(2026-11-01〜)。無料枠は月 200 通(グループ宛は 1 回で 2 通)。超えると月末まで push が全部 429 で止まり、
// 空き通知も結果カードも黙って届かなくなる。今月の消費が上限の QUOTA_WARN_MARGIN 通手前に達したら、その月に 1 回だけ ⚠️ を送る(送った月を monitor_state に控える)。
// 2026-10-31 までは毎月 1 日に「先月の通数を LINE Official Account Manager で確認」という手作業の案内を送っていた(10 月の実績 136 通)。
// 通数の API が読めないとき(障害・権限)は今回は見ない(次の毎時に見直す。鳴らさない)
// 上限は LINE に聞く(fetchLineQuotaLimit。2026-11-16〜。プランを変えても手直しが要らないように)。読めないときだけ QUOTA_LIMIT を使う。
// ⚠️ は上限の QUOTA_WARN_MARGIN 通手前(200 通なら 160)、「今月は終わり」は QUOTA_LAST_MARGIN 通手前(200 通なら 190)。
// 上限なしのプラン(type: none)は見張らない
export const QUOTA_LIMIT = 200;
export const QUOTA_WARN_MARGIN = 40;
export const QUOTA_LAST_MARGIN = 10;
// 上限に達した後は「止まりました」を送る手段が無い(その push も 429 になる)。だから上限の少し手前で「今月の通知はここで終わり」を
// その月に 1 回だけ送る(2026-11-16 本人の希望: その月は上限で通知が来なくなったと分かればよい)。見張りは毎時なので、
// 1 時間のうちに数回 push されても間に合うよう 10 通(グループ宛 5 回分)手前にしている。この後に届くのは多くて 4 回
const LINE_QUOTA_URL = 'https://api.line.me/v2/bot/message/quota/consumption';
const LINE_QUOTA_LIMIT_URL = 'https://api.line.me/v2/bot/message/quota';

// 今月の消費通数(LINE の月内の集計は UTC だが、1 日 9:00 JST の切り替わり以外は気にしなくてよい)
export async function fetchLineQuotaUsage(accessToken: string | undefined): Promise<number> {
  const res = await fetch(LINE_QUOTA_URL, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const totalUsage = prop(await res.json(), 'totalUsage');
  if (typeof totalUsage !== 'number') throw new Error('totalUsage がありません');
  return totalUsage;
}

// 今月の上限({ type: 'limited', value: 200 }。上限なしのプランは { type: 'none' } → Infinity)
export async function fetchLineQuotaLimit(accessToken: string | undefined): Promise<number> {
  const res = await fetch(LINE_QUOTA_LIMIT_URL, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j: unknown = await res.json();
  if (prop(j, 'type') === 'none') return Infinity;
  const value = prop(j, 'value');
  if (typeof value !== 'number') throw new Error('value がありません');
  return value;
}

// 消費と上限をまとめて読む。消費が読めなければ例外(今回は見ない)。上限だけ読めないときは QUOTA_LIMIT として続ける
export async function fetchLineQuota(accessToken: string | undefined): Promise<LineQuota> {
  const [usage, limit] = await Promise.all([
    fetchLineQuotaUsage(accessToken),
    fetchLineQuotaLimit(accessToken).catch((e: unknown) => {
      console.log(`[monitor] LINE の通数の上限を読めませんでした(${QUOTA_LIMIT} 通として見ます): ${errorMessage(e)}`);
      return QUOTA_LIMIT;
    }),
  ]);
  return { usage, limit };
}

const KV_URL_KEY = 'booking_url'; // booking.ts と同じキー
const KV_STATE_KEY = 'monitor_state';
const KV_NOTIFY_SWITCH_KEY = 'notify_switch'; // auto.ts の KV_NOTIFY_SWITCH と同じキー
// 何回連続で失敗したら知らせるか(1 時間間隔なので初回。一時的な切断は probe 内の再試行で吸収する)
export const ALERT_AFTER_FAILS = 1;
const WARMUP_TIMEOUT_MS = 8000;
export const PROBE_ATTEMPTS = 4;
const PROBE_RETRY_MS = 20000;

const jst = (ms: number): string => new Date(ms + 9 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ').replace(/^0/, '').replace('-', '/');

// 1 回分の確認。戻り値: { ok, reason }
export async function probeBookingServer(env: Env, { attempts = PROBE_ATTEMPTS, retryMs = PROBE_RETRY_MS }: { attempts?: number | undefined; retryMs?: number | undefined } = {}): Promise<ProbeResult> {
  const registered = await kvOf(env).get(KV_URL_KEY);
  if (!registered) return { ok: false, reason: 'Pi からの登録がありません(Pi・Docker・回線のどれかが止まっている可能性)' };
  let reason = '';
  for (let n = 1; n <= attempts; n++) {
    try {
      const res = await fetch(`${registered}/warmup`, { signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS) });
      if (res.ok) return { ok: true };
      reason = `トンネル越しの応答が HTTP ${res.status}`;
    } catch (e) {
      reason = `トンネル越しに届きません(${errorName(e) === 'TimeoutError' ? 'タイムアウト' : errorMessage(e)})`;
    }
    if (n < attempts) await new Promise((r) => setTimeout(r, retryMs));
  }
  return { ok: false, reason: `${reason}(${attempts} 回試行)` };
}

// フェーズ3: 予約サーバー自体は生きているのに自動予約が働いていないとき用。Pi の /auto/status(トンネル越し)を見て、
// Pi の auto-check.sh が「✔ 動いている」と判定するのと同じ材料で、毎時こちらが判定する(2026-11-01 に (b)(c) を追加して、月初の手作業の点検をやめた):
//   (a) 照会ループが止まっている: mode が 'on' なのに最後の照会が AUTO_STALL_MS より古い。起動直後(startedAt から AUTO_STALL_MS 以内)は初回の照会前なので見ない
//   (b) 空き照会がずっと失敗している: consecutiveFailures が AUTO_FAIL_ALERT_AFTER 以上(Pi は 3 回目から間隔を 3→5→10→15 分と広げるので、
//       6 回目はおよそ 20 分以上失敗が続いた状態。予約サイトのメンテナンス、仕様変更、回線の長い不調)。10/31 の回線不調では最大 5 回だった
//   (c) ブラウザを先に起こせない: warm.launchFailures が AUTO_WARM_ALERT_AFTER 以上(Chromium が起動できない。プロファイルの壊れなど。
//       起こせないと予約は UI 経路でもやり直すが、毎回 40 秒ほど遅れて先を越されやすい)。
//       都サイトの 502・お知らせでトップが開けないだけのときは数えない((b) の空きチェック失敗の側で知らせる)。
//       launchFailures を返さない古い Pi では従来どおり warm.failures で判定する
// どれかに当てはまったら 1 回だけ ⚠️(何が起きているかを書く)、全部消えたら ✅ を 1 回
export const AUTO_STALL_MS = 15 * 60 * 1000;
export const AUTO_FAIL_ALERT_AFTER = 6;
export const AUTO_WARM_ALERT_AFTER = 3;

// /auto/status の結果から「自動予約が働いていない理由」を 1 つ返す(無ければ null)
export function autoIssue(auto: AutoProbe, now: number): AutoIssue | null {
  if (!auto.reachable) return null;
  const justStarted = auto.startedAt != null && now - auto.startedAt < AUTO_STALL_MS;
  if (auto.mode === 'on' && !justStarted && (auto.lastSeenAt == null || now - auto.lastSeenAt > AUTO_STALL_MS)) {
    return { kind: 'stalled', text: `⚠️ 自動予約の空きチェックが止まっているッポ！？(最後の合図: ${auto.lastSeenAt ? jst(auto.lastSeenAt) : '不明'})\n予約サーバー自体は動いているッポ。空き通知は従来どおり全部届くッポ。Pi で docker compose logs booking を確認してほしいクル` };
  }
  if (auto.consecutiveFailures != null && auto.consecutiveFailures >= AUTO_FAIL_ALERT_AFTER) {
    return { kind: 'scrape_failing', text: `⚠️ 自動予約の空きチェックが連続 ${auto.consecutiveFailures} 回失敗しているッポ(予約サイトのメンテナンスか、サイトの変更か、自宅回線の不調)\n空き通知(Actions)が届いていればサイトは生きているから Pi 側の問題だッポ。Pi で ./auto-check.sh を確認してほしいクル` };
  }
  const warmFails = auto.warm ? (typeof auto.warm.launchFailures === 'number' ? auto.warm.launchFailures : auto.warm.failures) : 0;
  if (warmFails >= AUTO_WARM_ALERT_AFTER) {
    return { kind: 'browser_failing', text: `⚠️ 自動予約のブラウザが起動できないッポ…(${warmFails} 回連続)。空きが出ても予約が遅れるか失敗するッポ\nPi で ./auto-check.sh と docker compose logs booking を確認してほしいクル` };
  }
  return null;
}

// 送れずに持ち越した知らせは、これより古ければ「遅れて届いた」と断り書きを付ける
export const DELAYED_NOTE_MS = 30 * 60 * 1000;
// 持ち越しの上限(これより古い知らせは捨てる。何日も前の警報を今さら送らない)
const PENDING_MAX_AGE_MS = 24 * 3600 * 1000;
const PENDING_MAX = 5;

// 「約90分」「約11時間」
const humanDuration = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 120 ? `約${m}分` : `約${Math.round(m / 60)}時間`;
};

// 確認して状態を更新し、必要なら LINE に知らせる。
// 戻り値: { ok, fails, notified: 'down'|'up'|null, autoNotified: 'stalled'|'scrape_failing'|'browser_failing'|'resumed'|null, quotaNotified: number|null, sent, pending, saved }
export async function runMonitor(env: Env, { now = Date.now(), probe = probeBookingServer, status = autoStatus, quota = fetchLineQuota, push = pushText, pushCard = pushMessages }: MonitorOptions = {}): Promise<MonitorResult> {
  const kv = kvOf(env);
  // 送った push は種類つきで KV に控える(src/push-log.ts。通数の内訳を数えるため)
  push = withPushLog(env, 'monitor', push, () => now); // 記録の月は runMonitor に渡された now で決める(テストで時刻を固定できるように)
  pushCard = withPushLog(env, 'monitor', pushCard, () => now);
  const prev = readState(parseJson((await kv.get(KV_STATE_KEY)) || '{"fails":0,"alerted":false,"since":null}'));
  const { ok, reason } = await probe(env);
  const carry = { autoAlerted: prev.autoAlerted || false, quotaWarnedMonth: prev.quotaWarnedMonth || null, quotaEndedMonth: prev.quotaEndedMonth || null };
  const next: MonitorState = ok ? { fails: 0, alerted: false, since: null, ...carry } : { fails: prev.fails + 1, alerted: prev.alerted, since: prev.since ?? now, ...carry };
  let notified: MonitorResult['notified'] = null;
  let autoNotified: MonitorResult['autoNotified'] = null;
  let quotaNotified: number | null = null;
  // 前回送れなかったぶんを先に積む(古すぎるものは捨てる)
  const queue: PendingMessage[] = (isUnknownArray(prev.rawPending) ? prev.rawPending : []).filter(isPendingMessage).filter((m) => now - m.at < PENDING_MAX_AGE_MS);

  // 自動予約の見張り(予約サーバーが応答しているときだけ判定する。サーバーごと落ちていれば上の ⚠️ で分かる)
  if (ok) {
    const issue = autoIssue(await status(env, now), now);
    if (issue && !prev.autoAlerted) {
      next.autoAlerted = true;
      autoNotified = issue.kind;
      queue.push({ at: now, text: issue.text });
    } else if (!issue && prev.autoAlerted) {
      next.autoAlerted = false;
      autoNotified = 'resumed';
      queue.push({ at: now, text: '✅ クルックー。自動予約が復帰したッポー！(空きチェック・ブラウザとも正常)' });
    }
  }

  // LINE の通数の見張り(Pi が落ちていても見る)。その月に 1 回だけ
  const month = new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 7);
  try {
    // quota() は { usage, limit }。数だけ返す実装(テスト)なら上限は QUOTA_LIMIT
    const q = await quota(env.LINE_CHANNEL_ACCESS_TOKEN);
    const { usage, limit } = typeof q === 'number' ? { usage: q, limit: QUOTA_LIMIT } : q;
    if (usage >= limit - QUOTA_LAST_MARGIN && prev.quotaEndedMonth !== month) {
      // 160 の ⚠️ をまだ送っていなくても、こちら 1 通で足りる(残りの通数を 2 つの知らせで使わない)
      next.quotaEndedMonth = month;
      next.quotaWarnedMonth = month;
      quotaNotified = usage;
      const card = { usage, limit, resume: quotaResumeLabel(now) };
      queue.push({ at: now, text: quotaEndText(card), flex: buildQuotaEndFlex(card) });
    } else if (usage >= limit - QUOTA_WARN_MARGIN && prev.quotaWarnedMonth !== month) {
      next.quotaWarnedMonth = month;
      quotaNotified = usage;
      // 空き通知カードをもう止めているなら、スイッチのボタンは出さない(KV notify_switch。無ければ ON)
      let notifyOn = true;
      try {
        notifyOn = prop(parseJson((await kv.get(KV_NOTIFY_SWITCH_KEY)) || 'null'), 'enabled') !== false;
      } catch {}
      const card = { usage, limit, resume: quotaResumeLabel(now), notifyOn };
      queue.push({ at: now, text: quotaWarnText(card), flex: buildQuotaWarnFlex(card) });
    }
  } catch (e) {
    console.log(`[monitor] LINE の通数を読めませんでした(今回は見ない): ${errorMessage(e)}`);
  }

  if (!ok && !prev.alerted && next.fails >= ALERT_AFTER_FAILS) {
    next.alerted = true;
    notified = 'down';
    queue.push({ at: now, text: `⚠️ 自宅の予約サーバーに ${jst(next.since ?? now)} から繋がらないッポ！？\n${reason}\n通知の「予約」ボタンは使えないから、必要なら予約サイトで手動で。復帰したら知らせるッポ` });
  } else if (ok && prev.alerted) {
    notified = 'up';
    // 停止時間は「復帰に気づいた今」で確定させる。送信が遅れても水増しされないよう、文面はここで作る
    const span = prev.since ? `(${jst(prev.since)} 〜 ${jst(now)}、${humanDuration(now - prev.since)})` : '';
    queue.push({ at: now, text: `✅ クルックー。自宅の予約サーバーが復帰したッポー！${span}「予約」ボタンが使えるッポ` });
  }

  // ① 先に保存する。保存できなければ今回は送らない(送ったのに記録が残らず連投する事故を防ぐ)。
  //    KV が書けるようになった回に、溜めておいた知らせがまとめて出る
  const pending = queue.slice(-PENDING_MAX);
  next.pending = pending;
  try {
    await kv.put(KV_STATE_KEY, JSON.stringify(next));
  } catch (e) {
    console.log(`[monitor] ${ok ? 'ok' : `down(${next.fails}回目): ${reason}`} / 状態を保存できず、知らせ ${pending.length} 件は次回に持ち越し: ${errorMessage(e)}`);
    return { ok, fails: next.fails, notified: null, autoNotified: null, quotaNotified: null, sent: 0, pending: pending.length, saved: false };
  }

  // ② 送る。1 件でも失敗したら残りはまとめて持ち越す(通数上限や障害なら続けても同じ結果になる)
  const remaining: PendingMessage[] = [];
  let sent = 0;
  let failure = '';
  for (const m of pending) {
    if (remaining.length) {
      remaining.push(m);
      continue;
    }
    const late = now - m.at > DELAYED_NOTE_MS ? `\n(${jst(m.at)} 時点のお知らせだッポ。送信できなかったから遅れて届いているッポ)` : '';
    try {
      // カードがある知らせ(通数)はカードで。遅れて届くぶんと、形式の不備(400)で弾かれたときはテキストで
      let asCard = false;
      // KV から読み戻したカードがカードの形でなければ、送らずにテキストで送る(これまでは LINE に弾かれてテキストになっていた)
      if (isFlexMessage(m.flex) && !late) {
        try {
          await pushCard(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, [m.flex]);
          asCard = true;
        } catch (e) {
          if (errorStatus(e) !== 400) throw e;
          console.log(`[monitor] カードが弾かれたのでテキストで送ります: ${errorMessage(e)}`);
        }
      }
      if (!asCard) await push(env.LINE_CHANNEL_ACCESS_TOKEN, env.LINE_GROUP_ID, `${m.text}${late}`);
      sent++;
    } catch (e) {
      failure = errorMessage(e);
      remaining.push(m);
    }
  }
  if (sent > 0) {
    next.pending = remaining;
    // 送信済みの記録。ここだけ失敗すると同じ知らせが次回また届く(黙って消えるよりはまし)
    try {
      await kv.put(KV_STATE_KEY, JSON.stringify(next));
    } catch (e) {
      console.log(`[monitor] 送信済みの記録に失敗(同じ知らせが再送されることがあります): ${errorMessage(e)}`);
    }
  }

  console.log(
    `[monitor] ${ok ? 'ok' : `down(${next.fails}回目): ${reason}`}` +
      `${notified ? ` → ${notified}` : ''}${autoNotified ? ` / 自動予約 ${autoNotified}` : ''}${quotaNotified != null ? ` / LINE 通数 ${quotaNotified}` : ''}` +
      `${sent ? ` / LINE に ${sent} 件送信` : ''}${remaining.length ? ` / ${remaining.length} 件は次回に再送(${failure})` : ''}`
  );
  return { ok, fails: next.fails, notified, autoNotified, quotaNotified, sent, pending: (sent > 0 ? remaining : pending).length, saved: true };
}
