// ============================================================
// push の送信記録(2026-11-23 追加)
//
// Worker が LINE に push を送るたびに「いつ・どの機能が・何を」を KV に 1 行残す。
// 通数(push だけが課金対象。グループ宛は 1 回で人数分)がどの知らせで減っているかを、月ごとに数えられるようにするため。
// それまでは Worker 側の送信がどこにも残らず、2026-11 は 142 通のうち約 46 通の種類が分からなかった。
//
//   保存先: KV の push_log_YYYY-MM(日本時間の月ごと)。{ month, entries: [{ at, kind, note }] }。100 日で消える
//   kind:   monitor(監視・通数の知らせ) / penalty(ペナルティ予告) / event(「いべんと」通知) / calendar(カレンダー同期の警告)
//   note:   送った文面の先頭(テキストは本文、カードは altText)。どの知らせだったかの見分け用
//   見るとき: npx wrangler kv key get push_log_2026-11 --binding BOOKING_KV --remote
//   書き込みは push 1 回につき 1 回(月 30〜40 回ほど。KV の 1,000 回/日には響かない)。
//   記録に失敗しても送信は成功のまま進める(記録のために知らせを落とさない)。
//   Pi(成立カードなど)と GitHub Actions(空き通知)は Worker を通さず送るので、ここには載らない(それぞれのログにある)。
// ============================================================

import { errorMessage, isRecord, isUnknownArray, parseJson, str } from './guard.ts';
import type { Env, PushFn } from './types.ts';

// KV に置く 1 か月ぶんの記録。entries の中身は読まずに足すだけなので確かめない
interface PushLog {
  month?: unknown;
  entries: unknown[];
}

function isPushLog(v: unknown): v is PushLog {
  return isRecord(v) && isUnknownArray(v.entries);
}

export const PUSH_LOG_PREFIX = 'push_log_';
const PUSH_LOG_TTL_SEC = 100 * 24 * 3600;
const NOTE_MAX = 30;

// 日本時間の 'YYYY-MM'
export function jstMonth(now: number): string {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 7);
}

// 送った中身(文字列、またはメッセージの配列)から見分け用の短い文面を作る
export function pushNote(payload: unknown): string {
  const first: unknown = isUnknownArray(payload) ? payload[0] : payload;
  const text = typeof first === 'string' ? first : isRecord(first) ? first.altText || first.text || first.type || '' : '';
  return str(text).replace(/\s+/g, ' ').slice(0, NOTE_MAX);
}

export async function recordPush(env: Env | null | undefined, kind: string, payload: unknown, now: number = Date.now()): Promise<void> {
  try {
    if (!env?.BOOKING_KV) return;
    const key = PUSH_LOG_PREFIX + jstMonth(now);
    const cur = parseJson((await env.BOOKING_KV.get(key)) || 'null') || { month: jstMonth(now), entries: [] };
    if (!isPushLog(cur)) throw new Error('KV の送信記録の形が違います');
    cur.entries.push({ at: now, kind, note: pushNote(payload) });
    await env.BOOKING_KV.put(key, JSON.stringify(cur), { expirationTtl: PUSH_LOG_TTL_SEC });
  } catch (e) {
    console.error(`[push-log] 送信の記録に失敗(送信は済み): ${errorMessage(e)}`);
  }
}

// push 関数(accessToken, to, payload)を包み、送信に成功したら記録する。送信の例外はそのまま投げる
export function withPushLog<P>(env: Env | null | undefined, kind: string, push: PushFn<P>, now: () => number = () => Date.now()): PushFn<P> {
  return async (accessToken, to, payload) => {
    const res = await push(accessToken, to, payload);
    await recordPush(env, kind, payload, now());
    return res;
  };
}
