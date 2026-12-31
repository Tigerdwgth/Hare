#!/bin/bash
# 核对 ipa：app 和分享扩展的签名完整，签名里的权限只有同一个 App Group，都带着隐私清单。AltStore 读的就是这里的权限。
# 用法：check-ipa.sh <Hare.ipa>
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
unzip -q "$1" -d "$work"
app="$work/Payload/Hare.app"
id="$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")"

for bundle in "$app" "$app/PlugIns/ShareExtension.appex"; do
  codesign --verify --strict --verbose=2 "$bundle"
  entitlements="$(codesign --display --entitlements - --xml "$bundle" 2> /dev/null | plutil -convert json -o - -)"
  echo "$(basename "$bundle") $(plutil -extract CFBundleIdentifier raw "$bundle/Info.plist") $entitlements"
  [ "$entitlements" = "{\"com.apple.security.application-groups\":[\"group.$id\"]}" ]
  [ "$(plutil -extract HareAppGroup raw "$bundle/Info.plist")" = "group.$id" ]
  # App Store 不收没有申报的包：两边都会读共用文件夹里文件的时间
  [ "$(plutil -extract NSPrivacyAccessedAPITypes.0.NSPrivacyAccessedAPITypeReasons.0 raw "$bundle/PrivacyInfo.xcprivacy")" = C617.1 ]
done
# AltStore 换标识时只认以 app 的标识开头的扩展
[ "$(plutil -extract CFBundleIdentifier raw "$app/PlugIns/ShareExtension.appex/Info.plist")" = "$id.share" ]
