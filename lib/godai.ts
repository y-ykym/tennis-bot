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
//   fetchGodaiLessons は読むだけ。お休みの登録は下の requestGodaiRest。ログアウトはしない(本人がブラウザで開いている画面に響かないように)。
//
// 方針:
//   - 認証エラー(ログイン後もログイン画面のまま)は GodaiAuthError。繰り返すとロックの恐れがあるので、呼ぶ側は再試行しない。
//     ログイン画面でもマイページでもない画面(メンテナンスなど)は GodaiError(一時的な失敗。呼ぶ側が後でやり直す)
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
  coach?: string; // コーチ名(withCoach のときだけ。受講内容の画面から。取れなければ無い)
}

export interface GodaiCredentials {
  user: string;
  password: string;
}

export interface GodaiOptions {
  baseUrl?: string | undefined; // マイページの URL(末尾 /)。既定は亀戸校
  months?: number | undefined; // 今月から何か月ぶん読むか(既定 2)
  withCoach?: boolean | undefined; // 各コマの受講内容(J050)も開いてコーチ名を取る(1 コマ 1 通信。LINE の「おやすみ」カード用)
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

// 受講内容(J050)の「コーチ」の行 → コーチ名(全角の空白は半角 1 個に)。無ければ ''
//   <div class="col-4 bg-warning">コーチ</div> <div class="col-8">姓(全角の空白)名</div>
export function parseCoach(html: string): string {
  const v = />\s*コーチ\s*<\/div>\s*<div[^>]*>([^<]*)<\/div>/.exec(html)?.[1] ?? '';
  const name = decodeHtml(v).replace(/[\s\u3000]+/g, ' ').trim();
  return name === '-' ? '' : name.slice(0, 20);
}
// 受講カレンダー(J040)の各コマの表示区分("<日付>:<コース番号>" → 値)。受講内容(J050)を開くときに要る
function parseDispTypes(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of html.matchAll(/\bid="calendarPanelDispType__(\d+_\d+)"/g)) {
    const row = m[1] ?? '';
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(inputValue(html, 'id', `calendarPanelDate__${row}`));
    const course = inputValue(html, 'id', `calendarPanelCourse__${row}`);
    if (date && course) out.set(`${date[1]}-${date[2]}-${date[3]}:${course}`, inputValue(html, 'id', `calendarPanelDispType__${row}`));
  }
  return out;
}
const MAX_COACH_LOOKUPS = 12;
const MAX_VACANCY_COACH_LOOKUPS = 20; // 空き枠のコーチ名を 1 回の取得で調べる上限(残りは次の回)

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

interface Furikae {
  session: ReturnType<typeof createSession>;
  furikae: string; // WEB振替システムの URL(末尾 /)
  first: Page; // 受講カレンダー(今月)
  firstMonth: string;
  checkCd: string;
  bumon: string;
}

// ログインして WEB振替システムの受講カレンダー(今月)を開く(上の 1〜4)
async function openFurikae({ user, password }: GodaiCredentials, { baseUrl = GODAI_BASE_URL, fetchFn = globalThis.fetch, signal, log = () => {} }: GodaiOptions): Promise<Furikae> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const session = createSession(fetchFn, signal, log);

  // 1・2: ログイン
  await session.request(base);
  const home = await session.request(`${base}DN10?`, {
    method: 'POST',
    form: { 認証コード: '0', 会員番号: user, パスワード: password, 次回入力省略フラグ: 'false' },
  });
  const plain = inputValue(home.text, 'id', 'kaiinCheckCdPlain');
  // 認証エラーは「ログイン画面がもう一度出た」ときだけ(会員番号かパスワードが違う)。呼ぶ側は 24 時間止める。
  // ログイン画面でもマイページでもない画面(メンテナンスのお知らせなど)は一時的な失敗として扱い、呼ぶ側が後でやり直す
  // (2026-12-11。それまでは確認コードが無いだけで認証エラーにしていて、メンテナンスでも 24 時間止まる恐れがあった)
  if (/\bid="DN10InputPassword"/.test(home.text)) throw new GodaiAuthError('GODAI にログインできませんでした(会員番号かパスワードが違います)');
  if (!plain) throw new GodaiError('GODAI: ログイン後の画面を読めませんでした(メンテナンス中か、画面が変わっています)');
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
  // 合言葉は、サーバーが URL 用に変換済みの形(% 付き)で返す。サイトの画面もそのまま URL に付けているので、ここでも変換し直さない
  // (2026-12-11: 変換し直したら「会員権限がありません」になった)。念のため、URL に置けない文字が混じっていたら止める
  if (!/^[A-Za-z0-9%._~-]+$/.test(accessCd)) throw new GodaiError('GODAI: 合言葉の形が想定と違います');
  const first = await session.request(`${furikae}J010?acd=${accessCd}`);
  const firstMonth = parseDispMonth(first.text);
  if (!firstMonth) throw new GodaiError(`GODAI: 受講カレンダーを開けませんでした(「${titleOf(first.text).slice(0, 30)}」)`);
  return { session, furikae, first, firstMonth, checkCd: inputValue(first.text, 'name', 'チェックコード'), bumon: selectValue(first.text, 'J040Bumon') };
}

