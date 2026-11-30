#!/bin/bash
# PostToolUse hook: 自动格式化 Python 文件
INPUT=$(cat)
FILE_PATH=$(echo "$INPUT" | node -e "
  let d='';process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    try{const j=JSON.parse(d);console.log(j.tool_input?.file_path||j.tool_input?.path||'')}
    catch{console.log('')}
  })
")

if [[ "$FILE_PATH" != *.py ]]; then
  exit 0
fi

if [ ! -f "$FILE_PATH" ]; then
  exit 0
fi

# 读取配置中的 formatter，默认 black
# 优先 ${HARE_HOME:-~/.hare}，其次兼容旧安装目录 ~/.claude-hooks-feishu。
# 环境变量按「新名字优先、旧名字其次」读：改名前启动的会话里只有 VIBEANYTHING_HOME
# （与 lib/legacy-names.js 的 sessionEnv 同一规则，这里是 shell 脚本没法复用它）。
CONFIG_FILE="${HARE_HOME:-${VIBEANYTHING_HOME:-$HOME/.hare}}/config.json"
if [ ! -f "$CONFIG_FILE" ]; then
  CONFIG_FILE="$HOME/.claude-hooks-feishu/config.json"
fi
FORMATTER="black"
if [ -f "$CONFIG_FILE" ]; then
  F=$(node -e "try{const c=require('$CONFIG_FILE');console.log(c.pythonFormatter||'black')}catch{console.log('black')}")
  if [ -n "$F" ]; then FORMATTER="$F"; fi
fi

if command -v "$FORMATTER" &>/dev/null; then
  "$FORMATTER" "$FILE_PATH" --quiet 2>/dev/null
  echo "已格式化: $FILE_PATH (使用 $FORMATTER)"
fi
exit 0
