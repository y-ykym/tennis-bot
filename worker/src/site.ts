// ============================================================
// 予約サイト(東京都スポーツ施設予約システム)にログインして「予約の確認」一覧を取る。
//
//   fetchReservations({ userId, password }, { signal }) → Promise<Reservation[]>
//
//   Reservation = {
//     id:       string,  // 予約番号
//     date:     string,  // "YYYY-MM-DD"
//     start:    string,  // "HH:MM"
//     end:      string,  // "HH:MM"
//     facility: string,  // 公園名(サイト表記。例 "猿江恩賜公園")
//     purpose:  string,  // 種目(例 "テニス（人工芝）")
//     status:   string,  // 支払状況(例 "支払前")。この画面に載るのは有効な予約のみ
//   }
//
// 通信の流れ(調査記録は docs/site-notes.md「フェーズ1.5 追加調査」):
//   1. GET  /web/index.jsp                             セッションCookie
//   2. POST /web/rsvWTransUserLoginAction.do            ログイン画面(loginJKey を取る)
//   3. POST /web/rsvWUserAttestationLoginAction.do      ログイン実行
//   4. POST /web/rsvWGetCancelRsvDataAction.do          予約の確認・取消画面(一覧をHTMLで含む)
//   5. POST /web/rsvWTransUserAttestationEndAction.do   ログアウト(失敗しても無視)
//
// fetchReservations は読み取り専用(予約・抽選など書き込み操作は送らない)。
// 唯一の書き込みは cancelReservation(フェーズ1.6)で、利用者が LINE で2段階の確認をした後にだけ呼ばれる:
//   6. POST /web/rsvWCancelRsvAction.do   一覧画面の form1 一式 + 対象行の selectCancel=1(1回だけ。再試行しない)
//      → 予約取消完了画面(prwga4000.jsp)が返れば成功。調査記録は docs/site-notes.md「キャンセル機能の事前調査」
//
// サイトの癖への対策(lib/scrape.ts と同じ考え方):
//   - レスポンスは Shift_JIS → TextDecoder('shift_jis')
//   - 一時的な 502 や、セッション未認識のまま 200 でホームが返るパターンがある
//     → 新しいセッションからやり直す(最大 MAX_ATTEMPTS 回)。ただし認証エラーはリトライしない
//   - ログに利用者番号・パスワード・Cookie を出さない
// ============================================================

import { errorMessage, errorName } from './guard.ts';
import { siteErrorMessage } from '../../lib/site-message.ts';
import type { Log, Reservation } from './types.ts';

// 予約サイトの利用者番号とパスワード
export interface Credentials {
  userId: string;
  password: string;
}
// 呼び出し側から渡される形(Secrets が未登録だと無いことがある。使う前に確かめる)
export type CredentialsInput = { userId?: string | undefined; password?: string | undefined } | null | undefined;

// ログアウトを後回しにするための受け皿(渡された関数を、返信の後で呼ぶ)
export type Logout = () => Promise<void>;
export type DeferLogout = (logout: Logout) => void;

// Cookie を持ち回るセッション(form があれば POST)。戻り値は応答の本文
interface Session {
  (pathname: string, form?: URLSearchParams, useSignal?: AbortSignal | null): Promise<string>;
  withoutSignal(pathname: string, form?: URLSearchParams): Promise<string>; // タイムアウト用 signal に縛られない版
  aborted(): boolean; // 全体の上限でもう打ち切られたか
  credentials: Credentials;
}

export interface FetchOptions {
  signal?: AbortSignal | undefined; // 全体のタイムアウト
  log?: Log | undefined;
  retryUntil?: number | undefined; // この時刻(ms)を過ぎていたら再試行しない
  deferLogout?: DeferLogout | undefined;
  requestTimeoutMs?: number | undefined; // 1 通信の上限
}

// 取消の対象。id(予約番号)が無ければ 日付・開始時刻・公園 で探す
export interface CancelTarget {
  id?: string | null | undefined;
  date: string;
  start: string;
  facility?: string | undefined;
  matchFacility?: ((facility: string) => unknown) | undefined; // 施設名 → 同じ公園か
}

export interface CancelResult {
  status: 'success' | 'not_found' | 'mismatch' | 'failed' | 'unknown';
  reservation?: Reservation;
  page?: string; // failed のときの画面種別
  verifiedByList?: boolean; // 一覧を開き直して取消済みと確かめた
}

