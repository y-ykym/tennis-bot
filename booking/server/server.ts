// ============================================================
// 予約支援サーバー(自宅の Raspberry Pi 上の Docker で動く Node Web アプリ。booking/pc/docker-compose.yml。起動は node server/server.ts)
//
//   GET /book?token=…    署名付きトークン(予約者 person 入り)を検証し、予約フローを開始。ブラウザ向けの画面は返さず、
//                        呼び出し元(Cloudflare Worker。LINE の postback ボタンから)が読む JSON を返す:
//                          202 {status:'started'}  始めた(結果は LINE にカードで push する)
//                          200 {status:'already'}  同じ枠の予約が既に成立している(二重予約防止)
//                          409 {status:'busy'}     別の枠を処理中
//                          400 {status:'no_person'} トークンに予約者が無い / 403 {status:'invalid'} 署名不正・期限切れ
//   GET /status?token=…  進行状況 JSON(noVNC 画面が数秒ごとに見る)
//   GET /vnc?token=…     noVNC 画面。reCAPTCHA v2 が出たときだけ、LINE の「確認が必要です」カードのボタンから開く。
//                        人間がチェック → 画像問題 → 再度「予約」を行う。準備前に開いたら「準備中」を返して数秒後に再読み込み
//   WS  /websockify?token=…  noVNC と x11vnc(localhost:5900)の橋渡し(websockify 相当を Node で実装)
//   GET /result?token=…  結果画面(noVNC 画面が完了を検知して遷移する)
//   POST /abort?token=…  人間が「やめる」を押した(予約せず終了)。GET は中止せず結果画面へ(開いただけで止まらないように。2026-11-06)
//   GET /warmup          監視・生存確認の空叩き
//   GET /healthz
//   GET /auto/status     フェーズ3 自動予約の状態(mode・行列・最終照会・起動時刻)。Pi 自身の確認用と、Worker が生存判定に使う(トンネル越し)
//
// 環境変数(.env と docker-compose.yml から):
//   BOOKING_SIGNING_SECRET  トークン署名鍵(通知側・Worker と同じ値)
//   SITE_USER_A / SITE_PASS_A / LABEL_A(/ _B)  予約サイトの利用者番号・パスワード・呼び名
//   (_B / _C は「せってい」の追加枠で名義を選んだ枠を取るときだけ使う。2026-12-15)
//   VNC_PASSWORD            x11vnc のパスワード(entrypoint が生成して渡す)
//   DISPLAY, SCREEN_W, SCREEN_H, PORT
//   PROFILE_LOCAL=1         ブラウザプロファイル(Cookie 等)を docker volume に持ち越す
//   FAST_PATH=0             高速経路(ページ内 fetch でログイン〜枠選択)を使わず UI 操作で進める(既定は高速経路)
//   BROWSER_WARM=0          ブラウザを先に起こしてトップページを開いておく(src/browser-warmer.ts。既定 on)のをやめる
//   LOG_DIR                 サーバーのログを日付ごとに残す場所(例 /var/lib/booking/logs。無ければ docker logs だけ)
//   LOG_KEEP_DAYS           そのログを残す日数(既定 30。2026-11-24 に 7 → 30。1 日 約 300 KB)
//   NIGHT_HOLD=0            夜間(0:00〜8:00)の自動予約の成立カードを 8:00 にまとめて送る(src/morning-digest.ts。既定 on)のをやめる
//   AUTO_UPGRADE            '0' で、上位の公園への「乗り換え」(予約してから下位の予約を取消)を止める(既定は行う。2026-11-22)
//   AUTO_UPGRADE_CROSS      '0' で、同じ時間の枠をもう一人の名義で取ってから元の予約を取り消す乗り換えを止める(既定は行う。2026-11-26)
//   AUTO_SKIP_LIST          '0' で、自動予約が予約の前に必ずサイトの予約一覧を見る従来の動きに戻す(既定は、手元の予約一覧が使えれば省いて成立後に見る)
//   DEBUG_DIR               失敗時のスクリーンショットと HTML の置き場(既定 /tmp/debug-out。volume に置くと作り直しても残る。7 日で削除)
//   WARM_PRESEARCH_PARK     先に起こしたブラウザで検索しておく公園コード。カンマ区切りで複数可(例 1160,1050,1040。2026-11-01 から)。
//                           既定 1040 = 猿江。空にすると検索の先取りをしない。ログイン画面の先取りは常に行う
//   WARM_SEARCH_HTTP=0      検索の先取りをブラウザの外(src/search-cache.ts。公園ごとに別の通信で同時に取る。既定 on。2026-11-21)で行うのをやめ、
//                           以前のとおり先に起こしたブラウザの中で公園を順番に検索する
//   LINE_CHANNEL_ACCESS_TOKEN / LINE_USER_ID  結果カードと「確認が必要です」カードを LINE に push する。
//                           回線断で送れなかったカードは PENDING_LINE_FILE に保存し、1 分ごとに再送(src/line-queue.ts)
//   BOOKING_PUBLIC_URL / WORKER_URL  そのカードのボタンに使う、外から届く URL(玄関の Worker)。WORKER_URL は自動予約の合図の宛先にも使う
//   AUTO_BOOKING            フェーズ3 自動予約: 'on' / 'dry-run' / 'off'(既定)。src/auto-runner.ts
//   AUTO_POLL_MS            空き照会の間隔(既定 60000。30000 未満にはならない)
//   AUTO_STATE_FILE         自動予約の状態ファイル(既定 /var/lib/booking/auto-state.json)
//   MOCK_SLOTS_FILE         あればサイトを見ずにこのファイルの空きを使う(dry-run の確認用)
//
// 方針:
//   - 「予約」まで自動で押す(自宅回線なら reCAPTCHA v3 で通る)。v2 のチェックが出たときだけ noVNC で人間に渡す
//   - 同時に扱う予約は1件だけ(画面が1つしかない)。フェーズ3 からは行列(src/booking-queue.ts)で 1 件ずつ実行し、
//     手動(LINE ボタン)を自動予約より優先する。手動同士は従来どおり 409 busy
//   - セッションは予約サイト側で約10分で切れるため、人間に渡してから HANDOFF_TIMEOUT_MS で打ち切る
//   - 利用者番号・パスワード・Cookie・VNC パスワードはログに出さない
// ============================================================
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocketServer, createWebSocketStream } from 'ws';
import { reserve, launchBrowserForReserve } from '../src/reserve.ts';
import { createBrowserWarmer } from '../src/browser-warmer.ts';
import { prefetchInPage } from '../src/site-inpage.ts';
import { createSearchCache } from '../src/search-cache.ts';
import { createFileLog } from '../src/file-log.ts';
import { createMorningDigest } from '../src/morning-digest.ts';
import { buildChallengeFlex, buildResultFlex, pushResult } from '../src/result-flex.ts';
import { createLineQueue } from '../src/line-queue.ts';
import { verify, sign, slotExpiry } from '../src/token.ts';
import { createBookingQueue } from '../src/booking-queue.ts';
import { createAutoState } from '../src/auto-state.ts';
import { createEventLog } from '../src/auto-events.ts';
import { codeHash, configSnapshot } from '../src/boot-info.ts';
import { createAutoRunner, createScraper } from '../src/auto-runner.ts';
import { createCalendarSyncRequester } from '../src/calendar-sync-request.ts';
import { createGodaiSync } from '../src/godai-sync.ts';
import { fetchGodaiLessons, fetchGodaiVacancies, requestGodaiRest, requestGodaiTransfer } from '../../lib/godai.ts';
import type { GodaiHold } from '../../lib/godai.ts';
import { createGodaiWatch } from '../src/godai-watch.ts';
import type { GodaiWatchMode } from '../src/godai-watch.ts';
import { createGodaiRest } from '../src/godai-rest.ts';
import type { GodaiRestMode } from '../src/godai-rest.ts';
import { createCancelRelay } from '../src/cancel-relay.ts';
import { verifyCancelToken } from '../src/cancel-token.ts';
import { createGuestBookedReporter, guestCredentials } from '../src/guest-booked.ts';
import { errorMessage, firstLine, isBookingPayload, isLineMessages, parseJson, prop, str } from '../src/guard.ts';
import type { AutoRunner } from '../src/auto-runner.ts';
import type { BookingPayload, BrowserBundle, HandoffInfo, JobKind, LabeledCredentials, LaunchOptions, ReserveOptions, ReserveResult } from '../src/types.ts';

