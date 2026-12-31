#!/bin/bash
# 生成 Hare.xcodeproj。需要 XcodeGen 2.49.1 与 Node；版本号取根 package.json，构建号 = 主×10000 + 次×100 + 修订（与 Android 的 versionCode 相同）。
# 要上传到 App Store Connect 的包用 HARE_UPLOAD=1 生成：同一个版本再传一次，构建号必须更大，所以后面接上日期和时间（UTC），例如 40300.261231.930。
set -euo pipefail
cd "$(dirname "$0")"
HARE_VERSION="$(node -p 'require("../../package.json").version')"
HARE_BUILD="$(node -p 'const [a, b, c] = require("../../package.json").version.split(".").map(Number); a * 10000 + b * 100 + c')"
if [ -n "${HARE_UPLOAD:-}" ]; then
  read -r day time <<< "$(date -u '+%y%m%d %H%M')"
  HARE_BUILD="$HARE_BUILD.$day.$((10#$time))"
fi
export HARE_VERSION HARE_BUILD
xcodegen generate --spec project.yml
