#!/bin/sh
# Release 整包随附各平台的 Tailcat。文件名跟 Node 的 process.platform / process.arch 一致。
set -eu
cd "$(dirname "$0")/../lib/tailcat"
export CGO_ENABLED=0
for os in darwin linux; do
  for arch in arm64 amd64; do
    name=$arch
    if [ "$arch" = amd64 ]; then name=x64; fi
    GOOS=$os GOARCH=$arch go build -ldflags='-s -w' -o "bin/$os-$name" .
  done
done
