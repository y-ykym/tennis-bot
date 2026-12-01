// ============================================================
// 予約の手続きで使う「検索結果の hidden 一式」を、ブラウザの外(素の HTTP)で前もって取っておく(2026-11-21)。
//
// 背景: 先に起こしたブラウザは 8 分おきに 検索 × 公園の数 + ログイン画面 を順番に先取りしていた(同じセッションに同時には投げられない)。
// 昼間は 1 往復 3〜6 秒なので 4 公園で 15〜30 秒かかり、30 秒の打ち切りで全部捨てる回(8 日で 26 回)と、先取りの最中に空きが出て
// 終わるまで待つ回があった(docs/site-notes.md「追加調査 2026-11-21」4.)。
// 調べると、検索結果の hidden はセッションに依らず同じで、予約に使うセッションが一度も検索していなくても、別のセッションで取った hidden で
// 確認画面まで進めた(本人ログインの dry-run で確認)。そこで検索はここで公園ごとに別セッション・同時に取り、ブラウザの先取りは
// ログイン画面 1 往復だけにする。
//
//   const cache = createSearchCache({ parks: ['1040', ...], log })
//   cache.start()      すぐ 1 回取り、以後 refreshMs(1 時間)ごとに取り直す(取れない公園があれば retryMs 後にもう一度)。
//                      日付が変わったら(JST 0:00 の MIDNIGHT_DELAY_MS 後)すぐ取り直す(前日の結果は使えなくなるため)
//   cache.current()    → { [park]: { park, instCd, facility, fields, date, at } }  今日の日付で取れていて maxAgeMs より新しいものだけ
//                      (inPageFlow の prefetched.searches にそのまま渡せる形)
//   cache.refresh()    今すぐ取り直す(テスト用にも)
//   cache.stop() / cache.status()
//
// 取れなかった公園は current() に出ないだけで、予約の手続きは従来どおりその場で検索する(遅くなるだけで止まらない)。
// 都サイトへの通信の数は以前と同じ(8 分ごとに公園の数だけ検索。トップは公園ごとに 1 回ずつ増える)。
// 2026-12-01: 8 分ごと → 1 時間ごとにした(自宅の回線から都サイトへの通信を 1 日 約 1,440 本 → 約 200 本に。本人決定)。
//   検索結果の hidden 62 項目は日付(useDay)のほかに時刻や鍵を含まず、22:08・22:38・23:08 に取り直しても完全に一致した
//   (docs/site-notes.md「追加調査 2026-12-01」)。使える期限 maxAgeMs も 20 分 → 2 時間 10 分(1 回取り直しに失敗しても使える長さ)
// ============================================================
import { createHttpSession } from './site-http.ts';
import type { HttpSession } from './site-http.ts';
import { firstLine, prop, str } from './guard.ts';
import type { Log, SearchEntry, TimerHandle, Timers } from './types.ts';

// 取れた時刻つきの検索結果
type CachedSearch = SearchEntry & { at: number };

