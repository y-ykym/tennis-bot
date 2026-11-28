// ============================================================
// 予約実行の行列(フェーズ3)。ブラウザは 1 つしかないので予約は 1 件ずつ順に実行する。
//
//   const q = createBookingQueue({ log })
//   q.submit({ id, kind: 'manual'|'auto', run: () => Promise<result> }, { requeue })
//     → { status: 'started'|'queued'|'duplicate', promise }
//        started   すぐ実行を始めた(空いていた)
//        queued    いま別の予約を実行中なので待たせた(実行が終わると順に始まる)
//        duplicate 同じ id が実行中または待ち行列にある(二重投入しない)
//        promise   その予約の実行結果 { ok: true, result } | { ok: false, error }
//   q.current() / q.waiting() / q.isBusy() / q.has(id)
//
// 優先順位: 手動(LINE の予約ボタン = kind 'manual')は自動予約(kind 'auto')より先。
//   手動を submit すると、待っている自動予約の前に割り込む(実行中のものは中断しない。40〜90 秒で終わるのを待つ)
// ============================================================
import type { JobKind, JobOutcome, Log } from './types.ts';

// 行列に入れるもの(run の結果の型 R は入れる側が決める)
export interface JobInput<R> {
  id: string;
  kind?: JobKind | undefined;
  run: () => Promise<R> | R;
  meta?: unknown;
}
// 行列の中の 1 件
export interface QueueEntry {
  id: string;
  kind: JobKind;
  meta: unknown;
  queuedAt: number;
  startedAt?: number;
  run: () => Promise<void>; // 実行して、結果を submit の戻り値の promise に流す
}
export type SubmitResult<R> = { status: 'started' | 'queued'; promise: Promise<JobOutcome<R>> } | { status: 'duplicate'; promise: null };

export function createBookingQueue({ log = () => {} }: { log?: Log } = {}) {
  const waiting: QueueEntry[] = [];
  let current: QueueEntry | null = null;

  function has(id: string): boolean {
    return (current !== null && current.id === id) || waiting.some((j) => j.id === id);
  }

  function pump() {
    if (current || waiting.length === 0) return;
    const job = waiting.shift();
    if (!job) return;
    current = job;
    job.startedAt = Date.now();
    log(`行列: 実行開始 ${job.kind} ${job.id}(待ち ${waiting.length} 件)`);
    void job.run().finally(() => {
      current = null;
      pump();
    });
  }

  // requeue: true は「実行中の自分を行列の後ろへ入れ直す」用(auto-runner の error の枠。2026-11-22)。実行中の同じ id は重複とみなさない
  function submit<R>(job: JobInput<R>, { requeue = false }: { requeue?: boolean } = {}): SubmitResult<R> {
    if (!job || !job.id || typeof job.run !== 'function') throw new Error('job には id と run が必要です');
    if (requeue ? waiting.some((j) => j.id === job.id) : has(job.id)) return { status: 'duplicate', promise: null };
    // 実行結果は promise に { ok, result } か { ok: false, error } で流す(run が例外でも promise は reject しない)
    let resolve: (outcome: JobOutcome<R>) => void = () => {};
    const promise = new Promise<JobOutcome<R>>((res) => {
      resolve = res;
    });
    const run = (): Promise<void> =>
      Promise.resolve()
        .then(() => job.run())
        .then(
          (result) => resolve({ ok: true, result }),
          (error: unknown) => resolve({ ok: false, error })
        );
    const entry: QueueEntry = { id: job.id, kind: job.kind === 'manual' ? 'manual' : 'auto', run, meta: job.meta || null, queuedAt: Date.now() };
    if (entry.kind === 'manual') {
      // 待っている自動予約の前、既に待っている手動の後ろに入れる
      const firstAuto = waiting.findIndex((j) => j.kind === 'auto');
      if (firstAuto < 0) waiting.push(entry);
      else waiting.splice(firstAuto, 0, entry);
    } else {
      waiting.push(entry);
    }
    const willStart = !current;
    pump();
    return { status: willStart ? 'started' : 'queued', promise };
  }

  return {
    submit,
    has,
    current: () => current,
    waiting: () => [...waiting],
    isBusy: () => !!current,
  };
}
