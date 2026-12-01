// ============================================================
// 予約実行: 予約サイトにログインし、指定した枠(公園・日付・開始時刻)を1件予約する。
//
//   reserve(slot, credentials, options) → Promise<Result>
//
//   slot        = { park: '1050', date: '2026-09-17', startHour: 15, people: 2, vacant?: 3 }
//                 vacant(省略可)は空き照会で分かっている面数。fastInPage のとき、あれば週データの再確認(1 往復 約 10 秒)を飛ばして枠を選ぶ
//   credentials = { userId, password }            利用者番号(8桁)とパスワード
//   options     = {
//     headless: true,        ブラウザを画面に出さない(既定)。ローカル確認では false にできる
//     dryRun: false,         true なら予約内容確認画面まで進んで「予約」を押さずに終わる
//     log: (msg) => {},      進行ログ(利用者番号・パスワード・Cookie は出さない)
//     debugDir: null,        失敗時にスクリーンショットと HTML を保存する場所(個人情報を含むので共有しない)
//     onChallenge: null,     自動確定用。「予約」を押した後に reCAPTCHA v2(チェック)が出たときだけ呼ばれ、人間の操作が終わるまで待つ関数
//     onConfirm: null,       半自動用。予約内容確認画面(人数入力後)で呼ばれ、人間の操作が終わるまで待つ関数。
//                            渡すと「予約」は押さない(人間が押す)。({ page, facility, dateLabel, slot, people })
//     fastInPage: false,     高速経路(ブラウザ内版・推奨)。トップを開いたブラウザの中で fetch によりログイン〜枠選択を行い、
//                            予約内容確認画面の POST まで進める(src/site-inpage.ts)。UI 操作の待ちを省く
//     channel: undefined,    'chrome' で Google Chrome 安定版を使う(既定は環境変数 BROWSER_CHANNEL)。無ければ Chromium
//     userDataDir: null,     渡すとそのディレクトリをブラウザプロファイルとして使う(Cookie 等を持ち越す)
//     launchArgs: [],        Chromium の起動引数(例: ['--window-size=600,1000'])
//     viewport: {...}|null,  ページのビューポート。null でウィンドウに従う
//     reservationList: false, (フェーズ3)ログイン直後にその人の予約一覧(prwha1000)を取り、結果に reservationsBefore として付ける
//     listAfter: false,      予約が成立した後に、その人の予約一覧(prwha1000)を開いて結果に reservationsAfter として付ける(2026-11-19)。
//                            予約の前の一覧(reservationList)を省いたとき、同じ日に 2 件入っていないかを呼び出し側が確かめるのに使う。
//                            成立の後なので取り合いには影響しない。取れなければ付けない(結果は success のまま)
//     searches: null,        ブラウザの外で取っておいた検索結果 { [公園コード]: { instCd, facility, fields, date } }(src/search-cache.ts)。
//                            その公園の分があれば、高速経路はログイン後の検索 1 往復を省く(先に起こしたブラウザの先取りと同じ扱い)
//     warm: null,            launchBrowserForReserve() で先に起こしてあるブラウザ { browser, context, page, setPhase, close, topLoadedAt }。
//                            渡すと起動を省き、fastInPage で topLoadedAt が新しければトップページの読み込みも省く(src/browser-warmer.ts。2026-10-25)。
//                            渡したブラウザはこの関数が閉じる
//     beforeApply: null,     (フェーズ3)予約一覧を見た直後に呼ぶ ({ reservations }) → null なら続行、{ status, message } を返すと
//                            そこで中止し、その status の結果を返す(利用日ごとの 2 件上限の判定に使う。予約は送らない)
//   }
//   Result = {
//     status: 'success' | 'dry_run' | 'abandoned' | 'taken' | 'duplicate' | 'rejected' | 'auth_error' | 'error',
//     message: string,                 人間向けの短い説明
//     reservationNo?, fee?, facility?, dateText?, timeText?,   成功時の内容(完了画面の表示そのまま)
//     elapsedMs: number,
//   }
//
//   status の意味:
//     success    完了画面(prwec1000)に到達し予約番号が取れた
//     dry_run    dryRun 指定で予約内容確認画面まで到達した(予約はしていない)
//     abandoned  onConfirm(半自動)で人間に渡したが、操作が完了しなかった(予約はされていない)
//     taken      対象セルが空きではなかった(先に取られた・保守日など)。やり直しても意味がない
//     duplicate  同じ日時に既に予約がある等、サイトが申込みを断った。やり直しても意味がない
//     rejected   reCAPTCHA の判定で申込みが拒否された。**やり直さない**(繰り返すのは回避行為になる)
//     auth_error ログインが拒否された(利用者番号・パスワード・カード期限)。やり直さない
//     error      一時的なサーバーエラー・想定外画面・タイムアウト。呼び出し側で1回だけやり直してよい
//     capped     (フェーズ3)beforeApply が中止を指示した(その日の件数が上限)。予約は送っていない
//
// 方式: Playwright(Chromium)でサイトの画面をそのまま操作する。
//   ログイン → お知らせモーダルを閉じる → 空き検索 → 対象セルを選択 → 「予約」 → 予約内容確認画面で
//   種目・人数を入力 → 「予約」 → 確認ダイアログ OK → 完了画面を解析 → ログアウト
//   reCAPTCHA v3 はサイトの JS が「予約」クリック時に自前でトークンを取る。ここでは一切触らない
//   (回避・偽装・再試行はしない。低スコアで拒否されたら rejected として人間に委ねる)。
//   画面構造・実機確認の記録は docs/site-notes.md「フェーズ2 追加調査」「予約フローの実機確認結果」。
// ============================================================
import { chromium } from 'playwright';
import { inPageFlow, submitApplyForm, fetchReservationListInPage } from './site-inpage.ts';
import { parseReservations, findReservation, isReservationListPage, pageIdOf } from './reservation-list.ts';
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, firstLine, prop, str } from './guard.ts';
import { CONFIRM_SCRIPTS, createScriptStash } from './confirm-scripts.ts';
import type { Browser, BrowserContext, BrowserContextOptions, LaunchOptions as ChromiumLaunchOptions, Page } from 'playwright';
import type { BrowserBundle, LaunchOptions, Log, MaybeCredentials, Phase, Prefetched, Reservation, ReserveDiag, ReserveOptions, ReserveResult, ReserveSlot, ReserveStatus, SearchEntry } from './types.ts';

