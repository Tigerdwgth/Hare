#!/bin/bash
# 卸载 Hare 菜单栏状态灯（可重复执行）。
#   --purge  同时删掉配置（~/Library/Application Support/HareMenuBar）、日志与钥匙串里的登录票
set -euo pipefail

LABEL="com.hare.menubar"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "$HOME/Applications/HareMenuBar.app"
echo "已移除应用与开机自启。"

if [ "${1:-}" = "--purge" ]; then
  rm -rf "$HOME/Library/Application Support/HareMenuBar"
  rm -f "$HOME/Library/Logs/HareMenuBar.log"
  while security delete-generic-password -s "$LABEL" >/dev/null 2>&1; do :; done
  echo "已删除配置、日志与钥匙串里的登录票。"
fi
