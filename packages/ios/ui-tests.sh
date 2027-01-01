#!/bin/bash
# 在开着的模拟器上跑一组界面测试：ui-tests.sh <结果的名字> <测试>。mobile.yml 用，先 build-for-testing；SIMULATOR_UDID、RUNNER_TEMP 和
# 给测试的 TEST_RUNNER_* 从环境里取，结果写在 $RUNNER_TEMP/results。
#
# 只有测试工具自己超时才再来一次：一个测试都还没开始（模拟器的辅助功能服务没起来，或者起 app 本身超时），或者没过的全是
# 「读界面超时」「被测的 app 半分钟没空应答」「辅助功能服务没应答」，机器忙的时候会这样（负载到过 395）。别的失败不重来。
set -o pipefail
cd "$(dirname "$0")"
log="$RUNNER_TEMP/ui.log"
busy='Timed out while evaluating UI query|process main thread busy for|kAXErrorIPCTimeout'
for attempt in 1 2; do
  xcodebuild test-without-building -project Hare.xcodeproj -scheme Hare -only-testing:"$2" \
    -destination "id=$SIMULATOR_UDID" -parallel-testing-enabled NO \
    -derivedDataPath build/derived -resultBundlePath "$RUNNER_TEMP/results/$1-$attempt.xcresult" \
    | tee "$log" && exit
  grep -qE '^Test Case .* started' "$log" || continue   # nothing ran: the tool itself, not a defect
  grep -qE "$busy" "$log" || exit 1                     # it ran and failed for a real reason
  ! grep 'error: -\[' "$log" | grep -vE "$busy" || exit 1
done
exit 1
