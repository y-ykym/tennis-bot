// ============================================================
// フェーズ2 予約支援の「玄関」(Cloudflare Workers 側)
//
// 自宅 PC で動く予約支援サーバーは、Cloudflare Tunnel(quick tunnel)の URL が起動ごとに変わる。
// そこで固定 URL のこの Worker を LINE の「予約」ボタンの宛先にし、PC が登録した現在の URL へ転送する。
//
//   (LINE postback 'book|<token>')   index.ts から startBooking(): PC の /book を叩いて予約フローを開始し、結果コードを返す。ブラウザは開かない
//   GET  /book                       **廃止(2026-09-25)**。かつては「URL を開いただけで予約開始」だったが、LINE のリンク先読みロボット
//                                  (User-Agent line-poker)がトークに残っていた古い署名 URL を開いて勝手に予約が成立した(亀戸 9/30 13:00)。
//                                  今のカードは全部 postback なので、この入口は案内画面(410)だけ返し、PC へは中継しない
//   GET  /status /result /vnc /novnc/rfb.js, POST /abort, WS /websockify
//                                  PC の noVNC 画面・API・WebSocket を中継(reCAPTCHA の「確認が必要です」カードのボタンが /vnc を開く)。
//                                  スマホは常にこの Worker(固定 URL)だけと通信し、
//                                  quick tunnel の一時エラー(Cloudflare 1033 等)は Worker 側で数回やり直して吸収する。
//                                  全部失敗しても登録は消さない(瞬断で消すと直後の予約まで巻き込む。TTL 10 分で自然に消える)
//   POST /booking/register         PC 側(server/register.ts)が自分の URL を登録。ヘッダ x-booking-auth = HMAC(secret, url)
//                                  KV に TTL 付きで保存(PC が落ちると自然に消える)
//   GET  /warmup                   登録先の /warmup を叩く(通知と同時にブラウザを起こす)
//   GET  /booking/status           登録があるか(URL は出さない)
//
// 必要なもの:
//   Secret  BOOKING_SIGNING_SECRET  署名鍵(通知側・PC 側と同じ値)
//   KV      BOOKING_KV              wrangler.toml の [[kv_namespaces]] で束ねる
//
// トークンの形式は booking/src/token.ts と同じ(base64url(JSON) . base64url(HMAC-SHA256))。ここでは Web Crypto で検証する。
// ============================================================

import { PARK_NAMES } from './courts.ts';
import { signAutoRequest } from './auto.ts';
import { errorMessage, errorName, isFlexMessage, isObject, isRecord, kvOf, parseJson, prop, str } from './guard.ts';
import type { Env, Reply } from './types.ts';

// 予約ボタンのトークンの中身(署名は確かめてあるが、項目の型までは確かめていない)。
// ふつうは { park: '1050', date: '2026-09-17', startHour: 15, people: 2, person: 'A', exp: <unix秒> }(booking/src/token.ts)
export type BookingPayload = Record<string, unknown>;

// 予約開始の結果コード(下の「予約開始」の説明を参照)
export type BookStatus = 'started' | 'already' | 'busy' | 'invalid' | 'offline' | 'error';
export interface BookStartResult {
  status: BookStatus;
  payload?: BookingPayload; // トークンが無効(invalid)のときは無い
}

// 取消を Pi に頼んだ結果(下の relayCancelToPi の説明を参照)。done でも、返信の形が違えば reply は無い
export type CancelRelayResult = { status: 'done'; reply?: Reply } | { status: 'pending' } | { status: 'lost' } | { status: 'offline' };

const KV_KEY = 'booking_url';
// PC(トンネル)へ中継するパス。これ以外(/webhook など)は触らない。/book は中継しない(下の handleBooking で 410 を返す)
const PROXY_PATHS = new Set(['/status', '/result', '/vnc', '/abort', '/websockify', '/novnc/rfb.js']);
// トンネルの一時エラー時のやり直し(回数・間隔)
const PROXY_RETRIES = 4;
const PROXY_RETRY_MS = 1500;
// PC からの登録の有効期限(秒)。PC は 4 分ごとに登録し直す(= 1 日 360 回。KV の書き込みは無料枠 1 日 1,000 回なので
// 間隔を縮めないこと。2026-09-16 に上限超過で 10 時間止めた)。TTL は間隔の 2 倍以上にして、1 回取りこぼしても消えないようにする
const REGISTER_TTL_SEC = 600;
const SITE_URL = 'https://kouen.sports.metro.tokyo.lg.jp/web/index.jsp';

