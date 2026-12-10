// ============================================================
// フェーズ7 利用者カード: LINE で「うけつけ」と送ると、受付で見せる利用者カードを人ごとに返す
//
//   施設の受付でバーコードをスキャナに読ませる / 代理受付のときは利用者番号を読み上げる、という用途。
//   バーコードの中身は利用者番号 8 桁そのままで、毎回変わる値ではない(docs/site-notes.md 参照)。
//   利用者番号は既に Secrets(SITE_USER_A / SITE_USER_B)にあるので、
//   **予約サイトへのログインは一切しない**。Worker だけで組み立てるので返信は 1 秒以内に返る。
//
//   返信は **カードの画像を人数分** だけ(2026-09-18 本人希望)。Flex では予約サイトの
//   「利用者カード」モーダルを完全には再現できないため、モーダルそのものを画像にして返す。
//   カードの中身(番号・氏名・縞)は変わらないので、画像は一度作れば使い回せる:
//
//     scripts/make-card-image.mjs で PNG を作る → wrangler kv key put で KV に入れる
//       → GET /card/<A|B>.png?s=<署名> がそれを返す → LINE には image メッセージとして送る
//
//   KV に画像が無い人は、画像を送らずに利用者番号だけテキストで知らせる(受付で読み上げはできる)。
//   本名を含む画像はリポジトリに置かない(KV に置く)。
//
//   署名は既存の BOOKING_SIGNING_SECRET を使った HMAC の先頭 16 バイト。**期限は付けない**。
//   LINE のトーク履歴に残ったカードを後日そのまま見せられるようにするため(電波の悪い受付で効く)。
//   URL が漏れてもカードが見えるだけで、ログインにはパスワードが必要。利用者番号そのものは
//   受付で相手に見せる値なので、サイトのカード画面を見せるのと同じ range のリスクに留まる。
// ============================================================
// グループで受け付ける合言葉(定義は commands.ts。flex.ts にも同じ文字列を直書きしている。循環 import を避けるため)
import { CARD_COMMAND_TEXT } from './commands.ts';
import { errorMessage } from './guard.ts';
import type { Env, Message, Person, Reply } from './types.ts';

// カードを出す 1 人ぶん
interface Card {
  slot: Person;
  label: string;
  userId: string;
}

const isSlot = (v: unknown): v is Person => v === 'A' || v === 'B';
export { CARD_COMMAND_TEXT };

const CARD_PATH = /^\/card\/([AB])\.png$/;
const SIG_BYTES = 16;
// 画像は中身が変わらないので長くキャッシュさせる(LINE 側・端末側の再取得を防ぐ)
const CACHE_CONTROL = 'public, max-age=31536000, immutable';

// 人ごとのカード画像を置く KV のキー(make-card-image.mjs で作った PNG を wrangler kv key put で入れる)
export const KV_CARD_IMAGE = (slot: string): string => `card_image_${slot}`;

export const MSG_CARD_FAILED = '利用者カードを表示できなかったッポ…';
export const MSG_CARD_UNSET = '利用者番号が登録されていないッポ';
export const MSG_CARD_NO_IMAGE = 'カードの画像が登録されていないッポ(README のフェーズ7 を参照)';

const enc = new TextEncoder();