const BASE_URL = 'https://kouen.sports.metro.tokyo.lg.jp';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

// 新セッションからのやり直し回数(初回込み)。LINE reply の1分制限があるので少なめ
const MAX_ATTEMPTS = 3;
// 1リクエストの上限(既定。LINE の返信に間に合わせる用)。Cron のように急がない呼び出しは requestTimeoutMs で延ばせる
// (2026-09-26 23:35 に予約サイトが重く、1 通信が 15 秒を 3 回連続で超えて B が「確認できませんでした」になった)
const REQUEST_TIMEOUT_MS = 15000;

// 認証そのものの失敗(パスワード誤り・カード期限切れ・reCAPTCHA有効化など)。
// リトライしても直らず、繰り返すとアカウントロックの恐れがあるため即座に諦める
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

// Cookie(JSESSIONID)を持ち回る簡易セッション。応答は Shift_JIS をデコードした文字列。
// log には「メソッド パス ステータス 所要時間」だけを出す(Cookie や送信内容は出さない)
function createSession(credentials: Credentials, signal: AbortSignal | undefined, log: Log, requestTimeoutMs: number = REQUEST_TIMEOUT_MS): Session {
  const cookies = new Map<string, string>();
  async function request(pathname: string, form?: URLSearchParams, useSignal: AbortSignal | null | undefined = signal): Promise<string> {
    const started = Date.now();
    const headers: Record<string, string> = { 'user-agent': USER_AGENT };
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (cookies.size > 0) {
      headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const res = await fetch(BASE_URL + pathname, {
      method: form ? 'POST' : 'GET',
      headers,
      ...(form ? { body: form.toString() } : {}),
      redirect: 'manual',
      signal: useSignal && typeof AbortSignal.any === 'function' ? AbortSignal.any([useSignal, timeout]) : useSignal || timeout,
    });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const body = new TextDecoder('shift_jis').decode(await res.arrayBuffer());
    log(`${form ? 'POST' : 'GET'} ${pathname.replace('/web/', '')} ${res.status} ${Date.now() - started}ms`);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${pathname}`);
    return body;
  }
  return Object.assign(request, {
    // タイムアウト用 signal に縛られない版(返信後のログアウトに使う)
    withoutSignal: (pathname: string, form?: URLSearchParams) => request(pathname, form, null),
    // 全体の上限(呼び出し側の AbortController)でもう打ち切られたか
    aborted: () => !!signal?.aborted,
    credentials,
  });
}

// hidden input を全部 URLSearchParams に(ブラウザが送るのと同じ内容にするため)
function hiddenFields(html: string): URLSearchParams {
  const params = new URLSearchParams();
  const re = /<input[^>]*type="hidden"[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const name = m[0].match(/name="([^"]*)"/)?.[1];
    if (!name) continue;
    const value = m[0].match(/value="([^"]*)"/)?.[1] ?? '';
    params.append(name, decodeEntities(value));
  }
  return params;
}

function hiddenValue(html: string, name: string): string | null {
  return html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`))?.[1] ?? null;
}

// 画面種別(JSPファイル名)。応答先頭付近の <!-- xxx.jsp --> コメント
function pageId(html: string): string | null {
  return html.slice(0, 300).match(/<!-- (\w+\.jsp) -->/)?.[1] ?? null;
}

// ログイン済み画面にだけある「ログアウト」リンク
const LOGGED_IN_MARKER = 'gRsvWTransUserAttestationEndAction);';

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

