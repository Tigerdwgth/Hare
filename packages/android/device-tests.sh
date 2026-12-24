#!/bin/bash
# 在连着的模拟器上跑全部界面测试（会关掉它的 Wi-Fi），要先起好 packages/mobile-e2e/serve.mts（start.sh）。
# 用法：device-tests.sh <serve.mts 的状态文件>
set -euo pipefail
relay="$(base64 < "$1" | tr -d '\n')"
# 状态文件里是模拟器用的地址；本脚本在宿主机上，10.0.2.2 就是自己的 127.0.0.1
control="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1])).controlUrl' "$1" | sed 's/10\.0\.2\.2/127.0.0.1/')"
cd "$(dirname "$0")"
argument=-Pandroid.testInstrumentationRunnerArguments
mkdir -p app/build/outputs
# 失败时留下系统日志
trap 'status=$?; [ $status = 0 ] || { adb logcat -d; adb shell dumpsys activity services; adb shell dumpsys notification --noredact; } > app/build/outputs/logcat.txt; exit $status' EXIT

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

# 后台通知。下面 app 的进程里没有测试代码：带着测试的 app 在后台能做别的 app 不能做的事，证明不了什么。
# 测试进程结束时 app 一起被停掉，但不算「强制停止」，所以重启后仍收得到开机广播。
half turnNotificationsOn
ctl() { curl -fsS -m 60 -X POST -o /dev/null "$control$1"; }
until_ok() {   # until_ok <说明> <最多几秒> <命令…>
  local what="$1" end=$((SECONDS + $2))
  shift 2
  until "$@"; do
    [ $SECONDS -lt $end ] || { echo "没有等到：$what"; exit 1; }
    sleep 1
  done
  echo "[$(date +%T)] $what"
}
running() { [[ "$(adb shell dumpsys activity services "$app")" == *"isForeground=true"* ]]; }
noticed() { [[ "$(adb shell cmd notification list)" == *"$1"* ]]; }
gone() { ! noticed "$1"; }
idle() { [ "$(adb shell dumpsys deviceidle get deep | tr -d '\r')" = IDLE ]; }
# 「Alarm Stats」一节里的，是已经响过的闹钟；还没响的前面带 tag=
woken() { grep -Eq '^ +\*walarm\*:hare\.android\.WAKE' <<< "$(adb shell dumpsys alarm)"; }
# 它的上一行是「+时长 N wakes M alarms, last …」。只打印出来看，不拿来判定：模拟器的处理器不会真的睡着，协程自己也能按时醒
alarms() { adb shell dumpsys alarm | grep -EB1 '^ +\*walarm\*:hare\.android\.WAKE' | sed -nE 's/.* ([0-9]+) alarms.*/\1/p' | tail -1 || :; }
booted() { [ "$(adb shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = 1 ]; }

ctl /session/build/idle
ctl /session/docs/idle
adb shell am start -W -n "$app/hare.android.MainActivity"
until_ok "打开 app 后服务在跑" 30 running
adb shell input keyevent KEYCODE_HOME
ctl /session/build/permission
until_ok "在后台收到通知" 60 noticed "permission workbox::build"

echo "强制进入 Doze"
adb shell dumpsys battery unplug
adb shell input keyevent KEYCODE_SLEEP
adb shell dumpsys deviceidle force-idle
until_ok "手机在深度休眠" 10 idle
[[ "$(adb shell dumpsys deviceidle whitelist)" != *"$app"* ]] || { echo "app 在省电白名单里，这一段证明不了什么"; exit 1; }
before="$(alarms)"
ctl /session/docs/question
until_ok "休眠时收到通知" 60 noticed "ask workbox::docs"
ctl /entry/close
sleep 20
ctl /session/build/question
ctl /entry/open
until_ok "休眠时断线后自己连回来" 120 noticed "ask workbox::build"
echo "闹钟响过的次数：休眠前 ${before:-0}，现在 $(alarms)"
until_ok "计时用的闹钟响过" 5 woken
until_ok "一直没有离开休眠" 1 idle
adb shell dumpsys deviceidle unforce
adb shell dumpsys battery reset
adb shell input keyevent KEYCODE_WAKEUP

echo "更新 app"
adb install -r app/build/outputs/apk/debug/app-debug.apk
until_ok "更新后服务自己回来" 60 running
until_ok "更新前就在等的，通知还在" 60 noticed "ask workbox::build"
ctl /session/docs/permission
until_ok "更新后收到通知" 60 noticed "permission workbox::docs"

echo "强行停止"
adb shell am force-stop "$app"
until_ok "系统撤掉它的通知" 10 gone "ask workbox::build"
adb shell am start -W -n "$app/hare.android.MainActivity"
until_ok "再打开 app，还在等的重新出现" 60 noticed "ask workbox::build"
until_ok "另一条也是" 10 noticed "permission workbox::docs"

echo "不许 app 显示通知"
ctl /session/docs/idle
adb shell pm revoke "$app" android.permission.POST_NOTIFICATIONS
until_ok "系统撤掉它的通知" 10 gone "ask workbox::build"
adb shell am start -W -n "$app/hare.android.MainActivity"
until_ok "服务照样在跑" 60 running
sleep 10   # 连上服务器
ctl /session/docs/question
sleep 5
gone "ask workbox::docs" || { echo "不许的时候也显示了通知"; exit 1; }
adb shell pm grant "$app" android.permission.POST_NOTIFICATIONS
adb shell input keyevent KEYCODE_HOME
adb shell am start -W -n "$app/hare.android.MainActivity"
until_ok "重新允许以后，原来在等的重新出现" 30 noticed "ask workbox::build"
until_ok "不许的时候来的也出现" 10 noticed "ask workbox::docs"
adb shell input keyevent KEYCODE_HOME

echo "重启手机"
ctl /session/docs/idle
adb reboot
adb wait-for-disconnect
adb wait-for-device
until_ok "手机重启完" 300 booted
until_ok "重启后服务自己回来" 120 running
[ -z "$(adb shell dumpsys activity activities | grep "Hist.*$app")" ] || { echo "app 的界面开着"; exit 1; }
until_ok "重启前就在等的，通知重新出现" 120 noticed "ask workbox::build"
ctl /session/docs/question
until_ok "重启后没打开过 app 也收到通知" 120 noticed "ask workbox::docs"
