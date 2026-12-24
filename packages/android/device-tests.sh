#!/bin/bash
# 在连着的模拟器上跑全部界面测试（会关掉它的 Wi-Fi），要先起好 packages/mobile-e2e/serve.mts（start.sh）。
# 用法：device-tests.sh <serve.mts 的状态文件>
set -euo pipefail
relay="$(base64 < "$1" | tr -d '\n')"
cd "$(dirname "$0")"
argument=-Pandroid.testInstrumentationRunnerArguments
mkdir -p app/build/outputs
# 失败时留下系统日志
trap 'status=$?; [ $status = 0 ] || adb logcat -d > app/build/outputs/logcat.txt; exit $status' EXIT

# 模拟器有实体键盘，默认不弹软键盘
adb shell settings put secure show_ime_with_hard_keyboard 1
# 走模拟器的移动网络。它的 Wi-Fi 由另一个程序转发，连到宿主机时不正常：连发 1000 来个请求后每个都要等 0.5 秒，
# 还见过两次请求发出去后一直没有应答；移动网络上 3000 个请求最慢 33 毫秒。
adb shell svc wifi disable
for i in $(seq 30); do
  adb shell ping -c 1 -W 1 10.0.2.2 > /dev/null && break
  [ "$i" -lt 30 ] || { echo "移动网络连不上宿主机"; exit 1; }
  sleep 1
done
./gradlew connectedDebugAndroidTest "$argument.hareE2e=$relay" "$argument.notClass=hare.android.RestartTest"

sdk="$(adb shell getprop ro.build.version.sdk | tr -d '\r')"
if [ "$sdk" -lt 30 ]; then
  echo "API $sdk 自带的 WebView 太旧，打不开页面，不跑重启测试"
  exit 0
fi

# 测试代码就跑在 app 的进程里，杀掉进程测试也没了，所以分两次跑。gradle 跑完会卸载，重新装一遍。
./gradlew installDebug installDebugAndroidTest
app="$(sed -n 's/^hare\.applicationId=//p' gradle.properties).debug"
pictures="/sdcard/Android/data/$app/files/pictures"
half() {
  local output
  output="$(adb shell am instrument -w -e class "hare.android.RestartTest#$1" -e hareE2e "$relay" "$app.test/androidx.test.runner.AndroidJUnitRunner")"
  echo "$output"
  adb shell "[ ! -d $pictures ]" || adb pull "$pictures" app/build/outputs/connected_android_test_additional_output/
  grep -q '^OK (1 test)' <<< "$output"   # am instrument 失败时退出码也是 0
}
half beforeTheProcessIsKilled
adb shell am force-stop "$app"
adb shell pidof "$app" && { echo "进程还在"; exit 1; }
half afterTheProcessWasKilled
