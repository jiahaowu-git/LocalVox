#!/usr/bin/env bash
# 运行时验收：在桌面应用前台运行期间执行 HTTPS/证书/协议测试，结束后自动退出应用
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-debug}"
EXE="$ROOT/src-tauri/target/$MODE/local-vox.exe"
OUT="/tmp/localvox-qa.txt"
: > "$OUT"

( sleep 14
  {
    echo "== 端口监听 =="
    netstat -ano | grep LISTEN | grep -E ":84[0-9][0-9] "
    IP=$(grep -o 'https://[0-9.]*' /tmp/lv.log | head -1 | sed 's#https://##')
    URL=$(grep -o 'https://[0-9.]*:[0-9]*' /tmp/lv.log | head -1)
    CODE=$(grep -o '匹配码: [0-9]*' /tmp/lv.log | head -1 | awk '{print $2}')
    echo "URL=$URL CODE=$CODE"
    echo "== HTTPS 首页 =="
    curl -sk -o /tmp/lv-index.html -w "HTTP %{http_code} %{content_type}\n" "$URL/"
    grep -o '<title>[^<]*</title>' /tmp/lv-index.html
    ASSET=$(grep -o 'assets/[^"]*\.js' /tmp/lv-index.html | head -1)
    echo "== 静态资源 $ASSET =="
    curl -sk -o /dev/null -w "HTTP %{http_code} %{content_type}\n" "$URL/$ASSET"
    echo "== 证书 SAN =="
    echo | openssl s_client -connect "$IP:8443" 2>/dev/null | openssl x509 -noout -subject -dates -ext subjectAltName 2>/dev/null
    echo "== WSS 协议验收 =="
    cd "$ROOT" && node scripts/qa-protocol.mjs "wss://127.0.0.1:8443/ws" "$CODE"
    echo "QA_EXIT=$?"
  } >> "$OUT" 2>&1
  taskkill //F //IM local-vox.exe >/dev/null 2>&1
) &

env -i \
  SYSTEMROOT="$SYSTEMROOT" WINDIR="$WINDIR" PATH="$PATH" \
  TEMP="$TEMP" TMP="$TMP" LOCALAPPDATA="$LOCALAPPDATA" APPDATA="$APPDATA" \
  USERPROFILE="$USERPROFILE" HOMEDRIVE="$HOMEDRIVE" HOMEPATH="$HOMEPATH" USERNAME="$USERNAME" \
  COMSPEC="$COMSPEC" PATHEXT="$PATHEXT" SYSTEMDRIVE="$SYSTEMDRIVE" \
  PROGRAMFILES="$PROGRAMFILES" "ProgramFiles(x86)=$PROGRAMFILES" \
  "$EXE" > /tmp/lv.log 2>&1
cat "$OUT"