function b64u(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// 人(A/B)ごとの固定の署名。期限は入れない(上のコメント参照)
export async function signCardSlot(secret: string | undefined, slot: unknown): Promise<string> {
  if (!secret) throw new Error('署名鍵が未設定です');
  if (!isSlot(slot)) throw new Error('slot が不正です');
  return b64u((await hmac(secret, `card|${slot}`)).slice(0, SIG_BYTES));
}

export async function verifyCardSlot(secret: string | undefined, slot: unknown, sig: unknown): Promise<boolean> {
  if (!secret || !isSlot(slot) || typeof sig !== 'string') return false;
  return safeEqual(await signCardSlot(secret, slot), sig);
}

// Secrets から利用者カードを出せる人を組む。パスワードも氏名も要らない
// (サイトに行かないし、氏名は配る画像に写っているため)
export function configuredCards(env: Env): Card[] {
  const cards: Card[] = [
    { slot: 'A', label: env.LABEL_A || 'A', userId: String(env.SITE_USER_A ?? '') },
    { slot: 'B', label: env.LABEL_B || 'B', userId: String(env.SITE_USER_B ?? '') },
  ];
  return cards.filter((c) => {
    if (!c.userId) return false;
    // CODE128-C は偶数桁の数字しか入れられない(利用者番号は半角数字 8 桁)
    if (!/^\d+$/.test(c.userId) || c.userId.length % 2 !== 0) {
      console.error(`[card] ${c.slot} の利用者番号がバーコードにできない形式です(桁数・数字を確認してください)`);
      return false;
    }
    return true;
  });
}

// KV に画像が入っている人(値は取らず名前だけ見る。400KB の画像を毎回読まないため)。
// 読めなければ null = 分からない扱いにして、画像を送る側に倒す(一時的な失敗なら次の取得で直る)
async function slotsWithImage(env: Env): Promise<Set<string> | null> {
  if (!env.BOOKING_KV) return new Set();
  try {
    const { keys } = await env.BOOKING_KV.list({ prefix: KV_CARD_IMAGE('') });
    return new Set(keys.map((k) => k.name.slice(KV_CARD_IMAGE('').length)));
  } catch (e) {
    console.error(`[card] KV の一覧を取れませんでした: ${errorMessage(e)}`);
    return null;
  }
}

// 「うけつけ」への返信。origin は Worker 自身の URL(https://....workers.dev)。
// 返すのは **カード画像だけ**(人数分の image メッセージ)。文章は添えない(2026-09-18 本人希望)
export async function buildCardReply(env: Env, origin: string | null | undefined): Promise<Reply> {
  const cards = configuredCards(env);
  if (cards.length === 0) return { text: MSG_CARD_UNSET };
  // 画像を出せないときの逃げ道。番号が読めれば受付で読み上げられる
  const fallback = ['🎫 利用者カード', ...cards.map((c) => `${c.label} ${c.userId}`)].join('\n');
  if (!env.BOOKING_SIGNING_SECRET || !origin) {
    console.error('[card] BOOKING_SIGNING_SECRET か origin が無いため、画像なしで返します');
    return { text: fallback };
  }
  const ready = await slotsWithImage(env);
  const withImage = ready === null ? cards : cards.filter((c) => ready.has(c.slot));
  const without = ready === null ? [] : cards.filter((c) => !ready.has(c.slot));
  if (withImage.length === 0) {
    console.error('[card] KV にカード画像がありません');
    return { text: `${MSG_CARD_NO_IMAGE}\n${fallback}` };
  }
  const messages: Message[] = await Promise.all(
    withImage.map(async (c): Promise<Message> => {
      const url = `${origin}/card/${c.slot}.png?s=${await signCardSlot(env.BOOKING_SIGNING_SECRET, c.slot)}`;
      return { type: 'image', originalContentUrl: url, previewImageUrl: url };
    })
  );
  // 画像がまだ無い人は番号だけ知らせる(黙って居ないことにしない)
  if (without.length > 0) {
    console.error(`[card] カード画像が無い人がいます: ${without.map((c) => c.slot).join(', ')}`);
    messages.push({ type: 'text', text: `${MSG_CARD_NO_IMAGE}\n${without.map((c) => `${c.label} ${c.userId}`).join('\n')}` });
  }
  return { messages, text: fallback };
}

// GET /card/<A|B>.png?s=<署名> → バーコードの PNG。担当外のパスなら null(index.ts が次の処理に回す)
export async function handleCardImage(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const m = CARD_PATH.exec(url.pathname);
  if (!m) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
  const slot = m[1] ?? ''; // 一致したときは必ず A か B が入っている('' は型のためで、使われない)
  if (!(await verifyCardSlot(env.BOOKING_SIGNING_SECRET, slot, url.searchParams.get('s')))) {
    console.warn(`[card] 署名が合わないため拒否しました (${slot})`);
    return new Response('forbidden', { status: 403 });
  }
  const card = configuredCards(env).find((c) => c.slot === slot);
  if (!card) return new Response('not found', { status: 404 });
  const stored = await env.BOOKING_KV?.get(KV_CARD_IMAGE(slot), 'arrayBuffer').catch((e: unknown) => {
    console.error(`[card] KV からカード画像を読めませんでした (${slot}): ${errorMessage(e)}`);
    return null;
  });
  if (!stored) {
    console.error(`[card] カード画像が KV にありません (${slot})`);
    return new Response('not found', { status: 404 });
  }
  const png = new Uint8Array(stored);
  return new Response(request.method === 'HEAD' ? null : png, {
    status: 200,
    headers: { 'content-type': 'image/png', 'cache-control': CACHE_CONTROL, 'content-length': String(png.length) },
  });
}