const stripTags = (s: string): string => decodeEntities(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

// "9月6日(日曜)2026年" → "2026-09-06"("2026年9月6日" 形式にも対応)
function parseDate(text: string): string | null {
  const iso = (y: string | undefined, mo: string | undefined, d: string | undefined): string => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  let m = text.match(/(\d{4})年\s*(\d{1,2})月(\d{1,2})日/);
  if (m) return iso(m[1], m[2], m[3]);
  m = text.match(/(\d{1,2})月(\d{1,2})日[^0-9]*(\d{4})年/);
  if (m) return iso(m[3], m[1], m[2]);
  return null;
}

// "19時00分～21時00分" → ["19:00", "21:00"]
function parseTimeRange(text: string): [string | null, string | null] {
  const m = text.match(/(\d{1,2})時(\d{2})分\s*[～〜~-]\s*(\d{1,2})時(\d{2})分/);
  if (!m) return [null, null];
  // 一致したときは 4 つの ( ) が必ず入っている(既定値の '' は型のためで、使われない)
  const [, h1 = '', m1 = '', h2 = '', m2 = ''] = m;
  return [`${h1.padStart(2, '0')}:${m1}`, `${h2.padStart(2, '0')}:${m2}`];
}

// 予約の確認・取消画面(prwha1000.jsp)の HTML から予約を取り出す。
// 一覧の各行に埋め込まれた詳細モーダル(id="rsvDetailN")内の項目名付きの表を読む。
// HTML全文を一気に正規表現で舐めず、モーダルごとの短い断片だけを処理する(Workers の CPU 制限対策)
export function parseReservations(html: string): Reservation[] {
  const reservations: Reservation[] = [];
  const re = /id="rsvDetail(\d+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const index = Number(m[1]);
    const from = html.indexOf('<table', m.index);
    if (from < 0) break;
    const to = html.indexOf('</table>', from);
    const chunk = html.slice(from, to < 0 ? undefined : to);
    const fields: Record<string, string> = {};
    const rowRe = /<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/g;
    let r: RegExpExecArray | null;
    while ((r = rowRe.exec(chunk)) !== null) {
      // 一致したときは 2 つの ( ) が必ず入っている(?? '' は型のためで、使われない)
      fields[stripTags(r[1] ?? '')] = stripTags(r[2] ?? '');
    }
    if (!fields['利用日']) continue;
    const [start, end] = parseTimeRange(fields['時間'] || '');
    // "猿江恩賜公園 テニス（人工芝）" → 公園名と種目に分ける(&nbsp; 区切り)
    const place = (fields['公園・施設'] || '').split(' ');
    // 行ごとの hidden(penaltydayN)。キャンセル時のペナルティ判定に使う(無ければ null)
    const penaltyDay = hiddenValue(html, `penaltyday${index}`);
    reservations.push({
      id: fields['予約番号'] || '',
      date: parseDate(fields['利用日']),
      start,
      end,
      facility: place[0] || '',
      purpose: fields['利用目的'] || place.slice(1).join(' ') || '',
      status: fields['支払状況'] || '',
      index,
      penaltyDay: penaltyDay == null ? null : Number(penaltyDay),
    });
  }
  return reservations;
}

