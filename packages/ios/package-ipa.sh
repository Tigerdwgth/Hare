#!/bin/bash
# 把编译好的 Hare.app 打成 ipa，签名是临时的（ad hoc），要由 AltStore 之类用自己的账号重签才能装。
# 用法：package-ipa.sh <Hare.app> <输出.ipa>
# 编译时关着签名，权限没有写进程序里；AltStore 从签名里读 App Group 的名字再去开通，所以这里补上。
set -euo pipefail
app="$1"
ipa="$2"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir "$work/Payload"
cp -R "$app" "$work/Payload/Hare.app"
# 先签里面的扩展，再签 app：app 的签名里记着扩展的摘要
for bundle in "$work/Payload/Hare.app/PlugIns/ShareExtension.appex" "$work/Payload/Hare.app"; do
  group="$(plutil -extract HareAppGroup raw "$bundle/Info.plist")"
  sed "s/\$(HARE_APP_GROUP)/$group/" "$here/Config/Hare.entitlements" > "$work/Hare.entitlements"
  codesign --force --sign - --entitlements "$work/Hare.entitlements" "$bundle"
done
rm -f "$ipa"
(cd "$work" && zip -qry Hare.ipa Payload)
mv "$work/Hare.ipa" "$ipa"
