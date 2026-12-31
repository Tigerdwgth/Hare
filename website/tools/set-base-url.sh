#!/bin/sh
# 把官网里写死的站点基址整体换掉（换自定义域名时用）。
#   用法：website/tools/set-base-url.sh https://hare.example.com/
# 基址出现在：canonical / hreflang（每一页）、Open Graph / Twitter 卡片 / JSON-LD（两个首页）、404.html、
# sitemap.xml、robots.txt、llms.txt、llms-full.txt、llms-full.zh.txt。页面内部的链接都是相对路径，不受影响。
# 当前基址从中文首页的 canonical 读出来，所以可以反复执行。
set -eu
NEW="${1:?用法: set-base-url.sh <新基址，以 / 结尾>}"
case "$NEW" in
  */) ;;
  *) echo "新基址必须以 / 结尾: ${NEW}" >&2; exit 1 ;;
esac
SITE="$(cd "$(dirname "$0")/.." && pwd)"
OLD="$(sed -n 's/.*<link rel="canonical" href="\([^"]*\)".*/\1/p' "${SITE}/index.html" | head -1)"
[ -n "$OLD" ] || { echo "在 index.html 里找不到 canonical，没法确定当前基址" >&2; exit 1; }
for f in index.html en/index.html support.html en/support.html privacy.html en/privacy.html 404.html sitemap.xml robots.txt llms.txt llms-full.txt llms-full.zh.txt; do
  # 用 perl 而不是 sed -i：BSD 与 GNU 的 sed -i 写法不同
  OLD="$OLD" NEW="$NEW" perl -pi -e 's/\Q$ENV{OLD}\E/$ENV{NEW}/g' "${SITE}/${f}"
done
echo "已把 ${OLD} 换成 ${NEW}"
echo "还要手改：README.md / README.zh-CN.md 里的官网链接、仓库 About 的 homepage、iOS app 的 about.website（packages/ios/Hare/Localizable.xcstrings，改了要发新版）。"
