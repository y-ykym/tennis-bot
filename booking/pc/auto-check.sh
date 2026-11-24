#!/bin/bash
# ============================================================
# フェーズ3 自動予約が「いま動いているか」を Pi 上でまとめて確認する。
#   ./auto-check.sh            判定・直近の照会・自動予約した枠・直近 2 日の試行・24 時間の振り分けログ
#   ./auto-check.sh --raw      上記に加えて /auto/status と auto-state.json をそのまま出す
# Mac から: ssh pi '~/tennis-court-monitor/booking/pc/auto-check.sh'
# 判定の目安: mode=on・LINE のスイッチ ON・最後の照会が 5 分以内 なら「動いている」
# (Pi に jq は無いので JSON は python3 で読む)
# ============================================================
set -u
cd "$(dirname "$0")"
WORKER_URL=$(grep -E '^WORKER_URL=' .env 2>/dev/null | cut -d= -f2- || true)
if [ -z "$WORKER_URL" ]; then echo "WORKER_URL が .env に無い(Worker の確認は飛ばす)"; fi
hr() { printf '\n\033[1;36m-- %s\033[0m\n' "$*"; }

echo "確認時刻: $(date '+%Y-%m-%d %H:%M:%S %Z')"

hr "コンテナ"
docker compose ps --format 'table {{.Service}}\t{{.Status}}' 2>/dev/null || echo "compose が起動していない(docker compose up -d)"
echo "Pi の .env: AUTO_BOOKING=$(grep -E '^AUTO_BOOKING=' .env 2>/dev/null | cut -d= -f2- || echo '(未設定)')"
echo "Pi のコード: $(git -C .. log --oneline -1 2>/dev/null)"

