#!/usr/bin/env bash
# 以干净的环境启动 LocalVox（避免继承宿主 IDE 的 Chromium 相关环境变量导致 WebView2 渲染进程无法启动）
# 用法：scripts/launch.sh [debug|release]
set -e
MODE="${1:-release}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXE="$ROOT/src-tauri/target/$MODE/local-vox.exe"
[ -f "$EXE" ] || { echo "未找到 $EXE，请先执行 npm run tauri build"; exit 1; }
exec env -i \
  SYSTEMROOT="$SYSTEMROOT" WINDIR="$WINDIR" PATH="$PATH" \
  TEMP="$TEMP" TMP="$TMP" LOCALAPPDATA="$LOCALAPPDATA" APPDATA="$APPDATA" \
  USERPROFILE="$USERPROFILE" HOMEDRIVE="$HOMEDRIVE" HOMEPATH="$HOMEPATH" USERNAME="$USERNAME" \
  COMSPEC="$COMSPEC" PATHEXT="$PATHEXT" SYSTEMDRIVE="$SYSTEMDRIVE" \
  PROGRAMFILES="$PROGRAMFILES" "ProgramFiles(x86)=$PROGRAMFILES" \
  "$EXE"
