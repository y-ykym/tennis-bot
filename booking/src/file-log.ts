// ============================================================
// サーバーのログを日付ごとのファイルにも残す(2026-10-25)
//
// docker のログ(json-file)はコンテナを作り直すと消え、予約の試行の原因が追えなかった(10/25 に 2 回)。
// ここで /var/lib/booking/logs/server-YYYY-MM-DD.log(JST の日付。volume なので作り直しても残る)に追記し、keepDays 日より古いものは消す(server.ts は LOG_KEEP_DAYS = 既定 30 日を渡す。2026-11-24 に 7 → 30)。
// 量の目安: 照会 1 行/分 + 予約の行 ≈ 2,000 行・300 KB/日(30 日で 約 9 MB)
//
//   const fileLog = createFileLog({ dir, keepDays = 7, now, log })
//   fileLog.write(line)   1 行追記(改行は付ける)。書けなくても例外は出さない(最初の 1 回だけ log に知らせる)
//   fileLog.close()
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from './guard.ts';
import type { Log } from './types.ts';

const jstDate = (ms: number) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

export function createFileLog({ dir, keepDays = 7, now = Date.now, log = () => {} }: { dir?: string; keepDays?: number; now?: () => number; log?: Log } = {}) {
  let currentDate: string | null = null;
  let fd: number | null = null;
  let warned = false;

  function prune(logDir: string): void {
    try {
      const cutoff = jstDate(now() - keepDays * 86400 * 1000);
      for (const f of fs.readdirSync(logDir)) {
        const date = f.match(/^server-(\d{4}-\d{2}-\d{2})\.log$/)?.[1];
        if (date !== undefined && date < cutoff) fs.rmSync(path.join(logDir, f), { force: true });
      }
    } catch {
      /* 消せなくても動作には影響しない */
    }
  }

  function open(logDir: string, date: string): void {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 無視 */
      }
      fd = null;
    }
    fs.mkdirSync(logDir, { recursive: true });
    fd = fs.openSync(path.join(logDir, `server-${date}.log`), 'a');
    currentDate = date;
    prune(logDir);
  }

  function write(line: string): void {
    if (!dir) return;
    try {
      const date = jstDate(now());
      if (date !== currentDate || fd === null) open(dir, date);
      if (fd !== null) fs.writeSync(fd, `${line}\n`);
    } catch (e) {
      if (!warned) {
        warned = true;
        log(`ログファイルに書けません(${dir}): ${errorMessage(e)}`);
      }
    }
  }

  function close(): void {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 無視 */
      }
      fd = null;
    }
  }

  return { write, close, currentFile: () => (currentDate && dir ? path.join(dir, `server-${currentDate}.log`) : null) };
}
