#!/usr/bin/env bash
# 打包成可双击运行的 macOS 应用：dist/NeonSVN-darwin-arm64/NeonSVN.app
# 并自动关闭正在运行的 NeonSVN 后同步安装到 /Applications/NeonSVN.app
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f build/icon.icns ]; then
  ./node_modules/.bin/electron build/icon.js
fi

rm -rf dist
node build/package.js

ARCH="$(uname -m)"
[ "$ARCH" = "arm64" ] || ARCH="x64"
APP="dist/NeonSVN-darwin-${ARCH}/NeonSVN.app"
INSTALL_APP="${NEONSVN_INSTALL_APP:-/Applications/NeonSVN.app}"
du -sh "$APP" | sed 's/^/大小 /'

stop_running_app() {
  local pattern='/NeonSVN\.app/Contents/MacOS/NeonSVN'
  if ! pgrep -f "$pattern" >/dev/null 2>&1; then
    return 0
  fi
  echo "检测到 NeonSVN 正在运行，正在自动关闭…"
  osascript -e 'tell application id "com.neonsvn.app" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 15); do
    if ! pgrep -f "$pattern" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  pkill -TERM -f "$pattern" >/dev/null 2>&1 || true
  for _ in $(seq 1 15); do
    if ! pgrep -f "$pattern" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  pkill -KILL -f "$pattern" >/dev/null 2>&1 || true
  for _ in $(seq 1 10); do
    if ! pgrep -f "$pattern" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
}

install_bundle() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$dst")"
  rm -rf "$dst"
  ditto "$src" "$dst"
  echo "已安装到 $dst"
}

if [ -n "$INSTALL_APP" ] && [ "$INSTALL_APP" != "0" ]; then
  stop_running_app
  install_bundle "$APP" "$INSTALL_APP"
  if [ -d "dist-xinliu/NeonSVN-darwin-${ARCH}/NeonSVN.app" ]; then
    install_bundle "$APP" "dist-xinliu/NeonSVN-darwin-${ARCH}/NeonSVN.app"
  fi
fi