const BASE_URL = 'https://kouen.sports.metro.tokyo.lg.jp';
// 今日の日付(JST、YYYY-MM-DD)。先取りした検索が今日のものかの判定に使う
const jstTodayIso = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
// 開始時刻(時) → セル id(td#YYYYMMDD_NN)の時間帯インデックス NN
const HOUR_TO_TZ: Record<number, string> = { 9: '10', 11: '20', 13: '30', 15: '40', 17: '50', 19: '60' };
// 種目: テニス（人工芝）
const PURPOSE_VALUE = '1000_1030';
// ログイン済み画面にだけある「ログアウト」リンク(ドロップダウン内で非表示のこともあるので attached で判定)
const LOGOUT_SELECTOR = '[href*="gRsvWTransUserAttestationEndAction"], [onclick*="gRsvWTransUserAttestationEndAction"]';
// 1ステップの待ち時間上限。環境変数 STEP_TIMEOUT_MS で延ばせる
// (自宅回線(モバイル回線のホームルーター)は夜間に遅延が数百 ms〜1 秒に跳ね、サイトも重くなるため 30 秒では足りないことがある。
//  サイトのセッションは約 10 分なので、60〜90 秒に延ばしても全体は収まる)
const STEP_TIMEOUT = Number(process.env.STEP_TIMEOUT_MS) || 30000;
// 画面遷移は DOM ができた時点で次へ進む(既定の load 待ちだと外部スクリプト(reCAPTCHA・チャットボット)の
// 読み込み完了まで待ってしまい、1画面あたり十数秒遅くなる。必要な要素は個別に待つ)
// 「予約」確定後の遷移待ち(reCAPTCHA のトークン取得を含む)。環境変数 APPLY_TIMEOUT_MS で延ばせる
const APPLY_TIMEOUT = Number(process.env.APPLY_TIMEOUT_MS) || 60000;

export class ReserveError extends Error {
  declare status: ReserveStatus;
  declare declined?: boolean; // 自分の判断での見送り(失敗画面を残さない目印)
  constructor(status: ReserveStatus, message: string) {
    super(message);
    this.status = status;
  }
}

// ブラウザを起動し、予約に使うコンテキストとページを用意する。reserve() の中と、先に起こしておく src/browser-warmer.ts の両方から使う。
// 返り値 { browser, context, page, setPhase, close }
//   setPhase('top' | 'confirm' | 'ui'): 読み込みを止めるものを切り替える(下の route を参照)
export async function launchBrowserForReserve(options: LaunchOptions = {}, log: Log = () => {}): Promise<BrowserBundle> {
  const { headless = true } = options;
  // ブラウザ本体: BROWSER_CHANNEL=chrome なら Google Chrome 安定版(reCAPTCHA の判定が素の Chromium より穏やかになる見込み)。
  // 入っていない環境では Playwright 同梱の Chromium に戻す
  const channel = options.channel ?? process.env.BROWSER_CHANNEL ?? undefined;
  // 起動オプションは環境変数でも足せる(運用側の判断で設定する。値はここでは決めない):
  //   CHROME_ARGS         追加の起動引数(空白区切り)
  //   IGNORE_DEFAULT_ARGS Playwright 既定の起動引数から外すもの(空白区切り)
  const envArgs = (process.env.CHROME_ARGS || '').split(/\s+/).filter(Boolean);
  const ignoreDefaultArgs = (process.env.IGNORE_DEFAULT_ARGS || '').split(/\s+/).filter(Boolean);
  const launchBase: ChromiumLaunchOptions = { headless, args: ['--lang=ja-JP', ...envArgs, ...(options.launchArgs || [])] };
  if (ignoreDefaultArgs.length) launchBase.ignoreDefaultArgs = ignoreDefaultArgs;
  // viewport: null を渡すとウィンドウサイズに従う(noVNC で画面ごと配信するとき用)。指定が無ければ 1000x900
  const viewportOpt: Pick<BrowserContextOptions, 'viewport'> = !('viewport' in options) ? { viewport: { width: 1000, height: 900 } } : options.viewport !== undefined ? { viewport: options.viewport } : {};
  const contextBase: BrowserContextOptions = {
    ...viewportOpt,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
  };
  // userDataDir を渡すとプロファイル(Cookie 等)を持ち越す永続コンテキストで起動する(src/profile-store.js で保存・復元)
  const launchWith = async (ch: string | undefined): Promise<{ browser: Browser | null; context: BrowserContext }> => {
    const channelOpt = ch ? { channel: ch } : {};
    if (options.userDataDir) {
      const ctx = await chromium.launchPersistentContext(options.userDataDir, { ...launchBase, ...contextBase, ...channelOpt });
      return { browser: ctx.browser(), context: ctx };
    }
    const br = await chromium.launch({ ...launchBase, ...channelOpt });
    return { browser: br, context: await br.newContext(contextBase) };
  };
  let browser: Browser | null;
  let context: BrowserContext;
  try {
    ({ browser, context } = await launchWith(channel));
  } catch (e) {
    if (!channel) throw e;
    log(`${channel} を起動できないため同梱の Chromium を使います: ${firstLine(errorMessage(e))}`);
    ({ browser, context } = await launchWith(undefined));
  }
  log(`ブラウザ: ${browser?.version?.() ?? '(persistent)'}${channel ? ` (channel=${channel})` : ''}${options.userDataDir ? ' プロファイル持ち越し' : ''}${envArgs.length || ignoreDefaultArgs.length ? ' 起動オプション指定あり' : ''}`);
  // 読み込まないもの。サイトの静的ファイル配信が遅い(1 ファイル 4〜8 秒。同じホストへは同時 6 本まで)ため、予約に不要なものは読まない。
  //   常に           画像・フォント・メディア・都のチャットボット
  //   phase 'top'     高速経路のトップページ: サイトの JS・CSS も止める。fetch と form しか使わないので不要
  //                  (2026-10-25 実測: 22.5 秒 → 4.0 秒。ログインボタンの有無の判定と form1 は HTML だけで足りる)
  //   phase 'confirm' 高速経路の確認画面以降: CSS 3 本と、確認画面で使われない JS 2 本(jquery-barcode = 利用者カードのバーコード用、
  //                  paw_l100 = Cookie と検索条件の保存の補助。prwea1000 / paw_common / paw_bsui から参照なし)を止める。
  //                  残る JS は jquery・paw_bsui・paw_errormsg・paw_doaction・paw_common・prwea1000 の 6 本で同時接続(6 本)に収まり、
  //                  Google の reCAPTCHA はそのまま読む(2026-10-25 実測: DOMContentLoaded 12.8 秒 → 6.5 秒)
  //   phase 'ui'      UI 操作の経路: 何も足さない(画面の見た目と JS をそのまま使う)
  // ※reCAPTCHA(google.com / gstatic.com)は止めない(画像選択のチャレンジが表示できなくなる)
  let phase: Phase = 'ui';
  const blocked = { assets: 0, pageFiles: 0 }; // 止めた数(assets: 画像等、pageFiles: JS・CSS)。ログで効いているか確かめる用
  // 確認画面の JS の同時取り寄せ(src/confirm-scripts.ts)。context.request の通信は下の route を通らない
  const scripts = createScriptStash(async (url) => {
    const r = await context.request.get(url, { timeout: STEP_TIMEOUT });
    return { status: r.status(), contentType: r.headers()['content-type'] || 'application/javascript', body: await r.body() };
  });
  await context.route('**/*', (route) => {
    const type = route.request().resourceType();
    const url = route.request().url();
    if (url.includes('chatbot.metro.tokyo.lg.jp')) return route.abort();
    if (!url.startsWith(BASE_URL)) return route.continue();
    if (['image', 'font', 'media'].includes(type)) {
      blocked.assets++;
      return route.abort();
    }
    if ((phase === 'top' && (type === 'script' || type === 'stylesheet')) || (phase === 'confirm' && (type === 'stylesheet' || /jquery-barcode|\/paw_l100\.js/.test(url)))) {
      blocked.pageFiles++;
      return route.abort();
    }
    const fetched = type === 'script' ? scripts.take(url) : null;
    if (fetched) {
      return fetched
        .then((r) => (r ? route.fulfill({ status: r.status, contentType: r.contentType, body: r.body }) : route.continue()))
        .catch(() => route.continue().catch(() => {}));
    }
    return route.continue();
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(STEP_TIMEOUT);
  return {
    browser,
    context,
    page,
    blocked,
    scripts,
    setPhase: (p: Phase) => {
      phase = p;
    },
    close: async () => {
      await context.close().catch(() => {});
      await browser?.close?.().catch(() => {});
    },
  };
}

// 画面種別(<!-- xxx.jsp --> コメント)
async function pageId(page: Page): Promise<string | null> {
  const head = await page.evaluate(() => document.documentElement.outerHTML.slice(0, 500));
  return head.match(/<!-- (\w+\.jsp) -->/)?.[1] ?? null;
}

// 「予約」を押した後に完了画面へ行かなかったとき、予約の確認一覧(prwha1000)を開いて実際に入ったかを確かめる。
// 2026-09-13 21:32 に「確認画面のまま」で終わったが実は成立していた(回線が不安定な夜)。画面遷移だけで成否を決めない。
// ログイン済みの同じブラウザで form1 を一覧の action に向けて送る(ログアウトと同じやり方)。見つかれば予約を返す、無ければ null
async function verifyByList(page: Page, slot: ReserveSlot, facility: string, log: Log): Promise<Reservation | null> {
  try {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
      page.evaluate(() => {
        document.form1.action = '/web/rsvWGetCancelRsvDataAction.do';
        document.form1.submit();
      }),
    ]);
    const id = await pageId(page);
    if (id !== 'prwha1000.jsp') {
      log(`一覧で確認: 一覧画面が開けませんでした (${id || '不明'})`);
      return null;
    }
    const list = parseReservations(await page.content());
    const hit = findReservation(list, slot, facility);
    log(`一覧で確認: ${list.length} 件中 ${hit ? `該当あり(予約番号 ${hit.id})` : '該当なし'}`);
    return hit;
  } catch (e) {
    log(`一覧で確認: 失敗 (${firstLine(errorMessage(e))})`);
    return null;
  }
}