// 受講カレンダーの ym("YYYYMM")の月を開く(今月ならもう開いてある)
async function openMonth(f: Furikae, ym: string): Promise<Page> {
  if (ym === f.firstMonth) return f.first;
  const page = await f.session.request(`${f.furikae}J040?`, { method: 'POST', form: { チェックコード: f.checkCd, 選択部門: f.bumon, 表示年月: ym } });
  if (parseDispMonth(page.text) !== ym) throw new GodaiError(`GODAI: ${ym} の受講カレンダーを開けませんでした(「${titleOf(page.text).slice(0, 30)}」)`);
  return page;
}

// 受講予定を取る。months か月ぶん(今月から)。お休みの予定(attending: false)も含めて返す
export async function fetchGodaiLessons(cred: GodaiCredentials, opts: GodaiOptions = {}): Promise<GodaiLesson[]> {
  const { months = GODAI_MONTHS, now = Date.now(), log = () => {} } = opts;
  const f = await openFurikae(cred, opts);
  const { session } = f;
  const lessons = new Map<string, GodaiLesson>();
  // 5: 今月と、残りの月
  const dispTypes = new Map<string, string>();
  for (const ym of monthsFrom(now, Math.max(1, months))) {
    const html = (await openMonth(f, ym)).text;
    for (const l of parseLessons(html)) lessons.set(`${l.date}:${l.course}`, l);
    for (const [k, v] of parseDispTypes(html)) dispTypes.set(k, v);
  }
  // コーチ名(受講内容の画面)。取れないコマは名前なしのまま(受講予定そのものは返す)
  if (opts.withCoach) {
    for (const [key, l] of [...lessons].slice(0, MAX_COACH_LOOKUPS)) {
      try {
        const query = new URLSearchParams({ intBumon: f.bumon, strGetudo: l.getudo, strDate: l.date.replaceAll('-', ''), strCourse: l.course, intDispType: dispTypes.get(key) ?? '0', checkCD: f.checkCd });
        const coach = parseCoach((await session.request(`${f.furikae}J050?${query.toString()}`)).text);
        if (coach) lessons.set(key, { ...l, coach });
      } catch (e) {
        log(`コーチ名を取れませんでした(${e instanceof Error ? e.name : 'error'})`);
      }
    }
  }

  const out = [...lessons.values()].toSorted((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
  log(`受講予定 ${out.length} 件(うち受講 ${out.filter((l) => l.attending).length} 件)・通信 ${session.calls} 回`);
  return out;
}

// ============================================================
// お休みの登録(2026-12-11。LINE の「おやすみ」から Pi が呼ぶ)
//
//   requestGodaiRest({ user, password }, { date: "YYYY-MM-DD", course, getudo }, { dryRun, … }) → { status, mark? }
//
// 通信の流れ(2026-12-11 に本人のブラウザで確認画面まで確認。「登録」の先は初回の本番で確かめる):
//   1〜4. ログイン → 受講カレンダー(上と同じ)
//   5. その月の受講カレンダーで、そのコマが「○ 受講予定」か見る(違えば送らない)
//   6. GET  <振替>/J050?…   受講内容。「お休み」ボタンが無ければ送らない(開始 30 分前を過ぎた等)
//   7. POST <振替>/J050?    画面の隠し項目 + 選択処理=2(お休み) → お休み確認(J090)
//   8. POST <振替>/J090     チェックコードと 1 回きりの token だけを送る = 「登録」(dryRun ならここで止める)
//   9. 受講カレンダーを取り直し、印が ○ でなくなったかで成否を決める(登録後の画面の文言には頼らない)
//
// status:
//   done      … お休みになった(印が ○ でなくなった)
//   dry       … dryRun。確認画面まで進めて止めた(登録していない)
//   not_found … そのコマが受講カレンダーに無い
//   not_open  … 受講予定(○)ではない(もうお休み済み・振替済みなど)。mark に今の印
//   no_button … 受講内容に「お休み」ボタンが無い(締切を過ぎた等)
//   failed    … 確認画面が出なかった、または登録を送ったのに印が ○ のまま
//   unknown   … 登録を送ったが、その後の確認ができなかった(お休みになったかもしれない)
// 登録(8)は 1 回だけ送る。やり直さない。認証エラーは GodaiAuthError(呼ぶ側は繰り返さない)
// ============================================================
export type GodaiRestStatus = 'done' | 'dry' | 'not_found' | 'not_open' | 'no_button' | 'failed' | 'unknown';
export interface GodaiRestResult {
  status: GodaiRestStatus;
  mark?: string;
}
export interface GodaiRestTarget {
  date: string; // "YYYY-MM-DD"
  course: string;
  getudo: string;
}

const SYORI_YASUMI = '2'; // 受講内容(J050)の「選択処理」: 1 振替 / 2 お休み / 3 振替取消 / 4 お休み取消

// <form id="…"> の中の input(name と value を持つもの)を { name: value } で返す。フォームが無ければ null
export function formFields(html: string, formId: string): Record<string, string> | null {
  const body = new RegExp(`<form\\b[^>]*\\bid="${escapeRe(formId)}"[^>]*>([\\s\\S]*?)</form>`, 'i').exec(html)?.[1];
  if (body === undefined) return null;
  const out: Record<string, string> = {};
  for (const tag of body.match(/<input\b[^>]*>/gi) ?? []) {
    const name = /\bname="([^"]*)"/i.exec(tag)?.[1];
    if (!name) continue;
    out[decodeHtml(name)] = decodeHtml(/\bvalue="([^"]*)"/i.exec(tag)?.[1] ?? '');
  }
  return out;
}

