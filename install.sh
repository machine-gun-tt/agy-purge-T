#!/bin/sh
# agy-purge 一键安装 / 卸载（macOS / Linux）
#   ./install.sh                     安装到用户级
#   ./install.sh --scope project     安装到当前仓库
#   ./install.sh --grants            同时写全局 Always Allow
#   ./install.sh --uninstall [--purge-prompt]
#   ./install.sh --allow-shim-runtime 允许使用 Antigravity 自带的 agy-node 垫片
set -eu

ROOT=$(cd "$(dirname "$0")" && pwd)
CLI="$ROOT/bin/agy-purge.mjs"

ALLOW_SHIM=0
for arg in "$@"; do
  [ "$arg" = "--allow-shim-runtime" ] && ALLOW_SHIM=1
done
[ "${AGY_PURGE_ALLOW_APP_NODE:-0}" = "1" ] && ALLOW_SHIM=1

find_node() {
  if [ -n "${AGY_PURGE_NODE:-}" ] && [ -x "$AGY_PURGE_NODE" ]; then printf '%s' "$AGY_PURGE_NODE"; return 0; fi
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  if [ "$ALLOW_SHIM" = "1" ]; then
    for candidate in \
      "$HOME/Library/Application Support/Antigravity/bin/agy-node" \
      "$HOME/Library/Application Support/Antigravity/bin/agy-node.sh"
    do
      if [ -x "$candidate" ]; then printf '%s' "$candidate"; return 0; fi
    done
  fi
  return 1
}

NODE=$(find_node) || {
  echo "未找到可用的 Node.js（>=18）。装一个 Node，或设置 AGY_PURGE_NODE。" >&2
  exit 1
}

MAJOR=$("$NODE" -e 'process.stdout.write(String(process.versions.node.split(".")[0]))') || MAJOR=0
if [ "${MAJOR:-0}" -lt 18 ]; then
  echo "Node 版本过低（$MAJOR），需要 >= 18。" >&2
  exit 1
fi

echo "运行时: $NODE"

CMD=""
if [ "$#" -gt 0 ]; then
  case "$1" in
    -h|--help|-v|--version)
      exec "$NODE" "$CLI" "$@"
      ;;
    -*)
      ;;
    *)
      exec "$NODE" "$CLI" "$@"
      ;;
  esac
fi

CMD="install"
set -- "$@" --__END_MARKER__
while [ "$1" != "--__END_MARKER__" ]; do
  arg="$1"
  shift
  case "$arg" in
    --uninstall) CMD="uninstall" ;;
    --repair) CMD="repair" ;;
    *) set -- "$@" "$arg" ;;
  esac
done
shift

exec "$NODE" "$CLI" "$CMD" "$@"
