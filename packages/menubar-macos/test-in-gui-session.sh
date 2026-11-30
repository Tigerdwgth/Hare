#!/bin/bash
# 在当前用户的图形会话（launchd gui/<uid> 域）里跑 swift test，等它跑完把输出打出来、退出码照传。
# 为什么需要：ssh 会话拿不到登录钥匙串（SecItem* 报 -25308「不允许用户进行交互操作」），
# TokenStoreTests 是真钥匙串读写，只能在图形会话里跑。在终端.app 里直接 `swift test` 也可以。
# 用法：./test-in-gui-session.sh [swift test 的参数，如 --filter TokenStoreTests]
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/haremenubar-guitest.XXXXXX")"
LABEL="com.hare.menubar.guitest.$$"
trap 'launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true; rm -rf "$WORK"' EXIT

ARGS=""
for a in "$@"; do ARGS="$ARGS $(printf '%q' "$a")"; done
cat > "$WORK/run.sh" <<RUN
#!/bin/bash
cd $(printf '%q' "$SRC_DIR")
swift test --scratch-path $(printf '%q' "$WORK/build")$ARGS > $(printf '%q' "$WORK/out.log") 2>&1
echo \$? > $(printf '%q' "$WORK/rc")
RUN
chmod +x "$WORK/run.sh"
cat > "$WORK/job.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$WORK/run.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
</dict></plist>
PLIST
launchctl bootstrap "gui/$(id -u)" "$WORK/job.plist"
while [ ! -f "$WORK/rc" ]; do sleep 1; done
cat "$WORK/out.log"
exit "$(cat "$WORK/rc")"