// 新セッションでログインし、予約の確認・取消画面(一覧)を開くところまで(fetch と cancel で共通)。
// 戻り値: { list(一覧HTML), logout(関数) }
//   deferLogout: 渡すと、全体の上限で打ち切られたときのログアウトを待たずに関数として渡す(下の catch)
async function openReservationList(request: Session, log: Log, { deferLogout }: { deferLogout?: DeferLogout | undefined } = {}): Promise<{ list: string; logout: Logout }> {
  // 1. トップ(メンテナンス中は検索画面が無い)
  const top = await request('/web/index.jsp');
  if (!top.includes('rsvWTransUserLoginAction')) {
    throw new Error('トップページが想定外です(メンテナンス中の可能性)');
  }

  // 2. ログイン画面(loginJKey を含む hidden 一式を取る)
  const loginPage = await request(
    '/web/rsvWTransUserLoginAction.do',
    new URLSearchParams({ displayNo: 'pawab2000', displayNoFrm: 'pawab2000' })
  );
  if (pageId(loginPage) !== 'pawab2100.jsp' || !hiddenValue(loginPage, 'loginJKey')) {
    throw new Error('ログイン画面が想定外です');
  }
  if (/gRecaptchaActive\s*=\s*true/.test(loginPage)) {
    throw new AuthError('ログイン画面で reCAPTCHA が有効になっており、自動ログインできません');
  }

  // 3. ログイン実行(ブラウザの submitLogin() と同じ: hidden一式 + userId + password + 1文字ずつの loginCharPass)
  const form = hiddenFields(loginPage);
  form.set('userId', request.credentials.userId);
  form.set('password', request.credentials.password);
  for (const ch of request.credentials.password) form.append('loginCharPass', ch);
  const home = await request('/web/rsvWUserAttestationLoginAction.do', form);
  const homeId = pageId(home);
  if (homeId === 'pawab2100.jsp') {
    // ログイン画面に戻された = 認証エラー(利用者番号/パスワード誤り、カード期限切れ等)。リトライしない
    throw new AuthError('ログインが拒否されました(利用者番号・パスワード・カード有効期限を確認)');
  }
  if (!home.includes(LOGGED_IN_MARKER)) {
    throw new Error(`ログイン後の画面が想定外です (${homeId ?? '不明'})`);
  }

  // 5. ログアウト(失敗しても結果には影響させない)。タイムアウト用 signal には縛らない
  const logout = async (): Promise<void> => {
    try {
      await request.withoutSignal(
        '/web/rsvWTransUserAttestationEndAction.do',
        new URLSearchParams({ displayNo: 'prwha1000', displayNoFrm: 'prwha1000' })
      );
    } catch (e) {
      log(`ログアウト失敗(無視): ${errorMessage(e)}`);
    }
  };

  try {
    // 4. 予約の確認・取消画面(表示のみ)
    const displayNo = hiddenValue(home, 'displayNo') || 'pawab2000';
    const list = await request(
      '/web/rsvWGetCancelRsvDataAction.do',
      new URLSearchParams({ displayNo, displayNoFrm: displayNo })
    );
    if (!isReservationListPage(list)) {
      // セッション未認識でホームが返る等
      throw new Error(`予約確認画面が想定外です (${pageId(list) ?? '不明'})`);
    }
    return { list, logout };
  } catch (e) {
    // 全体の上限で打ち切られたときは、ログアウトを待たずに例外を返す(ログアウトは返信の後に回す)。
    //   2026-11-24 9:15 の取消の「はい」と 12:52・12:56・13:06 の「よやく」が無反応だった原因:
    //   都サイトが 1 通信 5〜10 秒と遅く、ログイン後に 25 秒の上限で打ち切られ、ここでログアウト(signal に縛られない)を待つうちに
    //   waitUntil の 30 秒で Worker ごと打ち切られて「できませんでした」も返せなかった
    if (deferLogout && request.aborted()) deferLogout(logout);
    else await logout();
    throw e;
  }
}

// 予約の確認・取消画面(一覧)か
function isReservationListPage(html: string): boolean {
  return pageId(html) === 'prwha1000.jsp' || html.includes('id="rsvacceptlist"');
}

function sessionFor(credentials: Credentials, signal: AbortSignal | undefined, log: Log, requestTimeoutMs?: number): Session {
  return createSession(credentials, signal, log, requestTimeoutMs);
}

// 1回分の試行: 新セッションでログイン → 一覧取得 → ログアウト。
// deferLogout が渡された場合、ログアウトは待たずに関数として渡す(返信を先に送るため)
async function attempt(credentials: Credentials, { signal, log, deferLogout, requestTimeoutMs }: { signal: AbortSignal | undefined; log: Log; deferLogout: DeferLogout | undefined; requestTimeoutMs: number | undefined }): Promise<Reservation[]> {
  const { list, logout } = await openReservationList(sessionFor(credentials, signal, log, requestTimeoutMs), log, { deferLogout });
  try {
    return parseReservations(list);
  } finally {
    if (deferLogout) deferLogout(logout);
    else await logout();
  }
}

// 失敗時に新セッションからやり直す共通処理(認証エラー・タイムアウトは即座に諦める)
async function withRetry<T>(fn: (n: number, started: number) => Promise<T>, { signal, log, retryUntil, what }: { signal: AbortSignal | undefined; log: Log; retryUntil: number; what: string }): Promise<T> {
  let lastError: unknown;
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    if (signal?.aborted) throw new Error('タイムアウトのため中断しました');
    const started = Date.now();
    try {
      return await fn(n, started);
    } catch (e) {
      lastError = e;
      if (e instanceof AuthError || signal?.aborted || errorName(e) === 'AbortError') throw e;
      log(`${what}失敗 (${n}回目, ${Date.now() - started}ms): ${errorMessage(e)}`);
      if (Date.now() > retryUntil) {
        log('返信期限が近いため再試行しません');
        break;
      }
    }
  }
  throw lastError;
}

