// ============================================================
// フェーズ1.6 予約キャンセル: LINE の postback ボタンに載せる署名付きトークン
//
//   一覧カードの「キャンセル」ボタン(kind='c', 有効 60 分)と、確認カードの「はい」(kind='y', 有効 10 分)に使う。
//   LINE の postback data は 300 文字までなので、JSON ではなく '|' 区切りの短い形にする(約 80 文字):
//
//     c|A|2026000123|20260918|1700|1900|大島小松川公園|3|1757200000.<署名22文字>
//     ^  ^  予約番号   利用日    開始 終了  公園名        ^ 期限(unix秒)
//     種別 人(A/B/C)                                   ペナルティ日数(サイトの penaltyday)
//
//   署名は HMAC-SHA256(secret, 本文) の先頭 16 バイトを base64url にしたもの(22 文字)。
//   鍵は既存の BOOKING_SIGNING_SECRET を流用する。
//   検証で署名が合わなければ null(無視する)。署名は合うが期限切れなら payload に expired=true を付けて返す
//   (「時間切れです」と案内するため)。
// ============================================================

import type { AllowPerson } from './types.ts';

// トークンの中身。kind: 'c' = 一覧カードの「キャンセル」、'y' = 確認カードの「はい」
export interface CancelTokenInput {
  kind: 'c' | 'y';
  person: AllowPerson;
  id: string; // 予約番号
  date: string; // "YYYY-MM-DD"
  start: string; // "HH:MM"
  end: string; // "HH:MM"
  facility: string;
  penaltyDay?: number | string | null; // 一覧から取れなかったときは無い('' でもよい)
  exp: number; // 期限(unix 秒)
}

// 検証を通ったトークンの中身(期限切れなら expired: true)
export interface CancelTokenPayload {
  kind: 'c' | 'y';
  person: AllowPerson;
  id: string;
  date: string;
  start: string;
  end: string;
  facility: string;
  penaltyDay: number | null;
  exp: number;
  expired: boolean;
}

const isKind = (v: unknown): v is 'c' | 'y' => v === 'c' || v === 'y';
const isPerson = (v: unknown): v is AllowPerson => v === 'A' || v === 'B' || v === 'C';

const SEP = '|';
const SIG_BYTES = 16;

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

// 任意の本文に短い署名を付ける / 確かめる(GODAI のお休みボタンが使う。2026-12-11)。本文に '.' があってもよい(最後の '.' から後ろが署名)
export async function signShort(secret: string | undefined, body: string): Promise<string> {
  if (!secret) throw new Error('署名鍵が未設定です');
  return `${body}.${b64u((await hmac(secret, body)).slice(0, SIG_BYTES))}`;
}
export async function verifyShort(secret: string | undefined, data: unknown): Promise<string | null> {
  if (!secret || typeof data !== 'string') return null;
  const dot = data.lastIndexOf('.');
  if (dot < 0) return null;
  const body = data.slice(0, dot);
  return safeEqual(b64u((await hmac(secret, body)).slice(0, SIG_BYTES)), data.slice(dot + 1)) ? body : null;
}

const compact = (s: string): string => String(s).replace(/[-:]/g, ''); // "2026-09-18" → "20260918", "17:00" → "1700"
const expandDate = (s: string): string => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const expandTime = (s: string): string => `${s.slice(0, 2)}:${s.slice(2, 4)}`;

// payload = { kind:'c'|'y', person:'A'|'B'|'C', id, date:'YYYY-MM-DD', start:'HH:MM', end:'HH:MM', facility, penaltyDay, exp(unix秒) }
export async function signCancelToken(secret: string | undefined, payload: CancelTokenInput): Promise<string> {
  if (!secret) throw new Error('署名鍵が未設定です');
  const { kind, person, id, date, start, end, facility, penaltyDay, exp } = payload;
  if (!isKind(kind)) throw new Error('kind が不正です');
  if (!isPerson(person)) throw new Error('person が不正です');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) {
    throw new Error('日付・時刻の形式が不正です');
  }
  const fields = [kind, person, id, compact(date), compact(start), compact(end), facility, String(penaltyDay ?? ''), String(exp)];
  if (fields.some((f) => f.includes(SEP) || f.includes('.'))) throw new Error('トークンに使えない文字が含まれています');
  // penaltyDay(7番目)だけは空を許す(一覧から取れなかったとき)。それ以外は必須
  if (fields.some((f, i) => i !== 7 && f === '')) throw new Error('トークンに必須の値が欠けています');
  const body = fields.join(SEP);
  const sig = b64u((await hmac(secret, body)).slice(0, SIG_BYTES));
  const token = `${body}.${sig}`;
  if (token.length > 300) throw new Error('トークンが長すぎます');
  return token;
}

// 戻り値: 署名不正・形式不正 → null。正しければ payload(期限切れなら expired: true)
export async function verifyCancelToken(secret: string | undefined, token: unknown, now: number = Date.now()): Promise<CancelTokenPayload | null> {
  if (!secret || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = b64u((await hmac(secret, body)).slice(0, SIG_BYTES));
  if (!safeEqual(expected, sig)) return null;
  const f = body.split(SEP);
  const [kind, person, id, date, start, end, facility, penaltyDay, exp] = f;
  if (f.length !== 9) return null;
  // 9 個あることは上で見たが、型の上でも「全部ある」と分かるようにここで確かめる
  if (kind === undefined || person === undefined || id === undefined || date === undefined || start === undefined || end === undefined) return null;
  if (facility === undefined || penaltyDay === undefined || exp === undefined) return null;
  if (!isKind(kind) || !isPerson(person)) return null;
  if (!/^\d{8}$/.test(date) || !/^\d{4}$/.test(start) || !/^\d{4}$/.test(end) || !/^\d+$/.test(exp)) return null;
  return {
    kind,
    person,
    id,
    date: expandDate(date),
    start: expandTime(start),
    end: expandTime(end),
    facility,
    penaltyDay: penaltyDay === '' ? null : Number(penaltyDay),
    exp: Number(exp),
    expired: Number(exp) * 1000 < now,
  };
}

// サイトの取消ボタン(prwha1000.js の rsvcancel)と同じ判定: 利用日 <= 今日 + penaltyday 日 ならペナルティ対象。
// 日付だけで比較する(時刻は見ない)。today は JST の "YYYY-MM-DD"
export function penaltyApplies(dateIso: string | null | undefined, penaltyDay: number | string | null | undefined, todayIso: string | null | undefined): boolean {
  if (!dateIso || penaltyDay == null || !todayIso) return false;
  const toUtc = (iso: string): number => {
    const [y = NaN, m = NaN, d = NaN] = iso.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  const limit = toUtc(todayIso) + Number(penaltyDay) * 86400000;
  return toUtc(dateIso) <= limit;
}