export async function requestGodaiRest(cred: GodaiCredentials, target: GodaiRestTarget, opts: GodaiOptions & { dryRun?: boolean | undefined } = {}): Promise<GodaiRestResult> {
  const { dryRun = false, log = () => {} } = opts;
  const ymd = target.date.replaceAll('-', '');
  if (!/^\d{8}$/.test(ymd) || !/^\d+$/.test(target.course) || !/^\d{6}$/.test(target.getudo)) throw new GodaiError('GODAI: お休みにするコマの指定が不正です');
  const ym = ymd.slice(0, 6);
  const f = await openFurikae(cred, opts);
  const { session, furikae } = f;
  const find = (html: string): GodaiLesson | undefined => parseLessons(html).find((l) => l.date === target.date && l.course === target.course);

  // 5: いまの印
  const before = find((await openMonth(f, ym)).text);
  if (!before) return { status: 'not_found' };
  if (before.mark !== '○') return { status: 'not_open', mark: before.mark };

  // 6: 受講内容
  const query = new URLSearchParams({ intBumon: f.bumon, strGetudo: target.getudo, strDate: ymd, strCourse: target.course, intDispType: '0', checkCD: f.checkCd });
  const detail = await session.request(`${furikae}J050?${query.toString()}`);
  const fields = formFields(detail.text, 'J050Form');
  if (!fields || !/\bid="J050BtnOyasumi"/.test(detail.text)) {
    log(`お休み: 受講内容に「お休み」ボタンがありません(「${titleOf(detail.text).slice(0, 30)}」)`);
    return { status: 'no_button' };
  }
  // 別のコマの画面でないこと(画面の隠し項目の日付・コースが頼んだものと同じ)
  if (fields['振替元予定年月日'] !== ymd || fields['振替元コース'] !== target.course) {
    log('お休み: 受講内容のコマが頼んだものと違います');
    return { status: 'failed' };
  }

  // 7: お休み → 確認画面
  const confirm = await session.request(`${furikae}J050?`, { method: 'POST', form: { ...fields, 選択処理: SYORI_YASUMI } });
  const confirmFields = formFields(confirm.text, 'J090Form');
  const dateText = `${Number(ymd.slice(0, 4))}年 ${Number(ymd.slice(4, 6))}月 ${Number(ymd.slice(6, 8))}日`;
  if (!confirmFields || !titleOf(confirm.text).includes('お休み確認') || !confirm.text.replace(/\s+/g, ' ').includes(dateText) || !confirmFields.token) {
    log(`お休み: 確認画面が出ませんでした(「${titleOf(confirm.text).slice(0, 30)}」)`);
    return { status: 'failed' };
  }
  if (dryRun) {
    log('お休み: 確認画面まで進めました(dry-run。登録していません)');
    return { status: 'dry' };
  }

  // 8: 登録(1 回だけ)
  let sent: Page | null = null;
  try {
    sent = await session.request(`${furikae}J090`, { method: 'POST', form: confirmFields });
  } catch (e) {
    log(`お休み: 登録の応答を受け取れませんでした(${e instanceof Error ? e.name : 'error'})`);
  }
  if (sent) log(`お休み: 登録を送りました(「${titleOf(sent.text).slice(0, 30)}」)`);

  // 9: 印で確かめる
  try {
    const page = await session.request(`${furikae}J040?`, { method: 'POST', form: { チェックコード: f.checkCd, 選択部門: f.bumon, 表示年月: ym } });
    if (parseDispMonth(page.text) !== ym) return { status: 'unknown' };
    const after = find(page.text);
    if (!after) return { status: 'unknown' };
    return after.mark === '○' ? { status: 'failed', mark: after.mark } : { status: 'done', mark: after.mark };
  } catch {
    return { status: 'unknown' };
  }
}

