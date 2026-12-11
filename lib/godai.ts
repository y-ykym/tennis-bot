// ============================================================
// テニススクール(GODAI)のマイページ・WEB振替システムから「受講予定」を取る。
//
//   fetchGodaiLessons({ user, password }, { baseUrl, months, now, fetchFn, signal, log }) → Promise<GodaiLesson[]>
//   parseLessons(html) / parseDispMonth(html)   受講カレンダー(J040)の HTML を読む(テスト用に公開)
//
//   GodaiLesson = {
//     date:      "YYYY-MM-DD",
//     start:     "HH:MM",
//     name:      "水N2C",        // コース名
//     course:    "3345",         // コース番号(日付 + コース番号で 1 コマが決まる)
//     getudo:    "202610",       // 年月度(期の始まりの月。サイトがそのまま持っている値)
//     mark:      "○",           // 受講予定アイコン(下の ATTEND_MARKS / ABSENT_MARKS)
//     attending: true,           // 受講する予定か(お休みの予定なら false)
//   }
//
// 通信の流れ(2026-12-11 に本人のブラウザで調査。JSON の API は無く、画面の HTML を読む):
//   1. GET  <base>/                 ログイン画面(セッションの Cookie をもらう)
//   2. POST <base>/DN10?            会員番号・パスワード → マイページ(お知らせ DO10)。画面の隠し項目に確認コードが入る
//   3. POST <base>/WmpAJ01UpAcd     { checkCD: 確認コード(Plain) } → { result, accessCd }(WEB振替へ渡す一時の合言葉)
//   4. GET  <振替>/J010?acd=…       → 受講カレンダー(J040。今月)へ転送される(acd は返ってきた文字のまま付ける。変換し直すと弾かれる)
//   5. POST <振替>/J040?            表示年月を変えて送ると、その月の受講カレンダーが返る(2 か月目以降)
//   読むだけ(「振替」「お休み」は送らない)。ログアウトはしない(本人がブラウザで開いている画面に響かないように)。
//
// 方針:
//   - 認証エラー(ログイン後もログイン画面のまま)は GodaiAuthError。繰り返すとロックの恐れがあるので、呼ぶ側は再試行しない
//   - 受講カレンダー以外の画面が返ったら例外(空の予定と取り違えて、カレンダーの予定を消さないため)
//   - ログに会員番号・パスワード・確認コード・氏名を出さない(画面の番号・ステータス・所要時間だけ)
//   - Node 専用の機能は使わない(Worker も読むため。標準の fetch だけ)
// ============================================================
import { isRecord } from './guard.ts';

export interface GodaiLesson {
  date: string;
  start: string;
  name: string;
  course: string;
  getudo: string;
  mark: string;
  attending: boolean;
}

export interface GodaiCredentials {
  user: string;
  password: string;
}

export interface GodaiOptions {
  baseUrl?: string | undefined; // マイページの URL(末尾 /)。既定は亀戸校
  months?: number | undefined; // 今月から何か月ぶん読むか(既定 2)
  now?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  signal?: AbortSignal | undefined;
  log?: ((msg: string) => void) | undefined;
}

export const GODAI_BASE_URL = 'https://www1.nesty-gcloud.net/kameido/';
export const GODAI_MONTHS = 2;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

// 受講予定アイコン(受講カレンダーの凡例より)
//   ○ 受講予定 / ● 私用振替で振替済み / 特◎ 特別振替で振替済み / ■ 代講振替で振替済み → 受講する
//   △ 私用振替でお休み / 特 特別振替でお休み / □ 代講振替でお休み → 受講しない
export const ATTEND_MARKS = ['○', '●', '特◎', '■'];
export const ABSENT_MARKS = ['△', '特', '□'];

export class GodaiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GodaiError';
  }
}
// 会員番号・パスワードが違う(または入れない状態)。再試行しない
export class GodaiAuthError extends GodaiError {
  constructor(message: string) {
    super(message);
    this.name = 'GodaiAuthError';
  }
}

