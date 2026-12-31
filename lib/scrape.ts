// ============================================================
// 東京都スポーツ施設予約システムから、テニス(人工芝)の空き状況を取得して
// 「Slotの配列」で返す。
//
// ---- 契約(この形を必ず守る。check.ts側はこの形を前提に動く) ----
//
//   function createListScraper(options): () => Promise<Slot[]>
//     「空き状況画面(日付順)」の一覧 JSON(空いている枠だけ返る)を取る関数を作る。Pi の自動予約はこれを使い回し、
//     GitHub Actions の空き通知(check.ts)は 1 回だけ呼ぶ(詳細は下の「一覧 JSON で取る取り方」)
//     一部の公園だけが取れなかったときは、取れた分を返し、戻り値の配列に failures([{ park, error }])を添える
//     (呼び出し側が前回の結果で補う。2026-11-08)。全部失敗・「お知らせ」ページのときは throw
//   以前の取り方(公園ごとに週の JSON を順番に取る・公園 × 週のセッションを持ち続ける)は使わなくなったので 2026-12-31 に削除した
//
//   Slot = {
//     facility: string,  // 施設名(サイト表記のまま。例 "猿江恩賜公園")
//     date:     string,  // "YYYY-MM-DD"
//     time:     string,  // 時間帯(サイト表記のまま。例 "19:00-21:00")
//     count:    number   // 空き面数(🟣とともに表示される数字)
//   }
//
// ---- 実装方式 ----
// ブラウザ(Playwright)は使わず、サイトの画面が内部で使っている
// JSON API を素のHTTPで叩く。サイト構造・APIの調査結果は docs/site-notes.md を参照。
//
//   1. GET  /web/index.jsp                              … セッションCookie取得
//   2. POST /web/rsvWOpeUnreservedSearchAjaxAction.do   … 空いている枠の一覧JSON
//
// ログイン・予約等の書き込み操作は一切しない(読み取りのみ)。
// 失敗時(メンテナンス画面・想定外の応答)は debug/ にレスポンスを保存してから throw する
// → check.ts が捕まえて「スキップ」として静かに処理し、GitHub Actionsがartifactとして回収する。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { PARKS } from './config.ts'; // 監視対象の公園(name, code)
import { jstTodayYmd, ymdToIso } from './date.ts';
import { isSiteNoticePage, siteNoticeError, carrySiteNotice } from './site-notice.ts';
import { isRecord, isScalar, isUnknownArray, toError } from './guard.ts';
import type { Park, ScrapeFailure, Scraper, SessionRequest, SiteError, Slot, SlotList } from './types.ts';

// 持ち続けるセッション。createdAt / usedAt は unix ミリ秒
interface ListSession {
  request: SessionRequest;
  createdAt: number;
  usedAt: number;
}
// 1 回の照会の中で共有する数(セッションの用意に失敗した回数)
interface PollState {
  openFailures: number;
}
// 取り手の共通の設定(テストでは通信・時計・ログを差し替える)
interface ScraperOptions {
  parks?: Park[];
  sessionMaxAgeMs?: number;
  sessionIdleMaxMs?: number;
  maxAttempts?: number;
  createSession?: () => SessionRequest;
  now?: () => number;
  todayYmd?: () => string;
  log?: (message: string) => void;
}

const BASE_URL = 'https://kouen.sports.metro.tokyo.lg.jp';

// 種目: テニス（人工芝） (select値 "1000_1030" = 分類コード_種目コード)
const PURPOSE = { clPpscd: '1000_1030', clsCd: '1000', cd: '1030' };