// 外部から使う本体。失敗時は新セッションから最大 MAX_ATTEMPTS 回。
//   signal      : 全体のタイムアウト(AbortController)
//   log(msg)    : 進行状況の出力用(利用者番号などは渡さない)
//   retryUntil  : この時刻(ms)を過ぎていたら再試行しない(返信期限に間に合わせるため)
//   deferLogout : 渡すと、ログアウト処理を待たずに関数として受け取れる(返信を先に送るため)
//   requestTimeoutMs : 1 通信の上限(省略時 15 秒)。Cron は長めに渡す
export async function fetchReservations(credentials: CredentialsInput, { signal, log = () => {}, retryUntil = Infinity, deferLogout, requestTimeoutMs }: FetchOptions = {}): Promise<Reservation[]> {
  if (!credentials?.userId || !credentials?.password) {
    throw new AuthError('利用者番号またはパスワードが未設定です');
  }
  const creds: Credentials = { userId: credentials.userId, password: credentials.password };
  return withRetry(
    async (n, started) => {
      const result = await attempt(creds, { signal, log, deferLogout, requestTimeoutMs });
      log(`取得成功 (${n}回目, ${Date.now() - started}ms, ${result.length}件)`);
      return result;
    },
    { signal, log, retryUntil, what: '取得' }
  );
}

// ---- フェーズ1.6 キャンセル ----

// 一覧画面の form1 一式から、取消 POST の body を組む(ブラウザの rsvcancel() と同じ内容)。
//   - hidden を並び順のまま全部送る。selectCancel は行ごとに1つあり、対象行(index 番目)だけ "1"、他は空
//   - pageNo = cancelPageNo
export function buildCancelForm(listHtml: string, index: number): URLSearchParams {
  const params = new URLSearchParams();
  const re = /<input[^>]*type="hidden"[^>]*>/g;
  let m: RegExpExecArray | null;
  let selectCount = 0;
  let hasKey = false;
  while ((m = re.exec(listHtml)) !== null) {
    const name = m[0].match(/name="([^"]*)"/)?.[1];
    if (!name) continue;
    let value = decodeEntities(m[0].match(/value="([^"]*)"/)?.[1] ?? '');
    if (name === 'selectCancel') {
      value = selectCount === index ? '1' : '';
      selectCount++;
    }
    if (name === 'delIRsvJKey' && value) hasKey = true;
    params.append(name, value);
  }
  if (!hasKey) throw new Error('一覧画面に delIRsvJKey がありません');
  if (index >= selectCount) throw new Error(`対象行 ${index} が一覧にありません(${selectCount}行)`);
  params.set('pageNo', params.get('cancelPageNo') || '1');
  return params;
}

// 取消 POST の応答が「予約取消完了画面」か
export function isCancelDone(html: string): boolean {
  return pageId(html) === 'prwga4000.jsp' || html.includes('予約の取消が完了しました');
}

// 取消の成否がわからないとき、同じセッションで一覧を開き直し、その予約が消えていれば true。
// 確かめられなかった(打ち切り済み・通信失敗・想定外の画面)ときは false(= 取消済みとは言わない)。
// 2026-11-24 23:42 に取消 POST が 25 秒の上限で打ち切られ「できませんでした」と返したが、実際は取消されていた件の対策
async function goneFromList(request: Session, found: Reservation, from: string | null, log: Log): Promise<boolean> {
  if (request.aborted()) return false;
  try {
    const displayNo = (from && hiddenValue(from, 'displayNo')) || 'pawab2000';
    const page = await request('/web/rsvWGetCancelRsvDataAction.do', new URLSearchParams({ displayNo, displayNoFrm: displayNo }));
    if (!isReservationListPage(page)) {
      log(`一覧の開き直しで想定外の画面 (${pageId(page) ?? '不明'})。取消の成否は確かめられませんでした`);
      return false;
    }
    const still = parseReservations(page).some((r) => (found.id ? r.id === found.id : r.date === found.date && r.start === found.start && r.facility === found.facility));
    log(still ? '一覧を開き直したところ、予約はまだ残っています' : `一覧を開き直したところ、予約が消えていました(取消済み): ${found.date} ${found.start} ${found.facility}`);
    return !still;
  } catch (e) {
    log(`一覧の開き直しに失敗(取消の成否は不明のまま): ${errorMessage(e)}`);
    return false;
  }
}