// ============================================================
// 空き状況の取得と、振替の登録(2026-12-11。LINE の「ふりかえ」で見張りに入れた枠を Pi が取る)
//
//   fetchGodaiVacancies(cred, { months, level, hold }) → GodaiVacancy[]
//     空き状況検索(J060)を月ごとに 1 通信で読む。**空きのある枠だけ**が人数つきで出る(満員の枠は画面に無い)。
//     hold({ f?: … })を渡すと、ログイン済みの通信係を持ち回して次回もそのまま使う(見張りで毎回ログインしないため。ログインは約 10 分で切れるので、見張りは 9 分おき)。
//     ログインが切れていたら 1 回だけ入り直す
//
//   requestGodaiTransfer(cred, { date, course, getudo }, { dryRun }) → { status, source? }
//     1〜4. ログイン → 受講カレンダー
//     5. その月の受講カレンダーに、もうそのコマがあれば何もしない(already)
//     6. GET  <振替>/J070?…      空き状況内容。「振替」ボタンが無ければ送らない(full)
//     7. POST <振替>/J070?       → 振替元一覧(J080)。お休み済みの回(振替元振替種類=1 で印が △。● は振替済みの予定なので選ばない)のうち一番古い回を選ぶ。無ければ no_source
//     8. POST <振替>/J080/Redirect その行の隠し項目 → 振替確認(J090)
//     9. POST <振替>/J090        チェックコードと 1 回きりの token = 「登録」(dryRun ならここで止める)。1 回だけ送る
//    10. 受講カレンダーを取り直し、そのコマが受講予定に入ったかで成否を決める
//   (2026-12-11 に本人のブラウザで確認画面まで確認。「登録」の先は初回の本番で確かめる)
//
// status: done / dry / already / full / no_source / failed / unknown(登録を送ったが確かめられなかった)
// ============================================================
export interface GodaiVacancy {
  date: string; // "YYYY-MM-DD"
  start: string; // "HH:MM"
  name: string; // コース名
  course: string;
  getudo: string;
  vacancy: number; // 空き人数(1 以上)
  coach?: string; // コーチ名(coachCache を渡したときだけ。空き状況内容の画面から)
}
export const GODAI_LEVEL = '16'; // コースレベル条件(空き状況検索)。16 = 平日N土日C(初中)

