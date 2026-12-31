# Hare 官网（`website/`）

纯静态站，零构建：手写 HTML / CSS / 少量原生 JS，没有 node 依赖，不从任何 CDN 拉资源。
由 `.github/workflows/pages.yml` 发布到 GitHub Pages（只发布站点文件，本文件和 `tools/` 不发布）。

## 结构

| 路径 | 内容 |
|---|---|
| `index.html` | 中文首页（`/`） |
| `en/index.html` | 英文首页（`/en/`），与中文版互相用 hreflang 标注 |
| `privacy.html`、`support.html`，以及 `en/` 下的同名文件 | iPhone / iPad 应用的隐私政策、帮助与联系。应用里和 App Store 的资料里都链到这里，文件名不要改 |
| `404.html` | 404 页（样式内联，链接用绝对地址） |
| `assets/css/site.css`、`assets/js/site.js` | 样式（深浅色变量都在文件开头）；主题切换与代码块复制 |
| `assets/img/logo.svg`、`logo-dark.svg` | 「三窟」标志（浅底陶橙 / 深底杏橙），与 `favicon.svg`、`favicon.ico`、`favicon-32.png`、`apple-touch-icon.png`、`icon-192.png`、`icon-512.png` 一起由 `node packages/server/frontend/scripts/brand-icons.mts` 从 `docs/brand/` 导出，不要手改（见 [docs/brand/README.md](../docs/brand/README.md)） |
| `assets/img/og-image.svg` → `og-image.png` | 1200×630 分享图（改了 SVG 之后重跑上面那条 `brand-icons.mts`，或单独用 `tools/demo-screenshots/svg2png.js` 导出） |
| `assets/img/screenshots/` | 界面截图（WebP），来源见下文 |
| `robots.txt`、`sitemap.xml` | 给搜索引擎 |
| `llms.txt`、`llms-full.txt`、`llms-full.zh.txt` | 给 AI 助手：按 llmstxt.org 约定写的索引，以及英文 / 中文的全文 Markdown |
| `tools/` | 维护用的脚本，不发布 |

## 站点基址

现在的基址是 `https://tigerdwgth.github.io/Hare/`。它写死在 canonical、hreflang、Open Graph、JSON-LD、
`sitemap.xml`、`robots.txt` 和三个 `llms*.txt` 里（页面内部的链接都是相对路径）。换自定义域名时：

```bash
website/tools/set-base-url.sh https://hare.example.com/
```

然后手改 `README.md` / `README.zh-CN.md` 里的官网链接、仓库 About 的 homepage，以及 iOS 应用里的 `about.website`
（`packages/ios/Hare/Localizable.xcstrings`；已经装出去的应用还会打开旧地址，旧站要留着或者跳转）。

注意：`robots.txt` 只有放在域名根目录才会被爬虫读取。挂在 `tigerdwgth.github.io/Hare/` 下时它不起作用，
换成自定义域名后才生效；`sitemap.xml` 不受这个限制，可以直接在 Google Search Console / Bing Webmaster 里提交。

## 改内容时要一起改的地方

- 两个首页的内容要对应着改；FAQ 的问答在页面正文和 `<script type="application/ld+json">` 的 `FAQPage` 里各有一份，文字必须一致。
- 事实有变（功能、命令、限制、版本号）时同步 `llms-full.txt` 与 `llms-full.zh.txt`。
- 改完更新「最近更新」一节、JSON-LD 的 `dateModified` 和 `sitemap.xml` 的 `lastmod`。
- **数据流向有变就要改隐私政策**：多存了一样东西、多向一家公司发请求、手机上多要一项权限、删除的办法变了，都改 `privacy.html` 和
  `en/privacy.html` 并换掉开头的日期；和收集有关的还要改 App Store Connect 里的「App 隐私」。
- 链接、锚点、中英文是否对应由 `tests/website.test.mts` 检查。
- 页面上写的每一条功能和命令都要能在 `README.md` / `README.zh-CN.md`、`docs/` 或代码里找到出处。

## 界面截图是怎么来的