const jstTodayIso = (ms: number) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
// 次の JST 0:00 までの ms
const msToJstMidnight = (ms: number) => {
  const day = 24 * 60 * 60 * 1000;
  const jst = ms + 9 * 60 * 60 * 1000;
  return day - (jst % day);
};
// 0:00 ちょうどは都サイト側の日付の切り替えと重なりうるので、少し置いてから取る
export const MIDNIGHT_DELAY_MS = 30 * 1000;
const dec = new TextDecoder('shift_jis');
const pageId = (html: string) => (html.slice(0, 500).match(/<!-- (\w+\.jsp) -->/) || [])[1] || null;
const hiddenValue = (html: string, name: string) => (html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`)) || [])[1] ?? null;
const decodeEntities = (s: string) =>
  s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
// src/site-inpage.ts の hiddenFields と同じ(ブラウザの中で取ったものと同じ値になるように)
function hiddenFields(html: string): Record<string, string> {
  const o: Record<string, string> = {};
  const re = /<input[^>]*type="hidden"[^>]*>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const name = (m[0].match(/name="([^"]*)"/) || [])[1];
    if (name) o[name] = decodeEntities((m[0].match(/value="([^"]*)"/) || [])[1] ?? '');
  }
  return o;
}

// 1 公園分: 新しいセッションで トップ → 検索。src/site-inpage.ts の prefetchInPage と同じ送信内容
export async function fetchSearch(session: Pick<HttpSession, 'fetch'>, park: string, date: string): Promise<SearchEntry> {
  const top = await session.fetch('/web/index.jsp');
  const topHtml = dec.decode(await top.arrayBuffer());
  if (top.status !== 200 || !topHtml.includes('rsvWTransUserLoginAction')) throw new Error(`トップページが想定外 (HTTP ${top.status}, ${pageId(topHtml) || '不明'})`);
  const res = await session.fetch('/web/rsvWOpeInstSrchVacantAction.do', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      displayNo: 'pawab2000',
      daystarthome: date,
      daystart: date,
      selectPpsClPpscd: '1000_1030',
      selectPpsClsCd: '1000',
      selectPpsCd: '1030',
      selectAreaBcd: park,
      selectBldCd: '',
      selectIcd: '0',
      dayofweekClearFlg: '1',
      timezoneClearFlg: '1',
    }).toString(),
  });
  const html = dec.decode(await res.arrayBuffer());
  const instCd = hiddenValue(html, 'selectInstCd');
  if (res.status !== 200 || pageId(html) !== 'prwrc2000.jsp' || hiddenValue(html, 'selectBldCd') !== park || !instCd) {
    throw new Error(`検索結果画面が想定外 (HTTP ${res.status}, ${pageId(html) || '不明'}, 公園=${hiddenValue(html, 'selectBldCd')})`);
  }
  return { park, instCd, facility: decodeEntities(hiddenValue(html, 'selectBldName') || '') || park, fields: hiddenFields(html), date };
}

export function createSearchCache({
  parks = [],
  makeSession = () => createHttpSession({ timeoutMs: 20000 }),
  log = () => {},
  refreshMs = 60 * 60 * 1000, // 2026-12-01 に 8 分 → 1 時間(中身は時間で変わらない。上の説明)
  retryMs = 60 * 1000,
  maxAgeMs = 130 * 60 * 1000, // 取り直しが 1 回失敗しても使える長さ。これより古ければ使わない(予約の手続きがその場で検索する)
  now = Date.now,
  timers = { setTimeout, clearTimeout },
}: {
  parks?: string[];
  makeSession?: () => Pick<HttpSession, 'fetch'>;
  log?: Log;
  refreshMs?: number;
  retryMs?: number;
  maxAgeMs?: number;
  now?: () => number;
  timers?: Timers;
} = {}) {
  const list = parks.map((p) => String(p || '').trim()).filter(Boolean);
  const entries = new Map<string, CachedSearch>(); // park → { park, instCd, facility, fields, date, at }
  let timer: TimerHandle | null = null;
  let inflight: Promise<boolean> | null = null;
  let stopped = true;
  let lastSummary = '';
  let refreshed = 0;
  let failures = 0;

  const fresh = (e: CachedSearch, t: number) => e && e.date === jstTodayIso(t) && t - e.at <= maxAgeMs;
  function current(): Record<string, CachedSearch> {
    const t = now();
    const out: Record<string, CachedSearch> = {};
    for (const [p, e] of entries) if (fresh(e, t)) out[p] = e;
    return out;
  }

  function refresh(): Promise<boolean> {
    if (inflight) return inflight;
    inflight = (async () => {
      const date = jstTodayIso(now());
      const errors: string[] = [];
      await Promise.all(
        list.map(async (park) => {
          try {
            const e = await fetchSearch(makeSession(), park, date);
            entries.set(park, { ...e, at: now() });
          } catch (e) {
            const m = prop(e, 'message');
            errors.push(`${park}: ${firstLine(str(m ? m : e))}`);
          }
        })
      );
      refreshed++;
      if (errors.length) failures++;
      // 毎回は書かない(1 日 180 回)。取れている公園の顔ぶれが変わったときと、失敗したときだけ
      const have = Object.keys(current()).toSorted().join('/');
      const summary = `${have}|${errors.length ? 'ng' : 'ok'}`;
      if (errors.length) log(`検索の先取り(別の通信): 取れなかった公園あり(${errors.join(' / ')})。使えるのは ${have || 'なし'}。無い公園は予約のときにその場で検索します`);
      else if (summary !== lastSummary) log(`検索の先取り(別の通信): ${have || 'なし'} を取得(以後 ${Math.round(refreshMs / 60000)} 分ごと。WARM_SEARCH_HTTP=0 でブラウザの中での先取りに戻す)`);
      lastSummary = summary;
      return errors.length === 0;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  function schedule(ms: number): void {
    if (timer) timers.clearTimeout(timer);
    timer = timers.setTimeout(tick, ms);
  }
  async function tick(): Promise<void> {
    timer = null;
    if (stopped) return;
    let ok = false;
    try {
      ok = await refresh();
    } catch {
      ok = false;
    }
    // 成功なら refreshMs 後。ただし日付が先に変わるなら 0:00 + MIDNIGHT_DELAY_MS に取り直す(前日の結果は current() に出なくなる)
    if (!stopped) schedule(ok ? Math.min(refreshMs, msToJstMidnight(now()) + MIDNIGHT_DELAY_MS) : retryMs);
  }
  function start(): void {
    if (!stopped || list.length === 0) return;
    stopped = false;
    void tick();
  }
  function stop(): void {
    stopped = true;
    if (timer) timers.clearTimeout(timer);
    timer = null;
  }
  const status = () => {
    const cur = current();
    const ats = Object.values(cur).map((e) => e.at);
    return { parks: Object.keys(cur).toSorted(), want: list.length, oldestAt: ats.length ? Math.min(...ats) : null, refreshed, failures };
  };
  return { start, stop, refresh, current, status };
}
