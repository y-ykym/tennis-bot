#!/bin/bash
# ============================================================
# フェーズ3 自動予約の記録(auto-events.jsonl)を集計する。照会間隔(lib/config.ts の POLL_SCHEDULE)を調整するときの材料。
# 「所要(週ごと)」= 照会と予約の各段階に何秒かかっているか、「起動の記録」= 新しい版を反映した境目(2026-11-24〜)。改修の前後はここで比べる
#   ./auto-stats.sh            直近 30 日
#   ./auto-stats.sh 14         直近 14 日
#   ./auto-stats.sh 30 --list  取れなかった枠の一覧も出す
# Mac から: ssh pi '~/tennis-bot/booking/pc/auto-stats.sh 30 --list'
# 記録の中身は booking/src/auto-events.ts の冒頭。Pi に jq は無いので python3 で読む
# ============================================================
set -u
cd "$(dirname "$0")"
DAYS="${1:-30}"
LIST=0; for a in "$@"; do [ "$a" = "--list" ] && LIST=1; done
# 記録は一時ファイルで渡す(環境変数に入れると 1 つ 128KB の上限に当たり「Argument list too long」で落ちる。2026-12-10)
EVENTS_FILE=$(mktemp); trap 'rm -f "$EVENTS_FILE"' EXIT
docker compose exec -T booking cat /var/lib/booking/auto-events.jsonl > "$EVENTS_FILE" 2>/dev/null
if [ ! -s "$EVENTS_FILE" ]; then echo "記録がまだ無い(/var/lib/booking/auto-events.jsonl。コンテナが動いているか、記録を始めた 2026-10-11 より後か)"; exit 1; fi
export EVENTS_FILE DAYS LIST
python3 - <<'PY'
import json, os, sys, time
from datetime import datetime, timedelta, timezone
from collections import defaultdict

JST = timezone(timedelta(hours=9))
def jst(ms): return datetime.fromtimestamp(ms / 1000, JST)
days = int(os.environ['DAYS']); want_list = os.environ['LIST'] == '1'
since = time.time() * 1000 - days * 86400 * 1000
ev = []
for line in open(os.environ['EVENTS_FILE'], encoding='utf-8'):
    line = line.strip()
    if not line: continue
    try: ev.append(json.loads(line))
    except Exception: pass
ev = [e for e in ev if e.get('at', 0) >= since]
ev.sort(key=lambda e: e['at'])
if not ev:
    print(f'直近 {days} 日の記録が無い'); sys.exit(0)
print(f"期間: {jst(ev[0]['at']).strftime('%m/%d %H:%M')} 〜 {jst(ev[-1]['at']).strftime('%m/%d %H:%M')}(直近 {days} 日)  記録 {len(ev)} 行")

# 出現ごとに、その後の同じ枠の 消滅・結果・見送り を結びつける
by_key = defaultdict(list)
for e in ev: by_key[e.get('key')].append(e)
appear = []  # dict(at, key, facility, date, time, intervalMs, gone_at, life_min, outcome, reason)
for key, es in by_key.items():
    if not key: continue
    i = 0
    while i < len(es):
        e = es[i]
        if e['type'] != 'appeared': i += 1; continue
        a = dict(at=e['at'], key=key, facility=e.get('facility'), date=e.get('date'), time=e.get('time'), intervalMs=e.get('intervalMs'), gone_at=None, life_min=None, outcome='', reason='', result_at=None, elapsedMs=None, diag={})
        j = i + 1
        while j < len(es) and es[j]['type'] != 'appeared':
            x = es[j]
            if x['type'] == 'gone' and a['gone_at'] is None:
                a['gone_at'] = x['at']; a['life_min'] = (x['at'] - e['at']) / 60000
            elif x['type'] == 'result':
                a['outcome'] = x.get('status', ''); a['reason'] = x.get('message') or ''
                a['result_at'] = x['at']; a['elapsedMs'] = x.get('elapsedMs'); a['diag'] = x.get('diag') or {}
            elif x['type'] == 'skipped' and not a['outcome']:
                a['outcome'] = 'skipped_' + str(x.get('kind')); a['reason'] = x.get('reason') or ''
            elif x['type'] in ('queued', 'dry_run') and not a['outcome']:
                a['outcome'] = x['type']
            j += 1
        appear.append(a); i = j
appear.sort(key=lambda a: a['at'])

C = '\033[1;36m'; R = '\033[0m'
def hr(s): print(f'\n{C}-- {s}{R}')

