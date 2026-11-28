// ============================================================
// 空き照会の所要を 1 時間ごとにまとめて記録する(2026-11-24)
//
// 照会の 1 回ごとの所要はサーバーのログにしか無く、ログは日数で消える。そのため「都サイトがいつから遅くなったか」を
// 後から調べられなかった(2026-11-24。7 日より前の照会の速さが分からなかった)。
// 照会ごとに 1 行だと 1 日 1,300 行になるので、1 時間ぶんをまとめた 1 行(1 日 24 行)を記録(auto-events.jsonl)に残す。
//
//   const stats = createPollStats({ emit })      emit(obj) は 1 時間ぶんが締まるたびに呼ばれる
//   stats.add({ at, ms, ok, partial, intervalMs }) 照会 1 回ぶん(at = 照会を始めた時刻 ms)
//   stats.flush()                                  途中の 1 時間ぶんを書き出す(停止時)
//
// emit に渡す中身(type は呼び出し側が poll_stats を付ける):
//   { hourAt: その 1 時間の始まり(ms。JST の正時と同じ), n: 照会の回数, ok: 成功, failed: 失敗, partial: 一部だけ取れた回,
//     medMs / p90Ms / maxMs: 成功した照会の所要(中央値・遅いほうの 1 割の境・最長), intervalSec: その時間に使った照会間隔(秒)の一覧 }
// ============================================================

const HOUR_MS = 3600000;

// 並べ替え済みの配列の中央値(偶数個は真ん中 2 つの平均)
export function median(sorted: number[]): number | null {
  const mid = Math.floor(sorted.length / 2);
  const a = sorted[mid];
  const b = sorted[mid - 1];
  if (a === undefined) return null; // 空の配列
  return sorted.length % 2 || b === undefined ? a : Math.round((b + a) / 2);
}

interface Bucket {
  hourAt: number;
  ms: number[];
  failed: number;
  partial: number;
  intervals: Set<number>;
}

export function createPollStats({ emit }: { emit: (stats: Record<string, unknown>) => void }) {
  let bucket: Bucket | null = null;
  const flush = (): void => {
    if (!bucket) return;
    const b = bucket;
    bucket = null;
    const v = b.ms.toSorted((x, y) => x - y);
    try {
      emit({
        hourAt: b.hourAt,
        n: v.length + b.failed,
        ok: v.length,
        failed: b.failed,
        partial: b.partial,
        medMs: median(v),
        p90Ms: v.length ? (v[Math.min(v.length - 1, Math.floor(v.length * 0.9))] ?? null) : null,
        maxMs: v.length ? (v[v.length - 1] ?? null) : null,
        intervalSec: [...b.intervals].toSorted((x, y) => x - y),
      });
    } catch {
      /* 記録の失敗で照会を止めない */
    }
  };
  return {
    add({ at, ms, ok = true, partial = false, intervalMs = null }: { at: number; ms?: number | null; ok?: boolean; partial?: boolean; intervalMs?: number | null }): void {
      const hourAt = Math.floor(at / HOUR_MS) * HOUR_MS;
      if (bucket && bucket.hourAt !== hourAt) flush();
      if (!bucket) bucket = { hourAt, ms: [], failed: 0, partial: 0, intervals: new Set() };
      if (ok && typeof ms === 'number' && Number.isFinite(ms)) bucket.ms.push(ms);
      else bucket.failed++;
      if (partial) bucket.partial++;
      if (typeof intervalMs === 'number' && Number.isFinite(intervalMs)) bucket.intervals.add(Math.round(intervalMs / 1000));
    },
    flush,
  };
}