const enc = new TextEncoder();

function b64uToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64u(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

// booking/src/token.ts の verify と同じ判定
export async function verifyBookingToken(token: unknown, secret: string | undefined, now: number = Date.now()): Promise<BookingPayload | null> {
  if (!secret || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  let expected: Uint8Array;
  let given: Uint8Array;
  try {
    expected = await hmac(secret, body);
    given = b64uToBytes(sig);
  } catch {
    return null;
  }
  if (!equalBytes(expected, given)) return null;
  let payload: unknown;
  try {
    payload = parseJson(new TextDecoder().decode(b64uToBytes(body)));
  } catch {
    return null;
  }
  if (!isObject(payload)) return null;
  if (typeof payload.exp === 'number' && payload.exp * 1000 < now) return null;
  return payload;
}

// PC 側が URL 登録に付ける認証値(HMAC-SHA256(secret, url) を base64url)。server/register.ts と同じ計算
export async function registerAuth(secret: string, url: string): Promise<string> {
  return bytesToB64u(await hmac(secret, url));
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (t: string): string => String(t).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
const html = (title: string, body: string, status: number = 200): Response =>
  new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;margin:0;background:#f4f6f8;color:#222}
.card{max-width:520px;margin:24px auto;background:#fff;border-radius:12px;padding:20px 22px;box-shadow:0 2px 10px rgba(0,0,0,.06)}
h1{font-size:1.15rem;margin:0 0 12px}.muted{color:#666;font-size:.9rem;line-height:1.6}
a.btn{display:inline-block;margin-top:14px;padding:10px 16px;border-radius:8px;background:#888;color:#fff;text-decoration:none;font-weight:700}</style></head>
<body><div class="card"><h1>${esc(title)}</h1><div class="muted">${body}</div></div></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }
  );

// このモジュールが扱うパスなら Response を返す。扱わないパスは null
export async function handleBooking(request: Request, env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>): Promise<Response | null> {
  const url = new URL(request.url);
  const p = url.pathname;
  if (!PROXY_PATHS.has(p) && !['/book', '/booking/register', '/warmup', '/booking/status'].includes(p)) return null;

  // 廃止した入口。開いただけで予約が始まる作りだったため、リンクの先読みロボットでも予約が成立してしまった。
  // 署名鍵の有無や PC の登録に関係なく、何もせずに案内だけ返す(PC へ中継もしない)
  if (p === '/book') {
    console.warn(`[book] 廃止した GET /book を開かれたが予約は始めない: ua=${request.headers.get('user-agent') || ''}`);
    return html(
      'このリンクは使えません',
      `この URL から予約を始める仕組みは終了しました。予約は LINE の通知カードの「〇〇で予約」ボタンから行ってください。<br><a class="btn" href="${SITE_URL}">予約サイトを開く</a>`,
      410
    );
  }

  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) {
    console.error('BOOKING_SIGNING_SECRET または BOOKING_KV が未設定です');
    return new Response('server misconfigured', { status: 500 });
  }

  if (p === '/booking/register' && request.method === 'POST') {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const given_url = prop(body, 'url');
    const target = typeof given_url === 'string' ? given_url.replace(/\/$/, '') : '';
    if (!/^https:\/\/[a-z0-9.-]+\.trycloudflare\.com$/.test(target) && !/^https:\/\/[a-z0-9.-]+$/.test(target)) {
      return new Response('bad url', { status: 400 });
    }
    const expected = await registerAuth(env.BOOKING_SIGNING_SECRET, target);
    const given = request.headers.get('x-booking-auth') || '';
    if (expected.length !== given.length || !equalBytes(enc.encode(expected), enc.encode(given))) {
      console.warn('URL 登録の認証に失敗');
      return new Response('unauthorized', { status: 401 });
    }
    await env.BOOKING_KV.put(KV_KEY, target, { expirationTtl: REGISTER_TTL_SEC });
    console.log(`予約サーバーの URL を登録: ${new URL(target).hostname}`);
    return new Response(null, { status: 204 });
  }

  const registered = await env.BOOKING_KV.get(KV_KEY);

  // 登録の有無だけ返す。ホスト名は返さない(2026-11-06: 認証なしで誰でも見られる入口なので、Pi のトンネル URL を知られて直接叩かれないように)
  if (p === '/booking/status') {
    return Response.json({ registered: !!registered });
  }

  if (p === '/warmup') {
    if (registered) ctx.waitUntil(fetch(`${registered}/warmup`, { signal: AbortSignal.timeout(8000) }).catch(() => {}));
    return new Response(registered ? 'ok' : 'no server', { status: 200 });
  }

  if (!registered) return html('予約サーバーに繋がりません', `自宅の予約サーバー(PC)が起動していないようです。<br><a class="btn" href="${SITE_URL}">予約サイトを開く</a>`, 503);

  return proxyToServer(request, `${registered}${p}${url.search}`);
}

// PC(トンネル越し)へ中継する。Cloudflare Tunnel の一時エラー(1033 = HTTP 530 など)は少し待ってやり直す。
// WebSocket(noVNC)は Upgrade をそのまま渡し、返ってきた 101 応答を返せば双方向に流れる
async function proxyToServer(request: Request, target: string): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('cf-connecting-ip');
  const isWs = (request.headers.get('upgrade') || '').toLowerCase() === 'websocket';
  const init: RequestInit = { method: request.method, headers, redirect: 'manual' };
  if (!isWs && request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;
  let last: Response | undefined;
  for (let n = 1; n <= PROXY_RETRIES; n++) {
    try {
      const res = await fetch(target, init);
      // 530/502/503/504 はトンネル側の一時エラーの可能性が高いのでやり直す(WebSocket は 101 以外をやり直す)
      const transient = isWs ? res.status !== 101 : [502, 503, 504, 530].includes(res.status);
      if (!transient) return res;
      last = res;
    } catch (e) {
      last = new Response(`中継に失敗: ${errorMessage(e)}`, { status: 502 });
    }
    if (n < PROXY_RETRIES) await new Promise((r) => setTimeout(r, PROXY_RETRY_MS));
  }
  console.warn(`PC への中継が ${PROXY_RETRIES} 回とも失敗: ${new URL(target).pathname}`);
  // 登録は消さない。以前はここで KV を消していたが、自宅回線の数秒の瞬断でも消えてしまい、
  // 直後の予約まで「繋がりません」になっていた(2026-09-13)。URL が本当に死んでいれば 5 分の TTL で自然に消え、
  // PC 側の registrar が生きていれば 2 分以内に新しい URL で上書きされる
  if (isWs && last) return last; // last は必ず入っている(1 回以上試すため。&& last は型のため)
  return html(
    '予約サーバーに繋がりませんでした',
    '自宅の予約サーバーへの中継が一時的に失敗しました。数秒待ってから、ブラウザで再読み込みしてください(処理は裏で続いています)。',
    503
  );
}

// ---- 予約開始(LINE の postback ボタン / 古い URL ボタン) ----
// PC の /book を叩いて予約フローを始める。PC は JSON で答える(server/server.ts):
//   202 started / 200 already(同じ枠が成立済み) / 409 busy(別の枠を処理中) / 400 no_person / 403 invalid
// ここでの結果コード:
//   started  … 始めた(結果は PC が LINE にカードで push する)
//   already  … 同じ枠の予約が既に成立している
//   busy     … 別の枠を処理中
//   invalid  … 署名不正・期限切れ・予約者なし
//   offline  … PC の URL が未登録、または中継が全部失敗
//   error    … PC がそれ以外を返した
export const BOOK_POSTBACK_PREFIX = 'book|';

export async function startBooking(env: Env, token: string): Promise<BookStartResult> {
  const payload = await verifyBookingToken(token, env.BOOKING_SIGNING_SECRET);
  if (!payload) return { status: 'invalid' };
  const registered = await kvOf(env).get(KV_KEY);
  if (!registered) return { status: 'offline', payload };
  const target = `${registered}/book?token=${encodeURIComponent(token)}`;
  let last: Response | null = null;
  for (let n = 1; n <= PROXY_RETRIES; n++) {
    try {
      last = await fetch(target, { method: 'GET', signal: AbortSignal.timeout(10000) });
      if (![502, 503, 504, 530].includes(last.status)) break;
    } catch {
      last = null;
    }
    if (n < PROXY_RETRIES) await new Promise((r) => setTimeout(r, PROXY_RETRY_MS));
  }
  if (!last || [502, 503, 504, 530].includes(last.status)) {
    console.warn('予約開始の中継が全部失敗');
    return { status: 'offline', payload };
  }
  const body: unknown = await last.json().catch(() => ({}));
  if (last.status === 202) return { status: 'started', payload };
  if (last.status === 200 && prop(body, 'status') === 'already') return { status: 'already', payload };
  if (last.status === 409) return { status: 'busy', payload };
  if (last.status === 400 || last.status === 403) return { status: 'invalid', payload };
  console.warn(`予約開始: PC が HTTP ${last.status} ${str(prop(body, 'status') || '')} を返した`);
  return { status: 'error', payload };
}

// 予約ボタンへの返信文(postback の reply と、ブラウザ向け画面で共用)
export const MSG_BOOK: Record<BookStatus, (who: string, slot: string) => string> = {
  started: (who, slot) => `🎾 受け付けたッポ\n${who}: ${slot}\n自動で予約を進めているッポ(1分ほど)。結果はこのグループにカードで届くッポ。ロボット確認が必要になったときもカードで知らせるッポ。`,
  already: (who, slot) => `この枠(${slot})は ${who} でもう予約が成立しているッポ。「よやく」で確認してほしいクル`,
  busy: () => 'いま別の予約を処理中だッポ。1〜2分待ってから、もう一度ボタンを押してほしいクル',
  offline: () => '予約サーバーに繋がらなかったッポ… 1〜2分後にもう一度押してほしいクル。何度も続くときは自宅のサーバーか回線が止まっているッポ(止まっていれば「⚠️」の知らせも届くッポ)。急ぐときは予約サイトで手動で予約してほしいクル',
  invalid: () => 'このボタンは期限切れか無効だッポ。新しい通知のボタンから押してほしいクル',
  error: () => '予約サーバーがエラーを返したッポ。少し待ってもう一度押してほしいクル',
};
export function bookSlotText(p: BookingPayload): string {
  const [y, m, d] = str(p.date).split('-').map(Number);
  // 欠けた部分は NaN として計算する(JavaScript が undefined を数値にしたときと同じ結果)
  const dow = '日月火水木金土'[new Date(Date.UTC(y ?? NaN, (m ?? NaN) - 1, d ?? NaN)).getUTCDay()];
  const park = str(p.park);
  return `${m}/${d}(${dow}) ${str(p.startHour)}:00-${Number(p.startHour) + 2}:00 ${PARK_NAMES[park] || park}`;
}

// Pi から返ってきた返信の中身({ text, flex? })を確かめる。文面が無ければ使えない。カードの形が違えば文面だけを使う
function readReply(v: unknown): Reply | undefined {
  if (!isRecord(v) || typeof v.text !== 'string') return undefined;
  if (v.flex === undefined || v.flex === null) return { text: v.text };
  return isFlexMessage(v.flex) ? { text: v.text, flex: v.flex } : { text: v.text };
}

// ---- LINE の取消「はい」を Pi に頼む(2026-11-24) ----
// webhook は waitUntil の 30 秒で打ち切られ、都サイトが混む夜は取消が終わらない。Pi(時間の上限なし)に POST /cancel で頼み、
// Pi は waitMs まで待って { status: 'done', reply } か { status: 'pending' }(続けて、終わったら Pi が結果カードを push)を返す。
// 戻り値: { status: 'done', reply } | { status: 'pending' } | { status: 'lost' }(頼んだが返事が無い。Pi が受け取ったか不明)
//        | { status: 'offline' }(Pi に届いていない。呼び出し側がその場で取り消す)
// Pi は同じ data の依頼をまとめる(「はい」の連打や、ここでのやり直しで二重に取り消さない)
export const PI_CANCEL_WAIT_MS = 20000;
export function relayCancelToPi(env: Env, data: string, opts: { waitMs?: number | undefined; fetchFn?: typeof fetch | undefined } = {}): Promise<CancelRelayResult> {
  return relayToPi(env, '/cancel', data, opts);
}

// ---- 「よやく」を Pi に頼む(2026-12-08) ----
// 取消と同じ理由(都サイトが遅いと 30 秒枠の中で一覧を取りきれない)。Pi の POST /reservations { data: 依頼ごとの印, waitMs } に回し、
// Pi は Worker の /auto/reservations-line(30 秒の上限が無い)で一覧を最後まで取る。waitMs で終われば { status: 'done', reply }、
// 終わらなければ { status: 'pending' }(取れたら Pi が一覧を push)。data は依頼ごとに変える(ここでのやり直しだけを Pi が 1 件にまとめる)
export function relayReservationsToPi(env: Env, data: string, opts: { waitMs?: number | undefined; fetchFn?: typeof fetch | undefined } = {}): Promise<CancelRelayResult> {
  return relayToPi(env, '/reservations', data, opts);
}

// ---- GODAI のお休み「はい」を Pi に頼む(2026-12-11) ----
// Worker からは GODAI に入れないので、登録は Pi がする。POST /godai-rest { data: 「はい」の postback data, waitMs }。
// offline(Pi に届いていない)のときは登録されていない
export function relayRestToPi(env: Env, data: string, opts: { waitMs?: number | undefined; fetchFn?: typeof fetch | undefined } = {}): Promise<CancelRelayResult> {
  return relayToPi(env, '/godai-rest', data, opts);
}

async function relayToPi(env: Env, path: '/cancel' | '/reservations' | '/godai-rest', data: string, { waitMs = PI_CANCEL_WAIT_MS, fetchFn = fetch }: { waitMs?: number | undefined; fetchFn?: typeof fetch | undefined } = {}): Promise<CancelRelayResult> {
  const registered = await kvOf(env).get(KV_KEY);
  if (!registered || !env.BOOKING_SIGNING_SECRET) return { status: 'offline' };
  const body = JSON.stringify({ data, waitMs });
  const started = Date.now();
  for (let n = 1; n <= 3; n++) {
    let res: Response | null;
    try {
      const headers = { ...(await signAutoRequest(env.BOOKING_SIGNING_SECRET, { method: 'POST', path, body })), 'content-type': 'application/json' };
      res = await fetchFn(`${registered}${path}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(waitMs + 4000) });
    } catch (e) {
      // 待ちきれなかった = Pi には届いていた可能性が高い(取消ならその場で取り消すと二重になる)
      if (errorName(e) === 'TimeoutError' || errorName(e) === 'AbortError') return { status: 'lost' };
      res = null;
    }
    if (res && ![502, 503, 504, 530].includes(res.status)) {
      if (!res.ok) {
        console.warn(`[relay] Pi が ${path} に HTTP ${res.status} を返した(古い版で受け口が無い等)。その場で処理します`);
        return { status: 'offline' };
      }
      const json: unknown = await res.json().catch(() => ({}));
      if (prop(json, 'status') === 'done' && prop(json, 'reply')) {
        const reply = readReply(prop(json, 'reply'));
        return reply ? { status: 'done', reply } : { status: 'done' };
      }
      if (prop(json, 'status') === 'pending') return { status: 'pending' };
      return { status: 'lost' };
    }
    // トンネルの一時エラー(Pi に届いていない)。時間が残っていればやり直す
    if (Date.now() - started > 4000) break;
    await new Promise((r) => setTimeout(r, PROXY_RETRY_MS));
  }
  return { status: 'offline' };
}
