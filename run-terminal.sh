#!/usr/bin/env bash
# 直接从终端启动 NeonSVN。
# 为什么需要这个脚本：macOS 15+ 的「本地网络」隐私权限只对从访达双击（LaunchServices）启动的
# 应用生效；从终端直接运行可执行文件时，连通性归终端负责，访问局域网里的 SVN 不会被打断。
# 如果你已经在「系统设置 → 隐私与安全性 → 本地网络」里允许了 NeonSVN，就不需要这个脚本。
set -euo pipefail
cd "$(dirname "$0")"

APP="dist/NeonSVN-darwin-arm64/NeonSVN.app"
if [ ! -d "$APP" ]; then
  echo "还没有打包产物，先执行：bash build/package.sh"
  exit 1
fi

if [ "$1" = "--net-check" ]; then
  shift
  exec "$APP/Contents/MacOS/NeonSVN" --net-check "$@"
fi

echo "以终端方式启动 NeonSVN（局域网访问不受 macOS 本地网络权限限制）…"
exec "$APP/Contents/MacOS/NeonSVN" "$@"
