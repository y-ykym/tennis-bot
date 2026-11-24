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

const KEEP_MS = 10 * 60 * 1000;
const UNKNOWN_TEXT = 'キャンセルできませんでした。自宅のサーバーから取消を頼めず、結果がわかりません。少し待って「よやく」で確かめてください';

export function createCancelRelay({ runCancel, push, log = () => {}, now = Date.now, keepMs = KEEP_MS }) {
  const jobs = new Map();

  const prune = () => {
    for (const [k, j] of jobs) if (j.done && now() - j.doneAt > keepMs) jobs.delete(k);
  };

  const sendPush = (job) => {
    if (job.pushed || !job.reply) return;
    job.pushed = true;
    const messages = job.reply.flex ? [job.reply.flex] : [{ type: 'text', text: job.reply.text }];
    Promise.resolve(push(messages, '取消の結果カード')).catch((e) => log(`取消の結果カードを送れませんでした: ${e.message}`));
  };

  const start = (data) => {
    const job = { reply: null, done: false, doneAt: 0, pushWanted: false, pushed: false, promise: null };
    const started = now();
    job.promise = Promise.resolve()
      .then(() => runCancel(data))
      .then((r) => {
        job.status = r?.status ?? 'unknown';
        job.reply = r?.reply ?? null; // null = 署名不正など(何も送らない)
      })
      .catch((e) => {
        log(`取消の依頼に失敗: ${e.message}`);
        job.status = 'error';
        job.reply = { text: UNKNOWN_TEXT };
      })
      .finally(() => {
        job.done = true;
        job.doneAt = now();
        log(`取消: ${job.status}(${Math.round((now() - started) / 1000)} 秒)${job.pushWanted ? '。結果を LINE に送ります' : ''}`);
        if (job.pushWanted) sendPush(job);
      });
    jobs.set(data, job);
    return job;
  };

  return {
    async request(data, waitMs) {
      prune();
      const job = jobs.get(data) || start(data);
      let timer;
      await Promise.race([job.promise, new Promise((r) => (timer = setTimeout(r, Math.max(0, waitMs))))]);
      clearTimeout(timer);
      if (job.done) return job.reply ? { status: 'done', reply: job.reply } : { status: 'invalid' };
      job.pushWanted = true;
      return { status: 'pending' };
    },
    wantPush(data) {
      const job = jobs.get(data);
      if (!job) return;
      job.pushWanted = true;
      if (job.done) sendPush(job);
    },
    size: () => jobs.size,
  };
}
