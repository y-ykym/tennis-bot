// ============================================================
// LINE の取消「はい」を Pi が引き受ける(2026-11-24)。
//
// Worker の webhook は waitUntil の 30 秒で打ち切られるため、都サイトが混む夜(1 通信 5〜10 秒)は取消が終わらず、
// 「キャンセルできませんでした」と返したのに実際は取消されている、ということが起きた(2026-11-24 23:42)。
// そこで Worker は「はい」を Pi の POST /cancel に回し、Pi は Worker の /auto/cancel-line(普通のリクエストなので
// 30 秒の上限が無い)を呼んで最後まで待つ。
//
//   const relay = createCancelRelay({ runCancel: (data) => Promise<{ status, reply }>, push: (messages, what) => Promise, log })
//   await relay.request(data, waitMs)  … waitMs まで待って、終わっていれば { status: 'done', reply }(Worker が返信に使う)。
//                                        終わっていなければ { status: 'pending' } を返し、終わったら結果カードを push する
//   relay.wantPush(data)               … Worker との通信が切れた(返事を受け取ってもらえない)とき、結果を push に切り替える
//
// 同じ data(同じ「はい」)の依頼は 1 件にまとめる(連打や Worker のやり直しで二重に取り消さない)。終わった依頼は 10 分覚えておく
// ============================================================
import { errorMessage } from './guard.ts';
import type { Log, TimerHandle } from './types.ts';

// 取消の結果として LINE に返すもの { text, flex? }(Worker が作る。中身はそのまま Worker か LINE へ渡す)
export type CancelReply = Record<string, unknown>;
export type CancelRelayResult = { status: 'done'; reply: CancelReply } | { status: 'invalid' } | { status: 'pending' };
interface Job {
  reply: CancelReply | null;
  status?: string;
  done: boolean;
  doneAt: number;
  pushWanted: boolean;
  pushed: boolean;
  promise: Promise<void>;
}

const KEEP_MS = 10 * 60 * 1000;
const UNKNOWN_TEXT = 'キャンセルできなかったッポ… 自宅のサーバーから取消を頼めず、結果がわからないッポ… 少し待って「よやく」で確かめてほしいクル';
// 「よやく」(2026-12-08)も同じ仕組みで引き受ける。そのときの名前と、頼めなかったときの文面は呼び出し側が渡す

export function createCancelRelay({
  runCancel,
  push,
  log = () => {},
  now = Date.now,
  keepMs = KEEP_MS,
  name = '取消',
  pushWhat = '取消の結果カード',
  failText = UNKNOWN_TEXT,
}: {
  runCancel: (data: string) => Promise<{ status?: string | null; reply?: CancelReply | null } | null | undefined>;
  push: (messages: unknown[], what: string) => unknown;
  log?: Log;
  now?: () => number;
  keepMs?: number;
  name?: string;
  pushWhat?: string;
  failText?: string;
}) {
  const jobs = new Map<string, Job>();

  const prune = () => {
    for (const [k, j] of jobs) if (j.done && now() - j.doneAt > keepMs) jobs.delete(k);
  };

  const sendPush = (job: Job): void => {
    if (job.pushed || !job.reply) return;
    job.pushed = true;
    const messages = job.reply.flex ? [job.reply.flex] : [{ type: 'text', text: job.reply.text }];
    Promise.resolve(push(messages, pushWhat)).catch((e: unknown) => log(`${pushWhat}を送れませんでした: ${errorMessage(e)}`));
  };

  const start = (data: string): Job => {
    const job: Job = { reply: null, done: false, doneAt: 0, pushWanted: false, pushed: false, promise: Promise.resolve() };
    const started = now();
    job.promise = Promise.resolve()
      .then(() => runCancel(data))
      .then((r) => {
        job.status = r?.status ?? 'unknown';
        job.reply = r?.reply ?? null; // null = 署名不正など(何も送らない)
      })
      .catch((e: unknown) => {
        log(`${name}の依頼に失敗: ${errorMessage(e)}`);
        job.status = 'error';
        job.reply = { text: failText };
      })
      .finally(() => {
        job.done = true;
        job.doneAt = now();
        log(`${name}: ${job.status}(${Math.round((now() - started) / 1000)} 秒)${job.pushWanted ? '。結果を LINE に送ります' : ''}`);
        if (job.pushWanted) sendPush(job);
      });
    jobs.set(data, job);
    return job;
  };

  return {
    async request(data: string, waitMs: number): Promise<CancelRelayResult> {
      prune();
      const job = jobs.get(data) || start(data);
      let timer: TimerHandle | undefined;
      await Promise.race([
        job.promise,
        new Promise<void>((r) => {
          timer = setTimeout(r, Math.max(0, waitMs));
        }),
      ]);
      clearTimeout(timer);
      if (job.done) return job.reply ? { status: 'done', reply: job.reply } : { status: 'invalid' };
      job.pushWanted = true;
      return { status: 'pending' };
    },
    wantPush(data: string): void {
      const job = jobs.get(data);
      if (!job) return;
      job.pushWanted = true;
      if (job.done) sendPush(job);
    },
    size: () => jobs.size,
  };
}
