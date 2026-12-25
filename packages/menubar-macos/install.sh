#!/bin/bash
# 编译并安装 Hare 菜单栏状态灯（可重复执行：覆盖旧版本并重启它）。
#   ~/Applications/HareMenuBar.app
#   ~/Library/LaunchAgents/com.hare.menubar.plist（登录自启；崩溃自动拉起，菜单里「退出」则不拉起）
#   日志 ~/Library/Logs/HareMenuBar.log
# 环境变量：
#   HARE_MENUBAR_BIN  编好的可执行文件，给了就不在本机编译。macOS 27 的命令行工具不带 SwiftUI 的宏，没装 Xcode 的 Mac 编不了：
#                  在别的 Mac 上 swift build -c release --product HareMenuBar，把产物拷过来
#   SIGN_IDENTITY  codesign 身份，默认 ad-hoc（-）。ad-hoc 签名每次编译都不同，重装后第一次读钥匙串里的登录票
#                  macOS 会问一次是否允许（点「始终允许」）；设成 "Apple Development: …" 证书则跨版本不变、不再问。
#                  注意：ssh 会话里钥匙串不可用，用证书签名必须在图形会话（终端.app）里跑本脚本。
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.hare.menubar"
APP_DIR="$HOME/Applications/HareMenuBar.app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/HareMenuBar.log"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/haremenubar-build.XXXXXX")"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/haremenubar-stage.XXXXXX")"
trap 'rm -rf "$SCRATCH" "$STAGE"' EXIT

BIN="${HARE_MENUBAR_BIN:-}"
if [ -z "$BIN" ]; then
  echo "==> 编译（release）"
  swift build -c release --package-path "$SRC_DIR" --scratch-path "$SCRATCH" --product HareMenuBar
  BIN="$(swift build -c release --package-path "$SRC_DIR" --scratch-path "$SCRATCH" --show-bin-path)/HareMenuBar"
fi

echo "==> 组装 .app"
APP_STAGE="$STAGE/HareMenuBar.app"
mkdir -p "$APP_STAGE/Contents/MacOS" "$APP_STAGE/Contents/Resources"
cp "$SRC_DIR/Resources/Info.plist" "$APP_STAGE/Contents/Info.plist"
cp -R "$SRC_DIR"/Resources/*.lproj "$APP_STAGE/Contents/Resources/"
cp -R "$SRC_DIR/LICENSES" "$APP_STAGE/Contents/Resources/"
# Install the dashboard's status vocabulary directly as native string tables.
STATUS_WORDS="$SRC_DIR/../server/i18n/session-status.json"
for language in zh-CN en; do
  localization="$language"
  if [ "$language" = zh-CN ]; then localization=zh-Hans; fi
  plutil -extract "$language" binary1 -o "$APP_STAGE/Contents/Resources/$localization.lproj/SessionStatus.strings" "$STATUS_WORDS"
done
cp "$BIN" "$APP_STAGE/Contents/MacOS/HareMenuBar"

SIGN_IDENTITY="${SIGN_IDENTITY:--}"
echo "==> 签名（${SIGN_IDENTITY}）"
codesign --force --timestamp=none --options runtime --entitlements "$SRC_DIR/Resources/HareMenuBar.entitlements" \
  --sign "$SIGN_IDENTITY" "$APP_STAGE"
codesign --verify --strict "$APP_STAGE"

echo "==> 安装到 $APP_DIR"
mkdir -p "$HOME/Applications"
# 运行中的旧版本不用先停：可执行文件已映射进内存，换掉 bundle 后由下面的 kickstart -k 重启
rm -rf "$APP_DIR"
mv "$APP_STAGE" "$APP_DIR"

# 菜单栏位置：新加的 NSStatusItem 默认排在最左，带刘海的 MacBook 上右侧图标一多就被刘海挡住。
# 应用用固定的 autosaveName（AppController.statusItemAutosaveName），这里只在还没有记录时写默认值，
# 已有的（用户 ⌘ 拖过的、或旧版本按默认名 Item-0 记下的）一律不覆盖：旧名的值原样搬到新名下。
STATUS_ITEM_NAME="HareMenuBarLight"
DEFAULT_POSITION=180   # 距屏幕右边缘的点数，落在刘海右侧
for kind in "Preferred Position" "Visible"; do
  key="NSStatusItem $kind $STATUS_ITEM_NAME"
  defaults read "$LABEL" "$key" >/dev/null 2>&1 && continue
  if legacy="$(defaults read "$LABEL" "NSStatusItem $kind Item-0" 2>/dev/null)"; then
    value="$legacy"
  elif [ "$kind" = "Visible" ]; then
    value=1   # 下面统一换成 true
  else
    value="$DEFAULT_POSITION"
  fi
  if [ "$kind" = "Visible" ]; then
    # defaults read 把布尔读成 1 / 0，写回时 -bool 只认 true / false
    [ "$value" = "1" ] && value=true || value=false
    defaults write "$LABEL" "$key" -bool "$value"
  else
    defaults write "$LABEL" "$key" -float "$value"
  fi
  echo "    $key = $value"
done

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
cat > "$STAGE/launchagent.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$APP_DIR/Contents/MacOS/HareMenuBar</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>$LOG</string>
  <key>StandardErrorPath</key>
  <string>$LOG</string>
</dict>
</plist>
PLIST
plutil -lint "$STAGE/launchagent.plist" >/dev/null

echo "==> 启动"
SERVICE="gui/$(id -u)/$LABEL"
if launchctl print "$SERVICE" >/dev/null 2>&1 && cmp -s "$STAGE/launchagent.plist" "$PLIST"; then
  # 已在跑、LaunchAgent 没变：按服务名重启（不按进程名杀）
  launchctl kickstart -k "$SERVICE"
else
  # 首次安装，或 LaunchAgent 内容变了（launchd 只在 bootstrap 时读 plist）
  launchctl bootout "$SERVICE" 2>/dev/null || true
  # bootout 不等进程退干净就返回，这时 bootstrap 会报「5: Input/output error」（lib/service.js 的 waitLaunchdUnloaded 同理）。
  # 等到了再换 plist：先换的话，失败后重跑会当成「内容没变」，只做 kickstart，新内容读不进去
  for _ in $(seq 50); do
    launchctl print "$SERVICE" >/dev/null 2>&1 || break
    sleep 0.2
  done
  if launchctl print "$SERVICE" >/dev/null 2>&1; then
    echo "旧的 $LABEL 10 秒内没有退出。先运行 launchctl bootout $SERVICE，再重跑本脚本" >&2
    exit 1
  fi
  mv "$STAGE/launchagent.plist" "$PLIST"
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
fi
sleep 1
launchctl print "gui/$(id -u)/$LABEL" | grep -E '^\s*(state|pid) =' || true
echo "完成。首次运行会弹登录框，登录后菜单栏出现状态灯。"
