#!/bin/bash
# 在连着的模拟器或手机上跑全部界面测试，要先起好 packages/mobile-e2e/serve.mts（start.sh）。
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
./gradlew connectedDebugAndroidTest "$argument.hareE2e=$relay" "$argument.notClass=hare.android.RestartTest"

sdk="$(adb shell getprop ro.build.version.sdk | tr -d '\r')"
if [ "$sdk" -lt 30 ]; then
  echo "API $sdk 自带的 WebView 太旧，打不开页面，不跑重启测试"
  exit 0
fi

# 测试代码就跑在 app 的进程里，杀掉进程测试也没了，所以分两次跑。gradle 跑完会卸载，重新装一遍。
./gradlew installDebug installDebugAndroidTest
app="$(sed -n 's/^hare\.applicationId=//p' gradle.properties).debug"
pictures="/sdcard/Android/data/$app/files/restart"
half() {
  local output
  output="$(adb shell am instrument -w -e class "hare.android.RestartTest#$1" -e hareE2e "$relay" -e additionalTestOutputDir "$pictures" \
    "$app.test/androidx.test.runner.AndroidJUnitRunner")"
  echo "$output"
  adb shell "[ ! -d $pictures ]" || adb pull "$pictures" app/build/outputs/connected_android_test_additional_output/
  grep -q '^OK (1 test)' <<< "$output"   # am instrument 失败时退出码也是 0
}
half beforeTheProcessIsKilled
adb shell am force-stop "$app"
adb shell pidof "$app" && { echo "进程还在"; exit 1; }
half afterTheProcessWasKilled
