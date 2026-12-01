// ============================================================
// フェーズ3 自動予約の記録(照会間隔の調整に使う。2026-10-11)
//   1 行 1 件の JSON(JSONL)を /var/lib/booking/auto-events.jsonl に追記する(docker volume。コンテナを作り直しても消えない)。
//   docker のログは作り直しで消えるため、「枠がいつ出て・いつ消えて・どう扱ったか」をここに残す。
//   集計は booking/pc/auto-stats.sh(Pi 上で python3)。
//
//   種類(type)と主な項目(すべて at = 記録時刻 ms):
//     appeared    新しく出た監視対象の枠 { key, facility, date, time, intervalMs(その時刻の照会間隔) }
//     gone        見えていた枠が消えた   { key, facility, date, time, firstSeenAt, sinceBaseline, attempt(その枠の試行状態) }
//     skipped     振り分けで見送り       { key, kind, reason }
//     queued      予約の行列へ           { key, person }
//     dry_run     予約するはずだった     { key, person }(dry-run か LINE で停止中)
//     result      予約の実行の結果       { key, status, person, message, elapsedMs?, diag? }(success / taken / capped / conflict / skipped_* / error …)
//                 diag(2026-10-25 から): { path: 'fast'|'ui', warm: 先に起こしたブラウザを使ったか, elapsedMs, topSkipped, skipped: ['ログイン画面','検索'],
//                   selectedAtMs, confirmAtMs, steps?(2026-11-24 から。枠選択までの通信ごとの所要 ms: loginPage・login・search・week・select・list), firstError?: 高速経路が error でやり直したときの理由, firstMs? }
//                 diag(2026-11-24 から追加): warmAgeSec(先に起こしてから使うまでの秒)・sessionSearchedPark(そのブラウザ自身がその公園を検索済みだったか)・
//                   topAtMs・failedAtMs(枠選択までに失敗した時点)・filledAtMs(確認画面で人数を入れ終えた)・recaptchaReadyAtMs・applyAtMs(「予約」を押した)・
//                   respondedAtMs(その応答が返った)・listAfterMs(成立後の一覧確認)・logoutMs・totalMs(ブラウザを閉じるまでの全体)。どれも開始からの ms か所要 ms
//                 diag(2026-12-01 から追加): confirmJs { started, used, failed, readyMs }(確認画面の JS の同時取り寄せ。src/confirm-scripts.ts)
//                 t(2026-11-24 から): { seenAt: 見つけた照会の開始, pollMs: その照会の所要, queuedAt: 行列へ, runAt: 行列から出た, bookAt: 予約の実行開始,
//                   endAt: 結果, sitePollMs: 結果の時点の直近の照会の所要(都サイトの速さの目安) }
//     notified    成立カードを送り終えた { key, ms(結果からの所要。乗り換えの取消などの後片付け込み), swapped? }(2026-11-24 から)
//     poll_failed 空き照会の失敗         { consecutive, message }
//     poll_stats  照会の 1 時間ぶんのまとめ { hourAt, n, ok, failed, partial, medMs, p90Ms, maxMs, intervalSec }(2026-11-24 から。src/poll-stats.ts)
//     boot        起動                   { code: コードの印, config: 動きを切り替える設定, poll: 照会間隔の表 }(2026-11-24 から。src/boot-info.ts。版の境目)
//   量の目安: 1 日 40〜90 行(照会は 1 時間ごとのまとめだけ)
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, parseJson } from './guard.ts';
import type { EventLog, Log } from './types.ts';

export function createEventLog({ file, log = () => {} }: { file: string; log?: Log }): EventLog & { file: string } {
  let warned = false;
  return {
    file,
    append(obj: Record<string, unknown>) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify(obj)}\n`);
      } catch (e) {
        if (!warned) {
          warned = true;
          log(`[auto] 記録ファイルに書けません(${file}): ${errorMessage(e)}`);
        }
      }
    },
  };
}

// テスト・集計用: ファイルを読んで配列で返す(壊れた行は飛ばす)
export function readEvents(file: string): unknown[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(parseJson(line));
    } catch {
      /* 途中で切れた行など */
    }
  }
  return out;
}
