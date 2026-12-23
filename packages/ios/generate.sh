#!/bin/bash
# 生成 Hare.xcodeproj。需要 XcodeGen 2.49.1 与 Node；版本号取根 package.json，构建号 = 主×10000 + 次×100 + 修订（与 Android 的 versionCode 相同）。
set -euo pipefail
cd "$(dirname "$0")"
HARE_VERSION="$(node -p 'require("../../package.json").version')"
HARE_BUILD="$(node -p 'const [a, b, c] = require("../../package.json").version.split(".").map(Number); a * 10000 + b * 100 + c')"
export HARE_VERSION HARE_BUILD
xcodegen generate --spec project.yml
