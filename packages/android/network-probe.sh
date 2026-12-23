#!/bin/bash
# 临时：比较模拟器的两条网络（Wi-Fi 与移动网络）到宿主机会不会偶尔没有应答。
set -euo pipefail
port="$(node -p 'new URL(JSON.parse(require("fs").readFileSync(process.argv[1])).origin).port' "$1")"
asset="$(curl -s "http://127.0.0.1:$port/m" | grep -o '/assets/[^"]*\.js' | head -1)"
adb shell command -v curl
probe() {
  adb shell "bad=0; for i in \$(seq 1500); do
    for p in /m $asset; do
      a=\$(curl -s -o /dev/null -m 8 -w '%{http_code} connect %{time_connect} first %{time_starttransfer} bytes %{size_download}' http://10.0.2.2:$port\$p)
      case \"\$a\" in 200*) ;; *) bad=\$((bad+1)); echo \"$1 \$i \$p \$(date +%T) \$a\";; esac
    done; done; echo \"$1: 3000 requests, \$bad without an answer\""
}
adb shell svc wifi enable; sleep 15
adb shell ip route get 10.0.2.2 | head -1
probe wifi
adb shell svc wifi disable; sleep 10
adb shell ip route get 10.0.2.2 | head -1
probe mobile
adb shell svc wifi enable; sleep 15
