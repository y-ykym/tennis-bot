#!/bin/bash
# ============================================================
# テニススクール(GODAI)の受講予定を Pi から手で 1 回取り、Worker へ届けて A の Google カレンダーに映す
# (普段は server が 3 時間おきに自動でやる。src/godai-sync.ts)。会員番号・パスワードはコンテナの .env にある。
#   ./godai-sync.sh --dry     受講予定と「カレンダーに何をするか」だけ表示(カレンダーには触らない。初回の確認に)
#   ./godai-sync.sh           実際に同期して結果(追加/更新/削除 の件数)を表示
# Mac から: ssh pi '~/tennis-bot/booking/pc/godai-sync.sh --dry'
# ============================================================
set -u
cd "$(dirname "$0")"
DRY=false
for a in "$@"; do
  case "$a" in
    --dry|--dry-run) DRY=true ;;
    *) echo "使い方: $0 [--dry]"; exit 2 ;;
  esac
done
docker compose exec -T -e SYNC_DRY="$DRY" booking node -e '
const { fetchGodaiLessons } = require("/app/lib/godai.ts");
const { sendGodaiLessons } = require("/app/lib/auto-client.ts");
const dryRun = process.env.SYNC_DRY === "true";
const base = (process.env.WORKER_URL || process.env.BOOKING_PUBLIC_URL || "").replace(/\/$/, "");
(async () => {
  if (!process.env.GODAI_USER_A || !process.env.GODAI_PASS_A) throw new Error(".env に GODAI_USER_A / GODAI_PASS_A がありません");
  const lessons = await fetchGodaiLessons({ user: process.env.GODAI_USER_A, password: process.env.GODAI_PASS_A }, { baseUrl: process.env.GODAI_BASE_URL || undefined, log: (m) => console.log("  " + m) });
  for (const l of lessons) console.log(`  ${l.date} ${l.start} ${l.name}(${l.mark} ${l.attending ? "受講" : "お休み"})`);
  console.log(JSON.stringify(await sendGodaiLessons(base, process.env.BOOKING_SIGNING_SECRET, "A", lessons, { dryRun }), null, 2));
})().catch((e) => { console.error("失敗:", e.message); process.exit(1); });
'