import { jstTodayIso } from '../../lib/date.ts';
import { sendHeartbeat, addExcludedSlots, dropAllowedSlots, fetchTennisbearPlans, fetchPlansOrThrow, triggerCalendarSync, reportGuestBooked, sendGodaiLessons, fetchGodaiWatch, dropGodaiWatch, cancelReservationViaWorker, cancelLineViaWorker, reservationsLineViaWorker, verifySignedRequest } from '../../lib/auto-client.ts';
import { AUTO_BOOKING } from '../../lib/config.ts';
import { slotKey, isGuestPerson } from '../../lib/auto-rules.ts';
import { isPerson } from '../../lib/guard.ts';
// 従来の空き通知カード(予約ボタン付き)。予約直前に対象外になった枠を Pi から通知するのに使う。
// ボタンの署名と宛先は lib/notify.ts が環境変数から読む(BOOKING_BASE_URL は Pi では WORKER_URL と同じ)
process.env.BOOKING_BASE_URL ||= process.env.WORKER_URL || process.env.BOOKING_PUBLIC_URL || '';
import { buildFlexMessages } from '../../lib/notify.ts';

const PORT = Number(process.env.PORT || 8080);
const SECRET = process.env.BOOKING_SIGNING_SECRET || '';
const VNC_PASSWORD = process.env.VNC_PASSWORD || '';
const VNC_PORT = 5900;
const SCREEN_W = Number(process.env.SCREEN_W || 600);
const SCREEN_H = Number(process.env.SCREEN_H || 1000);
// 人間に渡してからの上限(予約サイトのセッション寿命が約10分なので、それより短く)
const HANDOFF_TIMEOUT_MS = 8 * 60 * 1000;
// 終わったセッションの情報を保持する時間(結果画面の表示用)
const DONE_KEEP_MS = 10 * 60 * 1000;
// noVNC クライアント(npm の lib は CommonJS なので、esbuild でブラウザ用 ESM に束ねたもの。npm run build:novnc)
const NOVNC_BUNDLE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public', 'rfb.js');
const PARK_NAMES: Record<string, string> = { 1040: '猿江恩賜公園', 1050: '亀戸中央公園', 1160: '大島小松川公園', 1060: '木場公園' };
// ブラウザプロファイル(Cookie 等)の置き場所。PROFILE_LOCAL=1 のとき docker volume として持ち越す
const PROFILE_DIR = '/tmp/profile';
const PROFILE_LOCAL = process.env.PROFILE_LOCAL === '1';
// ブラウザを先に起こしておく(起動 + トップページの読み込み 約 5〜7 秒を予約の前に済ませる。8 分おきにトップを読み直してセッションを保つ)
const BROWSER_WARM = process.env.BROWSER_WARM !== '0';
// 失敗時の画面(スクリーンショット・HTML)の保存先。volume に置けばコンテナを作り直しても残る(10/25 に「予約」送信後の応答を見られなかったため)。
// 7 日より古いものは起動時に消す
const DEBUG_DIR = process.env.DEBUG_DIR || '/tmp/debug-out';
function pruneDebugDir(): void {
  try {
    if (!fs.existsSync(DEBUG_DIR)) return;
    const cutoff = Date.now() - 7 * 86400 * 1000;
    for (const f of fs.readdirSync(DEBUG_DIR)) {
      const p = path.join(DEBUG_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  } catch (e) {
    log(`失敗時の画面の置き場を掃除できませんでした(無視): ${errorMessage(e)}`);
  }
}
// 先に起こしたブラウザで、ログイン画面(鍵 loginJKey)と、最も出やすい公園の検索を前もって済ませておく(各 3〜5.5 秒の短縮。2026-10-25)
const WARM_PRESEARCH_PARKS = (process.env.WARM_PRESEARCH_PARK ?? '1040').split(',').map((s) => s.trim()).filter(Boolean);
// 結果を LINE に push する(両方あるとき)
const LINE = { token: process.env.LINE_CHANNEL_ACCESS_TOKEN || '', to: process.env.LINE_USER_ID || '' };
// LINE のカードに載せる、外(スマホ)から届く URL。玄関の Worker(固定 URL)を使う
const PUBLIC_BASE = (process.env.BOOKING_PUBLIC_URL || process.env.WORKER_URL || '').replace(/\/$/, '');

// ログは画面(docker logs)と、LOG_DIR があれば日付ごとのファイル(src/file-log.ts。コンテナを作り直しても残る。7 日で消す)の両方へ
const fileLog = createFileLog({ dir: process.env.LOG_DIR || '', keepDays: Number(process.env.LOG_KEEP_DAYS) || 30, log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
const log = (msg: string): void => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fileLog.write(line);
};
const SERVER_STARTED_AT = Date.now();

// LINE への push は「届くまで持ち越す」(回線断の間に送れなかった結果カードを取りこぼさない)。保存先は docker volume
const lineQueue = createLineQueue({
  file: process.env.PENDING_LINE_FILE || '/var/lib/booking/pending-line.json',
  // 送るもの(ファイルから読み戻した分も含む)が LINE のメッセージの形か確かめてから送る。違えば例外 = 送信の失敗と同じ扱い(持ち越して、古くなったら捨てる)
  push: (message) => {
    if (!isLineMessages(message)) throw new Error('LINE に送るメッセージの形が想定外です');
    return pushResult(message, LINE);
  },
  log,
}).start();
// 夜間(0:00〜8:00)の自動予約の成立カードは溜めて 8:00 にまとめて送る(本人依頼 2026-10-26。寝ている間に届いても見ないため)。
// 手動の「よやく」の結果・reCAPTCHA の確認依頼・失敗のカードは対象外(その場で送る)
const morningDigest =
  process.env.NIGHT_HOLD !== '0'
    ? createMorningDigest({
        file: process.env.PENDING_MORNING_FILE || '/var/lib/booking/pending-morning.json',
        send: (messages, what) => lineQueue.send(messages, what),
        log,
      })
    : null;

function credentialsFor(person: unknown): { userId: string | undefined; password: string | undefined; label: string } {
  const p = person === 'B' || person === 'C' ? person : 'A'; // C は「せってい」の追加枠で名義を選んだ枠だけ(2026-12-15)
  return {
    userId: process.env[`SITE_USER_${p}`],
    password: process.env[`SITE_PASS_${p}`],
    label: process.env[`LABEL_${p}`] || p,
  };
}

// ---- 予約の実行(行列で 1 件ずつ。手動優先) ----
const queue = createBookingQueue({ log });
// token → セッション。終わったものも DONE_KEEP_MS の間は残す(結果画面・/status 用)
interface Session {
  token: string;
  payload: BookingPayload;
  label: string;
  kind: JobKind;
  status: 'queued' | 'starting' | 'ready' | 'done';
  message: string | undefined;
  result: ReserveResult | null;
  startedAt: number | null;
  readyAt: number | null;
  finish: ((reason: string) => void) | null;
}
const sessions = new Map<string, Session>();

function slotText(p: BookingPayload): string {
  const [y, m, d] = p.date.split('-').map(Number);
  const dow = '日月火水木金土'[new Date(y ?? NaN, (m ?? NaN) - 1, d ?? NaN).getDay()];
  return `${PARK_NAMES[p.park] || p.park} ${m}/${d}(${dow}) ${p.startHour}:00-${Number(p.startHour) + 2}:00`;
}

function newSession(token: string, payload: BookingPayload, kind: JobKind): Session {
  const creds = credentialsFor(payload.person);
  const s: Session = {
    token,
    payload,
    label: creds.label,
    kind,
    status: 'queued',
    message: kind === 'auto' ? '自動予約の順番待ち…' : '順番待ち(別の予約を処理中)…',
    result: null,
    startedAt: null,
    readyAt: null,
    finish: null,
  };
  sessions.set(token, s);
  return s;
}

// ブラウザの起動オプション(予約の実行と、先に起こしておく warmer で同じものを使う)
function launchOptions(): LaunchOptions {
  const o: LaunchOptions = { headless: false, launchArgs: [`--window-size=${SCREEN_W},${SCREEN_H}`, '--window-position=0,0'], viewport: null };
  if (PROFILE_LOCAL) o.userDataDir = PROFILE_DIR; // ブラウザプロファイル(Cookie 等)を前回から引き継ぐ
  return o;
}
// 検索の先取りはブラウザの外で行う(2026-11-21)。ブラウザの中で 4 公園を順番に検索すると昼間は 15〜30 秒かかり、30 秒の打ち切りで全部捨てる回と、
// 先取りの最中に空きが出て終わるまで待つ回があった。検索結果の hidden はセッションに依らないので、別の通信で同時に取って予約のときに渡す。
// ブラウザの先取りは 検索 1 公園 + ログイン画面 の 2 往復になる(以前は 公園の数 + 1 往復)
const SEARCH_HTTP = process.env.WARM_SEARCH_HTTP !== '0' && WARM_PRESEARCH_PARKS.length > 0;
const searchCache = SEARCH_HTTP ? createSearchCache({ parks: WARM_PRESEARCH_PARKS, log: (m) => log(`[warm] ${m}`) }) : null;
const warmer = BROWSER_WARM
  ? createBrowserWarmer({
      launch: () => launchBrowserForReserve(launchOptions(), (m) => log(`  [warm] ${m}`)),
      topUrl: 'https://kouen.sports.metro.tokyo.lg.jp/web/index.jsp',
      // ブラウザの中でも 1 公園だけは検索しておく(週データ JSON は、セッションが一度も検索していないと取れない。LINE の「よやく」ボタンの予約で要る。
      // どの公園の検索でもよいので先頭の 1 つ)。残りの公園の hidden は searchCache のものを使う
      prefetch: (b) => b.page.evaluate(prefetchInPage, { parks: searchCache ? WARM_PRESEARCH_PARKS.slice(0, 1) : WARM_PRESEARCH_PARKS, date: jstTodayIso() }),
      log: (m) => log(`[warm] ${m}`),
    })
  : null;
async function acquireWarmBrowser(): Promise<BrowserBundle | null> {
  if (!warmer) return null;
  try {
    return await warmer.acquire();
  } catch (e) {
    log(`  [warm] 先に起こしたブラウザを受け取れませんでした(普通に起動します): ${firstLine(errorMessage(e))}`);
    return null;
  }
}

// 予約フロー本体(行列の中で呼ばれる)。extra は reserve() への追加オプション(自動予約の reservationList / beforeApply)
async function runReserve(s: Session, extra: Pick<ReserveOptions, 'reservationList' | 'listAfter' | 'beforeApply' | 'stepTimeoutMs'> & { stillVacant?: () => unknown } = {}): Promise<ReserveResult> {
  // stillVacant(自動予約のみ): 直近の空き照会にその枠がまだあれば true。false ならやり直し(高速経路 2 回目・UI 操作)を省いて taken で終える
  // (2026-10-26 16:24: 高速経路 2 回が都サイトの一時エラーで失敗 → UI 操作のやり直し 90 秒の間に照会は「枠が消えた」を見ていた)
  const { stillVacant, ...extraOptions } = extra;
  const goneNow = () => typeof stillVacant === 'function' && stillVacant() === false;
  const { token, payload } = s;
  const creds = credentialsFor(payload.person);
  s.status = 'starting';
  s.startedAt = Date.now();
  s.message = 'ログインして枠を選んでいます…';

  // 人間に画面を渡す(reCAPTCHA v2 が出たときだけ呼ばれる)。人間の操作が終わる(画面が変わる)か、時間切れ/中止まで待つ
  const handoff = ({ page, facility }: HandoffInfo) =>
    new Promise<void>((resolve) => {
      const readyAt = Date.now();
      s.status = 'ready';
      s.readyAt = readyAt;
      s.message = '画面を表示しています';
      // ボタンを押した人がもう待機画面を閉じていても気づけるよう、LINE に「確認が必要です」カードを送る(失敗しても続行)
      if (LINE.token && LINE.to && PUBLIC_BASE) {
        const url = `${PUBLIC_BASE}/vnc?token=${encodeURIComponent(token)}`;
        void lineQueue.send(buildChallengeFlex({ slot, facility, label: s.label, url, minutes: HANDOFF_TIMEOUT_MS / 60000 }), '  reCAPTCHA の確認依頼');
      }
      let finished = false;
      const finish = (reason: string): void => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        log(`人間の操作フェーズ終了: ${reason}`);
        resolve();
      };
      s.finish = finish;
      const timer = setInterval(async () => {
        if (Date.now() - readyAt > HANDOFF_TIMEOUT_MS) return finish('時間切れ');
        try {
          const head = await page.evaluate(() => document.documentElement.outerHTML.slice(0, 500));
          const id = head.match(/<!-- (\w+\.jsp) -->/)?.[1];
          // 予約内容確認画面(prwea1000)以外に移った = 完了画面かエラー画面。少し待って結果判定に戻す
          if (id && id !== 'prwea1000.jsp') setTimeout(() => finish(`画面遷移 ${id}`), 1500);
        } catch {
          /* 遷移中は evaluate が失敗することがある。次の周期で見る */
        }
      }, 1000);
    });

  // 自動予約は空き照会の面数(payload.vacant)を渡し、高速経路の週データの再確認(5〜10 秒)を飛ばす(2026-11-01。下の book のコメント)。
  // 手動(LINE のボタン)は押すまでに時間がたっているので渡さず、週データで空きを確かめてから選ぶ
  const vacant = s.kind === 'auto' && payload.vacant != null && Number(payload.vacant) >= 1 ? Number(payload.vacant) : null;
  const slot = { park: payload.park, date: payload.date, startHour: Number(payload.startHour), people: Number(payload.people || 2), vacant };
  log(`予約フロー開始${s.kind === 'auto' ? '(自動予約)' : ''}: ${slotText(payload)} 予約者=${creds.label}`);
  const credentials = { userId: creds.userId, password: creds.password };
  const browserOptions: ReserveOptions = {
    ...launchOptions(),
    onChallenge: handoff,
    debugDir: DEBUG_DIR, // 失敗時のスクリーンショットと HTML(個人情報を含む。Pi の外に出さない)
    log: (m) => log(`  ${m}`),
    ...extraOptions,
    // ブラウザの外で取っておいた検索結果(やり直しのたびに最新を渡す)
    get searches() {
      return searchCache ? searchCache.current() : null;
    },
  };
  let result: ReserveResult;
  try {
    // まず高速経路(ブラウザ内 fetch でログイン〜枠選択)。一時エラーなら全ブラウザ方式(UI 操作)で1回やり直す。
    // 環境変数 FAST_PATH=0 で高速経路を使わず、最初から UI 操作(人間らしい操作)で進める(reCAPTCHA の重さの比較用)
    // ブラウザは先に起こしてあるもの(warmer)があればそれを使う。やり直しのときも warmer に頼む
    // (同じプロファイルで 2 つ目を起こすと「使用中」で失敗するため、warmer を通して 1 つずつにする)
    const useFast = process.env.FAST_PATH !== '0';
    s.message = useFast ? 'ログインして枠を選んでいます(高速経路)…' : 'ブラウザでログインして枠を選んでいます…';
    const warm1 = await acquireWarmBrowser();
    result = await reserve(slot, credentials, { ...browserOptions, fastInPage: useFast, warm: warm1 });
    // 試行の記録(auto-events の result)に載せる診断: 経路・先起こしの有無・所要・やり直しの理由(10/25 に遅い試行の原因が追えなかったため)
    result.diag = { ...result.diag, path: useFast ? 'fast' : 'ui', warm: !!warm1, elapsedMs: result.elapsedMs };
    if (useFast && result.status === 'error') {
      // 高速経路の error は、まず高速経路でもう一度(新しいセッション。約 30 秒)。都サイトの一時エラー(「データ通信を正しく行うことが
      // できませんでした」・セッション未認識)はやり直せば通ることが多く、UI 操作のやり直し(70〜120 秒)で枠が消えていた(2026-10-26 00:12 の実例)。
      // 「予約」を押した後の error(先を越されたか一時エラー)も同じ(埋まっていれば週データの確認で taken)。
      // それでも error で、どちらの回も「予約」を押していなければ、最後に UI 操作でやり直す(押した後なら二重の送信を避けて終える)
      const firstError = result.message;
      const firstMs = result.elapsedMs;
      const firstApplySent = !!result.diag?.applySent;
      const goneMessage = 'その枠は空きではありませんでした(やり直す前の照会で消えていた)';
      if (goneNow()) {
        log(`  高速経路の結果が error だが、その後の空き照会で枠が消えているためやり直しません: ${result.message}`);
        result = { status: 'taken', message: goneMessage, elapsedMs: result.elapsedMs, diag: { ...result.diag, firstError, firstMs, skippedRetry: 'gone' } };
      } else {
        log(`  高速経路の結果が error のため、高速経路でもう一度: ${result.message}`);
        s.message = 'もう一度確かめています(高速経路)…';
        const warm2 = await acquireWarmBrowser();
        result = await reserve(slot, credentials, { ...browserOptions, fastInPage: true, warm: warm2 });
        result.diag = { ...result.diag, path: 'fast2', warm: !!warm2, elapsedMs: result.elapsedMs, firstError, firstMs };
        if (result.status === 'error' && !firstApplySent && !result.diag?.applySent) {
          const secondError = result.message;
          const secondMs = result.elapsedMs;
          if (goneNow()) {
            log(`  高速経路が 2 回とも error だが、その後の空き照会で枠が消えているため UI 操作ではやり直しません: ${result.message}`);
            result = { status: 'taken', message: goneMessage, elapsedMs: result.elapsedMs, diag: { ...result.diag, secondError, secondMs, skippedRetry: 'gone' } };
          } else {
            log(`  高速経路が 2 回とも error のためブラウザ方式でやり直し: ${result.message}`);
            s.message = 'ブラウザでログインして枠を選んでいます(やり直し)…';
            const warm3 = await acquireWarmBrowser();
            result = await reserve(slot, credentials, { ...browserOptions, warm: warm3 });
            result.diag = { ...result.diag, path: 'ui', warm: !!warm3, elapsedMs: result.elapsedMs, firstError, firstMs, secondError, secondMs };
          }
        }
      }
    }
  } catch (e) {
    result = { status: 'error', message: errorMessage(e) };
    log(`予約フロー例外: ${errorMessage(e)}`);
  }
  s.status = 'done';
  warmer?.resume(); // 予約が終わった合図(warmer はこれまで新しい Chromium を起こさない。先に起こした束が閉じられているかも確かめる)
  s.result = result;
  s.message = result.message;
  log(`予約フロー終了: ${result.status} ${result.message}`);
  // フェーズ11: 成立したら Worker にその人の Google カレンダーの同期を頼む(結果は待たない。自動予約は auto-runner が同じものを呼ぶ)
  if (s.kind === 'manual' && result.status === 'success' && isPerson(payload.person) && isGuestPerson(payload.person, payload.date)) {
    // B・C(普段の名義でない)で取れた分は、一覧を取り直さずにこの 1 件を知らせる(2026-12-26)
    void reportGuest({ person: payload.person, id: result.reservationNo || '', date: payload.date, start: `${String(Number(payload.startHour)).padStart(2, '0')}:00`, park: payload.park });
  } else if (s.kind === 'manual' && result.status === 'success') {
    requestCalendarSync(payload.person, 'booked');
    // 手元の予約一覧(自動予約が「その日は予約済みか」を見るのに使う)にもその場で足す(2026-11-19)
    autoRunner?.noteBooked(payload.person === 'B' ? 'B' : 'A', { date: payload.date, start: `${String(Number(payload.startHour)).padStart(2, '0')}:00`, park: payload.park });
    // 手で取れた日の「追加枠」も全部消す(同じ日は 1 件取れたら残りは取らない。2026-11-03。自動予約は auto-runner が同じことをする)
    if (WORKER_URL && SECRET) {
      dropAllowedSlots(WORKER_URL, SECRET, [{ date: payload.date, person: payload.person === 'B' ? 'B' : 'A' }]).catch((e: unknown) => log(`追加枠の削除を Worker に頼めませんでした: ${errorMessage(e)}`));
    }
  }
  // 手動の結果は LINE にも送る(ボタンを押した本人以外にも分かるように)。自動予約のカードは auto-runner が送る
  if (s.kind === 'manual' && LINE.token && LINE.to && result.status !== 'dry_run') {
    await lineQueue.send(buildResultFlex({ slot, ...result }, s.label), '結果カード');
  }
  setTimeout(() => {
    if (sessions.get(token) === s) sessions.delete(token);
  }, DONE_KEEP_MS);
  return result;
}

// ---- フェーズ3 自動予約(AUTO_BOOKING=on|dry-run のとき起動) ----
const AUTO_MODE = ((): 'on' | 'dry-run' | 'off' => {
  const v = String(process.env.AUTO_BOOKING || 'off').trim().toLowerCase();
  if (v === 'on' || v === '1') return 'on';
  if (v === 'dry-run' || v === 'dryrun') return 'dry-run';
  return 'off';
})();
const WORKER_URL = (process.env.WORKER_URL || process.env.BOOKING_PUBLIC_URL || '').replace(/\/$/, '');
// フェーズ11: 予約が成立した直後に Worker へ「その人の Google カレンダーを同期して」と頼む(fire-and-forget。失敗してもログだけ。
// Worker は毎時 0 分にも同じ同期をするので、ここが落ちても最大 1 時間遅れて載る)
// 都サイトが混んで同期が空振りしたとき(予約一覧を取れない)は 3 分後にやり直す(3 回まで。src/calendar-sync-request.ts。2026-11-22)
const calendarSyncRequest = createCalendarSyncRequester({ trigger: (person, reason) => triggerCalendarSync(WORKER_URL, SECRET, person, { reason }), log });
function requestCalendarSync(person: unknown, reason: string): void {
  if (!WORKER_URL || !SECRET || (person !== 'A' && person !== 'B')) return;
  void calendarSyncRequest(person, reason);
}
// B・C で予約が取れたことを Worker に知らせる(カレンダーと「よやく」に載る)。どうしても載せられなければ LINE に知らせる(2026-12-26)
const reportGuest = createGuestBookedReporter({
  send: (b) => {
    if (!WORKER_URL || !SECRET) return Promise.reject(new Error('WORKER_URL か署名鍵が未設定'));
    return reportGuestBooked(WORKER_URL, SECRET, b);
  },
  onGiveUp: async (b) => {
    if (!LINE.token || !LINE.to) return;
    const text = `⚠️ ${credentialsFor(b.person).label} の予約(${b.date} ${b.start} ${PARK_NAMES[b.park] || b.park})を Google カレンダーに載せられなかったッポ… 手で入れてほしいクル`;
    await lineQueue.send([{ type: 'text', text }], 'カレンダーに載せられなかった知らせ');
  },
  log,
});
// テニススクール(GODAI)の受講予定を 3 時間おきに取り、Worker へ届けて A の Google カレンダーに映す(src/godai-sync.ts。2026-12-11)。
// 会員番号とパスワード(GODAI_USER_A / GODAI_PASS_A)が .env にあるときだけ動く。GODAI_SYNC=0 で止める
const GODAI_USER = process.env.GODAI_USER_A || '';
const GODAI_PASS = process.env.GODAI_PASS_A || '';
const GODAI_CRED = { user: GODAI_USER, password: GODAI_PASS };
const GODAI_OPTS = { baseUrl: process.env.GODAI_BASE_URL || undefined, log: (m: string) => log(`[godai] ${m}`) };
const godaiHold: GodaiHold = {}; // 空き状況を読むためのログインの持ち回し
const godaiCoaches = new Map<string, string>(); // 枠(日付:コース番号)→ コーチ欄の文字。1 日 1 回取り直す
let godaiCoachDay = '';
let godaiSync: ReturnType<typeof createGodaiSync> | null = null;
if (GODAI_USER && GODAI_PASS && WORKER_URL && SECRET && process.env.GODAI_SYNC !== '0') {
  godaiSync = createGodaiSync({
    fetchLessons: () => fetchGodaiLessons({ user: GODAI_USER, password: GODAI_PASS }, { baseUrl: process.env.GODAI_BASE_URL || undefined, withCoach: true, log: (m) => log(`[godai] ${m}`) }),
    // 受講予定と一緒に空き枠も届ける(LINE の「ふりかえ」で選べるクラスの一覧を Worker が貯める)。空きが取れなくても受講予定は届ける
    send: async (lessons) => {
      // コーチ名は 1 日 1 回取り直す(代講のコーチが後から決まることがある)
      const day = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
      if (day !== godaiCoachDay) godaiCoaches.clear();
      godaiCoachDay = day;
      const vacancies = await fetchGodaiVacancies(GODAI_CRED, { ...GODAI_OPTS, hold: godaiHold, coachCache: godaiCoaches }).catch((e: unknown) => {
        log(`[godai] 空き状況を取れませんでした(受講予定だけ届けます): ${errorMessage(e)}`);
        return undefined;
      });
      // 振替残回数も届ける(空き状況の画面から。取れなかった回は届けない = Worker は前の数のまま)
      return sendGodaiLessons(WORKER_URL, SECRET, 'A', lessons, { vacancies, transferLeft: vacancies ? godaiHold.left : undefined });
    },
    person: 'A',
    log,
  });
  godaiSync.start();
  log('GODAI の受講予定の同期: 起動しました(3 時間おき)');
}
// LINE の「おやすみ」→「はい」で GODAI にお休みを登録する(src/godai-rest.ts。2026-12-11)。
// GODAI_REST=dry で確認画面まで(登録しない)、GODAI_REST=0 で止める
const GODAI_REST_MODE: GodaiRestMode = process.env.GODAI_REST === '0' || !GODAI_USER || !GODAI_PASS ? 'off' : process.env.GODAI_REST === 'dry' ? 'dry' : 'on';
// LINE の「ふりかえ」で入れた枠を 9 分おきに見張り、空いたら振替する(src/godai-watch.ts。2026-12-11)。
// GODAI_TRANSFER=dry で確認画面まで(登録しない)、GODAI_TRANSFER=0 で止める
const GODAI_TRANSFER_MODE: GodaiWatchMode = process.env.GODAI_TRANSFER === '0' || !GODAI_USER || !GODAI_PASS || !WORKER_URL || !SECRET ? 'off' : process.env.GODAI_TRANSFER === 'dry' ? 'dry' : 'on';
if (GODAI_TRANSFER_MODE !== 'off') {
  createGodaiWatch({
    fetchWatch: () => fetchGodaiWatch(WORKER_URL, SECRET),
    fetchVacancies: (months) => fetchGodaiVacancies(GODAI_CRED, { ...GODAI_OPTS, months, hold: godaiHold }),
    transferLeft: () => godaiHold.left,
    transfer: (target, { dryRun, source }) => requestGodaiTransfer(GODAI_CRED, target, { ...GODAI_OPTS, dryRun, source }),
    drop: (slot) => dropGodaiWatch(WORKER_URL, SECRET, slot),
    notify: (text, card) => lineQueue.send([card ?? { type: 'text', text }], '振替の結果'),
    resync: () => godaiSync?.runOnce(),
    mode: GODAI_TRANSFER_MODE,
    log,
  }).start();
  log(`GODAI の振替の見張り: 起動しました(9 分おき・${GODAI_TRANSFER_MODE})`);
}
const godaiRest = createGodaiRest({
  rest: (target, { dryRun }) => requestGodaiRest({ user: GODAI_USER, password: GODAI_PASS }, target, { baseUrl: process.env.GODAI_BASE_URL || undefined, dryRun, log: (m) => log(`[godai] ${m}`) }),
  resync: () => godaiSync?.runOnce(),
  mode: GODAI_REST_MODE,
  log,
});
let autoRunner: AutoRunner | null = null;
if (AUTO_MODE !== 'off') {
  if (!WORKER_URL || !SECRET) {
    log('自動予約: WORKER_URL と BOOKING_SIGNING_SECRET が必要です。起動しません');
  } else {
    const stateFile = process.env.AUTO_STATE_FILE || '/var/lib/booking/auto-state.json';
    const state = createAutoState({ file: stateFile });
    // 枠の出現・消滅・試行の記録(照会間隔の調整用。pc/auto-stats.sh で集計。'' で記録しない)
    const eventsFile = process.env.AUTO_EVENTS_FILE ?? '/var/lib/booking/auto-events.jsonl';
    const eventLog = eventsFile ? createEventLog({ file: eventsFile, log }) : null;
    // 起動の記録: どの版のコード(code)が・どの設定(config)で動き始めたか。記録を改修の前後で比べるときの境目になる(src/boot-info.ts)
    try {
      eventLog?.append({ at: Date.now(), type: 'boot', code: codeHash(), config: configSnapshot(), poll: (AUTO_BOOKING.POLL_SCHEDULE || []).map((w) => ({ from: w.FROM, to: w.TO, sec: Math.round(w.POLL_INTERVAL_MS / 1000), ...(w.DAY != null ? { day: w.DAY } : {}) })) });
    } catch (e) {
      log(`起動の記録に失敗(動作には影響しません): ${errorMessage(e)}`);
    }
    autoRunner = createAutoRunner({
      mode: AUTO_MODE,
      eventLog,
      scrape: createScraper({ log }),
      queue,
      state,
      worker: {
        heartbeat: (payload) => sendHeartbeat(WORKER_URL, SECRET, payload),
        addExcludedSlots: (slots) => addExcludedSlots(WORKER_URL, SECRET, slots),
        dropAllowedSlots: (slots) => dropAllowedSlots(WORKER_URL, SECRET, slots),
        tennisbear: (person) => fetchTennisbearPlans(WORKER_URL, SECRET, person),
        plans: () => fetchPlansOrThrow(WORKER_URL, SECRET),
        cancel: (target) => cancelReservationViaWorker(WORKER_URL, SECRET, target),
        calendarSync: (person) => requestCalendarSync(person, 'auto-booked'),
        guestBooked: (b) => reportGuest(b),
      },
      credentialsFor: (person): LabeledCredentials | null => {
        const c = credentialsFor(person);
        return c.userId && c.password ? { userId: c.userId, password: c.password, label: c.label } : null;
      },
      // 候補 1 件の予約実行(行列の中で呼ばれる)。手動と同じセッション扱いにして、reCAPTCHA v2 の /vnc も同じ仕組みで動くようにする
      // 手元の予約一覧が使えるとき、予約の前の一覧(昼間 4.5 秒)を省き、成立の後に見る(AUTO_SKIP_LIST=0 で従来どおり予約の前に見る。2026-11-19)
      skipListCheck: process.env.AUTO_SKIP_LIST !== '0',
      // 上位の公園が空いたら予約してから下位の予約を取り消す「乗り換え」(AUTO_UPGRADE=0 で止める。2026-11-22)
      upgrade: process.env.AUTO_UPGRADE !== '0',
      // 同じ時間の枠は、もう一人の名義で取ってから元の予約を取り消す「名義を替えた乗り換え」(AUTO_UPGRADE_CROSS=0 で止める。2026-11-26)
      crossUpgrade: process.env.AUTO_UPGRADE_CROSS !== '0',
      book: async (c, { beforeApply, stillVacant, skipList, stepTimeoutMs }) => {
        // 空き照会の面数(c.count)を vacant として渡し、高速経路の週データの再確認(5〜10 秒)を飛ばす(2026-11-01)。
        // 2026-10-25 は渡さなかった: サーバーは枠選択 Ajax でも確認画面でも空きを検証せず(送った akiNum が 1 以上なら空きでないセルでも
        // 選べて確認画面に到達)、空きの検証は最後の「予約」送信だけで、先に取られていた回に「予約」を押したときの応答が未確認だったため。
        // 2026-10-26・11-01 の実例でその応答が分かった: 確認画面が再表示され onload に errorMsg「エラーが発生しました。(施設予約に失敗しました。)」。
        // reserve.ts はこれを taken にする(予約は入らず、ペナルティもない)。取られていた回は 20 秒 → 45 秒ほどかかるが、空いていた回が 5〜10 秒速くなる。
        // ログインと週データの同時要求は不可(週データが空で返る。2026-11-01 実測 2 回)
        const payload = { park: c.park, date: c.date, startHour: Number(c.startHour), people: AUTO_BOOKING.PEOPLE, person: c.person, auto: 1, exp: slotExpiry(c.date, Number(c.startHour)), vacant: Number(c.count) >= 1 ? Number(c.count) : null };
        const token = sign(payload, SECRET);
        const s = newSession(token, payload, 'auto');
        return runReserve(s, { reservationList: !skipList, listAfter: !!skipList, beforeApply, stillVacant, stepTimeoutMs });
      },
      notify: async (message, what) => {
        if (!LINE.token || !LINE.to) return false;
        if (morningDigest && what === '自動予約の成立カード' && morningDigest.hold(message, what)) return true; // 夜間は 8:00 にまとめて
        return lineQueue.send(message, what);
      },
      notifyVacancy: async (slots) => {
        if (!LINE.token || !LINE.to) return;
        for (const m of buildFlexMessages(slots)) await lineQueue.send(m, '空き通知カード(予約直前に対象外になった枠)');
      },
      signingSecret: SECRET,
      log: (m) => log(`[auto] ${m}`),
      pollMs: Number(process.env.AUTO_POLL_MS) || AUTO_BOOKING.POLL_INTERVAL_MS,
      // 実枠テスト用(README「フェーズ3」参照): このファイルに枠キーを書くと、その枠を「新しく出た」扱いにする
      forgetFile: path.join(path.dirname(stateFile), 'forget-keys.txt'),
    }).start();
  }
}

// ---- HTML ----
const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (t: unknown): string => str(t).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
const page = (title: string, body: string): string => `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>${esc(title)}</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;margin:0;background:#f4f6f8;color:#222}
  .card{max-width:520px;margin:24px auto;background:#fff;border-radius:12px;padding:20px 22px;box-shadow:0 2px 10px rgba(0,0,0,.06)}
  h1{font-size:1.15rem;margin:0 0 12px}
  .slot{font-weight:700;font-size:1.05rem;margin:6px 0 14px}
  .muted{color:#666;font-size:.9rem;line-height:1.6}
  .ok{color:#06863b} .ng{color:#c0392b}
  .spinner{display:inline-block;width:16px;height:16px;border:3px solid #ccc;border-top-color:#06C755;border-radius:50%;animation:s 1s linear infinite;vertical-align:middle;margin-right:8px}
  @keyframes s{to{transform:rotate(360deg)}}
  a.btn{display:inline-block;margin-top:14px;padding:10px 16px;border-radius:8px;background:#06C755;color:#fff;text-decoration:none;font-weight:700}
  a.btn.gray{background:#888}
</style></head><body>${body}</body></html>`;

// noVNC 画面や結果画面を、準備が整う前に開いたときの表示(数秒後に自動で再読み込み)
function preparingPage(s: Session): string {
  return page(
    '準備中',
    `<meta http-equiv="refresh" content="3">
    <div class="card">
      <h1><span class="spinner"></span>予約を進めています</h1>
      <div class="slot">${esc(slotText(s.payload))}<br><span class="muted">予約者: ${esc(s.label)}</span></div>
      <div class="muted">${esc(s.message)}</div>
      <div class="muted" style="margin-top:12px">この画面は数秒ごとに自動で更新されます。結果は LINE にも届きます。</div>
    </div>`
  );
}

function resultPage(s: Session): string {
  const r: ReserveResult = s.result || { status: 'error', message: s.message };
  const ok = r.status === 'success';
  const STATUS: Record<string, string> = {
    success: '予約が完了しました',
    abandoned: '予約は行われませんでした(操作が完了しなかったか、中止しました)',
    taken: '先に予約されていました',
    duplicate: 'サイトが申込みを断りました',
    rejected: 'サイトの認証で拒否されました',
    auth_error: 'ログインできませんでした',
    error: 'サイトのエラーで完了できませんでした',
  };
  return page(
    ok ? '予約完了' : '予約できませんでした',
    `<div class="card">
      <h1 class="${ok ? 'ok' : 'ng'}">${ok ? '🎾 ' : '⚠️ '}${esc(STATUS[r.status] || r.status)}</h1>
      <div class="slot">${esc(slotText(s.payload))}<br><span class="muted">予約者: ${esc(s.label)}</span></div>
      ${ok ? `<div class="muted">予約番号: <b>${esc(r.reservationNo || '-')}</b><br>料金: ${esc(r.fee || '-')}<br>予約完了メールは都のシステムから届きます。</div>` : `<div class="muted">${esc(r.message || '')}</div><a class="btn gray" href="https://kouen.sports.metro.tokyo.lg.jp/web/index.jsp">予約サイトを開く(手動で続ける)</a>`}
    </div>`
  );
}

function vncPage(token: string, s: Session): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>予約サイトを操作</title>
<style>
  html,body{margin:0;height:100%;background:#111;color:#eee;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;overflow:hidden}
  #bar{position:fixed;top:0;left:0;right:0;height:44px;background:#06C755;color:#fff;display:flex;align-items:center;gap:10px;padding:0 10px;font-size:.85rem;z-index:10;box-sizing:border-box}
  #bar b{white-space:nowrap} #bar .st{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #bar a{color:#fff;background:rgba(0,0,0,.25);padding:6px 10px;border-radius:6px;text-decoration:none;white-space:nowrap}
  #screen{position:fixed;top:44px;left:0;right:0;bottom:0}
  #hint{position:fixed;bottom:0;left:0;right:0;background:rgba(0,0,0,.7);color:#fff;font-size:.8rem;padding:8px 12px;line-height:1.5;z-index:10}
</style></head><body>
<div id="bar"><b>${esc(slotText(s.payload))}</b><span class="st" id="st">接続中…</span><a href="#" id="abort">やめる</a></div>
<div id="screen"></div>
<div id="hint">「予約」は押しました。<b>チェックボックス</b>を押し、画像問題が出たら解いてから、もう一度<b>「予約」</b>を押してください。完了画面になると自動で結果に進みます。</div>
<script type="module">
  // esbuild で CommonJS を束ねたため、既定エクスポートが { default: RFB } の形になることがある
  import mod from '/novnc/rfb.js';
  const RFB = mod && mod.default ? mod.default : mod;
  const token=${JSON.stringify(token)};
  const proto=location.protocol==='https:'?'wss':'ws';
  const url=proto+'://'+location.host+'/websockify?token='+encodeURIComponent(token);
  const rfb=new RFB(document.getElementById('screen'),url,{credentials:{password:${JSON.stringify(VNC_PASSWORD)}}});
  // 「やめる」は POST(リンクを開いただけでは中止にならないように)。終わったら結果画面へ
  document.getElementById('abort').addEventListener('click',async(e)=>{e.preventDefault();
    try{await fetch('/abort?token='+encodeURIComponent(token),{method:'POST'});}catch(e){}
    location.replace('/result?token='+encodeURIComponent(token));});
  rfb.scaleViewport=true; rfb.resizeSession=false; rfb.showDotCursor=true; rfb.background='#111';
  const st=document.getElementById('st');
  rfb.addEventListener('connect',()=>{st.textContent='接続しました。画面を操作できます';});
  rfb.addEventListener('disconnect',(e)=>{st.textContent='切断されました'+(e.detail.clean?'':'(エラー)');console.log('noVNC disconnect',e.detail);});
  window.addEventListener('error',(e)=>{st.textContent='エラー: '+e.message;});
  rfb.addEventListener('securityfailure',(e)=>{st.textContent='認証に失敗: '+e.detail.reason;});
  async function poll(){
    try{const r=await fetch('/status?token='+encodeURIComponent(token),{cache:'no-store'}); const j=await r.json();
      if(j.status==='done'){location.replace('/result?token='+encodeURIComponent(token));return;}
    }catch(e){}
    setTimeout(poll,2000);
  }
  poll();
</script></body></html>`;
}

function simplePage(title: string, body: string, status = 200): [number, string] {
  return [status, page(title, `<div class="card"><h1>${esc(title)}</h1><div class="muted">${body}</div></div>`)];
}

// ---- HTTP ----
function send(res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

// 署名が合っていても、中身が予約に使える形(公園・日付・開始時刻)でなければ無効なトークンとして扱う
function tokenOf(url: URL): { token: string; payload: BookingPayload | null } {
  const token = url.searchParams.get('token') || '';
  const payload = verify(token, SECRET);
  return { token, payload: isBookingPayload(payload) ? payload : null };
}

// ---- LINE の取消「はい」を引き受ける(2026-11-24) ----
// Worker(webhook。30 秒で打ち切られる)から POST /cancel { data, waitMs }。Worker の /auto/cancel-line を呼んで最後まで待ち、
// waitMs までに終われば結果を返す(Worker が返信する)。終わらなければ pending を返し、終わったら結果カードを LINE に push する
const cancelRelay = createCancelRelay({
  // B・C の取消のときだけ、.env の利用者情報を添える(Worker は持たない)
  runCancel: (data) => cancelLineViaWorker(WORKER_URL, SECRET, data, guestCredentials(verifyCancelToken(SECRET, data), credentialsFor)),
  push: (messages, what) => lineQueue.send(messages, what),
  log: (m) => log(`[取消] ${m}`),
});
// 「よやく」も同じ仕組みで引き受ける(2026-12-08)。POST /reservations { data: Worker が依頼ごとに付ける印, waitMs }。
// Worker の /auto/reservations-line で一覧を最後まで取り、waitMs で取れなければ取れしだい一覧を push する
const reservationsRelay = createCancelRelay({
  runCancel: () => reservationsLineViaWorker(WORKER_URL, SECRET),
  push: (messages, what) => lineQueue.send(messages, what),
  log: (m) => log(`[よやく] ${m}`),
  keepMs: 60 * 1000,
  name: '予約一覧',
  pushWhat: '予約一覧',
  failText: '予約サイトに繋がらなかったッポ… 少し待って、もう一度「よやく」を送ってほしいクル',
});
// GODAI のお休みも同じ仕組みで引き受ける(2026-12-11)。POST /godai-rest { data: 「はい」の postback data, waitMs }。
// 登録は Pi がここでする(Worker を呼び返さない)。waitMs で終わらなければ、終わりしだい結果を push する
const restRelay = createCancelRelay({
  runCancel: (data) => godaiRest(data),
  push: (messages, what) => lineQueue.send(messages, what),
  log: (m) => log(`[お休み] ${m}`),
  name: 'お休み',
  pushWhat: 'お休みの結果',
  failText: 'お休みにできなかったッポ… スクールのマイページから操作してほしいクル',
});
const CANCEL_WAIT_MAX_MS = 25000;
type Relay = ReturnType<typeof createCancelRelay>;
function handleCancelRelay(req: IncomingMessage, res: ServerResponse, { path: relayPath = '/cancel', relay = cancelRelay, tag = '取消' }: { path?: string; relay?: Relay; tag?: string } = {}): void {
  const chunks: Buffer[] = [];
  let size = 0;
  const header = (name: string): string | null => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : null;
  };
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size <= 16384) chunks.push(c);
  });
  req.on('end', async () => {
    const json = (status: number, body: unknown) => send(res, status, JSON.stringify(body), 'application/json');
    const body = Buffer.concat(chunks).toString('utf8');
    const ok = size <= 16384 && verifySignedRequest(SECRET, { method: 'POST', path: relayPath, body, ts: header('x-booking-ts'), auth: header('x-booking-auth') });
    if (!ok) {
      log(`[${tag}] 署名が合わない依頼を断りました`);
      return json(401, { status: 'unauthorized' });
    }
    if (!WORKER_URL) return json(503, { status: 'no_worker' });
    let parsed: unknown;
    try {
      parsed = parseJson(body);
    } catch {
      return json(400, { status: 'bad_request' });
    }
    const data = prop(parsed, 'data');
    if (typeof data !== 'string' || !data) return json(400, { status: 'bad_request' });
    const waitMs = Math.min(Math.max(Number(prop(parsed, 'waitMs')) || 0, 0), CANCEL_WAIT_MAX_MS);
    // 返事を受け取ってもらえなかった(Worker 側が先に切った)ときは、結果を push に切り替える
    res.on('close', () => {
      if (!res.writableFinished) relay.wantPush(data);
    });
    const r = await relay.request(data, waitMs);
    log(`[${tag}] Worker に返答: ${r.status}`);
    json(200, r);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '', `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (p === '/healthz' || p === '/warmup') return send(res, 200, 'ok\n', 'text/plain');
  if (p === '/auto/status') {
    // 同じ値を何度も読む所は、先に 1 回読んでおく(中身は書き換え前と同じ)
    const ex = autoRunner?.exclusions() ?? null;
    const list = autoRunner?.siteList() ?? null;
    const running = queue.current();
    return send(
      res,
      200,
      JSON.stringify({
        // mode: 'on' | 'paused'(LINE の「じどうおふ」で停止中) | 'dry-run' | 'off'。Worker が生存判定に使う
        mode: autoRunner ? autoRunner.effectiveMode() : AUTO_MODE,
        envMode: AUTO_MODE,
        active: !!autoRunner && autoRunner.effectiveMode() === 'on',
        enabled: autoRunner ? autoRunner.remoteEnabled() : null,
        notifyEnabled: autoRunner ? autoRunner.remoteNotify() : null,
        startedAt: SERVER_STARTED_AT,
        now: Date.now(),
        intervalMs: autoRunner?.intervalMs ?? null,
        lastCycle: autoRunner?.lastCycle() ?? null,
        // 先に起こしてあるブラウザの状態(src/browser-warmer.ts。auto-check が表示する)
        warm: warmer ? warmer.status() : null,
        // 検索の先取り(ブラウザの外。src/search-cache.ts)で今使える公園
        searchCache: searchCache ? searchCache.status() : null,
        // 夜間に溜めている成立カード(8:00 にまとめて送る)
        nightHold: morningDigest ? morningDigest.status() : null,
        // 空き照会の連続失敗回数(3 回以上で照会の間隔を広げている。サイトのメンテナンス中はここが増え続ける)
        consecutiveFailures: autoRunner?.consecutiveFailures() ?? null,
        // 直近の照会で見えていた監視対象の空き(実枠テストで枠を選ぶときに見る)
        targets: autoRunner ? autoRunner.lastTargets().map((s) => ({ key: slotKey(s), ...s })) : null,
        exclusions: ex ? { dates: ex.dates.length, slots: ex.slots.length, allowSlots: (ex.allowSlots || []).length, at: ex.at } : null,
        // 手元の予約一覧(1 時間ごとに取り直し。既に予約のある日をログインせずに見送るのに使う)。件数と取った時刻、サイトと比べた結果(check。起動してからの回数)
        siteList: autoRunner && list ? { at: list.at, counts: Object.fromEntries(Object.entries(list.byPerson).map(([k, v]) => [k, v.length])), check: autoRunner.siteListCheck() } : null,
        queue: { running: running ? { kind: running.kind, id: running.id } : null, waiting: queue.waiting().map((j) => ({ kind: j.kind, id: j.id })) },
      }),
      'application/json'
    );
  }

  // noVNC のクライアント JS(単一バンドル)
  if (p === '/novnc/rfb.js') {
    if (!fs.existsSync(NOVNC_BUNDLE)) return send(res, 500, 'noVNC bundle がありません(npm run build:novnc)', 'text/plain');
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' });
    return fs.createReadStream(NOVNC_BUNDLE).pipe(res);
  }

  // LINE の取消「はい」(Worker から署名付きで。2026-11-24)。Worker の 30 秒枠の外で最後まで取り消す(src/cancel-relay.ts)
  if (p === '/cancel' && req.method === 'POST') return handleCancelRelay(req, res);
  if (p === '/godai-rest' && req.method === 'POST') return handleCancelRelay(req, res, { path: '/godai-rest', relay: restRelay, tag: 'お休み' });
  if (p === '/reservations' && req.method === 'POST') return handleCancelRelay(req, res, { path: '/reservations', relay: reservationsRelay, tag: 'よやく' });

  if (!['/book', '/status', '/vnc', '/abort', '/result'].includes(p)) return send(res, 404, 'not found', 'text/plain');

  const { token, payload } = tokenOf(url);
  const json = (status: number, body: unknown) => send(res, status, JSON.stringify(body), 'application/json');
  if (!payload) {
    if (p === '/status' || p === '/book') return json(403, { status: 'invalid' });
    return send(res, ...simplePage('このリンクは使えません', 'リンクの期限が切れているか、正しくありません。新しい通知のボタンから開いてください。', 403));
  }

  if (p === '/book') {
    // 予約者はトークンに入っている(通知側が「<呼び名>で予約」ボタンごとに署名)。無いトークンは受け付けない
    if (payload.person !== 'A' && payload.person !== 'B') return json(400, { status: 'no_person' });
    const existing = sessions.get(token);
    if (existing) {
      // 同じ枠で終わった処理があるとき: 予約が成立していれば「済み」(二重予約防止)。それ以外(中止・失敗)はやり直せる
      if (existing.status !== 'done') return json(202, { status: 'started' });
      if (existing.result?.status === 'success') return json(200, { status: 'already' });
      sessions.delete(token);
    }
    // 手動同士は従来どおり 1 件だけ(実行中・順番待ちの手動があれば busy)。自動予約が実行中なら受け付けて、その直後に割り込む
    const manualBusy = (queue.current()?.kind === 'manual') || queue.waiting().some((j) => j.kind === 'manual');
    if (manualBusy) return json(409, { status: 'busy' });
    const s = newSession(token, payload, 'manual');
    const r = queue.submit({ id: `manual:${token}`, kind: 'manual', run: () => runReserve(s) });
    if (r.status === 'queued') log(`手動予約を受け付け(自動予約の実行中のため順番待ち): ${slotText(payload)}`);
    return json(202, { status: 'started', queued: r.status === 'queued' });
  }

  const s = sessions.get(token) || null;
  if (!s) {
    if (p === '/status') return json(200, { status: 'none' });
    return send(res, ...simplePage('処理が見つかりません', 'この予約の処理は始まっていないか、終了しています。通知のボタンからもう一度開いてください。', 404));
  }
  if (p === '/status') return json(200, { status: s.status, message: s.message });
  if (p === '/vnc') return send(res, 200, s.status === 'ready' ? vncPage(token, s) : s.status === 'done' ? resultPage(s) : preparingPage(s));
  if (p === '/result') return send(res, 200, s.status === 'done' ? resultPage(s) : preparingPage(s));
  if (p === '/abort') {
    // 中止は POST だけ。GET(リンクの先読みやブラウザの履歴など、開いただけ)では中止せず結果画面へ送る
    if (req.method === 'POST' && s.finish) s.finish('人間が中止');
    res.writeHead(302, { location: `/result?token=${encodeURIComponent(token)}` });
    return res.end();
  }
});

// ---- WebSocket → VNC(TCP 5900) 橋渡し ----
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/websockify') {
    socket.destroy();
    return;
  }
  const { token, payload } = tokenOf(url);
  const session = sessions.get(token);
  if (!payload || !session || session.status !== 'ready') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const vnc = net.connect(VNC_PORT, '127.0.0.1');
    const stream = createWebSocketStream(ws, { decodeStrings: false });
    vnc.on('connect', () => log('noVNC 接続'));
    vnc.on('error', (e) => log(`VNC 接続エラー: ${e.message}`));
    stream.on('error', () => {});
    stream.pipe(vnc).pipe(stream);
    ws.on('close', () => vnc.destroy());
    vnc.on('close', () => ws.close());
  });
});

pruneDebugDir();
if (morningDigest) {
  morningDigest.start();
  log('夜間(0:00〜8:00)に成立した自動予約のカードは 8:00 にまとめて送ります(NIGHT_HOLD=0 でやめられる)');
}
if (searchCache) searchCache.start();
if (warmer) {
  warmer.start();
  log('[warm] ブラウザを先に起こしておきます(BROWSER_WARM=0 でやめられる)');
}
server.listen(PORT, () => {
  log(`予約支援サーバー起動 port=${PORT} display=${process.env.DISPLAY || '(なし)'} 署名鍵=${SECRET ? 'あり' : 'なし!'} VNCパスワード=${VNC_PASSWORD ? 'あり' : 'なし!'} 自動予約=${AUTO_MODE}`);
});