hr('時台(JST)別: 出現 / 5 分未満で消えた / 成立 / 先を越された(taken) / 見送り(ルール) / 出現時の照会間隔')
by_h = defaultdict(list)
for a in appear: by_h[jst(a['at']).hour].append(a)
def cnt(xs, f): return sum(1 for x in xs if f(x))
for h in range(24):
    xs = by_h.get(h, [])
    if not xs: continue
    ivs = sorted(set(int(x['intervalMs'] / 60000) for x in xs if x.get('intervalMs')))
    print(f"  {h:2d}時  出現 {len(xs):3d}  5分未満 {cnt(xs, lambda x: x['life_min'] is not None and x['life_min'] < 5):3d}  成立 {cnt(xs, lambda x: x['outcome']=='success'):2d}  先越され {cnt(xs, lambda x: x['outcome']=='taken'):2d}  見送り {cnt(xs, lambda x: x['outcome'].startswith('skipped') or x['outcome'] in ('capped','conflict')):2d}  間隔 {'/'.join(f'{i}分' for i in ivs) or '-'}")

hr('出現時の照会間隔ごと: 出現 / 成立 / 先を越された / 5 分未満で消えた')
by_iv = defaultdict(list)
for a in appear: by_iv[int((a.get('intervalMs') or 0) / 60000)].append(a)
for iv in sorted(by_iv):
    xs = by_iv[iv]
    print(f"  {iv} 分: 出現 {len(xs):3d}  成立 {cnt(xs, lambda x: x['outcome']=='success'):2d}  先越され {cnt(xs, lambda x: x['outcome']=='taken'):2d}  5分未満で消えた {cnt(xs, lambda x: x['life_min'] is not None and x['life_min'] < 5):2d}")

hr('消えるまでの時間(分)の分布(消えた枠)')
gone = [a for a in appear if a['life_min'] is not None]
for lo, hi in [(0, 2), (2, 5), (5, 10), (10, 30), (30, 60), (60, 1e9)]:
    n = cnt(gone, lambda x: lo <= x['life_min'] < hi)
    print(f"  {lo:>3}〜{('' if hi > 1e8 else int(hi)):<3}分: {n}")

hr('結果の内訳')
oc = defaultdict(int)
for a in appear: oc[a['outcome'] or '(記録なし)'] += 1
for k, v in sorted(oc.items(), key=lambda kv: -kv[1]): print(f'  {k:28} {v}')

partial = [e for e in ev if e['type'] == 'poll_partial']
fails = [e for e in ev if e['type'] == 'poll_failed']
hr(f'空き照会の失敗: {len(fails)} 回(時台別)。一部だけ取れず前回の結果で補った照会: {len(partial)} 回(2026-11-08 から)')
fh = defaultdict(int)
for e in fails: fh[jst(e['at']).hour] += 1
print('  ' + '  '.join(f'{h}時:{fh[h]}' for h in sorted(fh)) if fh else '  なし')

# ---- 所要(2026-11-24 追加): 照会 → 予約の各段階にどれだけかかっているかを週ごとに。改修の効果や都サイトの速さの変化を見る
def med(xs):
    xs = sorted(x for x in xs if x is not None)
    if not xs: return None
    m = len(xs) // 2
    return xs[m] if len(xs) % 2 else (xs[m - 1] + xs[m]) / 2
def sec(ms): return '   -' if ms is None else f'{ms / 1000:4.0f}'
def week_of(ms):
    d = jst(ms).date(); return d - timedelta(days=d.weekday())
weeks = defaultdict(lambda: dict(poll=[], pollp90=[], res=[]))
for e in ev:
    if e['type'] == 'poll_stats' and e.get('medMs') is not None and 9 <= jst(e['hourAt']).hour < 24:
        weeks[week_of(e['hourAt'])]['poll'].append(e['medMs']); weeks[week_of(e['hourAt'])]['pollp90'].append(e.get('p90Ms'))
    if e['type'] == 'result' and e.get('status') in ('success', 'taken', 'error'):
        weeks[week_of(e['at'])]['res'].append(e)