const decodeHtml = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => (e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : "'"));
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// <input …> のうち、attr="value" を持つ最初の 1 個の value(無ければ '')。属性の順番には頼らない
function inputValue(html: string, attr: 'id' | 'name', value: string): string {
  const tag = new RegExp(`<input\\b[^>]*\\b${attr}="${escapeRe(value)}"[^>]*>`, 'i').exec(html)?.[0] ?? '';
  return decodeHtml(/\bvalue="([^"]*)"/i.exec(tag)?.[1] ?? '');
}
// <select id="…"> で選ばれている option の value(selected が無ければ最初の option)
function selectValue(html: string, id: string): string {
  const body = new RegExp(`<select\\b[^>]*\\bid="${escapeRe(id)}"[^>]*>([\\s\\S]*?)</select>`, 'i').exec(html)?.[1] ?? '';
  const options = body.match(/<option\b[^>]*>/gi) ?? [];
  const chosen = options.find((o) => /\bselected\b/i.test(o)) ?? options[0] ?? '';
  return decodeHtml(/\bvalue="([^"]*)"/i.exec(chosen)?.[1] ?? '');
}
const titleOf = (html: string): string => (/<title>\s*([\s\S]*?)\s*<\/title>/i.exec(html)?.[1] ?? '').trim();

// 受講カレンダー(J040)が表示している年月("202612")。受講カレンダーでなければ ''
export function parseDispMonth(html: string): string {
  const v = inputValue(html, 'id', 'J040DispNengetu');
  return /^\d{6}$/.test(v) ? v : '';
}

// 受講カレンダー(J040)の HTML → 受講予定。形の崩れたコマはその 1 件だけ飛ばす
export function parseLessons(html: string): GodaiLesson[] {
  const out: GodaiLesson[] = [];
  // <div id="calendarPanel__16_0" class="…"> <div>○</div><div>20:25 - 水N2C</div> </div>
  const re = /<div\b[^>]*\bid="calendarPanel__(\d+_\d+)"[^>]*>\s*<div[^>]*>([^<]*)<\/div>\s*<div[^>]*>([^<]*)<\/div>/g;
  for (const m of html.matchAll(re)) {
    const row = m[1] ?? '';
    const mark = decodeHtml(m[2] ?? '').trim();
    const label = /^(\d{1,2}):(\d{2})\s*-\s*(.+)$/.exec(decodeHtml(m[3] ?? '').trim());
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(inputValue(html, 'id', `calendarPanelDate__${row}`));
    const course = inputValue(html, 'id', `calendarPanelCourse__${row}`);
    if (!label || !date || !course) continue;
    out.push({
      date: `${date[1]}-${date[2]}-${date[3]}`,
      start: `${(label[1] ?? '').padStart(2, '0')}:${label[2]}`,
      name: (label[3] ?? '').trim(),
      course,
      getudo: inputValue(html, 'id', `calendarPanelGetudo__${row}`),
      mark,
      attending: ATTEND_MARKS.includes(mark),
    });
  }
  return out;
}