// 予約が成立した後に、同じブラウザで予約の確認一覧(prwha1000)を開いて解析する(options.listAfter)。開けなければ null
async function listAfterSuccess(page: Page, log: Log): Promise<Reservation[] | null> {
  try {
    if ((await pageId(page)) !== 'prwha1000.jsp') {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
        page.evaluate(() => {
          document.form1.action = '/web/rsvWGetCancelRsvDataAction.do';
          document.form1.submit();
        }),
      ]);
    }
    const html = await page.content();
    if (!isReservationListPage(html)) {
      log(`予約一覧(予約後): 一覧画面が開けませんでした (${pageIdOf(html) || '不明'})`);
      return null;
    }
    const list = parseReservations(html);
    log(`予約一覧(予約後): ${list.length} 件`);
    return list;
  } catch (e) {
    log(`予約一覧(予約後): 失敗 (${firstLine(errorMessage(e))})`);
    return null;
  }
}

async function hidden(page: Page, name: string): Promise<string | null> {
  return page.$eval(`input[name="${name}"]`, (e: HTMLInputElement) => e.value).catch(() => null);
}

async function saveDebug(page: Page, debugDir: string | null | undefined, label: string): Promise<void> {
  if (!debugDir || page.isClosed()) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const base = path.join(debugDir, `${stamp}-${label}`);
  // HTML を先に書く(スクショが失敗しても HTML は残す)
  try {
    fs.mkdirSync(debugDir, { recursive: true });
    fs.writeFileSync(`${base}.html`, await page.content());
  } catch {
    /* 無視 */
  }
  try {
    await page.screenshot({ path: `${base}.png`, fullPage: true, timeout: 15000 });
  } catch {
    /* 無視 */
  }
}

// 予約内容確認画面で「目に見える reCAPTCHA(v2 チェックボックス)」が要求されているかを判定する。
// v3(バッジのみ)なら false。判定材料: 促し文「チェックを入れて…」、badge の外にある可視の anchor iframe、g-recaptcha 枠の可視化
async function recaptchaChallenge(page: Page): Promise<{ promptShown: boolean; boxVisible: boolean }> {
  return page.evaluate(() => {
    const promptShown = /チェックを入れて/.test(document.body.innerText || '');
    let boxVisible = false;
    for (const f of document.querySelectorAll('iframe[src*="recaptcha/api2/anchor"]')) {
      if (f.closest('.grecaptcha-badge')) continue; // v3 のバッジは対象外
      const r = f.getBoundingClientRect();
      if (r.width > 10 && r.height > 10) boxVisible = true;
    }
    return { promptShown, boxVisible };
  });
}

// "2026-09-17" → { ymd: "20260917", label: "9月17日" }
function dateParts(date: string): { ymd: string; label: string } {
  const [y, m, d] = date.split('-').map(Number);
  return { ymd: `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`, label: `${m}月${d}日` };
}

// 完了画面(prwec1000)の表を「項目名 → 値」に
async function parseResultTable(page: Page): Promise<Record<string, string>> {
  return page.$$eval('table tr', (rows) => {
    const out: Record<string, string> = {};
    for (const r of rows) {
      const th = r.querySelector('th');
      const td = r.querySelector('td');
      if (th && td) out[th.textContent.trim()] = td.textContent.replace(/\s+/g, ' ').trim();
    }
    return out;
  });
}

// 先取り(prefetched)の中に、このブラウザのセッションで行った検索が 1 つでもあるか
export function sessionHasSearched(prefetched: Prefetched | null | undefined): boolean {
  return !!(prefetched && (prefetched.search || Object.keys(prefetched.searches || {}).length > 0));
}

// 先に起こしたブラウザの先取り(prefetched。無ければ null)に、ブラウザの外で取っておいた検索結果(searches)を足して返す。
// 今日の日付で取れていて中身のある公園だけを使う。足すものが無ければ prefetched をそのまま返す
export function mergeSearches<P extends Prefetched | null | undefined>(prefetched: P, searches: Record<string, SearchEntry | null | undefined> | null | undefined, today: string): P | Prefetched {
  const extra: Record<string, SearchEntry> = {};
  if (searches && typeof searches === 'object') {
    for (const [k, v] of Object.entries(searches)) if (v && v.instCd && v.fields && v.date === today) extra[k] = v;
  }
  if (Object.keys(extra).length === 0) return prefetched;
  return { loginFields: null, loginRecaptcha: false, search: null, ...prefetched, searches: { ...prefetched?.searches, ...extra } };
}