截图不是从真实环境截的。`tools/demo-screenshots/` 用仓库自己的代码在临时目录里起一套真实的 relay 和两个 daemon
（扮演 `workbox`、`gpubox1` 两台开发机；临时 HOME），开几个名字中性的演示会话，再用无头 Chrome 拍真实前端。
演示会话使用 zmx（每台机器一个私有 socket 目录
`<演示目录>/<机器>/z`）。
机器上要装着 zmx（≥ 1.0.0）：

```bash
npm install && npm install --prefix packages/server    # 仓库根目录执行，演示环境要用到这两处依赖
node website/tools/demo-screenshots/demo-env.js /tmp/hare-demo &     # 打印 READY 之后再拍；记下 PID
(cd packages/server/frontend && npm ci && npx vite build --outDir /tmp/hare-build)
# 验证断线提示，并调用 shots.js 拍全套官网图
node website/tools/demo-screenshots/toppills-shots.mts /tmp/hare-demo /tmp/hare-build /tmp/hare-shots
node website/tools/demo-screenshots/pin-shots.mts /tmp/hare-demo /tmp/hare-shots # 文件夹置顶、手机排序、桌面拖拽与取消置顶
node website/tools/demo-screenshots/flat-shots.mts /tmp/hare-demo /tmp/hare-shots # shots.js 后验证平铺、拖出文件夹、管理员视图
node website/tools/demo-screenshots/selection-shots.mts /tmp/hare-demo /tmp/hare-shots # 真实浏览器验证就地选择并截图
# 验证 harness 标签、深浅色、240px 侧栏、390px 手机及真实 hook 切换（先将前端构建到临时目录）
node website/tools/demo-screenshots/harness-shots.mts /tmp/hare-demo /tmp/hare-build /tmp/hare-harness-shots
kill <demo-env 的 PID>       # 按 PID 停掉自己起的 daemon、逐个 zmx kill 私有目录里的会话，再删掉 /tmp/hare-demo
# 转成站点用的 WebP：桌面图 2040 宽（另出一份 1020 宽的 *-1020.webp），手机图 780 宽
for f in desktop-terminal desktop-docs desktop-project desktop-town; do
  cwebp -q 80 -m 6 -resize 2040 1275 /tmp/hare-shots/$f.png -o website/assets/img/screenshots/$f.webp
  cwebp -q 80 -m 6 -resize 1020 638 /tmp/hare-shots/$f.png -o website/assets/img/screenshots/$f-1020.webp
done
for f in mobile-list mobile-terminal; do
  cwebp -q 80 -m 6 -resize 780 1560 /tmp/hare-shots/$f.png -o website/assets/img/screenshots/$f.webp
done
```

- 演示目录要短，并且路径里不能有真实用户名：会话的工作目录会原样显示在界面上；zmx 按「socket 目录 + 会话名」算
  unix socket 路径（上限 104 字节），目录深了 daemon 会拒绝启动。
- 每一次 zmx 调用都显式带私有目录（`HARE_ZMX_DIR` / `ZMX_DIR`；PATH 里的入口链接到真实二进制，由进程环境传入私有目录），不碰 zmx 的默认目录。
- 会话里跑的是占位程序 `demo-agent.js`（打印一段演示文字，经真实的 `hooks/status.js` 上报状态），不是真实 agent。
  zmx 会话里按绝对路径直接启动它，不靠 PATH 让 shell 去找名叫 claude / codex 的命令（登录 shell 会把真程序排在前面）。
  会话间消息用真实的 `hare msg` 命令发，项目文件夹和待办由 relay 自己的模块写入。
- `shots.js` 按 `aria-label` / `title` / `data-*` 属性找元素并在页面里调 `click()`（`cdp.js` 的 `clickEl`），不按坐标点：
  点错一个按钮（例如「新建会话」）就会开出真实的登录 shell，把主机名拍进去。
- 页面上的内容没有任何改动（应用自己的标志、默认头像都是项目自有素材）。图注里都写明了「演示环境」。
- 拍完逐张放大检查截图，再提交。

## 本地预览

```bash
python3 -m http.server 8765 --directory website    # 打开 http://127.0.0.1:8765/
```
