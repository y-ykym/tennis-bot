#!/bin/bash
# 仮想ディスプレイ → VNC サーバー → Web アプリ の順に起こす。
#   Xvfb   : 画面の無いコンテナに「画面」を作る(Chromium はここに描く)
#   x11vnc : その画面を VNC で配信(ローカルの 5900 番のみ。外にはノードの WebSocket 経由でしか出さない)
#   node   : /book(自動遷移)と noVNC の画面配信(WebSocket 橋渡し)
set -eu

# 引数があればそれを実行する(例: docker compose の registrar サービス `node server/register.ts`)。仮想ディスプレイは不要
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

: "${DISPLAY:=:99}"; : "${SCREEN_W:=600}"; : "${SCREEN_H:=1000}"; : "${PORT:=8080}"

# 前回の異常終了(Pi の電源断・docker kill など)で Xvfb がロックを残すことがある。残っていると
# 「Server is already active for display 99」で起動できず、コンテナが再起動を繰り返して自力で戻れない
# (2026-09-19 のケース組み込みで発生)。このコンテナの Xvfb は常に1つなので、始める前に必ず消す
rm -f "/tmp/.X${DISPLAY#:}-lock" "/tmp/.X11-unix/X${DISPLAY#:}"

# 同じく、予約の実行中(Chromium が開いている最中)にコンテナを作り直すと、プロファイル(volume /tmp/profile)に
# Chromium の「使用中」の印(SingletonLock など。中身は 旧コンテナ名-PID)が残る。新しいコンテナはそれを
# 「別のパソコンが使っている」と見て起動を拒否し、自動予約・よやく・取消が全部失敗し続ける(2026-10-25 15:56 の反映で発生)。
# このコンテナで Chromium を使うのは常に 1 つ(予約の行列は直列)なので、始める前に必ず消す
rm -f /tmp/profile/SingletonLock /tmp/profile/SingletonCookie /tmp/profile/SingletonSocket

Xvfb "$DISPLAY" -screen 0 "${SCREEN_W}x${SCREEN_H}x24" -nolisten tcp -ac +extension RANDR >/tmp/xvfb.log 2>&1 &
# ディスプレイが上がるのを待つ
for i in $(seq 1 50); do xdpyinfo -display "$DISPLAY" >/dev/null 2>&1 && break; sleep 0.1; done

# VNC のパスワード(環境変数 VNC_PASSWORD。noVNC 側にも同じ値を渡す)。無ければ乱数を作って node に渡す
if [ -z "${VNC_PASSWORD:-}" ]; then
  VNC_PASSWORD=$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 8)
  export VNC_PASSWORD
fi
x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass >/dev/null 2>&1
x11vnc -display "$DISPLAY" -rfbauth /tmp/vncpass -rfbport 5900 -localhost -forever -shared -noxdamage -nopw -quiet -bg -o /tmp/x11vnc.log

exec node server/server.ts