const TIMEOUT_MS = 30000;
// 連続リクエストの間に置く小休止(サイトへの負荷配慮)
const REQUEST_INTERVAL_MS = 300;
// 失敗時のレスポンス保存先。環境変数 SCRAPE_DEBUG_DIR で変えられる(空文字なら保存しない。Pi の 1 分周期でファイルを溜めないため)
const DEBUG_DIR = process.env.SCRAPE_DEBUG_DIR !== undefined ? process.env.SCRAPE_DEBUG_DIR : path.join(import.meta.dirname, '..', 'debug');
// 「想定外の応答」の最新 1 件だけを残すファイル(上書き。Pi 用。空なら残さない)。
// Pi の docker-compose.yml で /var/lib/booking/last-scrape-failure.html。2026-11-07 にここで本物の障害応答を記録し、
// 「お知らせ」ページの判定(lib/site-notice.ts)を作った。それ以外の想定外の応答が来たときの材料として残し続ける
const LAST_FAILURE_FILE = process.env.SCRAPE_LAST_FAILURE_FILE || '';

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 時刻コード(900, 1100, 1900など)→ "09:00"
function formatTime(code: number): string {
  const h = String(Math.floor(code / 100)).padStart(2, '0');
  const m = String(code % 100).padStart(2, '0');
  return `${h}:${m}`;
}

function saveDebugResponse(label: string, body: string): void {
  if (LAST_FAILURE_FILE) {
    try {
      fs.writeFileSync(LAST_FAILURE_FILE, `<!-- saved ${new Date().toISOString()} label=${label} -->\n${body}`);
    } catch (err) {
      const e = toError(err);
      console.error(`想定外の応答の保存に失敗: ${e.message}`);
    }
  }
  if (!DEBUG_DIR) return;
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(DEBUG_DIR, `error-${stamp}-${label}.html`);
    fs.writeFileSync(file, body);
    console.error(`デバッグ用にレスポンスを保存しました: ${file}`);
  } catch (err) {
    const e = toError(err);
    console.error(`レスポンス保存に失敗: ${e.message}`);
  }
}