hr('所要(週ごと・秒・中央値): 照会は 9〜24 時(poll_stats。11/24 より前は記録なし)/ 予約は成立した回の各段階')
print('  週の月曜   照会 遅1割 | 成立 先越 error 成立率 | 発見→開始 枠選択 確認画面 押すまで 応答 =成立まで 後片付け | ログイン 枠選択の通信')
for w in sorted(weeks):
    x = weeks[w]; ok = [e for e in x['res'] if e['status'] == 'success']
    n = len(x['res']); rate = f"{100 * len(ok) / n:3.0f}%" if n else '  - '
    def dg(e, k): return (e.get('diag') or {}).get(k)
    wait = [e['t']['bookAt'] - e['t']['seenAt'] for e in ok if (e.get('t') or {}).get('bookAt') and e['t'].get('seenAt')]
    sel = [dg(e, 'selectedAtMs') for e in ok]
    conf = [dg(e, 'confirmAtMs') - dg(e, 'selectedAtMs') for e in ok if dg(e, 'confirmAtMs') is not None and dg(e, 'selectedAtMs') is not None]
    press = [dg(e, 'applyAtMs') - dg(e, 'confirmAtMs') for e in ok if dg(e, 'applyAtMs') is not None and dg(e, 'confirmAtMs') is not None]
    resp = [e['elapsedMs'] - dg(e, 'applyAtMs') for e in ok if e.get('elapsedMs') is not None and dg(e, 'applyAtMs') is not None]
    after = [dg(e, 'totalMs') - e['elapsedMs'] for e in ok if dg(e, 'totalMs') is not None and e.get('elapsedMs') is not None]
    st = lambda k: [(dg(e, 'steps') or {}).get(k) for e in ok]
    print(f"  {w.strftime('%m/%d')}     {sec(med(x['poll']))} {sec(med(x['pollp90']))}  | {len(ok):4d} {sum(1 for e in x['res'] if e['status'] == 'taken'):4d} {sum(1 for e in x['res'] if e['status'] == 'error'):5d}  {rate}  |"
          f"     {sec(med(wait))}   {sec(med(sel))}     {sec(med(conf))}     {sec(med(press))} {sec(med(resp))}      {sec(med([e.get('elapsedMs') for e in ok]))}     {sec(med(after))} |     {sec(med(st('login')))}         {sec(med(st('select')))}")
print('  (発見→開始 = 枠を見つけた照会の開始から予約の実行開始まで。照会の所要を含む。後片付け = 成立後の一覧確認・ログアウト。取り合いには無関係)')

boots = [e for e in ev if e['type'] == 'boot']
if boots:
    hr('起動の記録(コードの印 code が変わった所が、新しい版を反映した境目)')
    prev = None
    for b in boots:
        changed = prev is None or b.get('code') != prev.get('code')
        cfg = ''
        if prev is not None and b.get('config') != prev.get('config'):
            ks = sorted(set(b.get('config') or {}) | set(prev.get('config') or {}))
            cfg = '  設定の変更: ' + ', '.join(f"{k}={(prev.get('config') or {}).get(k, '-')}→{(b.get('config') or {}).get(k, '-')}" for k in ks if (prev.get('config') or {}).get(k) != (b.get('config') or {}).get(k))
        print(f"  {jst(b['at']).strftime('%m/%d %H:%M')}  code={b.get('code')}{'  ← 新しい版' if changed and prev is not None else ''}{cfg}")
        prev = b

if want_list:
    hr('取れなかった枠(成立以外)の一覧: 出現 → 消滅(経過) 枠 / 結果')
    for a in appear:
        if a['outcome'] == 'success': continue
        g = f"→ {jst(a['gone_at']).strftime('%H:%M')} ({a['life_min']:.0f}分)" if a['gone_at'] else '→ (まだ見えている)'
        iv = f"[{int(a['intervalMs']/60000)}分]" if a.get('intervalMs') else ''
        # 出現 → 結果までの秒数と、予約実行の診断(10/25 以降の記録にだけある): 経路 fast/ui、先起こし warm、先取りで省略、やり直しの理由
        d = a.get('diag') or {}
        det = ''
        if a.get('result_at'):
            det = f" 〔結果まで {int((a['result_at'] - a['at']) / 1000)} 秒"
            if a.get('elapsedMs') is not None: det += f"・実行 {int(a['elapsedMs'] / 1000)} 秒"
            if d: det += f"・{d.get('path', '?')}{'+warm' if d.get('warm') else ''}" + (f"・省略 {'/'.join(d['skipped'])}" if d.get('skipped') else '') + (f"・やり直し前: {str(d['firstError'])[:40]}" if d.get('firstError') else '')
            det += '〕'
        print(f"  {jst(a['at']).strftime('%m/%d(%a) %H:%M')} {g}  {a['date']} {a['time']} {a['facility']} {iv}  {a['outcome'] or '-'} {a['reason']}{det}")
PY