export async function reserve(slot: ReserveSlot, credentials: MaybeCredentials | null | undefined, options: ReserveOptions = {}): Promise<ReserveResult> {
  const { dryRun = false, log = () => {}, debugDir = null, onConfirm = null, fastInPage = false, reservationList = false, beforeApply = null } = options;
  const started = Date.now();
  // (フェーズ3)ログイン直後に取った予約一覧。結果に付けて返す(呼び出し側が手放した枠の検出に使う)
  let reservationsBefore: Reservation[] | null = null;
  // 診断(結果に diag として付ける。server.ts が経路・先起こしの有無を足し、auto-runner が記録に残す)
  const diag: ReserveDiag = {};
  // message は記録(auto-events.jsonl)・ログ・LINE の結果カードに出るので、利用者番号・氏名を必ず伏せる(redactPersonal)
  // last.done: 最後に作った結果。finally のログアウトの所要(logoutMs)と全体の所要(totalMs)を、後からその diag に足すために控える
  // (箱に入れて持つ: 関数の中からの代入を型チェックが追えるように)
  type Done = ReserveResult & { message: string; elapsedMs: number; diag: ReserveDiag };
  const last: { done: Done | null } = { done: null };
  const done = (status: ReserveStatus, message: string, extra: Omit<ReserveResult, 'status' | 'message' | 'elapsedMs' | 'diag'> = {}): Done => (last.done = { status, message: redactPersonal(message, credentials), elapsedMs: Date.now() - started, diag: { ...diag }, ...(reservationsBefore ? { reservationsBefore } : {}), ...extra });
  // 予約一覧 HTML を解析して控え、beforeApply に見せる。中止の指示があれば ReserveError で抜ける(予約は送らない)
  // 本物の一覧画面でなければ(障害時のお知らせページ・セッション切れのホーム等)件数も手放し判定も信用できないので、ここで中止する
  // (2026-10-08 08:03 に「0 件」を信じて自動予約した 4 枠を除外枠に誤登録した)
  const inspectList = async (html: string): Promise<void> => {
    if (!isReservationListPage(html)) {
      const title = String(html || '').match(/<title>([\s\S]*?)<\/title>/)?.[1]?.replace(/\s+/g, ' ').trim();
      throw new ReserveError('error', `サイトの一時エラー: 予約一覧の画面が想定外です (${pageIdOf(html) || title || '不明'})。件数の確認ができないため見送りました`);
    }
    reservationsBefore = parseReservations(html);
    log(`予約一覧(予約前): ${reservationsBefore.length} 件`);
    const stop = beforeApply ? await beforeApply({ reservations: reservationsBefore }) : null;
    if (stop) {
      // 自分の判断での見送り(その日の上限など)。失敗ではないので、下の catch で失敗画面(error)を残さない目印を付ける
      const err = new ReserveError(stop.status || 'capped', stop.message || '見送りました');
      err.declined = true;
      throw err;
    }
  };

  // 先に起こしたブラウザ(options.warm)を受け取ったら、この関数が必ず閉じる(閉じないと warmer が「使用中」のまま次を起こせず、
  // 永続プロファイルも掴んだままになる)。入力の不備で手続きに入らず戻るときもここで閉じる
  const discardWarm = async () => {
    try {
      await options.warm?.close?.();
    } catch {
      /* 閉じられなくても結果には影響させない */
    }
  };
  if (!credentials?.userId || !credentials?.password) {
    await discardWarm();
    return done('auth_error', '利用者番号またはパスワードが未設定です');
  }
  const tz = HOUR_TO_TZ[Number(slot.startHour)];
  if (!tz || !/^\d{4}-\d{2}-\d{2}$/.test(slot.date || '') || !/^\d{4}$/.test(slot.park || '')) {
    await discardWarm();
    return done('error', `枠の指定が不正です (${JSON.stringify(slot)})`);
  }
  // ここから下で使う利用者情報(上で両方あることを確かめた)
  const login = { userId: credentials.userId, password: credentials.password };
  const { ymd, label: dateLabel } = dateParts(slot.date);
  const cellId = `${ymd}_${tz}`;
  const people = String(slot.people || 2);

  // ブラウザ: 先に起こしてあるもの(options.warm)があればそれを使い、無ければここで起動する
  const warm = options.warm && options.warm.page && !options.warm.page.isClosed() ? options.warm : null;
  if (options.warm && !warm) await discardWarm(); // ページが閉じられていた束は、新しく起動する前に閉じ切る(同じプロファイルで 2 つ開かない)
  const bundle = warm || (await launchBrowserForReserve(options, log));
  const { page, setPhase } = bundle;
  if (warm) {
    log(`ブラウザ: 先に起こしてあったものを使用(トップページ ${warm.topLoadedAt ? `${Math.round((Date.now() - warm.topLoadedAt) / 1000)} 秒前に読み込み済み` : '未読み込み'})`);
    if (warm.blocked) {
      // 待機中(読み直し)に止めた分は数えない
      warm.blocked.assets = 0;
      warm.blocked.pageFiles = 0;
    }
    diag.warmAgeSec = warm.topLoadedAt ? Math.round((Date.now() - warm.topLoadedAt) / 1000) : null; // 先に起こしてから何秒たって使ったか
  }
  setPhase(fastInPage ? 'top' : 'ui');

  // 人間らしい操作(reCAPTCHA v3 のスコア対策)。実際にマウスを動かして押し、入力に間を置くだけで、
  // ブラウザの正体やトークンの偽装はしない(検出回避ではなく、実際に自然に操作する)。
  // options.humanize=false で従来どおりの機械操作(速度比較用)
  const humanize = options.humanize !== false;
  const rand = (a: number, b: number) => a + Math.random() * (b - a);
  const pause = (a = 250, b = 700): Promise<void> => (humanize ? page.waitForTimeout(rand(a, b)) : Promise.resolve());
  async function humanClick(selector: string): Promise<void> {
    if (!humanize) return page.click(selector);
    const el = page.locator(selector).first();
    await el.scrollIntoViewIfNeeded().catch(() => {});
    const box = await el.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(box.x + box.width / 2 + rand(-6, 6), box.y + box.height / 2 + rand(-4, 4), { steps: Math.round(rand(6, 18)) });
    }
    await pause(150, 450);
    await el.click();
  }
  async function humanType(selector: string, text: string): Promise<void> {
    if (!humanize) return page.fill(selector, String(text));
    await humanClick(selector);
    for (const ch of String(text)) await page.keyboard.type(ch, { delay: rand(60, 160) });
  }

  // ダイアログの扱い:
  //   - 「予約申込処理を行います」(最終確認)   → OK(dryRun のときはここまで来ない)
  //   - 「…ペナルティが付与されますが…」(3日以内の枠を選んだときの注意) → OK(予約する意思は確定している)
  //   - それ以外(エラーの alert 等)           → 閉じて、文言を控えておく(結果の説明に使う)
  const alerts: string[] = [];
  page.on('dialog', async (d) => {
    const msg = d.message();
    if (d.type() === 'confirm' && (/予約申込処理を行います/.test(msg) || /ペナルティが付与されますが/.test(msg))) {
      log(`確認ダイアログ: ${msg} → OK`);
      await d.accept().catch(() => {});
      return;
    }
    alerts.push(msg);
    log(`ダイアログ(${d.type()}): ${msg} → 閉じる`);
    await d.dismiss().catch(() => {});
  });
  const lastAlert = () => alerts[alerts.length - 1] || '';

  let loggedIn = false;
  let applySent = false;
  let facility: string = slot.park;
  // 完了画面に到達しなかったときの成功判定(一覧で確認できたら success)
  const successByList = async (hit: Reservation): Promise<ReserveResult> => {
    log(`予約完了(一覧で確認) 予約番号=${hit.id} (${Date.now() - started}ms)`);
    const afterStarted = Date.now();
    const after = options.listAfter ? await listAfterSuccess(page, log) : null; // 画面はもう一覧なので読み直すだけ
    if (options.listAfter) diag.listAfterMs = Date.now() - afterStarted;
    return done('success', `予約が完了しました(一覧で確認): ${facility} ${hit.date} ${hit.start}-${hit.end} ${hit.fee || ''}`.trim(), {
      reservationNo: hit.id,
      fee: hit.fee || '',
      facility,
      dateText: hit.date,
      timeText: `${hit.start}-${hit.end}`,
      verifiedByList: true,
      ...(after ? { reservationsAfter: after } : {}),
    });
  };
  try {
    if (fastInPage) {
      // 高速経路(ブラウザ内版): トップページを開き、その中で fetch によりログイン〜枠選択 → 確認画面へ POST。
      // 先に起こしてあるブラウザでトップページが新しければ(都サイトのセッションは放置 10 分で切れる)読み込みを省く
      const topFresh = warm?.topLoadedAt && Date.now() - warm.topLoadedAt < 9 * 60 * 1000;
      const topRes = topFresh ? null : await page.goto(`${BASE_URL}/web/index.jsp`, { waitUntil: 'domcontentloaded' });
      diag.topAtMs = Date.now() - started;
      log(`トップページ${topFresh ? '(先に読み込み済み)' : ''} (${Date.now() - started}ms, 止めた読み込み JS/CSS ${bundle.blocked?.pageFiles ?? '-'} 件)`);
      if (!(await page.$('[onclick*="gRsvWTransUserLoginAction"]'))) {
        // 何を受け取ったかを残す(サイトの 502・メンテナンス・IP による応答差の切り分け用)
        const seen = await page
          .evaluate(() => `${document.title} | ${document.body?.innerText.replace(/\s+/g, ' ').slice(0, 160)}`)
          .catch(() => '(取得不可)');
        await saveDebug(page, debugDir, 'top-unexpected');
        throw new ReserveError('error', `トップページにログインボタンがありません (HTTP ${topRes?.status() ?? '?'}, ${await pageId(page)}: ${seen})`);
      }
      const vacant = slot.vacant == null || slot.vacant === '' ? null : Number(slot.vacant);
      // 先に起こしてあるブラウザが取っておいたログイン画面・検索(トップが新しいときだけ。読み直したらセッションが変わるので使わない)
      let prefetched = topFresh && warm?.prefetched ? warm.prefetched : null;
      if (prefetched?.search && prefetched.search.date !== jstTodayIso()) {
        // 日付が変わった直後(0:00〜次の読み直し)は検索条件が前日のまま。ログイン画面の先取りだけ使い、検索はやり直す(3 公園分 searches も)
        prefetched = { ...prefetched, search: null, searches: null };
      }
      // ブラウザの外で取っておいた検索結果(options.searches。src/search-cache.ts。2026-11-21)を足す。検索結果の hidden はセッションに依らないので、
      // 先に起こしたブラウザが無い・トップを読み直した場合でも使える(ログイン画面の先取りだけは、同じセッションのものでないと使えない)
      // 週データ JSON(空きの再確認。LINE の「よやく」ボタンなど、面数を渡されない予約で取る)は、そのセッションが一度も検索していないと
      // 「システム異常が発生しました」になる(どの公園の検索でもよい。2026-11-21 匿名で確認)。なので外で取った検索結果を使うのは、
      // 週データを取らない予約(自動予約)か、このブラウザが先取りで 1 回は検索しているときだけにする。それ以外は従来どおりその場で検索する
      // 記録用: このブラウザのセッション自身が、この公園を先取りで検索していたか(外で取った検索結果だけで進む回との比較用)
      const sessionSearchedPark = !!(prefetched?.searches?.[slot.park] || (prefetched?.search && prefetched.search.park === slot.park));
      const weekSkippable = vacant !== null && Number.isFinite(vacant) && vacant >= 1 && !!tz;
      if (weekSkippable || sessionHasSearched(prefetched)) prefetched = mergeSearches(prefetched, options.searches, jstTodayIso());
      // 確認画面の JS をここで取り寄せ始める(ログイン〜枠選択の間に届く。src/confirm-scripts.ts。止めるのは CONFIRM_JS_PREFETCH=0)
      if (bundle.scripts && process.env.CONFIRM_JS_PREFETCH !== '0') bundle.scripts.start(CONFIRM_SCRIPTS.map((p) => `${BASE_URL}/web/${p}`));
      const r = await page.evaluate(inPageFlow, {
        slot: { park: slot.park, date: slot.date, startHour: Number(slot.startHour), vacant: vacant !== null && Number.isFinite(vacant) && vacant >= 1 ? vacant : null, tzoneNo: tz },
        credentials: login,
        withList: reservationList,
        prefetched,
      });
      if (r.steps) diag.steps = r.steps; // 通信ごとの所要(ms)。失敗した回でも、そこまでの分が記録(auto-events.jsonl)の diag に残る
      diag.sessionSearchedPark = sessionSearchedPark;
      if (!r.ok) {
        diag.failedAtMs = Date.now() - started;
        throw new ReserveError(r.status, r.message);
      }
      loggedIn = true;
      facility = r.facility || slot.park;
      const skipped = [r.skippedLoginPage && 'ログイン画面', r.skippedSearch && '検索', r.skippedWeek && '週データ'].filter((s) => typeof s === 'string');
      diag.topSkipped = !!topFresh;
      diag.skipped = skipped;
      diag.selectedAtMs = Date.now() - started;
      log(`高速経路(ブラウザ内): 枠選択まで完了 空き${r.vacant}面${skipped.length ? `(先取りで省略: ${skipped.join('・')})` : ''} (${Date.now() - started}ms)`);
      if (r.steps && Object.keys(r.steps).length) log(`高速経路(ブラウザ内): 通信ごとの所要 ${Object.entries(r.steps).map(([k, v]) => `${k}=${v}ms`).join(' ')}`);
      if (r.listHtml) await inspectList(r.listHtml);
      setPhase('confirm'); // ここからはサイトの JS と reCAPTCHA が要る(CSS とバーコード用 JS は止めたまま)
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.evaluate(submitApplyForm, r.applyFields)]);
      diag.confirmAtMs = Date.now() - started;
      const js = bundle.scripts?.stats();
      if (js?.started) diag.confirmJs = js;
      log(`高速経路(ブラウザ内): 予約内容確認画面へ POST (${Date.now() - started}ms, 止めた読み込み JS/CSS 計 ${bundle.blocked?.pageFiles ?? '-'} 件${js?.started ? `, JS 同時取り寄せ ${js.used}/${js.started} 本を使用・失敗 ${js.failed}・揃うまで ${js.readyMs ?? '未'}ms` : ''})`);
    } else {
      // 1. トップ → ログイン画面
      const topRes = await page.goto(`${BASE_URL}/web/index.jsp`, { waitUntil: 'domcontentloaded' });
      if (!(await page.$('[onclick*="gRsvWTransUserLoginAction"]'))) {
        const seen = await page
          .evaluate(() => `${document.title} | ${document.body?.innerText.replace(/\s+/g, ' ').slice(0, 160)}`)
          .catch(() => '(取得不可)');
        await saveDebug(page, debugDir, 'top-unexpected');
        throw new ReserveError('error', `トップページにログインボタンがありません (HTTP ${topRes?.status() ?? '?'}, ${await pageId(page)}: ${seen})`);
      }
      await pause();
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), humanClick('[onclick*="gRsvWTransUserLoginAction"]')]);
      if ((await pageId(page)) !== 'pawab2100.jsp') throw new ReserveError('error', `ログイン画面が想定外です (${await pageId(page)})`);

      // 2. ログイン(サイトの submitLogin() がパスワードの分解と reCAPTCHA v3 の処理を行う)
      await humanType('input[name="userId"]', login.userId);
      await humanType('input[name="password"]', login.password);
      await pause();
      // 入力エラーの alert(「利用者番号は半角数字で…」等)が出ると遷移しないので、alert を見たら即 auth_error にする
      const alertCount = alerts.length;
      const alertSeen = new Promise<'alert'>((resolve) => {
        const t = setInterval(() => {
          if (alerts.length > alertCount) {
            clearInterval(t);
            resolve('alert');
          }
        }, 200);
        setTimeout(() => clearInterval(t), STEP_TIMEOUT);
      });
      const outcome = await Promise.race([
        Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), humanClick('[onclick*="submitLogin"]')]).then(() => 'nav' as const),
        alertSeen,
      ]);
      if (outcome === 'alert') throw new ReserveError('auth_error', `ログインの入力が受け付けられませんでした: ${lastAlert()}`);
      const afterLogin = await pageId(page);
      if (afterLogin === 'pawab2100.jsp') {
        // ログイン画面に戻された。サイトの一時的な通信エラー(「データ通信を正しく行うことができませんでした」)なら
        // 認証の失敗ではないので、やり直し可能な error にする。それ以外(パスワード誤り等)は auth_error(やり直さない)
        const reason = lastAlert();
        if (/データ通信|時間をあけ|再度操作/.test(reason)) {
          throw new ReserveError('error', `ログイン時にサイトの一時エラー: ${reason.replace(/\s+/g, ' ')}`);
        }
        throw new ReserveError('auth_error', `ログインが拒否されました: ${reason || '利用者番号・パスワード・カード有効期限を確認'}`);
      }
      if (!(await page.$(LOGOUT_SELECTOR))) throw new ReserveError('error', `ログイン後の画面が想定外です (${afterLogin})`);
      loggedIn = true;
      log(`ログイン完了 (${Date.now() - started}ms)`);

      // 3. ログイン直後の「お知らせ」等のモーダルを閉じる
      const closed = await page.evaluate(() => {
        const open = [...document.querySelectorAll('.modal.show')];
        for (const m of open) window.jQuery?.(m).modal('hide');
        return open.map((m) => m.id);
      });
      if (closed.length) {
        log(`モーダルを閉じました: ${closed.join(', ')}`);
        await page.waitForSelector('.modal-backdrop', { state: 'detached', timeout: 5000 }).catch(() => {});
      }
      // (フェーズ3)予約一覧を取って件数を確かめる(画面は遷移させずブラウザ内 fetch)
      if (reservationList) await inspectList(await page.evaluate(fetchReservationListInPage));

      // 4. 空き検索(種目 → 公園の順。同期先の hidden も揃ってから検索する。docs/site-notes.md「ハマりどころ」)
      //    ホーム画面の Ajax(種目→公園の選択肢)が失敗して「データ通信を正しく行うことができませんでした」が出ることがあるので、
      //    公園の選択肢が出てこなければホームを読み直して1回だけやり直す
      for (let attempt = 1; ; attempt++) {
        try {
          await page.fill('#daystart-home', slot.date);
          await page.selectOption('#purpose-home', PURPOSE_VALUE);
          await page.waitForFunction(
            (code) => [...document.querySelectorAll<HTMLOptionElement>('#bname-home option')].some((o) => o.value === code),
            slot.park,
            { timeout: 15000 }
          );
          break;
        } catch (e) {
          if (attempt >= 2) throw new ReserveError('error', `ホーム画面で公園の選択肢が出ませんでした: ${firstLine(errorMessage(e))}`);
          log('ホーム画面の読み込みに失敗したため読み直します');
          alerts.length = 0;
          // index.jsp を直接開くとログイン状態の画面に戻れないことがあるため、サイトの「ホーム」操作(form1 の POST)で読み直す
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
            page.evaluate(() => {
              document.form1.action = gRsvWOpeHomeAction;
              document.form1.submit();
            }),
          ]);
          await pause(800, 1500);
          if (!(await page.$(LOGOUT_SELECTOR))) throw new ReserveError('error', 'ホームを読み直したらログインが外れていました');
        }
      }
      await page.selectOption('#bname-home', slot.park);
      await page.waitForFunction(
        (code) => document.querySelector<HTMLSelectElement>('#bname')?.value === code && document.querySelector<HTMLInputElement>('#selectAreaBcd')?.value === code,
        slot.park
      );
      await pause();
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), humanClick('#btn-go')]);
      if ((await pageId(page)) !== 'prwrc2000.jsp' || (await hidden(page, 'selectBldCd')) !== slot.park) {
        // セッション未認識のまま 200 が返るパターン(公園未指定の空き状況画面)
        throw new ReserveError('error', `検索結果画面が想定外です (${await pageId(page)}, 公園=${await hidden(page, 'selectBldCd')})`);
      }
      facility = (await hidden(page, 'selectBldName')) || slot.park;
      await page.waitForSelector(`#week-info td[id^="${ymd.slice(0, 6)}"]`);
      log(`空き状況画面 ${facility} (${Date.now() - started}ms)`);

      // 5. 対象セル(id が数字始まりなので [id="..."] で指定)
      const cell = await page.$(`[id="${cellId}"]`);
      if (!cell) throw new ReserveError('error', `対象セル ${cellId} が週表示にありません`);
      const vacant = await page.$eval(`[id="A_${cellId}"]`, (e: HTMLInputElement) => e.value).catch(() => null);
      if (vacant === null || Number(vacant) < 1) {
        const alt = await cell.$eval('img', (e) => e.alt).catch(() => '不明');
        return done('taken', `その枠は空きではありませんでした(${alt})`);
      }
      await humanClick(`[id="${cellId}"]`);
      await page.waitForFunction(
        (id) => {
          const el = document.getElementById(`S_${id}`);
          return !!el && 'value' in el && el.value === '1';
        },
        cellId,
        { timeout: 15000 }
      );
      log(`枠を選択 (空き${vacant}面, ${Date.now() - started}ms)`);

      // 6. 「予約」→ 予約内容確認画面(prwea1000)
      await pause();
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), humanClick('#btn-go')]);
    }
    if ((await pageId(page)) !== 'prwea1000.jsp') {
      // 空き状況画面が返ってくる = サイトがセッション上の選択を認識しなかった(ロードバランサ配下の癖)可能性が高い。
      // 呼び出し側の再試行(新しいセッション)で回復する
      const selected = await page.$eval(`[id="S_${cellId}"]`, (e: HTMLInputElement) => e.value).catch(() => 'なし');
      const size = await hidden(page, 'selectSize');
      throw new ReserveError(
        'error',
        `予約内容確認画面に進めませんでした (画面=${await pageId(page)}, 選択=${selected}, selectSize=${size}) ${lastAlert()}`
      );
    }
    // 表示内容が指定した枠と一致するか(別の枠を予約してしまわないための最終確認)
    const heading = await page.$eval('h3', (e) => (e.textContent ?? '').replace(/\s+/g, '')).catch(() => '');
    if ((await hidden(page, 'stimeZoneNo')) !== tz || !heading.includes(dateLabel)) {
      throw new ReserveError('error', `予約内容確認画面の枠が一致しません (${heading}, 時間帯=${await hidden(page, 'stimeZoneNo')})`);
    }
    if (!(await page.$eval('#purpose0', (e: HTMLSelectElement) => e.value).catch(() => ''))) await page.selectOption('#purpose0', PURPOSE_VALUE);
    await humanType('#peoples0', people);
    diag.filledAtMs = Date.now() - started; // 確認画面で人数を入れ終えた
    log(`予約内容確認画面: ${heading} 人数${people} (${Date.now() - started}ms)`);

    if (dryRun) {
      // reCAPTCHA チャレンジ(v2 チェックボックス)が出るかを判定。少し待ってから見る(iframe の描画待ち)
      await page.waitForTimeout(2500);
      const rc = await recaptchaChallenge(page);
      const challenge = rc.promptShown || rc.boxVisible;
      log(`reCAPTCHA: ${challenge ? 'v2チャレンジあり(要チェック)' : 'v3のみ(チェック不要)'} (促し文=${rc.promptShown}, 可視box=${rc.boxVisible})`);
      await saveDebug(page, debugDir, `dry-run-${challenge ? 'v2challenge' : 'v3ok'}`);
      return done('dry_run', `予約内容確認画面まで到達(予約はしていません): ${facility} ${dateLabel} ${slot.startHour}時`, {
        facility,
        recaptcha: challenge ? 'v2_challenge' : 'v3_ok',
      });
    }

    if (onConfirm) {
      // 半自動(noVNC): ここで人間に制御を渡す。「予約」→(出れば)reCAPTCHA v2 チェック → 再度「予約」は人間が行う。
      // onConfirm は人間の操作が終わる(完了画面に遷移する)か、時間切れになると戻ってくる
      alerts.length = 0;
      log('予約内容確認画面に到達。人間に操作を渡します');
      await onConfirm({ page, facility, dateLabel, slot, people });
      if ((await pageId(page)) === 'prwea1000.jsp') {
        await saveDebug(page, debugDir, 'handoff-abandoned');
        return done('abandoned', '人間の操作が完了しないまま終了しました(予約はされていません)', { facility });
      }
    } else {
      // 7. 「予約」→ 確認ダイアログ OK(dialog ハンドラ)→ サイトの JS が reCAPTCHA v3 トークンを取って送信 → 完了画面
      // reCAPTCHA の JS が読み込まれてから押す。読み込み前に押すとサイトの JS は「トークン無し」で送ってしまい、
      // 結果的に認証を素通りさせる形になる(それはしない)。読み込めない場合は予約せずに error で終える
      try {
        await page.waitForFunction(() => typeof window.grecaptcha?.execute === 'function', null, { timeout: 20000 });
      } catch {
        throw new ReserveError('error', 'reCAPTCHA のスクリプトが読み込まれなかったため、予約を送信しませんでした');
      }
      diag.recaptchaReadyAtMs = Date.now() - started; // reCAPTCHA の JS が読み込まれた(ここまでの待ちがあれば filledAtMs との差に出る)
      alerts.length = 0; // ここまでの alert(トップページの Ajax 失敗など)は結果判定に混ぜない
      await pause();
      applySent = true; // ここから先は、途中で失敗しても予約が入っている可能性がある(一覧で確かめる)
      diag.applySent = true; // server.ts のやり直しの判断に使う(押した後の error は UI 操作でやり直さない)
      diag.applyAtMs = Date.now() - started;
      await Promise.all([page.waitForNavigation({ timeout: APPLY_TIMEOUT, waitUntil: 'domcontentloaded' }), humanClick('#btn-go')]);
    }
    // 送信後の画面を判定する(成功 / 失敗の種類)。onChallenge があり v2 チェックボックスが出た場合は人間に渡してから再判定
    const classify = async (afterHuman: boolean): Promise<ReserveResult> => {
      if (diag.respondedAtMs == null) diag.respondedAtMs = Date.now() - started; // 「予約」の応答(次の画面)が返った。applyAtMs との差がサイトの処理時間
      const resultId = await pageId(page);
      if (resultId === 'prwec1000.jsp') {
        const t = await parseResultTable(page);
        const title = await page.$eval('h3 .title', (e) => (e.textContent ?? '').trim()).catch(() => facility);
        log(`予約完了 予約番号=${t['予約番号']} (${Date.now() - started}ms)`);
        const elapsedMs = Date.now() - started; // 成立までの所要(下の予約後の一覧は含めない)
        const after = options.listAfter ? await listAfterSuccess(page, log) : null;
        if (options.listAfter) diag.listAfterMs = Date.now() - started - elapsedMs; // 成立後の一覧確認の所要(取り合いには関係しない)
        return {
          ...done('success', `予約が完了しました: ${title} ${dateLabel} ${t['時間'] || ''} ${t['利用料金'] || ''}`, {
            reservationNo: t['予約番号'] || '',
            fee: t['利用料金'] || '',
            facility: title,
            dateText: dateLabel,
            timeText: t['時間'] || '',
            ...(after ? { reservationsAfter: after } : {}),
          }),
          elapsedMs,
        };
      }
      const bodyText = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ')).catch(() => '');
      if (resultId === 'prwea1000.jsp' && /チェックを入れて/.test(bodyText)) {
        if (options.onChallenge && !afterHuman) {
          // reCAPTCHA v2(チェックボックス)が要求された。人間に画面を渡し、解いて「予約」を押してもらう
          log('reCAPTCHA v2 のチェックが要求されたため、人間に操作を渡します');
          alerts.length = 0;
          await options.onChallenge({ page, facility, dateLabel, slot, people, challenge: true });
          return classify(true);
        }
        await saveDebug(page, debugDir, 'apply-recaptcha-v2');
        return done(afterHuman ? 'abandoned' : 'rejected', afterHuman ? '人間の操作が完了しないまま終了しました(予約はされていません)' : 'reCAPTCHA v2 のチェックが要求されました(人間の操作が必要)', { facility });
      }
      await saveDebug(page, debugDir, `apply-${resultId || 'unknown'}`);
      // 理由の文言(onload の errorMsg)は、下の verifyByList が同じページを予約一覧へ移す前に読んでおく。
      // 移した後に読むと常に空になり、「施設予約に失敗」(先を越された)が error 扱いになって無駄なやり直しが走っていた(2026-11-16)
      const resultHtml = await page.content().catch(() => '');
      // 完了画面ではない。画面だけで「失敗」と決めず、一覧に入っていないかを確かめる(入っていれば成功)
      const hit = await verifyByList(page, slot, facility, log);
      if (hit) return await successByList(hit);
      if (resultId === 'prwea1000.jsp' && afterHuman) {
        return done('abandoned', '人間の操作が完了しないまま終了しました(予約はされていません)', { facility });
      }
      // 理由は alert > 画面の onload に埋め込まれた errorMsg/showAlert > 本文先頭 の順で採る(本文先頭は非表示モーダルの文言で当てにならない)
      const embedded = siteErrorMessage(resultHtml);
      // どちらも無ければ理由は「表示なし」とする。以前は本文の先頭 200 字を入れていたが、ログイン後の本文には利用者カードのモーダル
      // (利用者番号・氏名)が含まれ、それが記録とログに残っていた(2026-11-05 23:51 の記録で 2026-11-19 に発覚)。画面そのものは debug-out にある
      const reason = lastAlert() || embedded || '理由の表示なし(画面は debug-out に保存)';
      if (/reCAPTCHA|ロボット|不正なアクセス/i.test(reason)) return done('rejected', `サイトの認証(reCAPTCHA)で申込みが拒否されました: ${reason}`);
      if (/同じ利用日時|複数の予約|既に予約|2件まで/.test(reason)) return done('duplicate', `サイトが申込みを断りました: ${reason}`);
      // 「施設予約に失敗しました」= 確認画面を出してから「予約」を押すまでの間に他の人の予約が成立した(一覧に無いことは上で確認済み)
      if (/空き|予約済|予約あり|他の利用者|施設予約に失敗/.test(reason)) return done('taken', `先に予約された可能性があります: ${reason}`);
      return done('error', `完了画面に到達しませんでした (${resultId || '不明'}): ${reason}`);
    };
    return await classify(false);
  } catch (e) {
    // 見送り(beforeApply の中止)では画面を残さない。debug-out が見送りの画面で埋まり、本物の失敗が見分けにくかった(2026-11-16)
    if (!prop(e, 'declined')) await saveDebug(page, debugDir, 'error');
    // 「予約」を押した後のエラー(タイムアウト等)は、予約だけ入っている可能性があるので一覧で確かめる
    if (applySent && loggedIn && !page.isClosed()) {
      const hit = await verifyByList(page, slot, facility, log);
      if (hit) return await successByList(hit);
    }
    if (e instanceof ReserveError) return done(e.status, e.message);
    const timeout = /Timeout|timeout/.test(errorMessage(e));
    return done('error', `${timeout ? 'タイムアウト' : '想定外のエラー'}: ${firstLine(errorMessage(e))}`);
  } finally {
    // ログアウト(失敗しても結果には影響させない)。サイトの doAction() は submit 後に未定義関数を呼ぶ画面があるため submit だけ行う。
    // 待つのはログアウトの応答(ヘッダ)まで。画面の読み込み完了(load)を待つと毎回 15 秒で時間切れになり、
    // 予約の行列の次の候補がその分遅れていた(2026-10-25 実測。同じ時間に 2 コート空いたときの 2 件目に効く)
    if (loggedIn && !page.isClosed()) {
      try {
        const logoutStarted = Date.now();
        await Promise.all([
          page.waitForResponse((res) => res.url().includes('AttestationEndAction'), { timeout: 10000 }).catch(() => {}),
          page.evaluate(() => {
            document.form1.action = gRsvWTransUserAttestationEndAction;
            document.form1.submit();
          }),
        ]);
        log(`ログアウト (${Date.now() - logoutStarted}ms)`);
        if (last.done) last.done.diag.logoutMs = Date.now() - logoutStarted;
      } catch (e) {
        log(`ログアウト失敗(無視): ${firstLine(errorMessage(e))}`);
      }
    }
    await bundle.close();
    if (last.done) last.done.diag.totalMs = Date.now() - started; // ログアウトとブラウザを閉じるまでを含む全体(次の候補が待つ時間)
  }
}