// 予約を1件キャンセルする。target = { id(予約番号), date, start, facility } は LINE のトークン由来。
// (自動予約の「乗り換え」/auto/cancel からは { id?, date, start, matchFacility }。id が無ければ 日付・開始時刻・公園 で探す)
// 手順: ログイン → 一覧 → 予約番号で行を探し、日付・時刻・公園も一致することを確認 → 取消 POST(1回だけ)→ 完了判定。
// ログイン〜一覧取得までは fetchReservations と同じ再試行を行うが、取消 POST は絶対に再試行しない。
// 戻り値: { status: 'success'|'not_found'|'mismatch'|'failed'|'unknown', reservation?, page? }
//   not_found : 一覧に予約番号が無い(既に取消済みの可能性)
//   mismatch  : 予約番号はあるが日付・時刻・公園が違う(送らずに中止)
//   failed    : POST の応答が完了画面ではなかった(取消されていない可能性が高い)
//   unknown   : POST 自体が失敗・タイムアウト(取消されたか不明。利用者にサイト確認を促す)
export async function cancelReservation(credentials: CredentialsInput, target: CancelTarget, { signal, log = () => {}, retryUntil = Infinity, deferLogout }: FetchOptions = {}): Promise<CancelResult> {
  if (!credentials?.userId || !credentials?.password) {
    throw new AuthError('利用者番号またはパスワードが未設定です');
  }
  const creds: Credentials = { userId: credentials.userId, password: credentials.password };
  // 1. ログイン〜一覧(ここまでは再試行してよい)
  const { request, list, logout } = await withRetry(
    async () => {
      const session = sessionFor(creds, signal, log);
      const opened = await openReservationList(session, log, { deferLogout });
      return { request: session, ...opened };
    },
    { signal, log, retryUntil, what: '一覧取得' }
  );
  const finish = async (): Promise<void> => {
    if (deferLogout) deferLogout(logout);
    else await logout();
  };

  try {
    // 2. 対象行を探して照合
    const reservations = parseReservations(list);
    // 予約番号が無い依頼(自動予約の「乗り換え」。Pi の手元の一覧には番号が無い。2026-11-22)は 日付・開始時刻・公園 で行を探す。
    // 公園の照合は target.matchFacility(施設名 → 真偽)があればそれで、無ければ施設名の完全一致
    const sameFacility = (r: Reservation): boolean => (typeof target.matchFacility === 'function' ? !!target.matchFacility(r.facility) : r.facility === target.facility);
    const found = target.id ? reservations.find((r) => r.id === target.id) : reservations.find((r) => r.date === target.date && r.start === target.start && sameFacility(r));
    if (!found) {
      log(`対象の予約が一覧にありません(${reservations.length}件中)`);
      return { status: 'not_found' };
    }
    if (found.date !== target.date || found.start !== target.start || !sameFacility(found)) {
      log(`対象の予約の内容が一致しません(一覧: ${found.date} ${found.start} ${found.facility})`);
      return { status: 'mismatch', reservation: found };
    }

    // 3. 取消 POST(1回だけ。ここで失敗したら再試行せず unknown)
    const form = buildCancelForm(list, found.index);
    let result: string;
    try {
      result = await request('/web/rsvWCancelRsvAction.do', form);
    } catch (e) {
      log(`取消 POST に失敗(成否不明): ${errorMessage(e)}`);
      // 時間が残っていれば一覧を開き直して確かめる(打ち切りで失敗したときは時間が無いので確かめない)
      if (await goneFromList(request, found, null, log)) return { status: 'success', reservation: found, verifiedByList: true };
      return { status: 'unknown', reservation: found };
    }
    if (isCancelDone(result)) {
      log(`取消成功: ${found.date} ${found.start} ${found.facility}`);
      return { status: 'success', reservation: found };
    }
    const page = pageId(result) ?? '不明';
    // サイトが断った理由(画面に埋め込まれた文言)も残す。2026-12-02 21:24 は一覧が返っただけで理由が分からなかった
    const why = siteErrorMessage(result);
    log(`取消 POST の応答が完了画面ではありません (${page}${why ? `。サイトの文言「${why}」` : '。サイトの文言なし'})`);
    if (await goneFromList(request, found, result, log)) return { status: 'success', reservation: found, verifiedByList: true };
    return { status: 'failed', reservation: found, page };
  } finally {
    await finish();
  }
}
