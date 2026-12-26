#!/bin/bash
# CI 用：在后台起 serve.mts，等它准备好再返回；起不来就打出日志并失败。
# 用法：start.sh <状态文件> [serve.mts 的其它参数]。日志在 <状态文件>.log（relay）和 <状态文件>.daemon.log，进程号在 <状态文件>.pid（结束：kill 它）。
set -euo pipefail
state="$1"
shift
cd "$(dirname "$0")/../.."
nohup node packages/mobile-e2e/serve.mts --state "$state" "$@" > "$state.log" 2>&1 &
echo $! > "$state.pid"
for _ in $(seq 120); do
  if [ -f "$state" ]; then
    grep ready "$state.log"
    exit 0
  fi
  kill -0 "$(cat "$state.pid")" 2> /dev/null || break
  sleep 1
done
tail -n +1 "$state".log "$state".daemon.log
exit 1