hr "判定"
STATUS_JSON=$(curl -s -m 10 http://localhost:8080/auto/status)
if [ -z "$STATUS_JSON" ]; then
  echo "✖ 予約サーバーが応答しない(/auto/status)。docker compose logs booking を確認"
  exit 1
fi
STATE_JSON=$(docker compose exec -T booking cat /var/lib/booking/auto-state.json 2>/dev/null)
# 乗り換え(上位の公園を予約してから下位の予約を取消)の記録。試行の表に印を付けるのに使う(直近 500 行で足りる)
SWAP_JSONL=$(docker compose exec -T booking sh -c 'tail -500 /var/lib/booking/auto-events.jsonl 2>/dev/null | grep -E "\"type\":\"(upgraded|upgrade_cancel_failed)\""' 2>/dev/null)
export STATUS_JSON STATE_JSON SWAP_JSONL
python3 - <<'PY'
import json, os, time
from datetime import datetime

def jst(ms): return datetime.fromtimestamp(ms / 1000).strftime('%m/%d %H:%M') if ms else '不明'
now = time.time() * 1000
s = json.loads(os.environ['STATUS_JSON'])
mode, enabled, notify = s.get('mode'), s.get('enabled'), s.get('notifyEnabled')
started = s.get('startedAt') or 0
lc = s.get('lastCycle') or {}
last_at, last_ms, last_err = lc.get('at') or 0, lc.get('ms') or 0, lc.get('error')
fails = s.get('consecutiveFailures') or 0
ex = s.get('exclusions') or {}
q = s.get('queue') or {}
age_min = int((now - last_at) / 60000) if last_at else None
up_min = int((now - started) / 60000)

verdict = '✔ 動いている'
if mode != 'on': verdict = f'✖ 止まっている(mode={mode}。.env の AUTO_BOOKING を確認)'
elif not enabled: verdict = '⏸ LINE の「せってい」で OFF になっている(Pi は動いているが予約しない)'
elif not last_at: verdict = '… 起動直後(まだ初回の照会が終わっていない)' if up_min < 3 else f'✖ 起動から {up_min} 分たつのに照会が 1 度も終わっていない'
elif fails >= 3: verdict = f'⚠ 空き照会が連続 {fails} 回失敗中(照会の間隔を広げている。都サイトの「お知らせ」なら 3 分・それ以外は最大 15 分。1 回成功すれば通常に戻る)'
elif age_min >= 5: verdict = f'✖ 最後の照会が {age_min} 分前(5 分以上止まっている。ログを確認)'
print(verdict)
print(f"  mode={mode}  LINEスイッチ={'ON' if enabled else 'OFF'}  空き通知カード={'ON' if notify else 'OFF'}  起動 {jst(started)}({up_min} 分前)")
print(f"  最後の照会: {jst(last_at)}({age_min} 分前、所要 {int(last_ms/1000)} 秒)" + (f'  エラー: {last_err}' if last_err else ''))
print(f"  いま空いている監視対象: {len(s.get('targets') or [])} 件  除外一覧: 除外日 {ex.get('dates',0)}・除外枠 {ex.get('slots',0)}・追加枠 {ex.get('allowSlots',0)}(更新 {jst(ex.get('at') or 0)})  予約の行列: 実行中={q.get('running') or 'なし'} 待ち={len(q.get('waiting') or [])}")
sl = s.get('siteList')
print('  手元の予約一覧: ' + (f"{'・'.join(f'{k} {v} 件' for k, v in sorted((sl.get('counts') or {}).items())) or '予約なし'}(取得 {jst(sl.get('at') or 0)}。1 時間ごとに取り直し)" if sl else 'まだ無い(起動直後か、取り直しに失敗。ログの「手元の予約一覧」を確認)'))
ck = (sl or {}).get('check') or {}
if ck.get('checks'): print(f"    サイトとの照らし合わせ(起動してから): {ck['checks']} 回中、食い違い {ck.get('mismatches', 0)} 回" + (f"(最後 {jst(ck['lastMismatchAt'])}。ログの「食い違って」を確認)" if ck.get('lastMismatchAt') else ''))
nh = s.get('nightHold')
if nh and nh.get('held'): print(f"  夜間に溜めている成立カード: {nh['held']} 件(8:00 にまとめて送る。次の送信 {jst(nh.get('nextFlushAt') or 0)})")
w = s.get('warm')
if w: print(f"  先に起こしたブラウザ: {w.get('state')}{'(予約で使用中)' if w.get('busy') else ''}  トップ読み込み {jst(w.get('topLoadedAt') or 0)}  起動 {w.get('launched')} 回  連続失敗 {w.get('failures')}(うち起動失敗 {w.get('launchFailures', '-')})")
if last_err: print(f'  ※ 直近の照会でエラー(連続 {fails} 回)。回線か予約サイト側の一時的な不調が多い。下の fetch failed 件数を見る')
if fails >= 3: print('  ※ 想定外の応答の実物は docker compose exec booking cat /var/lib/booking/last-scrape-failure.html で見られる(最新 1 件)')

C = '\033[1;36m'; R = '\033[0m'
print(f"\n{C}-- 自動予約した枠(own。取消は LINE の空き通知の取消ボタンか予約サイトで){R}")
st = os.environ.get('STATE_JSON') or ''
if not st:
    print('auto-state.json が読めない')
else:
    d = json.loads(st)
    own = sorted(d.get('own') or [], key=lambda o: (o.get('date',''), o.get('start','')))
    if not own: print('なし')
    for o in own:
        print(f"  {o.get('date')} {o.get('start')}-{o.get('end')}  {o.get('facility')}  {o.get('person')}  予約番号 {o.get('id')}  (成立 {jst(o.get('at') or 0)})")
    print(f"\n{C}-- 直近 2 日の試行(attempted。success=成立 taken=先を越された conflict=重なりで見送り dry_run=試運転。⇄ は乗り換え){R}")
    att = sorted((d.get('attempted') or {}).items(), key=lambda kv: kv[1].get('at') or 0)
    if not att: print('なし')
    # 乗り換えの記録(auto-events.jsonl の upgraded / upgrade_cancel_failed)を、予約した枠の key で引けるようにする
    swaps = {}
    for line in (os.environ.get('SWAP_JSONL') or '').splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get('key'): swaps[e['key']] = e
    for k, v in att:
        park, date, start = (k.split('|') + ['', '', ''])[:3]
        mark = ''
        sw = swaps.get(k)
        if sw and v.get('status') == 'success':
            vp, vd, vs = (str(sw.get('victim') or '').split('|') + ['', '', ''])[:3]
            mark = f"  ⇄ 乗り換え({vd} {vs} 公園{vp} を取消)" if sw.get('type') == 'upgraded' else f"  ⇄ 乗り換えの取消に失敗({vd} {vs} 公園{vp} が残っている)"
        print(f"  {jst(v.get('at') or 0)}  {v.get('status',''):9}  {date} {start}  公園{park}{mark}")
PY

hr "この 24 時間のログ(照会の定期行を除いた振り分け。長期の集計は ./auto-stats.sh)"
# volume のログファイル(日本時間の日付ごと・30 日分。2026-11-24 に 7 → 30)から読む。docker のログは Pi の急な再起動で 1 行でも壊れると
# --since が 0 行を返し、ここが空欄・fetch failed が常に 0 件になる(2026-11-11 に発生)。行頭の時刻は UTC の ISO 表記なので文字列で比べられる。
CUTOFF="[$(date -u -d '24 hours ago' '+%Y-%m-%dT%H:%M:%S')"
LOG24=$(docker compose exec -T booking sh -c 'cat $(ls /var/lib/booking/logs/server-*.log 2>/dev/null | tail -2) 2>/dev/null' 2>/dev/null | awk -v c="$CUTOFF" '/^\[20/ && $1 >= c')
if [ -z "$LOG24" ]; then
  echo "  (ログファイルから読めないため docker のログを使います)"
  LOG24=$(docker compose logs --since 24h --no-log-prefix booking 2>/dev/null)
fi
printf '%s\n' "$LOG24" | grep '\[auto\]' | grep -v '照会: 監視対象\|除外一覧を更新' | tail -30
echo "  fetch failed: $(printf '%s\n' "$LOG24" | grep -c 'fetch failed') 件 / 24h(回線不調の目安)"
echo "  直近の照会 3 行:"
printf '%s\n' "$LOG24" | grep '\[auto\] 照会:' | tail -3 | sed 's/^/    /'
echo "  ※ コンテナを作り直す前のログは /var/lib/booking/logs/server-YYYY-MM-DD.log(30 日分)。例: docker compose exec booking sh -c 'grep -E \"予約|高速経路|warm\" /var/lib/booking/logs/server-\$(date +%F).log | tail -40'"
echo "  ※ 失敗時の画面(スクショ・HTML)は /var/lib/booking/debug-out(7 日分。個人情報を含むので Pi の外に出さない): $(docker compose exec -T booking sh -c 'ls /var/lib/booking/debug-out 2>/dev/null | tail -3 | tr "\n" " "')"

hr "Worker から見た登録(registered が true なら外から Pi に届く)"
curl -s -m 15 "$WORKER_URL/booking/status" || echo "応答なし"
echo

if [ "${1:-}" = "--raw" ]; then
  hr "/auto/status(生)"; echo "$STATUS_JSON" | python3 -m json.tool
  hr "auto-state.json(生)"; echo "$STATE_JSON" | python3 -m json.tool
fi
