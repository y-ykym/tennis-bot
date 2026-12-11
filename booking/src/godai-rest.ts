// ============================================================
// LINE の「おやすみ」→「はい」を Pi が引き受け、テニススクール(GODAI)にお休みを登録する(2026-12-11)。
//
// なぜ Pi か: Worker(Cloudflare)からは GODAI の振替システムに入れない(godai-sync.ts と同じ理由)。
// Worker は「はい」の data を POST /godai-rest で渡してくる(通信ごとの署名は server.ts が確かめる)。
//
//   const run = createGodaiRest({ rest, resync, mode, log });
//   await run(data)  → { status, reply: { text } }   (cancel-relay.ts の runCancel にそのまま渡せる形)
//
//   rest(target, { dryRun }) … lib/godai.ts の requestGodaiRest(登録は 1 回だけ送る)
//   resync()                 … お休みにできたら、受講予定を取り直して Worker へ届ける(カレンダーの予定と LINE の一覧を直す)
//   mode                     … 'on'(登録する)/ 'dry'(確認画面まで進めて止める)/ 'off'(何もしない)。.env の GODAI_REST
//
// 同じ「はい」の連打は cancel-relay.ts が 1 件にまとめる。ここでは期限と締切をもう一度見る(Worker も見ている)
// ログに会員番号・パスワード・氏名は出さない(日時とコース名だけ)
// ============================================================
import { parseRestData, restClosed, restResultText, restSlotText } from '../../lib/godai-rest.ts';
import type { GodaiRestResult, GodaiRestTarget } from '../../lib/godai.ts';
import { errorMessage, prop } from './guard.ts';
import type { Log } from './types.ts';

export type GodaiRestMode = 'on' | 'dry' | 'off';
export interface GodaiRestReply {
  status: string;
  reply: { text: string } | null;
}

export function createGodaiRest({
  rest,
  resync = () => {},
  mode = 'on',
  log = () => {},
  now = Date.now,
}: {
  rest: (target: GodaiRestTarget, opts: { dryRun: boolean }) => Promise<GodaiRestResult>;
  resync?: () => unknown;
  mode?: GodaiRestMode;
  log?: Log;
  now?: () => number;
}) {
  return async function run(data: string): Promise<GodaiRestReply> {
    const token = parseRestData(data);
    // 形が違う・「はい」でない・期限切れは、何も送らない(Worker が先に確かめているので、ここに来るのは想定外)
    if (!token || token.kind !== 'y' || token.exp * 1000 < now()) {
      log('[お休み] 使えない依頼を断りました');
      return { status: 'invalid', reply: null };
    }
    const slot = restSlotText(token);
    const reply = (status: string): GodaiRestReply => ({ status, reply: { text: restResultText(status, token) } });
    if (mode === 'off') return reply('off');
    if (restClosed(token, now())) return reply('closed');
    let result: GodaiRestResult;
    try {
      result = await rest({ date: token.date, course: token.course, getudo: token.getudo }, { dryRun: mode === 'dry' });
    } catch (e) {
      if (prop(e, 'name') === 'GodaiAuthError') {
        log(`[お休み] ログインできませんでした: ${slot}`);
        return reply('auth');
      }
      // 登録を送る前の失敗(登録そのものの失敗は rest が unknown / failed で返す)
      log(`[お休み] 失敗: ${slot}: ${errorMessage(e)}`);
      return reply('failed');
    }
    log(`[お休み] ${result.status}: ${slot}`);
    if (result.status === 'done' || result.status === 'unknown') {
      // 返信を待たせない(取り直しは数秒かかる)
      void Promise.resolve()
        .then(resync)
        .catch((e: unknown) => log(`[お休み] 受講予定の取り直しに失敗: ${errorMessage(e)}`));
    }
    return reply(result.status);
  };
}
