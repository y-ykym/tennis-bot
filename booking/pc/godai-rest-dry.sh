#!/bin/bash
# ============================================================
# テニススクール(GODAI)の「お休み」を、確認画面まで進めて止める試験(登録はしない。受講予定は変わらない)。
# LINE の「おやすみ」→「はい」と同じコード(lib/godai.ts の requestGodaiRest)を dry-run で動かす。
#   ./godai-rest-dry.sh 2026-12-23     その日の受講予定(○)で試す。結果が dry なら確認画面まで進めた
# Mac から: ssh pi '~/tennis-bot/booking/pc/godai-rest-dry.sh 2026-12-23'
# ============================================================
set -u
cd "$(dirname "$0")"
DATE="${1:-}"
if ! [[ "$DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then echo "使い方: $0 YYYY-MM-DD"; exit 2; fi
docker compose exec -T -e REST_DATE="$DATE" booking node -e '
const { fetchGodaiLessons, requestGodaiRest } = require("/app/lib/godai.ts");
(async () => {
  if (!process.env.GODAI_USER_A || !process.env.GODAI_PASS_A) throw new Error(".env に GODAI_USER_A / GODAI_PASS_A がありません");
  const cred = { user: process.env.GODAI_USER_A, password: process.env.GODAI_PASS_A };
  const opts = { baseUrl: process.env.GODAI_BASE_URL || undefined, log: (m) => console.log("  " + m) };
  const lesson = (await fetchGodaiLessons(cred, opts)).find((l) => l.date === process.env.REST_DATE);
  if (!lesson) throw new Error(process.env.REST_DATE + " の受講予定がありません");
  console.log(`対象: ${lesson.date} ${lesson.start} ${lesson.name}(${lesson.mark})`);
  const r = await requestGodaiRest(cred, lesson, { ...opts, dryRun: true });
  console.log("結果:", JSON.stringify(r), r.status === "dry" ? "→ 確認画面まで進めました(登録していません)" : "");
})().catch((e) => { console.error("失敗:", e.message); process.exit(1); });
'