// 空き状況検索(J060)が表示している年月。空き状況検索でなければ ''
function parseVacancyMonth(html: string): string {
  const v = inputValue(html, 'id', 'J060DispNengetu');
  return /^\d{6}$/.test(v) ? v : '';
}
// 空き状況検索(J060)の HTML → 空きのある枠。<div id="calendarPanel__12_0" …> <div>13:00 - 土D1C(2)</div> </div>
export function parseVacancies(html: string): GodaiVacancy[] {
  const out: GodaiVacancy[] = [];
  const re = /<div\b[^>]*\bid="calendarPanel__(\d+_\d+)"[^>]*>\s*<div[^>]*>([^<]*)<\/div>/g;
  for (const m of html.matchAll(re)) {
    const row = m[1] ?? '';
    const label = /^(\d{1,2}):(\d{2})\s*-\s*(.+?)\((\d+)\)$/.exec(decodeHtml(m[2] ?? '').trim());
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(inputValue(html, 'id', `calendarPanelDate__${row}`));
    const course = inputValue(html, 'id', `calendarPanelCourse__${row}`);
    const getudo = inputValue(html, 'id', `calendarPanelGetudo__${row}`);
    if (!label || !date || !course || !/^\d{6}$/.test(getudo)) continue;
    const vacancy = Number(label[4]);
    if (!(vacancy > 0)) continue;
    out.push({ date: `${date[1]}-${date[2]}-${date[3]}`, start: `${(label[1] ?? '').padStart(2, '0')}:${label[2]}`, name: (label[3] ?? '').trim(), course, getudo, vacancy });
  }
  return out;
}

// ログイン済みの通信係の置き場(呼ぶ側が持ち、次の呼び出しにそのまま渡す)
// 画面の「振替残回数」→ 回数(期が複数並んでいれば合計)。見つからなければ undefined
export function parseTransferLeft(html: string): number | undefined {
  const at = html.indexOf('振替残回数');
  if (at < 0) return undefined;
  const end = html.indexOf('</fieldset>', at);
  const text = html.slice(at, end > at ? end : at + 1500).replace(/<[^>]*>/g, ' ');
  const counts = [...text.matchAll(/(\d{1,2})\s*回(?!数)/g)].map((m) => Number(m[1]));
  return counts.length > 0 ? counts.reduce((x, y) => x + y, 0) : undefined;
}

export interface GodaiHold {
  f?: Furikae;
  left?: number; // 振替残回数(最後に読んだ空き状況の画面から。読めなければ入れない)
}