const JST_MS = 9 * 60 * 60 * 1000;
// 今月から n か月ぶんの "YYYYMM"(JST)
export function monthsFrom(now: number, n: number): string[] {
  const d = new Date(now + JST_MS);
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1));
    out.push(`${x.getUTCFullYear()}${String(x.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
}

interface Page {
  status: number;
  url: string;
  text: string;
}

// Cookie を持ち回りながら、転送(302)を自分でたどる小さな通信係
function createSession(fetchFn: typeof fetch, signal: AbortSignal | undefined, log: (msg: string) => void) {
  const jar = new Map<string, string>();
  let calls = 0;
  const label = (url: string): string => new URL(url).pathname.split('/').filter(Boolean).slice(0, 2).join('/') || '/';

  async function request(url: string, init: { method?: string; form?: Record<string, string>; ajax?: boolean } = {}): Promise<Page> {
    let current = url;
    let method = init.method ?? 'GET';
    let form = init.form;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const headers: Record<string, string> = {};
      if (jar.size > 0) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (form) headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      if (init.ajax) headers['x-requested-with'] = 'XMLHttpRequest';
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const started = Date.now();
      calls += 1;
      const res = await fetchFn(current, {
        method,
        headers,
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      });
      for (const c of res.headers.getSetCookie()) {
        const pair = c.split(';')[0] ?? '';
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      log(`${method} ${label(current)} → ${res.status} (${Date.now() - started}ms)`);
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        current = new URL(location, current).toString();
        method = 'GET';
        form = undefined;
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new GodaiError(`GODAI HTTP ${res.status}(${label(current)})`);
      return { status: res.status, url: current, text };
    }
    throw new GodaiError('GODAI: 転送が多すぎます');
  }

  return {
    request,
    get calls() {
      return calls;
    },
  };
}

// 受講予定を取る。months か月ぶん(今月から)。お休みの予定(attending: false)も含めて返す
export async function fetchGodaiLessons(
  { user, password }: GodaiCredentials,
  { baseUrl = GODAI_BASE_URL, months = GODAI_MONTHS, now = Date.now(), fetchFn = globalThis.fetch, signal, log = () => {} }: GodaiOptions = {}
): Promise<GodaiLesson[]> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const session = createSession(fetchFn, signal, log);

  // 1・2: ログイン
  await session.request(base);
  const home = await session.request(`${base}DN10?`, {
    method: 'POST',
    form: { 認証コード: '0', 会員番号: user, パスワード: password, 次回入力省略フラグ: 'false' },
  });
  const plain = inputValue(home.text, 'id', 'kaiinCheckCdPlain');
  if (/\bid="DN10InputPassword"/.test(home.text) || !plain) {
    throw new GodaiAuthError('GODAI にログインできませんでした(会員番号かパスワードが違うか、画面が変わっています)');
  }
  const furikaeUrl = inputValue(home.text, 'id', 'menuItemUrlWebFurikae');
  if (!furikaeUrl) throw new GodaiError('GODAI: マイページに振替予約のメニューがありません');
  // 振替システムはマイページと同じサーバーにあるはず。違う行き先には合言葉を渡さない
  if (new URL(furikaeUrl).origin !== new URL(base).origin) throw new GodaiError('GODAI: 振替予約の行き先がマイページと別のサーバーです');
  const furikae = furikaeUrl.endsWith('/') ? furikaeUrl : `${furikaeUrl}/`;

  // 3: WEB振替へ渡す合言葉
  const acdRes = await session.request(`${base}WmpAJ01UpAcd`, { method: 'POST', form: { checkCD: plain }, ajax: true });
  let acd: unknown;
  try {
    acd = JSON.parse(acdRes.text);
  } catch {
    acd = null;
  }
  const accessCd = isRecord(acd) ? acd.accessCd : undefined;
  if (!isRecord(acd) || String(acd.result).toLowerCase() !== 'true' || typeof accessCd !== 'string' || !accessCd) {
    throw new GodaiError('GODAI: 振替予約を開く合言葉をもらえませんでした');
  }

  // 4: 受講カレンダー(今月)
  const wantedMonths = monthsFrom(now, Math.max(1, months));
  // 合言葉は、サーバーが URL 用に変換済みの形(% 付き)で返す。サイトの画面もそのまま URL に付けているので、ここでも変換し直さない
  // (2026-12-11: 変換し直したら「会員権限がありません」になった)。念のため、URL に置けない文字が混じっていたら止める
  if (!/^[A-Za-z0-9%._~-]+$/.test(accessCd)) throw new GodaiError('GODAI: 合言葉の形が想定と違います');
  const first = await session.request(`${furikae}J010?acd=${accessCd}`);
  const lessons = new Map<string, GodaiLesson>();
  const collect = (html: string): void => {
    for (const l of parseLessons(html)) lessons.set(`${l.date}:${l.course}`, l);
  };
  const firstMonth = parseDispMonth(first.text);
  if (!firstMonth) throw new GodaiError(`GODAI: 受講カレンダーを開けませんでした(「${titleOf(first.text).slice(0, 30)}」)`);
  collect(first.text);

  // 5: 残りの月(最初に開いた月はもう読んだので飛ばす)
  const checkCd = inputValue(first.text, 'name', 'チェックコード');
  const bumon = selectValue(first.text, 'J040Bumon');
  for (const ym of wantedMonths) {
    if (ym === firstMonth) continue;
    const page = await session.request(`${furikae}J040?`, { method: 'POST', form: { チェックコード: checkCd, 選択部門: bumon, 表示年月: ym } });
    if (parseDispMonth(page.text) !== ym) throw new GodaiError(`GODAI: ${ym} の受講カレンダーを開けませんでした(「${titleOf(page.text).slice(0, 30)}」)`);
    collect(page.text);
  }

  const out = [...lessons.values()].toSorted((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
  log(`受講予定 ${out.length} 件(うち受講 ${out.filter((l) => l.attending).length} 件)・通信 ${session.calls} 回`);
  return out;
}