// Cookie(JSESSIONID)を持ち回る簡易HTTPセッション。
// レスポンスはShift_JIS(Windows-31J)なのでデコードして文字列で返す
function createSession(): SessionRequest {
  const cookies = new Map<string, string>();
  // skipInterval: 連続しない単発の通信(持ち続けたセッションで一覧 JSON を 1 本だけ取るとき)は小休止を置かない(2026-11-21)
  return async function request(pathname, form, { skipInterval = false } = {}) {
    if (!skipInterval) await sleep(REQUEST_INTERVAL_MS);
    const headers: Record<string, string> = { 'user-agent': USER_AGENT };
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (cookies.size > 0) {
      headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const res = await fetch(BASE_URL + pathname, {
      method: form ? 'POST' : 'GET',
      headers,
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const body = new TextDecoder('shift_jis').decode(await res.arrayBuffer());
    if (!res.ok) {
      saveDebugResponse(`http${res.status}`, body);
      throw new Error(`HTTP ${res.status}: ${pathname}`);
    }
    return body;
  };
}

// 1 回の照会でやり直す回数の上限(公園・地域ごと)
const MAX_ATTEMPTS = 3;
// 作ってからこの時間たったセッションは作り直す
const SESSION_MAX_AGE_MS = 30 * 60 * 1000;
// 前回使ってからこの時間たったセッションも作り直す(都サイトは放置 10 分で切れる。docs/site-notes.md)
const SESSION_IDLE_MAX_MS = 8 * 60 * 1000;

// ---- 一覧 JSON で取る取り方(フェーズ3 の Pi 用。2026-11-08) ----
// トップの「こだわり検索」→「空き状況画面(日付順)」(prwrc1000.jsp。一覧の描画は js/prwrf1000.js)が使う
// POST /web/rsvWOpeUnreservedSearchAjaxAction.do は、空いている枠だけを日付順の JSON で返す(docs/site-notes.md「追加調査 2026-11-08」)。
//   - 前提は GET /web/index.jsp の Cookie だけ(検索 POST は要らない)。公園ごとに 1 本のセッションを持ち続け(放置 8 分・寿命 30 分で作り直し)、
//     毎回は一覧 JSON を 1 本(200 件を超えれば続きも)取る。所要は 1 公園 0.3〜0.4 秒(週 JSON は 1 週 5.6 秒 × 4 週)
//   - 同じセッションに同時に投げると 0 バイトの 200 が返る(週 JSON と同じ)ので、公園ごとに別セッションで同時に取る
//   - 2026-12-01 から、監視している公園がすべて同じ地域(江東区 108)なら selectAreaBcd='108_0' で 4 公園分を 1 本で取る(公園ごとに 4 本と同じ速さ・同じ中身。
//     docs/site-notes.md「追加調査 2026-12-01」)。LIST_AREA=0 で公園ごとに戻す
//   - 応答 { all, next, hitcnt, results[] }。results[] は 連続した空きが 1 件にまとまる(sTimeZones='1100|1300' eTimeZones='1300|1500'、
//     fieldCnt はその並びで共通)。同じ日時で面数が違う塊は別レコードなので、時間帯ごとに分けて fieldCnt を足すと週 JSON の rsvNum と一致する(検証済み)
//   - results の bcd が頼んだ公園でなければ「セッション未認識」の症状とみなして作り直す。
//   - 空(all=0)はそのまま「空きなし」と受け入れる(2026-11-21)。以前は使い回したセッションなら新しいセッションで 1 回取り直していたが、
//     満員の公園があると毎回 トップ + 一覧 の 2 往復が足され、4 公園そろうのを待つ照会全体が 5 秒 → 10〜18 秒に延びていた
//     (11/14〜18 は木場が満員で 1 日 約 1,000 回。8 日間の取り直し 4,926 回のうち空きが見つかったのは 1 回だけ。
//     セッション未認識は「形が想定外」の応答として現れ、下のやり直しで拾えている)。
//     AUTO_LIST_RECHECK_EMPTY=1 で以前の取り直しに戻す
//   - 応答が { ErrManager: { message } }(「データ通信を正しく行うことができませんでした」)のときは都サイトの一時的な失敗で、セッションは生きている。
//     同じセッションで 1 回だけ取り直す(2026-11-21。以前はセッションを捨てて トップ + 一覧 の 2 往復。AUTO_LIST_RETRY_SAME=0 で以前の動き)
//   - 一部の公園だけ取れなかったときは、取れた分を返して failures([{ park, error }])を添える(全部失敗・「お知らせ」は throw)
const LIST_DAYS = 28;
const LIST_LIMIT = 200;
// 地域でまとめて取るときの 1 回の件数の上限(江東区 4 公園で 100 件前後。続きがあれば offset で取る)
const AREA_LIST_LIMIT = 1000;

// 一覧を 1 本で取る単位。公園ごと(selectAreaBcd=公園コード)か、地域でまとめて(selectAreaBcd='<地域>_0'。2026-12-01)
interface ListTarget {
  code: string; // selectAreaBcd に送る値。セッションの持ち回りのかぎにも使う
  name: string; // ログ・エラーの文言用
  area: boolean; // 地域でまとめて取るか
  parks: Map<string, Park>; // この 1 本に入る監視対象の公園(公園コード → 公園)
}

// 監視している公園がすべて同じ地域なら、その地域でまとめて 1 本で取る(docs/site-notes.md「追加調査 2026-12-01」。
// 江東区 108 の 4 公園は、公園ごとに 4 本取るのと同じ速さ・同じ中身で、通信は 1 本)。LIST_AREA=0 で公園ごとに戻す
function listTargets(parks: Park[], useArea: boolean): ListTarget[] {
  const area = parks[0]?.area;
  if (useArea && area && parks.every((p) => p.area === area)) {
    return [{ code: `${area}_0`, name: `地域${area}(${parks.map((p) => p.name).join('・')})`, area: true, parks: new Map(parks.map((p) => [p.code, p])) }];
  }
  return parks.map((p) => ({ code: p.code, name: p.name, area: false, parks: new Map([[p.code, p]]) }));
}
const LIST_MAX_PAGES = 10;

function createListScraper({
  parks = PARKS,
  days = LIST_DAYS,
  limit = LIST_LIMIT,
  sessionMaxAgeMs = SESSION_MAX_AGE_MS,
  sessionIdleMaxMs = SESSION_IDLE_MAX_MS,
  maxAttempts = MAX_ATTEMPTS,
  recheckEmpty = process.env.AUTO_LIST_RECHECK_EMPTY === '1', // 空の一覧を新しいセッションで取り直すか(既定はしない。2026-11-21)
  useArea = process.env.LIST_AREA !== '0', // 公園がすべて同じ地域なら地域でまとめて 1 本で取るか(既定はする。2026-12-01)
  areaLimit = AREA_LIST_LIMIT,
  retrySameSession = process.env.AUTO_LIST_RETRY_SAME !== '0', // 都サイトの一時エラー(ErrManager)を同じセッションで 1 回取り直すか(既定はする。2026-11-21)
  createSession: makeSession = createSession, // テスト用の差し替え
  now = Date.now,
  todayYmd = jstTodayYmd,
  log = console.log,
}: ScraperOptions & { days?: number; limit?: number; recheckEmpty?: boolean; retrySameSession?: boolean; useArea?: boolean; areaLimit?: number } = {}): Scraper {
  const pool = new Map<string, ListSession>(); // 取る単位(公園コード / 地域の指定)→ { request, createdAt, usedAt }
  const targets = listTargets(parks, useArea);
  let warnedOthers = false;
  log(`空き照会: ${targets.length === 1 && targets[0]?.area ? `${targets[0].name}をまとめて 1 本で取る(selectAreaBcd=${targets[0].code}。LIST_AREA=0 で公園ごと)` : `公園ごとに ${targets.length} 本`}`);
  let created = 0;
  const MAX_OPEN_FAILURES_PER_POLL = 3;

  async function openListSession(): Promise<ListSession> {
    const request = makeSession();
    const top = await request('/web/index.jsp');
    if (!top.includes('rsvWOpeInstSrchVacantAction')) {
      saveDebugResponse('top', top);
      if (isSiteNoticePage(top)) throw siteNoticeError('トップページ');
      throw new Error('トップページが想定外です(メンテナンス中の可能性)');
    }
    return { request, createdAt: now(), usedAt: now() };
  }

  // 1 公園分の一覧を(続きがあれば全部)取り、時間帯ごとの Slot にして返す
  // skipFirstInterval: 最初の 1 本の前の小休止(0.3 秒)を省く。使い回しのセッションでは直前に通信が無く、休む意味がない
  // (トップの直後・続きのページは連続した通信なので従来どおり休む)
  async function fetchList(session: ListSession, target: ListTarget, fromYmd: string, { skipFirstInterval = false }: { skipFirstInterval?: boolean } = {}): Promise<{ slots: Slot[]; total: number }> {
    const park = { name: target.name, code: target.code }; // エラーの文言・保存名用(地域でまとめて取るときは地域名と地域の指定)
    const byKey = new Map<string, Slot>();
    let ours = 0; // 監視している公園の行の数
    const others = new Set<string>(); // 監視していない公園(地域でまとめて取ったときだけ許す)
    let offset = 0;
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      const body = await session.request('/web/rsvWOpeUnreservedSearchAjaxAction.do', {
        displayNo: 'prwre1000',
        daystart: ymdToIso(fromYmd),
        days: String(days),
        date: '3',
        offset: String(offset),
        limit: String(target.area ? areaLimit : limit),
        selectPpsClPpscd: PURPOSE.clPpscd,
        selectAreaBcd: target.code,
        selectIcd: '0',
        dayofweekClearFlg: '1',
        timezoneClearFlg: '1',
      }, { skipInterval: skipFirstInterval && page === 0 });
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        saveDebugResponse(`${park.code}-list`, body);
        throw new Error(`一覧データがJSONではありません (公園:${park.name})`);
      }
      // 使う項目: all(全件数)・next(続きの位置)・results(行)・ErrManager(都サイトの一時的な失敗のときだけ付く)
      const results = isRecord(json) ? json.results : undefined;
      const all = isRecord(json) ? json.all : undefined;
      const next = isRecord(json) ? json.next : undefined;
      if (!isUnknownArray(results) || typeof all !== 'number') {
        saveDebugResponse(`${park.code}-list-shape`, body);
        const err: SiteError = new Error(`一覧データの形が想定外です (公園:${park.name})`);
        // { ErrManager: { message: 'データ通信を正しく行うことができませんでした…' } } は都サイトの一時的な失敗で、セッションは生きている
        // (2026-11-21 の計測: 440 通信で 4 回。4 回とも同じセッションですぐ取り直すと通った。docs/site-notes.md「追加調査 2026-11-21」6.)
        if (isRecord(json) && json.ErrManager) err.transient = true;
        throw err;
      }
      for (const r of results) {
        // 行の項目: bcd(公園コード)・mediaFlg(2 = 予約ボタンが出ない行)・useYmd(YYYYMMDD)・
        //   sTimeZones / eTimeZones('1100|1300')・sTime / eTime・fieldCnt(空き面数)。数値のことも文字列のこともある
        const badRow = () => {
          saveDebugResponse(`${park.code}-list-shape`, body);
          return new Error(`一覧データの形が想定外です (公園:${park.name})`);
        };
        if (!isRecord(r) || !isScalar(r.bcd)) throw badRow();
        const rowPark = target.parks.get(String(r.bcd));
        if (!rowPark) {
          if (!target.area) {
            saveDebugResponse(`${park.code}-list-park`, body);
            throw new Error(`一覧データが別の公園のものです (公園:${park.name} 応答:${r.bcd})`);
          }
          others.add(String(r.bcd)); // 地域の中の、監視していない公園(都がテニスの公園を足したときなど)。使わない
          continue;
        }
        ours++;
        if (Number(r.mediaFlg) === 2) continue; // 予約ボタンが出ない行(画面では「-」)
        const useYmd = r.useYmd;
        const startZones = r.sTimeZones ?? r.sTime;
        const endZones = r.eTimeZones ?? r.eTime;
        if (!isScalar(useYmd) || !isScalar(startZones) || !isScalar(endZones)) throw badRow();
        const starts = String(startZones).split('|');
        const ends = String(endZones).split('|');
        for (let i = 0; i < starts.length; i++) {
          const key = `${rowPark.code}|${useYmd}|${starts[i]}`; // 地域でまとめて取るときは公園も分ける
          const prev = byKey.get(key);
          const count = Number(r.fieldCnt) || 0;
          if (prev) prev.count += count;
          else byKey.set(key, { facility: rowPark.name, date: ymdToIso(String(useYmd)), time: `${formatTime(Number(starts[i]))}-${formatTime(Number(ends[i] ?? starts[i]))}`, count });
        }
      }
      if (results.length === 0 || typeof next !== 'number' || next > all) break;
      offset = next;
    }
    if (target.area && others.size > 0) {
      // 監視している公園の行が 1 つも無く、ほかの公園の行だけ = 頼んだ地域が通じていない(セッション未認識の症状)とみなす
      if (ours === 0) {
        saveDebugResponse(`${park.code}-list-park`, '');
        throw new Error(`一覧データが別の公園のものです (地域:${park.name} 応答:${[...others].join(',')})`);
      }
      if (!warnedOthers) {
        warnedOthers = true;
        log(`${park.name}: 監視していない公園の行がありました(使いません): ${[...others].join(',')}`);
      }
    }
    return { slots: [...byKey.values()].filter((s) => s.count > 0), total: byKey.size };
  }

  async function fetchTarget(target: ListTarget, fromYmd: string, state: PollState): Promise<Slot[]> {
    const park = { name: target.name, code: target.code };
    for (let attempt = 1; ; attempt++) {
      let session: ListSession | null | undefined = pool.get(park.code);
      if (session && (now() - session.createdAt > sessionMaxAgeMs || now() - session.usedAt > sessionIdleMaxMs)) {
        pool.delete(park.code);
        session = null;
      }
      let opening = false;
      let reused = !!session;
      try {
        if (!session) {
          if (state.openFailures >= MAX_OPEN_FAILURES_PER_POLL) {
            throw new Error(`${park.name} の取得に失敗: この照会でセッションの用意に ${state.openFailures} 回失敗したため打ち切り(メンテナンス中の可能性)`);
          }
          opening = true;
          session = await openListSession();
          opening = false;
          pool.set(park.code, session);
          created++;
        }
        session.usedAt = now();
        let slots: Slot[];
        let total: number;
        try {
          ({ slots, total } = await fetchList(session, target, fromYmd, { skipFirstInterval: reused }));
        } catch (err) {
          const e = toError(err);
          // 都サイトの一時的な失敗(ErrManager)は、セッションを作り直さず同じセッションで 1 回だけ取り直す(増える往復が 2 → 1。
          // 照会の 6〜8% で約 7 秒遅れていたのが 3〜4 秒になる)。これも失敗したら、下の catch で従来どおりセッションを作り直す
          if (!e.transient || !retrySameSession) throw e;
          log(`${park.name}: 都サイトの一時エラーのため、同じセッションで取り直します (${e.message})`);
          ({ slots, total } = await fetchList(session, target, fromYmd));
        }
        if (total === 0 && reused && recheckEmpty) {
          // (AUTO_LIST_RECHECK_EMPTY=1 のときだけ)使い回したセッションで空 → 新しいセッションで 1 回だけ取り直して確かめる
          pool.delete(park.code);
          const fresh = await openListSession();
          pool.set(park.code, fresh);
          created++;
          ({ slots, total } = await fetchList(fresh, target, fromYmd));
          log(`${park.name}: 一覧が空だったので新しいセッションで取り直しました(${total === 0 ? '空きなしを確認' : `${slots.length} 件`})`);
        }
        return slots;
      } catch (err) {
        const e = toError(err);
        pool.delete(park.code);
        if (opening) state.openFailures++;
        if (e.siteNotice) state.openFailures = MAX_OPEN_FAILURES_PER_POLL;
        if (e.siteNotice || attempt >= maxAttempts || state.openFailures >= MAX_OPEN_FAILURES_PER_POLL) {
          throw carrySiteNotice(e, new Error(e.message.includes('の取得に失敗') ? e.message : `${park.name} の取得に失敗: ${e.message}`));
        }
        log(`${park.name}: 一覧の取得をやり直します (${e.message})`);
      }
    }
  }

  async function scrape() {
    const fromYmd = todayYmd();
    const state: PollState = { openFailures: 0 };
    const errors: SiteError[] = [];
    const failures: ScrapeFailure[] = [];
    const results = await Promise.all(
      targets.map(async (target) => {
        try {
          return await fetchTarget(target, fromYmd, state);
        } catch (err) {
          const e = toError(err);
          errors.push(e);
          for (const park of target.parks.values()) failures.push({ park, error: e });
          return null;
        }
      })
    );
    if (errors.length > 0 && (errors.some((e) => e.siteNotice) || errors.length >= targets.length)) throw errors.find((e) => e.siteNotice) || errors[0];
    const slots: SlotList = results.filter((r) => !!r).flat();
    slots.failures = failures;
    return slots;
  }
  scrape.stats = () => ({ sessions: pool.size, created });
  return scrape;
}

export { createListScraper };
