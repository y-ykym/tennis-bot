#!/bin/bash
# ============================================================
# テニススクール(GODAI)の「振替」を、確認画面まで進めて止める試験(登録はしない。受講予定も振替残も変わらない)。
# LINE の「ふりかえ」の見張りと同じコード(lib/godai.ts の requestGodaiTransfer)を dry-run で動かす。
#   ./godai-transfer-dry.sh              いま空いている枠の一覧だけ表示
#   ./godai-transfer-dry.sh 2026-12-25   その日の空いている枠(最初の 1 つ)で試す。結果が dry なら確認画面まで進めた
#   ./godai-transfer-dry.sh 2026-12-25 2026-12-16   お休みの分ではなく、12/16 に受ける回を振替元にして試す
# ============================================================
set -u
cd "$(dirname "$0")"
DATE="${1:-}"
SRC="${2:-}"
if [ -n "$DATE" ] && ! [[ "$DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then echo "使い方: $0 [YYYY-MM-DD] [振替元の回 YYYY-MM-DD]"; exit 2; fi
if [ -n "$SRC" ] && ! [[ "$SRC" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then echo "使い方: $0 [YYYY-MM-DD] [振替元の回 YYYY-MM-DD]"; exit 2; fi
docker compose exec -T -e MOVE_DATE="$DATE" -e MOVE_SRC="$SRC" booking node -e '
const { fetchGodaiVacancies, requestGodaiTransfer } = require("/app/lib/godai.ts");
(async () => {
  if (!process.env.GODAI_USER_A || !process.env.GODAI_PASS_A) throw new Error(".env に GODAI_USER_A / GODAI_PASS_A がありません");
  const cred = { user: process.env.GODAI_USER_A, password: process.env.GODAI_PASS_A };
  const opts = { baseUrl: process.env.GODAI_BASE_URL || undefined, log: (m) => console.log("  " + m) };
  const hold = {};
  const vacancies = await fetchGodaiVacancies(cred, { ...opts, hold });
  console.log("振替残回数:", hold.left === undefined ? "読めませんでした" : hold.left + " 回");
  for (const v of vacancies) console.log(`  ${v.date} ${v.start} ${v.name}(空き ${v.vacancy})`);
  if (!process.env.MOVE_DATE) return;
  const slot = vacancies.find((v) => v.date === process.env.MOVE_DATE);
  if (!slot) throw new Error(process.env.MOVE_DATE + " に空いている枠がありません");
  console.log(`対象: ${slot.date} ${slot.start} ${slot.name}`);
  const r = await requestGodaiTransfer(cred, slot, { ...opts, dryRun: true, ...(process.env.MOVE_SRC ? { source: process.env.MOVE_SRC } : {}) });
  console.log("結果:", JSON.stringify(r), r.status === "dry" ? "→ 確認画面まで進めました(登録していません)" : "");
})().catch((e) => { console.error("失敗:", e.message); process.exit(1); });
'