// 通知・ログ用の枠表記("亀戸中央公園 9/17(木) 15-17時" 相当は呼び出し側で公園名を足す)
// 記録・ログ・LINE に出る文言から個人情報を伏せる(2026-11-19)。サイトの画面には利用者カードのモーダル「利用者番号：12345678 利用者氏名：○○ 様」が
// 埋め込まれていて、画面の本文を理由として拾うとそのまま残る。利用者番号そのもの(credentials.userId)が混じっていればそれも伏せる
export function redactPersonal(text: unknown, credentials: { userId?: string | number | null | undefined } | null = null): string {
  let out = str(text ?? '');
  out = out.replace(/利用者番号\s*[：:]\s*\d+/g, '利用者番号：(伏せ)').replace(/利用者氏名\s*[：:]\s*.{0,30}?\s*様/g, '利用者氏名：(伏せ)');
  const id = String(credentials?.userId || '');
  if (id.length >= 4) out = out.split(id).join('(伏せ)');
  return out;
}

// 画面に埋め込まれたサイト側のエラー文言を読む。
// サイトは失敗時に同じ画面を再表示し、<body onload="…errorMsg(&quot;文言&quot;, 0)…"> または showAlert(…) で文言を出す
// (モーダル表示なので page.on('dialog') では拾えない)。本文(innerText)の先頭は全ページ共通の非表示モーダル
// 「ご利用環境 × 対応ブラウザ …」なので、本文から理由を切り出すと誤る(2026-10-26 / 11-01 に「予約」後の
// 「エラーが発生しました。(施設予約に失敗しました。)」= 先を越された が error と記録され、無駄にやり直していた)。
// 戻り値: 文言(HTML エンティティと <BR> を戻したもの)。無ければ ''
export function siteErrorMessage(html: string | null | undefined): string {
  // 文言の中に引用符は入らない前提で、引用符を含まない範囲だけを取る(通常の確認画面は errorMsg(&quot;&quot;, 0) と空なので '' になる)
  const m = String(html || '').match(/(?:errorMsg|showAlert)\((?:&quot;|["'])((?:(?!&quot;)[^"'\n]){0,200})(?:&quot;|["'])\s*[,)]/);
  const text = m?.[1];
  if (!text || !text.trim()) return '';
  return text
    .replace(/&lt;BR\s*\/?&gt;|<BR\s*\/?>/gi, ' ')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}