export async function fetchGodaiVacancies(
  cred: GodaiCredentials,
  opts: GodaiOptions & { level?: string | undefined; hold?: GodaiHold | undefined; coachCache?: Map<string, string> | undefined } = {}
): Promise<GodaiVacancy[]> {
  const { months = GODAI_MONTHS, now = Date.now(), level = GODAI_LEVEL, hold = {}, log = () => {} } = opts;
  const openVacancies = async (f: Furikae, ym: string): Promise<Page> => {
    const form = { チェックコード: f.checkCd, 選択部門: f.bumon, コースレベル条件: level, コーチ条件: '0', コーチ条件変更フラグ: 'false', 開始時刻条件: '', 開始時刻条件変更フラグ: 'false', 表示年月: ym };
    const page = await f.session.request(`${f.furikae}J060?`, { method: 'POST', form });
    if (parseVacancyMonth(page.text) !== ym) throw new GodaiError(`GODAI: ${ym} の空き状況を開けませんでした(「${titleOf(page.text).slice(0, 30)}」)`);
    return page;
  };
  const read = async (f: Furikae): Promise<GodaiVacancy[]> => {
    const out: GodaiVacancy[] = [];
    const lefts: number[] = [];
    for (const ym of monthsFrom(now, Math.max(1, months))) {
      const page = await openVacancies(f, ym);
      out.push(...parseVacancies(page.text));
      const left = parseTransferLeft(page.text);
      if (left !== undefined) lefts.push(left);
    }
    // 振替残回数(同じ画面に載っている。読めなければ古い数を残さない)。画面に出るのは「その月が入る期」(3 か月ごと)の数だけなので、
    // 期をまたいだら多いほうを使う。お休みは次の期の終わりまで使えるので、0 回なら前の期(3 か月前の画面)も見る(2026-12-22 に実物で確認)。
    // 前の期を読めなければ「分からない」にする(0 回と言い切ると、まだ使えるお休みの見張りまで外してしまう)
    let total = lefts.length > 0 ? Math.max(...lefts) : undefined;
    if (total === 0) {
      const d = new Date(now + JST_MS);
      const [prev = ''] = monthsFrom(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3, 1), 1);
      try {
        total = parseTransferLeft((await openVacancies(f, prev)).text);
      } catch (e) {
        total = undefined;
        log(`前の期の振替残回数を読めませんでした(${e instanceof Error ? e.name : 'error'})`);
      }
    }
    if (total === undefined) delete hold.left;
    else hold.left = total;
    return out;
  };
  let out: GodaiVacancy[] | null = null;
  if (hold.f) {
    try {
      out = await read(hold.f);
    } catch (e) {
      // ログイン切れ・一時エラー。入り直して 1 回だけやり直す(認証エラーはここでは起きない。入り直しの中で起きたら上へ)
      log(`空き状況: 前回のログインでは読めませんでした(${e instanceof Error ? e.name : 'error'})。入り直します`);
      delete hold.f;
    }
  }
  if (!out) {
    const f = await openFurikae(cred, opts);
    hold.f = f;
    try {
      out = await read(f);
    } catch (e) {
      delete hold.f;
      throw e;
    }
  }
  out = out.toSorted((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
  // コーチ名(LINE の「ふりかえ」のカード用)。枠(日付 + コース番号)ごとに 1 回だけ空き状況内容(J070)を開き、coachCache に覚える。
  // 日付ごとに見るのは、代講の日に代わりのコーチの名前を出すため(欄は「普段 → 代わり」。そのまま届け、読み分けは受け取る側)
  const cache = opts.coachCache;
  const f = hold.f;
  if (cache && f) {
    let lookups = 0;
    for (const v of out) {
      const key = `${v.date}:${v.course}`;
      if (!cache.has(key) && lookups < MAX_VACANCY_COACH_LOOKUPS) {
        lookups += 1;
        try {
          const query = new URLSearchParams({ intBumon: f.bumon, strGetudo: v.getudo, strDate: v.date.replaceAll('-', ''), strCourse: v.course, checkCD: f.checkCd });
          cache.set(key, parseCoach((await f.session.request(`${f.furikae}J070?${query.toString()}`)).text));
        } catch (e) {
          log(`コーチ名を取れませんでした(${e instanceof Error ? e.name : 'error'})`);
        }
      }
      const coach = cache.get(key);
      if (coach) v.coach = coach;
    }
  }
  log(`空き ${out.length} 枠`);
  return out;
}

export type GodaiTransferStatus = 'done' | 'dry' | 'already' | 'full' | 'no_source' | 'failed' | 'unknown';
export interface GodaiTransferResult {
  status: GodaiTransferStatus;
  source?: string; // 使ったお休みの回 "YYYY-MM-DD"
}
const SOURCE_RESTED = '1'; // 振替元一覧(J080)の「振替元振替種類」: 1 = 私用振替(お休み済みの回 △ と、もう振り替えた先の受講予定 ● の両方)/ 0 = これからの受講予定
const MARK_RESTED = '△'; // お休み済みでまだ振り替えていない回の印。種類 1 だけで選ぶと ● を選んでしまい、振替済みの予定を動かしかねない(2026-12-22)
const SOURCE_LESSON = '0'; // 振替元一覧の「これからの受講予定」(○)の行
const jpDate = (ymd: string): string => `${Number(ymd.slice(0, 4))}年 ${Number(ymd.slice(4, 6))}月 ${Number(ymd.slice(6, 8))}日`;

// opts.source("YYYY-MM-DD")を渡すと、お休み済みの回ではなく、その日の受講予定の回(○)を振替元にする(2026-12-11。LINE で本人が選んだ回)
export async function requestGodaiTransfer(cred: GodaiCredentials, target: GodaiRestTarget, opts: GodaiOptions & { dryRun?: boolean | undefined; source?: string | undefined } = {}): Promise<GodaiTransferResult> {
  const { dryRun = false, log = () => {} } = opts;
  const wantYmd = (opts.source ?? '').replaceAll('-', '');
  if (opts.source !== undefined && !/^\d{8}$/.test(wantYmd)) throw new GodaiError('GODAI: 振替元の回の指定が不正です');
  const ymd = target.date.replaceAll('-', '');
  if (!/^\d{8}$/.test(ymd) || !/^\d+$/.test(target.course) || !/^\d{6}$/.test(target.getudo)) throw new GodaiError('GODAI: 振替先のコマの指定が不正です');
  const ym = ymd.slice(0, 6);
  const f = await openFurikae(cred, opts);
  const { session, furikae } = f;
  const mine = (html: string): GodaiLesson | undefined => parseLessons(html).find((l) => l.date === target.date && l.course === target.course && l.attending);

  // 5: もう受講予定に入っていないか
  if (mine((await openMonth(f, ym)).text)) return { status: 'already' };

  // 6: 空き状況内容
  const query = new URLSearchParams({ intBumon: f.bumon, strGetudo: target.getudo, strDate: ymd, strCourse: target.course, checkCD: f.checkCd });
  const detail = await session.request(`${furikae}J070?${query.toString()}`);
  const fields = formFields(detail.text, 'J070Form');
  if (!fields || !/\bid="J070BtnFurikae"/.test(detail.text)) {
    log(`振替: 空き状況内容に「振替」ボタンがありません(「${titleOf(detail.text).slice(0, 30)}」)`);
    return { status: 'full' };
  }
  if (fields['振替先日付'] !== ymd || fields['振替先コース'] !== target.course) {
    log('振替: 空き状況内容のコマが頼んだものと違います');
    return { status: 'failed' };
  }

  // 7: 振替 → 振替元一覧。お休み済みの回のうち一番古い回(source の指定があれば、その日の受講予定の回)
  const list = await session.request(`${furikae}J070?`, { method: 'POST', form: fields });
  if (!titleOf(list.text).includes('振替元一覧')) {
    log(`振替: 振替元一覧が出ませんでした(「${titleOf(list.text).slice(0, 30)}」)`);
    return { status: 'full' };
  }
  const sources: Record<string, string>[] = [];
  for (const m of list.text.matchAll(/\bid="(J080Form__\d+)"/g)) {
    const row = formFields(list.text, m[1] ?? '');
    if (!row || !/^\d{8}$/.test(row['振替元予定年月日'] ?? '')) continue;
    // 行の印(○ △ ● など)は、同じ行(次の </tr> まで)の <div> に 1 文字で入っている
    const mark = /<div[^>]*>\s*([○△●□■特◎]+)\s*<\/div>/.exec(list.text.slice(m.index).split('</tr>')[0] ?? '')?.[1];
    if (wantYmd ? row['振替元振替種類'] === SOURCE_LESSON && row['振替元予定年月日'] === wantYmd : row['振替元振替種類'] === SOURCE_RESTED && mark === MARK_RESTED) sources.push(row);
  }
  const source = sources.toSorted((a, b) => (a['振替元予定年月日'] ?? '').localeCompare(b['振替元予定年月日'] ?? ''))[0];
  const sourceYmd = source?.['振替元予定年月日'] ?? '';
  if (!source) {
    log(wantYmd ? '振替: 指定の回が振替元一覧にありません' : '振替: 使えるお休み(振替残)がありません');
    return { status: 'no_source' };
  }
  const sourceIso = `${sourceYmd.slice(0, 4)}-${sourceYmd.slice(4, 6)}-${sourceYmd.slice(6, 8)}`;

  // 8: その回を選ぶ → 振替確認
  const confirm = await session.request(`${furikae}J080/Redirect`, { method: 'POST', form: source });
  const confirmFields = formFields(confirm.text, 'J090Form');
  const flat = confirm.text.replace(/\s+/g, ' ');
  if (!confirmFields || !titleOf(confirm.text).includes('振替確認') || !flat.includes(jpDate(ymd)) || !flat.includes(jpDate(sourceYmd)) || !confirmFields.token) {
    log(`振替: 確認画面が出ませんでした(「${titleOf(confirm.text).slice(0, 30)}」)`);
    return { status: 'failed' };
  }
  if (dryRun) {
    log(`振替: 確認画面まで進めました(dry-run。登録していません。振替元 ${sourceIso})`);
    return { status: 'dry', source: sourceIso };
  }

  // 9: 登録(1 回だけ)
  let sent: Page | null = null;
  try {
    sent = await session.request(`${furikae}J090`, { method: 'POST', form: confirmFields });
  } catch (e) {
    log(`振替: 登録の応答を受け取れませんでした(${e instanceof Error ? e.name : 'error'})`);
  }
  if (sent) log(`振替: 登録を送りました(「${titleOf(sent.text).slice(0, 30)}」)`);

  // 10: 受講予定に入ったかで確かめる
  try {
    const page = await session.request(`${furikae}J040?`, { method: 'POST', form: { チェックコード: f.checkCd, 選択部門: f.bumon, 表示年月: ym } });
    if (parseDispMonth(page.text) !== ym) return { status: 'unknown', source: sourceIso };
    return mine(page.text) ? { status: 'done', source: sourceIso } : { status: 'failed', source: sourceIso };
  } catch {
    return { status: 'unknown', source: sourceIso };
  }
}
