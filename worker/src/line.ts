// ============================================================
// LINE Messaging API まわりの共通処理(Webhook署名検証・イベント抽出・reply送信)
//
// Cloudflare Workers と Node(node --test)の両方で動くよう、Web標準API
// (crypto.subtle / fetch / TextEncoder / btoa)だけを使う。
// ============================================================

import { COMMAND_TEXT, withQuickReply } from './commands.ts';
import { isRecord, isUnknownArray, parseJson } from './guard.ts';
import type { LineError, Message, PostbackEvent, TextCommandEvent } from './types.ts';

const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';

// グループで受け付ける合言葉(前後の空白を除いた本文との完全一致)。定義は commands.ts
export { COMMAND_TEXT };

function toBase64(bytes: ArrayBuffer): string {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin);
}

// 文字列比較を長さに関係なく一定時間で行う(タイミング攻撃対策)
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

// リクエスト本文(生の文字列)を channel secret で HMAC-SHA256 → base64 にしたものが X-Line-Signature
export async function computeSignature(channelSecret: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(channelSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  return toBase64(mac);
}

// X-Line-Signature ヘッダーが本文と一致するか
export async function verifySignature(channelSecret: string, rawBody: string, signatureHeader: string | null | undefined): Promise<boolean> {
  if (!signatureHeader) return false;
  const expected = await computeSignature(channelSecret, rawBody);
  return safeEqual(expected, signatureHeader);
}

// Webhook本文(JSON文字列)から「対象グループで合言葉(texts のいずれか)と送られたテキストメッセージ」だけを返す。
// それ以外(参加イベント・他グループ・個人チャット・別の文言)は全て無視する。
// Webhook本文(JSON文字列)の events を取り出す。JSON として読めない・events が配列でないときは空
function webhookEvents(rawBody: string): unknown[] {
  let payload: unknown;
  try {
    payload = parseJson(rawBody);
  } catch {
    return [];
  }
  const events = isRecord(payload) ? payload.events : undefined;
  return isUnknownArray(events) ? events : [];
}

// グループからのイベントか(送り元が group で、groupId が文字列)
function isGroupSource(v: unknown): v is { type: 'group'; groupId: string } {
  return isRecord(v) && v.type === 'group' && typeof v.groupId === 'string';
}

// テキストメッセージのイベントか(返信用の replyToken つき)
function isTextCommandEvent(ev: unknown): ev is TextCommandEvent {
  return (
    isRecord(ev) &&
    ev.type === 'message' &&
    isRecord(ev.message) &&
    ev.message.type === 'text' &&
    typeof ev.message.text === 'string' &&
    isGroupSource(ev.source) &&
    typeof ev.replyToken === 'string'
  );
}

// ボタン(postback)のイベントか(返信用の replyToken つき)
function isPostbackEvent(ev: unknown): ev is PostbackEvent {
  return (
    isRecord(ev) &&
    ev.type === 'postback' &&
    isRecord(ev.postback) &&
    typeof ev.postback.data === 'string' &&
    isGroupSource(ev.source) &&
    typeof ev.replyToken === 'string'
  );
}

export function pickTextCommandEvents(rawBody: string, groupId: string | undefined, texts: string[]): TextCommandEvent[] {
  return webhookEvents(rawBody)
    .filter(isTextCommandEvent)
    .filter((ev) => ev.source.groupId === groupId && texts.includes(ev.message.text.trim()));
}

// 「よやく」だけ(フェーズ1.5)
export function pickCommandEvents(rawBody: string, groupId: string | undefined): TextCommandEvent[] {
  return pickTextCommandEvents(rawBody, groupId, [COMMAND_TEXT]);
}

// Webhook本文から「対象グループで押された postback(ボタン)」だけを返す(フェーズ1.6 キャンセル用)。
// data の中身の検証(署名・期限)は呼び出し側(cancel-token.ts)で行う
export function pickPostbackEvents(rawBody: string, groupId: string | undefined): PostbackEvent[] {
  return webhookEvents(rawBody)
    .filter(isPostbackEvent)
    .filter((ev) => ev.source.groupId === groupId);
}

// reply API でメッセージ(最大5件)を返す(replyToken は受信から1分以内・1回限り)。
// 失敗時は例外(呼び出し側でログに出して握りつぶす。LINEには200を返す必要があるため)。
// 例外には status を持たせ、400(メッセージ形式の不備)ならテキストで再送する判断に使う。
// 最後のメッセージにはクイックリプライ(合言葉のボタン列。commands.ts)を付けて送る
export async function replyMessages(accessToken: string | undefined, replyToken: string, messages: Message[]): Promise<void> {
  messages = withQuickReply(messages);
  const res = await fetch(LINE_REPLY_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ replyToken, messages }),
  });
  if (!res.ok) {
    const err: LineError = new Error(`LINE reply失敗: HTTP ${res.status} ${await res.text()}`);
    err.status = res.status;
    throw err;
  }
}

// テキスト1件を返す
export function replyText(accessToken: string | undefined, replyToken: string, text: string): Promise<void> {
  return replyMessages(accessToken, replyToken, [{ type: 'text', text }]);
}

// push API でメッセージ(最大5件)を送る(replyToken 不要。Cron からの監視通知などボットが自発的に送るとき)。
// reply と違い push は LINE の通数を消費する(グループ宛は 1 回で人数分)。例外には status を持たせ、
// 400(メッセージ形式の不備)ならテキストで送り直す判断に使う。最後のメッセージにはクイックリプライを付けて送る
export async function pushMessages(accessToken: string | undefined, to: string | undefined, messages: Message[]): Promise<void> {
  messages = withQuickReply(messages);
  const res = await fetch(LINE_PUSH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ to, messages }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const err: LineError = new Error(`LINE push失敗: HTTP ${res.status} ${await res.text()}`);
    err.status = res.status;
    throw err;
  }
}

// テキスト1件を送る
export function pushText(accessToken: string | undefined, to: string | undefined, text: string): Promise<void> {
  return pushMessages(accessToken, to, [{ type: 'text', text }]);
}
