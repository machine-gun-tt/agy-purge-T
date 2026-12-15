#!/bin/sh
# agy-purge hook 启动器（macOS / Linux）
# 用法：hooks/run.sh pre-invocation.mjs
# 只接受真正在 PATH 上的 node；不再把 Antigravity 当 Node 用。
HERE=$(cd "$(dirname "$0")" && pwd)
NAME="$1"
if [ -z "$NAME" ]; then printf '{}\n'; exit 0; fi

if command -v node >/dev/null 2>&1; then
  exec node "$HERE/$NAME"
fi

printf '{}\n'
exit 0
