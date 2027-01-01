# 项目文档面板

在会话旁边直接看这个项目的文档：项目文件夹里的 Markdown 和 HTML，不管放在哪个目录，
支持「先改文档、再让 agent 照着做」的文档驱动开发。2026-11-29 起。

agent 生成的 HTML 看板 / 报告（入口页 + 同目录的脚本、样式、数据文件、图片，可能多页）**像一个真正的静态网站那样直接浏览**：
面板里的 iframe 指向 relay 上的真实地址，相对资源、`fetch` 取数、模块脚本、CSS 里的资源、页间跳转、锚点都照常工作，
也可以在新标签页整页打开。2026-11-30 起，设计见第 11 节。

## 1. 入口

| 位置 | 入口 | 效果 |
|---|---|---|
| 桌面版 | 侧栏视图切换那一排最前面的「文档」 | 右侧面板和终端**并排**出现 |
| 桌面版「目录」Tab | 点 `.md` / `.html` 文件（任意目录下的都行） | 在右侧开一个标签；HTML 同样直接浏览（第 11 节） |
| 桌面版项目文件夹 | 文件夹行的面板图标 | 在右侧开一个[项目页](project-page.md)标签 |
| 手机版 `/m` | 会话行的 ⋯ →「项目文档」 | 全屏显示同一组标签。「返回」和返回键：从清单点开的文档先回到清单，再退出；会话展示时直接打开的，回到终端 |

右侧面板是桌面上唯一看文档、看板和网页的地方。最上面一排是标签，**每个会话各有一组**，跟着会话切换：

- 第一个固定是「清单」：打开路径或链接、最近展示、项目文档清单。会话开在主目录里时不列清单，写「这个会话没有在项目目录里」。
- 从清单、终端里的路径、「目录」、项目文件夹打开的，以及 agent 展示的（第 12 节），各占一个标签；已经开着的就切过去，不重复开。
- 文档里的链接在本标签内跳转，「←」退回。
- 切标签、换会话、收起面板再回来，登录票在后台续期，看板、网页和文档都是原来的样子，不重新加载。刷新页面后标签还在（`sessionStorage` 的 `hare-doc-tabs`），点到才加载；退出登录后不留给下一个登录的人。
- 没有打开会话时也能从侧栏打开文件和项目文件夹，这些标签会并进接着打开的会话。
- 点清单里的一篇，那一行立刻显示正在打开；还没打开就去看别的，不会再被拽回来。看过的先显示手里那份，同时去核对（第 5 节）。
- 清单可以只用键盘：过滤框里按 ↓ 进清单，↑ ↓ Home End 移动，回车打开，打开后焦点在正文上，直接用方向键和空格滚动。
- 点 × 或中键关标签；焦点在标签上时，方向键、Home、End 切换，Delete 关闭。关掉的可以从「最近展示」找回。
- 拖面板左边缘调宽度（最窄 320px，也始终给终端留 320px），靠近正中会停在正中，双击也回到正中；拖到右边收起，拖到左边铺满。「展开」同样铺满整宽盖住终端，「并排」或 Esc 回来；最右边的按钮收起面板。
- [左右分屏](split-view.md#3-会话和页面放在一起)时，文档盖在会话自己的那一半上，两半可以各看各的。
- 开关按会话记在当前浏览器标签页里；展开、宽度、文内目录是否展开按浏览器记住（`localStorage` 的 `hare-docs-panel` / `hare-docs-toc-open`）。

relay 没有声明 `show/1` 时，文档直接在「清单」标签里打开。

文档上方的按钮：

| 按钮 | 作用 |
|---|---|
| ← | 退回上一篇（点文内链接跳走之后才有） |
| 目录 | 这篇文档的标题目录，markdown 和 HTML 都有，点一项滚过去。够宽时排在正文旁边，窄时浮在右上角 |
| 把路径给 agent | 把这篇文档的路径（带引号转义）敲进当前会话的终端输入，**不回车** —— 接着自己写要它做什么。文档盖住了终端的话会先让开 |
| 飞书同步 | relay 配置自建应用后，`.md` / `.markdown` 显示绑定入口和同步状态；设置里连接个人账号。见[飞书文档同步](feishu-doc-sync.md) |
| 复制路径 | 复制绝对路径 |
| 新标签页 | 只有直接浏览的 HTML 才有：在浏览器新标签页里整页打开同一个预览地址（第 11.2 节说明它多久过期） |
| 刷新 | 立刻重读正文，并重读它引用的图片 / 样式 / 脚本；直接浏览的 HTML 是重新载入 iframe 里当前那一页 |

面板里不能编辑文档：文档由 agent 或你在编辑器里改，面板负责看和「指给 agent」。绑定飞书文档后，同步引擎也可以更新该文件，规则与格式限制见[飞书文档同步](feishu-doc-sync.md)。

## 2. 列出哪些文件

项目里的 markdown（`.md` `.markdown` `.mdx`）和 html（`.html` `.htm`）都列，放在哪个目录、多深都算。

项目根由开发机按会话的目录现算：在 git 工作区里就是这个工作区的顶层（链接工作树有自己的顶层，
看到的是那棵工作树里的文档），不在仓库里就是会话目录本身。

清单按顶层目录分组，先后是：

| 分组 | 说明 |
|---|---|
| 核心 | 项目根目录下的文件。置顶的顺序：`README*` → `CLAUDE.md` → `AGENTS.md` → `LESSONS_LEARNED.md` → `CHANGELOG*` → `CONTRIBUTING*`，其余按名字 |
| 文档目录 | 根下的 `docs/` `doc/` `spec/` `specs/` `design/` `rfcs/` `adr/` `plans/` |
| 看板 / 报告目录 | 根下的 `dashboard/` `dashboards/` `board/` `boards/` `report/` `reports/` `site/` `out/` `output/` `outputs/` `results/` `viz/` `charts/` `html/` `preview/` `notebooks/` |
| 其余目录 | 按名字 |
| agent 目录 | 根下的 `.claude/` `.codex/`，只列 markdown |

不列的：

- 点开头的目录和文件、`node_modules` `dist` `build` `target` `coverage` `vendor` `third_party`
  `__pycache__` `venv` `site-packages` `_build` `_site`、别的名字的 Python / conda 环境，以及 `.claude/worktrees`（那里面是另一棵工作树，不是这个项目的文档）。
- 里面另有一个 git 仓库的目录：那是另一个项目，单独加进来。
- 在 git 仓库里时，被 `.gitignore` 忽略的文件：常常是别人的资料或生成的东西。例外是文档目录、agent 目录，看板目录里往下 3 层以内的 html，
  和其余顶层目录的 `index.html` / `index.htm`：导出的看板多半不进 git。
- 主目录和它的上级不是一个项目，只列最上面一层，不往下走。
- 「点开头的」与私钥 / 证书一类的名字（`id_rsa*` `id_ed25519*`、`.pem` `.key` `.p12` `.pfx` `.jks` `.keystore` `.kdbx` `.ppk`）
  用的是同一个判定函数（`lib/project-docs.js` 的 `privatePathReason`），直接浏览拒绝提供的也是这些（第 11.5 节）。
- 清单里没有的文件，在「目录」Tab 里点开即可。
- 指向文件的软链接照常列出（按真实位置过黑名单）；指向目录的软链接不跟进去。
- `fileAccess.blockedDirs` 黑名单里的路径不列，也读不了。另有几处不受这项配置影响、一律拦下：`<HARE_HOME>/config.json`，
  relay 的数据目录（`<HARE_HOME>/relay`、`relay-node`、`relay-cluster`，以及 `~/.hare` 下同名目录），
  和没配 `DB_PATH` 的 relay 放在代码旁 `packages/server/` 的 `users.db`、`jwt-secret`、`cluster.json`、`cluster-members.json`。
  请求的路径和黑名单里的路径都按解析过软链接的真实位置比：`~/.ssh`、`~/.codex/auth.json` 等本身是软链接时，它们指向的位置同样读不了。
  读文件、列目录、`hare show` 和挂文档时，路径途中的每个软链接也要过黑名单：`~/.aws/credentials` 链接到别处时，从 `~/.aws` 进去读不了；
  直接打开它指向的文件不在此列，要拦就把那个目录写进 `blockedDirs`。

清单有上限，**到了上限会在清单底部写明**，不会悄悄少：

| 上限 | 默认 | 到了之后 |
|---|---|---|
| `maxDocs` | 1000 篇 | 留下根目录的和最近改过的，写明一共列了多少篇 |
| `maxEntries` | 50000 个文件和目录 | 「文件太多，只找了前 50000 个文件和目录，更深处的文档可能没列出来」。先找文档目录，再从离根近的找起；在 git 仓库里由 git 找，没有这一条 |
| 读不了的目录 | — | 「这些目录读不了：…」 |

开发机边找边让出线程，不耽误终端；找一遍要一两秒的大目录，隔几十秒才重找一次，扫描最多占二十分之一的时间（`lib/project-docs-list.mts`）。

## 3. 清单上的标记

看过的文档后来又改了，标「有新改动」（代替 git 标记），看过就去掉。打开以后，新写的和改过的段落、列表项、表格行、代码块旁边有竖线，
右下角写着「上次看过之后改了 3 处」，「下一处」依次跳过去，× 表示都看过了，之后再改的才算新的。只适用于 Markdown。只挪了位置的不算；删掉的看不出来。
第一次看的文档，从第一次看到的内容算起。一篇开着的时候比较的起点不变；切走又切回来、内容又变了，就从切走时看到的算起。
浏览器只存最近 100 篇的段落指纹，不存文字，所以每台设备各算各的，退出登录就清掉；超过 2000 段的文档只在清单上标，正文里不标（`src/docs/doc-seen.ts`）。

每篇一行：标题和文件名、类型（html 标「HTML」）、git 状态、修改时间（「刚刚」「5 分钟前」……）。

| git 状态 | 显示 | 含义 |
|---|---|---|
| `untracked` / `added` | 新文件 | 还没提交过 |
| `modified` | 改过未提交 | 相对上次提交有改动（暂存没暂存都算） |
| `ignored` | 已忽略 | 被 `.gitignore` 忽略 |
| `clean` | 不标 | 与上次提交一致 |

标题在文件的前 4 KB 里找：Markdown 是第一个标题，HTML 是 `<title>`。没有标题，或标题说的就是文件名时，只写文件名。过滤框按路径和标题找。
开发机按文件的大小和修改时间记住标题，没改过的不重读（`lib/doc-titles.mts`）。旧 daemon 不带标题，照旧只有文件名。

状态来自**一次** `git status --porcelain=v1 -z --untracked-files=all --ignored -- <文档所在的那几个路径>`
（`GIT_OPTIONAL_LOCKS=0`，不抢仓库锁；5 秒超时）。不在仓库里时不带 git 字段；git 跑失败时清单照给，底部写明原因。

## 4. 渲染

### markdown

- GFM（表格、任务列表、删除线、自动链接）、代码高亮（highlight.js 常用语言集）、标题锚点 + 目录。
- 开头的 frontmatter（`---` 包住的 `键: 值`）显示成一块元数据，不当正文。
- 文内链接：`#锚点` 在本篇里滚过去；指向项目里 `.md` / `.html` 的相对链接**在面板里打开**（可以「←」退回，带 `#锚点` 的打开后滚到那里）；
  站外链接开新标签页；指向别的文件的链接不打开，改为复制它的路径并提示。流程图里的链接（`click A "…"`）一样，图里的别的东西（表单、图片热区）点了都不会离开这一页。
- 相对路径的图片经开发机读回来显示（png / jpg / gif / webp / svg）；读不到的原地写明「图片未加载：路径（原因）」。
- ```` ```mermaid ```` 代码块画成图。mermaid 很大，只在文档里真有图时才动态加载；画失败时显示错误和原文。
- 手机和平板上点一张图或流程图，盖住整个窗口看：点两下放大点中的那一处，再点两下回到打开时的大小；两指捏着缩放，手指滑着看别处。
  打开时整张看得见；流程图缩到整张字就比文档里小了、长截图缩成一条的，先撑满窄的那一边，两指捏小看整张。
  ✕、Esc 关掉它，在 app 里返回键和返回手势也行，文档还停在原处。看着时 agent 改了文档，看着的这张不变；从通知点进一个会话，它让开。
  链接、折叠块标题里的图照旧打开链接、折叠块；徽章、表情那样的小图，正拖着鼠标选字，点的是标着评论的字，浏览器里正两指放大着整页：都不接。
  桌面版不接，浏览器自己能缩放；在新标签页里单独打开的文档，窗口窄到 700 像素以内时按手机排，也接。
- 表格的列在面板宽度里分，格子里的字折行，短的格子不折，长的每列至少留 5 个字的宽度；列太多放不下时表格自己横向滚动。长代码行横向滚动。
  正文里的长路径、长网址放不下就折开。宽的流程图最多缩到原来的七成，再窄就自己横向滚动。
- 正文一行最宽 54 个字，展开后也不拉长。正文 14.4 像素，平板的 `/m` 上 16 像素（表格仍是 14.4）。浅色 / 深色主题各一套配色。
- 长文按标题分段解析、分段画（`markdown-split.ts` `markdown-blocks.ts`）：先画出开头，其余分批补上；文件变了只重画改过的段，
  没改的段还是原来的节点，选中的文字、代码块的横向滚动位置、画好的图都在。分段的结果与整篇一起解析相同，拿不准能不能分的地方不分。
- 屏幕外的段不排版（`content-visibility`），切标签、拖面板宽度时只排看得见的部分。没有滚动锚定的浏览器（Safari 26 及以前）不启用。
- **文档里写的 HTML** 按 GitHub 允许的标签和属性画（`markdown-html.ts`，rehype-raw + rehype-sanitize）：居中的图标、`<details>`、`<kbd>`、表格等照常显示，
  `<picture>` 按界面的明暗挑图，注释不显示。`<script>`、`<iframe>`、`<style>` 和不认识的标签原样显示成文字（句子里的 `Promise<Row>` 不会丢字），
  事件、样式和 `javascript:` 链接一律去掉，文档自己的 `id` 都加前缀，碰不到页面别处。

### html

有两条路，按 relay 与这台开发机的 daemon 支不支持自动选（`src/docs/site-preview.ts` 的 `siteSupport`）：

| 条件 | 怎么显示 |
|---|---|
| relay 在 `whoami` 里带 `features: ['site/1']`，**且**这台开发机在 `machine_list` 里声明了 `site/1` | **直接浏览**（第 11 节）：iframe 指向 `/preview/<凭据>/<路径>`，相对资源、`fetch`、模块脚本、CSS 里的资源、页间跳转、锚点都由浏览器照常处理 |
| 有一端是旧版本（旧 relay 不带 `features`；旧 daemon 或 Node 低于 22.18 的 daemon 不声明 `site/1`） | **单文件方式**（下面这一小节）：正文经 `read_file` 读回来、三种相对资源内联进 `srcdoc`。文档上方写明是哪一端旧了、单文件方式少了什么，升级后自动换成直接浏览 |

单文件方式只为新旧版本混用的这段时间留着（[roadmap.md](roadmap.md)「项目文档」里记着各机器都升级之后删掉它）。它的做法：

```html
<iframe sandbox="allow-scripts" srcdoc="…" referrerpolicy="no-referrer">
```

- **只给 `allow-scripts`**：页面里的脚本能跑（图表要靠它画）。**没有 `allow-same-origin`** ——
  页面来自开发机，不能让它读到 Dashboard 的登录票、`localStorage`、同源接口。也没有 `allow-top-navigation`、
  `allow-popups`：页面带不走 Dashboard，也开不了窗口。
- 页面引用的、项目里的相对资源在显示前换成 `data:` URL 一起塞进 `srcdoc`：`<img src>`、`<script src>`、
  `<link rel="stylesheet" href>` 三种。站外（http / https）的地址不动，由浏览器自己取。
- **没加载的资源在文档上方列出来**（「页面引用的 N 个资源没有加载」，点开看每一个的路径和原因）：
  不在项目目录内、超过大小上限、类型不支持、文件不存在、以及不内联的那些引用（`video`、`iframe`、图标等）。
- 页面里的链接由注入的一小段脚本接管：`#锚点` 在页面内滚动；指向项目里 `.md` / `.html` 的在面板里打开；
  站外的由面板开新标签页。页面自己 `preventDefault` 过的点击不管。
- 没写背景色的页面按白底显示（深色主题下也是），否则黑字看不见。

## 5. 自动刷新

只在面板看得见、且浏览器标签页在前台时才问开发机：

| 对象 | 间隔 | 做法 |
|---|---|---|
| 正在看的那篇 | 3 秒 | `read_file` 带上已知的 `knownMtime`；没变只回一句 `unchanged`，不传正文 |
| 文档清单 | 10 秒 | 重新 `list_project_docs`，带上次回执里的 `knownHash`；清单（新文档、git 标记、修改时间）没变只回一句 `unchanged`，不传清单 |
| 直接浏览的 HTML | 3 秒 | `site_changes`：relay 让开发机重新 stat **这张预览凭据取过的所有文件**（入口页、样式、脚本、页面脚本 `fetch` 的数据文件……），报出变了的（第 11.8 节） |

开发机按项目根把算好的清单留 5 秒：几个人、几个标签页同时看同一个项目时只扫一次目录、只起一次 `git status`，代价是文档的变化最多晚 5 秒出现在清单上。

内容真的变了才换，换的时候正在看的地方不动，并显示几秒「已更新」。
「不动」由页面自己做（`doc-scroll.ts`）：记着正在读的那一段和它上下几段写的是什么，换完在新的正文里找到它，挪回原处。只有它一个跑到别处去了（做完的移到「已完成」）不跟过去。
它自己也改了，就看上下认得出的两段：中间还是那么多段，就是排在同一个位置的那段，开头不动；少了，让下面的不动。停在开头时不挪，上面新写的直接看到。
图片、图表后到时浏览器自己会挪回来（滚动锚定），没有这个功能的（Safari 26 及以前）也由页面挪。人正在滚时不挪。
转屏、分屏、拖宽度、收起旁边的列表时正文重新折行，停在原来读到的那一行。面板收起、切到别的视图、标签页切到后台，轮询全停；
面板重新露出来时清单立刻重读，正文在下一个 3 秒到点时检查。
刷新失败时旧内容留着，上方写「刷新失败：原因」。清单、正文、预览打不开时，原因旁边有「重试」。

读过的正文、图片和清单留在当前网页的内存里（`doc-store.ts`，正文约 800 万字符、图片约 2400 万字符，超了先丢最久没用的；关掉网页或退出登录就没了）：

- 再次打开、退回上一篇时先显示手里那份，同时带 `knownMtime` 去核对，变了再换。退回时回到上次看的地方。
- 核对时开发机或 relay 明确拒绝（没有权限、文件没了），旧内容撤下，写明原因；只是断线或机器不在线，旧内容留着。
- 鼠标在清单的一行上停 60 毫秒就先读回来；点下去时 `show_open` 与 `read_file`（HTML 是 `site_grant`）一起发，不排队等。
- 断线重连、daemon 重启后，看板的 iframe 和预览凭据继续用，不重新加载；relay 重启后，等开发机连回来才重新载入一次（原因见 11.8 节）。
  机器离线时上方写明，看板留着原来那一页，这时点的「刷新」等它回来再做；正在写的批注和正文看到的位置都还在。

markdown 引用的图片、单文件方式下 html 引用的样式 / 脚本 / 图片变了**不会**自动发现（只盯正文的修改时间），点「刷新」重读。
直接浏览的 HTML 没有这个限制。它变了要整页重新载入，载入后回到正在看的地方：离同一个标题一样远，没有标题就按像素；页面里单独滚动的那一块也一样。
标题、目录和位置由注入的小脚本报出来（`packages/server/annotation-bridge.mts`），面板当作不可信的内容核对（`src/docs/frame-page.ts`）。页面自己的筛选状态不保留。页间跳转照旧留在面板里，目录跟着换成那一页的；批注只对打开的那一篇。relay 是旧版本时没有目录，也不回到原处。

## 6. 消息格式

浏览器 → relay → 开发机 daemon。两个新消息的回复按 `requestId` 只回给发起的那个浏览器连接。

### `list_project_docs`

```js
// 浏览器 →
{ type: 'list_project_docs', machineId, cwd, requestId, knownHash? }
// ← 开发机
{
  type: 'project_docs', requestId, cwd,
  hash: '…',                        // 下面这份清单（不含 requestId、cwd）的 sha256，下次请求带回来当 knownHash
  root: '/Users/kai/work/shop',     // 项目根
  git: true,                        // 是不是在 git 工作区里
  docs: [
    { path: 'README.md', kind: 'md', group: 'core', pinned: true, size: 1834, mtime: 1795999999000, title: '网上书店', git: 'modified' },
    { path: 'docs/report.html', kind: 'html', group: 'docs', pinned: false, size: 20481, mtime: 1795999990000, git: 'untracked' },
  ],
  capsHit: [{ cap: 'maxDocs', limit: 1000 }],   // 没到上限时为空数组
  limits: { maxDocs: 1000, maxEntries: 50000 },
  gitError: '…',                    // 只在 git status 失败时有
}
// 带了 knownHash 且清单没变
{ type: 'project_docs', requestId, cwd, unchanged: true, hash: '…' }
// 失败（cwd 不是绝对路径、目录不存在、被黑名单挡住……）
{ type: 'project_docs', requestId, cwd, error: '原因' }
```

旧版 relay 不转 `knownHash`、旧版 daemon 不认它，都照回整份（旧版 daemon 的回执没有 `hash`，面板之后也就不带 `knownHash`）。
飞书同步只为取项目根时不带 `knownHash`，总是拿整份。

`path` 是相对项目根的 posix 路径；`group` 是 `core` 或顶层目录名；不在仓库里时每篇没有 `git` 字段。

### `read_project_asset`

读文档引用的图片 / 样式 / 脚本。`path` 是绝对路径，必须落在 `cwd` 定出来的项目根里。

```js
{ type: 'read_project_asset', machineId, cwd, path, requestId }
// 可以再带 knownMtime：手里那份的修改时间
// ←
{ type: 'project_asset', requestId, cwd, path, mime: 'image/png', size: 5120, mtime: 1795999999000, data: '<base64>' }
{ type: 'project_asset', requestId, cwd, path, mime: 'image/png', size: 5120, mtime: 1795999999000, unchanged: true }   // 带了 knownMtime 且文件没变
{ type: 'project_asset', requestId, cwd, path, error: '不在项目目录内' }
```

只认这几种扩展名：`.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg` `.css` `.js` `.mjs`。
拒绝原因：`不支持的资源类型：.x`、`不在项目目录内`、`Access denied`（黑名单）、`文件不存在`、`Not a regular file`、
`文件太大（NKB，上限 MKB）`。软链接按真实位置判，指到项目根外面的同样拒绝。

### `read_file`（原有，有扩展）

```js
{ type: 'read_file', requestId, machineId, path, knownMtime?, includeProjectRoot? }
// ←
{ type: 'file_content', requestId, path, realPath, projectRoot?, content, mtime, size }
{ type: 'file_content', requestId, path, realPath, projectRoot?, unchanged: true, mtime, size }   // 带了 knownMtime 且文件没变
{ type: 'file_content', requestId, path, error: 'File too large (2100KB > 2048KB)' }
```

`realPath` 是 daemon 已解析的真实路径，用于在软链接目录的预览中匹配飞书绑定，不需要为匹配再读一遍正文。

relay 为每次向 daemon 发出的读取分配独立编号，向浏览器返回其原请求号。声明 `file-read-id/1` 的 daemon 可按请求号并行处理同一路径的读取。只有路径回执的旧 daemon 在同一连接上逐个处理同一路径的读取，关闭标签页会撤销它尚未下发的请求。

项目文件夹查看器初读正文或手动刷新时发送 `includeProjectRoot: true`。开发机按文件所在目录确定 `projectRoot`：在 Git 工作树里取工作树根，其余取所在目录。旧版 daemon 的回执没有这个字段。

旧版 daemon 不认识 `knownMtime`，每次都回全文，面板照常工作（只是多传了正文）。
`read_project_asset` 的 `knownMtime` 同样如此：旧版 relay 不转、旧版 daemon 不认，都照回整份。
开发机不在线时，relay 对 `list_project_docs`、`read_project_asset`、`read_file` 立即回 `code: 'machine_unavailable'`；旧版 relay 对前两个不回，面板等到超时。
旧版 daemon 不认识两个新消息，面板 15 秒后提示「开发机没有回应（可能不在线，或daemon 版本太旧）」。

直接浏览用的 `site_grant` / `site_changes`（浏览器 ↔ relay）与 `site_root` / `site_open` / `site_pull` / `site_close` / `site_stat`
（relay ↔ 开发机）见第 11.4 节。

## 7. 大小上限

都在开发机 `~/.hare/config.json` 的 `fileAccess` 下，单位 KB。超过上限一律**明确报错**，不截断。

| 键 | 默认 | 管什么 |
|---|---|---|
| `maxDocSizeKB` | `2048` | markdown 正文 |
| `maxHtmlSizeKB` | `8192` | html 正文 |
| `maxAssetSizeKB` | `5120` | 文档引用的单个图片 / 样式 / 脚本 |
| `maxFileSizeKB` | `100` | 其它文件（`read_file` 原有的上限，没有变） |
| `maxSiteFileMB` | `512` | 直接浏览时单个文件的上限（单位 **MB**；按块传，不整个进内存，见第 11.9 节） |

## 8. 权限

和「目录」Tab 的 `list_dir` / `read_file` 同一档：登录用户都能对在线的开发机发，只受开发机侧 `fileAccess.blockedDirs` 约束
（这一点的收紧见 [roadmap.md](roadmap.md)「会话归属隔离」）。`read_project_asset` 比 `read_file` 更窄：限定扩展名、限定在项目根内。
申请直接浏览的预览凭据（`site_grant`）同一档；从会话打开（文档面板、手机版）时带上 `sessionId`，relay 再按会话归属与共享规则校验（第 11.2 节）。

## 9. 代码位置

| 部分 | 文件 |
|---|---|
| 开发机：扫描、git 状态、资源读取、各上限 | `lib/project-docs.js`（纯逻辑，不碰 WebSocket） |
| 开发机：清单哈希（没变只回 `unchanged`）、同一项目根 5 秒内合并扫描 | `lib/project-docs-list.mts` |
| 开发机：收发消息 | `lib/ws-client.js` 的 `_listProjectDocs` / `_readProjectAsset` / `_readFile` |
| 开发机：直接浏览的读文件、分块、目录与 index.html、MIME | `lib/site-files.mts`（TypeScript，Node ≥ 22.18） |
| relay：放行、转发、回复定向 | `packages/server/relay.js`（`BROWSER_POLICY`、`REPLY_MATCH`） |
| relay：预览凭据、`/preview/` 路由、流控与并发、刷新检测 | `packages/server/site-preview.mts`；HTTP 细节（地址拆解、Range、条件请求、隔离头、出错页）在 `site-preview-http.mts` |
| 前端：请求与回复配对 | `packages/server/frontend/src/docs/doc-client.js` |
| 前端：读过的正文 / 图片 / 清单、预读、预览凭据 | `src/docs/doc-store.ts` |
| 前端：打开一篇、正文的读取与刷新、滚动位置 | `src/docs/useOpenDocument.ts` `useDocContent.ts` `doc-scroll.ts` |
| 前端：进度条、出错与重试 | `src/docs/DocFeedback.tsx` |
| 前端：右侧面板与标签 | `src/docs/SessionDocuments.tsx` `doc-tabs.ts` |
| 前端：清单、文档、布局 | `src/docs/ProjectDocsPanel.jsx` `DocList.jsx` `DocViewer.jsx` `useDocsPanelLayout.js`；定时重读清单（带 `knownHash`）在 `useProjectDocs.js` |
| 前端：markdown / mermaid 渲染 | `src/docs/MarkdownDoc.jsx` `MermaidBlock.jsx`；切段在 `markdown-split.ts`，分批解析与沿用节点在 `markdown-blocks.ts` |
| 前端：手机、平板上放大看图 | `src/docs/Enlarged.tsx`、`enlarge.ts`（多大、手势）；盖住整个窗口的那一层 `src/PreviewDialog.tsx` 和附件预览共用 |
| 前端：HTML 直接浏览 | `src/docs/SiteFrame.tsx`、`site-preview.ts`（走哪条路、地址、iframe 消息） |
| 前端：HTML 单文件方式（新旧版本混用时） | `src/docs/HtmlDoc.jsx` `html-inline.js` |
| 前端：手机版文档页 | `src/mobile/MobileDocs.jsx` |

文档面板、markdown 渲染器、mermaid 各自是懒加载的分块，不进首屏。桌面版打开终端后，空闲时预取文档面板的分块。

测试：`frontend/tests/doc-open.test.tsx`（打开、缓存、重试、键盘）、`markdown-split.test.js`（分段与整篇解析结果一致）、
`markdown-blocks.test.tsx`（刷新时沿用节点）、`tests/docs-reading-browser.test.mts`（真浏览器里的锚点、退回、选区、全选复制，各种宽度下的长路径、表格、流程图）、
`tests/docs-reading-place-browser.test.mts`（转屏、agent 改写时正在读的那一行动不动）、
`doc-enlarge.test.tsx` 和 `tests/docs-enlarge-browser.test.mts`（放大看图：哪些接、多大、手指底下的不挪、四个边都滚得到）、
`tests/docs-reading-webkit.test.mts`（在 Mac 上用 WebKit 看同样的改写和放大）。

量流畅度：`node website/tools/perf/docs.mts --rtt 200 --cpu 4 --output <文件>`。它起一套真 relay + 真 daemon + 无头 Chrome，
在示例项目里走一遍打开、切换、刷新、拖宽、批注、重连，报告每一步的耗时、长任务、空白时间和跳动；`--rtt` 是模拟的网络往返毫秒数，
`--cpu` 是 CPU 降速倍数，`--only openPanel,openLong` 只跑其中几步。

## 10. 新旧版本混用与部署顺序

| 组合 | 表现 |
|---|---|
| 新 relay + 新 daemon + 新前端 | HTML 直接浏览 |
| 新 relay + **旧 daemon**（或 Node 低于 22.18 的 daemon） | 旧 daemon 不声明 `site/1`：前端一打开就走单文件方式，上方写明「这台开发机的 daemon 是旧版本…」；拿着凭据直接请求 `/preview/` 的回一页 503「daemon 不支持直接浏览」 |
| **旧 relay** + 新前端 | `whoami` 里没有 `features`：前端走单文件方式，上方写明「Dashboard 服务器（relay）是旧版本…」 |
| 旧前端 + 新 relay / 新 daemon | 旧前端照旧走单文件方式，新增的消息与路由用不到；新 daemon 的 `site/1` 旧 relay 不认，没有影响 |

任何组合都不白屏，也不用等超时：走哪条路在打开 HTML 之前就按 `whoami` / `machine_list` 定好了。

清单的 `knownHash`（第 5、6 节）：旧 relay 不转、旧 daemon 不认，都照回整份清单，面板照常刷新，只是没省下流量。
开发机侧 `lib/project-docs-list.mts` 是新文件，`lib/ws-client.js` 启动即 require 它，两个要一起同步。
清单哈希的测试：`tests/project-docs.test.js`（同一项目根第二次只回 `unchanged`、改文件或 git 状态后整份、扫描失败不留缓存）、
`tests/project-docs-roundtrip.test.js`（真 relay + 真 daemon 透传与回执）、`packages/server/tests/file-requests.test.mts`（relay 转发 `knownHash`）、
`packages/server/frontend/tests/docs-list-hash.test.jsx`（面板沿用清单、飞书取项目根不带 `knownHash`）。

部署顺序：**relay → 各开发机 daemon → 前端**（顺序反了也能用，只是那段时间走单文件方式）。

- relay：`packages/server/site-preview.mts`、`site-preview-http.mts`（新，TypeScript，relay 机 Node 须 ≥ 22.18；启动即被 `relay.js` require，
  漏了 relay 起不来）、`relay.js`、`index.js`、`auth.js`；`bin/cli.js` 与 `lib/config.js`（`server.preview` 的默认值）。重启 relay。
- 开发机：`lib/site-files.mts`（新，TypeScript）、`lib/project-docs.js`、`lib/ws-client.js`、`lib/config.js` 一起同步，**重启 daemon**
  后才声明 `site/1`。daemon 所在的 Node 低于 22.18 时 `site-files.mts` 不加载、不声明 `site/1`，daemon 其余功能照常（先升级 Node 再重启才有直接浏览）。
- 前端：重新构建。

## 11. 直接浏览 HTML 看板

### 11.1 做什么、为什么不再内联

单文件方式（第 4 节）把页面引用的三种相对资源换成 `data:` URL 塞进 `srcdoc`。这对「一个文件的报告」够用，对看板不行：
页面脚本 `fetch` / `XMLHttpRequest` 取同目录的 `data.json`、ES 模块的相对 `import`、CSS 里的 `url(...)` / `@import` / 字体、
`<video>` / `<audio>` / `srcset`、多页之间的跳转、带 `#锚点` 打开，都取不到或不对；正文还受 8 MB 上限。

直接浏览换了思路：relay 上开一组 HTTP 路由 `/preview/<预览凭据>/<相对项目根的路径>`，把「某台开发机上某个项目目录下的文件」
按路径提供出来（经现有的 relay ↔ daemon WebSocket 通道，由开发机读文件、分块回传）。页面有了真实地址，**相对引用天然可用**，
浏览器自己处理一切，不再内联、不再注入脚本。

```
浏览器 iframe / 新标签页                 relay（site-preview.mts）                      开发机 daemon（site-files.mts）
  GET /preview/<凭据>/board/app.mjs  →  验凭据（签名 / 到期 / token_version）
                                         每台机器的并发槽位
                                         site_open{streamId, root, path, offset, preload, known}  →  解析路径、过黑名单与点文件规则、
                                                                                                     stat、打开文件句柄
                                      ←  site_meta{size, mtime, etag, mime, served, data(第一块)}  ←
  ← 200 / 206 / 304 + 隔离头             Range、If-None-Match、If-Modified-Since、If-Range 在这里判
                                         site_pull{offset, length} × 最多 4 块在路上            →  按位置读一块
  ← 边收边写（浏览器读得慢就等 drain）←  site_chunk{offset, data, eof}                         ←
                                         site_close                                              →  关句柄
```

### 11.2 地址与凭据

- **地址**：`/preview/<凭据>/<路径>`。凭据放在**路径段**里，页面里的相对引用（`app.mjs`、`../shared/x.css`、`data.json?t=1`）
  由浏览器按这个前缀解，自然带上它；不靠 Cookie，也不靠请求头。
- **格式**：`p1.<载荷>.<签名>`。载荷是 base64url 的 JSON：`u` 用户名、`tv` 签发时的 `token_version`、`m` 开发机、`r` 项目根（开发机上的绝对路径，开发机定的）、
  `exp` 到期时刻、`n` 随机串，从会话打开时还有 `s` 会话 id。签名是 HMAC-SHA256，密钥由登录票的签名密钥派生（`auth.deriveSecret('site-preview')`，
  不同用途不同密钥）：预览凭据冒充不了登录票，登录票也当不了预览凭据；改任何一个字段（比如换成别的项目根、别的机器）签名就对不上。
- **怎么申请**：已登录的前端经 WebSocket 发 `site_grant{machineId, path, cwd?, sessionId?, requestId}`。
  relay 校验：机器在线且声明了 `site/1`；带了 `sessionId`（文档面板、手机版从会话打开）时按**会话归属与共享规则**（`session-owners.canAccess`，
  与终端、消息同一个判据）校验，看不见的会话回 `forbidden`；不带时（「目录」Tab 的预览）与 `read_file` 同一档（第 8 节）。
  然后让开发机定项目根（`site_root`）：`cwd` 所在的项目（git 工作区顶层，不在仓库里就是 `cwd` 本身）包含这个文件就用它，
  否则按文件所在目录定（在仓库里同样取工作区顶层）。点文件、根外的、黑名单里的在这一步就被拒。
- **用的时候每次都校验**：签名、到期、`tv` 与该用户**当前**的 `token_version` 相等、用户还在。凭据只认这一台机器、这一个项目根。
  带 `s` 的（从会话打开的）还要按签发人**当前**的角色重新判一次会话权限：取消共享、转交之后，旧链接的每个请求都回 403，
  面板的变化检测（`site_changes`）回 `forbidden`、换凭据时被 `site_grant` 拒掉。不带 `s` 的照旧。
- **有效期**：默认 60 分钟（`server.preview.tokenTtlMinutes`）。面板里的预览在剩不到 60 秒时自动换一张新的并重新载入 iframe 里当前那一页；
  凭据被作废（改了密码、重新登录过）时同样换新。新标签页里整页打开的那份没人替它续：过期后再请求得到一页 410「预览链接已过期」，回到面板重新打开即可。
- **撤销登录**：改密码会让 `token_version` +1，此前签发的所有预览凭据下一次请求就回 401「登录已失效」（有测试）。
- **持有即可读**：凭据是一张有时限的「链接即权限」—— 拿到地址的人在过期前能读这个项目根里允许读的文件（与分享链接同一性质），
  所以：不进日志（relay 的日志只记原因、不记地址，有测试核对）；`Referrer-Policy: no-referrer`，页面去取 CDN 上的脚本、点站外链接时不会把地址带出去；
  它换不来任何别的权限（`/api/*` 与 `/ws` 只认登录票）。载荷里的项目根路径是可以解出来的，不是秘密，但会出现在地址里。
- `site_changes` 只认**这个人自己的**凭据、而且机器要对得上；别人的、伪造的一律回 `invalid`，relay 不会替它去问开发机。


### 11.3 隔离：预览页在用户浏览器里能做什么、不能做什么

前提：预览页是开发机上**任意**的 HTML 和脚本（agent 写的，可能被提示注入），而它和 Dashboard 是同一个 HTTP 源（同主机同端口）。
所以它绝不能以 Dashboard 的源执行。先看 Dashboard 的登录态放在哪：

- 登录票是 JWT，存在 Dashboard 源的 `localStorage`（`token`）；HTTP 接口靠请求头 `Authorization: Bearer <票>`（`auth.js` 的 `authMiddleware`），
  WebSocket 靠握手地址里的 `?token=`（浏览器的 WebSocket 设不了请求头）。**relay 不用 Cookie**，没有任何「浏览器自动带上」的凭据。
- 因此同源风险只有一条：页面脚本能不能读到 Dashboard 源的存储。能读到就拿到票，等于完全接管所有开发机。

做法：**每个**预览响应（含出错页、304、预检、markdown 中转页）都带这组头（`site-preview-http.mts` 的 `SECURITY_HEADERS`）：

| 头 | 值 | 为什么 |
|---|---|---|
| `Content-Security-Policy` | `sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads` | 核心。`sandbox` 指令由响应头下发时对整页打开的文档同样生效（MDN：「enables a sandbox for the requested resource」，2016 年起各主流浏览器都支持）；**不含 `allow-same-origin`**，文档的源是不透明的（`origin` 为 `"null"`）。页面里的 `<meta http-equiv>` 只能再加限制、放不宽它（`sandbox` 在 `<meta>` 与 Report-Only 里都不生效） |
| `X-Content-Type-Options` | `nosniff` | 不认识的扩展名回 `application/octet-stream`，浏览器只会下载、不会猜成页面或脚本 |
| `Referrer-Policy` | `no-referrer` | 凭据在地址里，不能经 Referer 漏给 CDN 或站外链接 |
| `Cross-Origin-Resource-Policy` | `cross-origin` | 页面是不透明源，取同一前缀下的图片在浏览器看来是跨源的，`same-origin` 会把它们全挡掉 |
| `Access-Control-Allow-Origin` | `*`（并暴露 `ETag` `Content-Range` 等） | 不透明源里的 `fetch`、模块脚本、字体都是 CORS 请求（`Origin: null`）；凭据在路径里、不靠 Cookie，所以给 `*` 就够，也不需要 `Allow-Credentials` |
| `Permissions-Policy` | 摄像头、麦克风、定位、USB、串口、蓝牙、支付、录屏一律 `()` | 看板用不到，不让它弹权限请求 |
| `Cache-Control` | 文件 `private, no-cache`；出错页、中转页 `no-store` | 每次都按 ETag 问一句，文件一改就拿到新的 |

面板里的 iframe 另带同一组 `sandbox` 属性（两者取交集），并 `referrerpolicy="no-referrer"`。

**从外部网页跳回 Hare 时的边界。** 外部看板的 iframe 保留网页自己的源，以便使用本站存储、Cookie 和需要校验源的接口（第三方 Cookie 仍受浏览器设置限制）。它的权限为
`allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads`，顶层导航保持受限。浏览器先检查目标与 Dashboard 的源不同。
网页随后可以在 iframe 内自行导航。跳到 `/preview/` 时，新文档仍受该响应的 CSP sandbox 约束，源变为不透明。跳到其它 Hare 路由时，旧网页的脚本随导航卸载：
桌面、手机及 SPA 回退只提供发布包内的静态 HTML，构建缺失时显示固定文本。接口数据以 JSON 返回，批注桥是固定 JavaScript，OAuth 回调使用重定向。
开发机提供的 HTML 只通过带隔离头的预览路由作为 HTTP 文档发送。新增返回用户内容的路由时也须保持这一边界。

`tests/site-preview-browser.test.mts` 在 Chromium 的独立网页源和 Dashboard 源各写入不同的存储标记。外部网页在面板沙箱中读回自己的标记，
随后跳到同一 iframe 内的 `/preview/<凭据>/evil.html`。预览页消息的源为 `null`，读取 localStorage 抛出 `SecurityError`，父页面的标记保持原值。

**预览页能做的**：跑脚本（包括模块脚本、相对 `import`）；`fetch` / `XMLHttpRequest` 同一前缀下的任何允许读的文件；
加载站外的脚本、样式、图片；提交表单（只能是 GET 到预览路由，或发往站外）；开弹窗（打开的若是预览地址，同样带沙箱头；打开站外页面时它逃出沙箱正常显示）；
触发下载；向它能访问到的网络发请求 —— 与单文件方式一样，这一条没有收紧（见第 12 节的 roadmap）。

**预览页不能做的，以及为什么**：

1. **读不到登录票**：不透明源没有存储。`localStorage` / `sessionStorage` / `document.cookie` 一访问就抛 `SecurityError`（MDN：沙箱里没有
   `allow-same-origin` 的资源「cannot access localstorage and document.cookie」）。它也碰不到 Dashboard 的窗口：嵌在面板里时 `parent.document`
   抛 `SecurityError`；新标签页是 Dashboard 用 `noopener` 打开的，拿不到 Dashboard 的 `window`。
2. **调不了 Dashboard 的接口**：对 `/api/*` 的请求从不透明源发出，是跨源请求（`Origin: null`）。它手里没有票可放进 `Authorization`，
   relay 又不用 Cookie，所以每个要登录的接口都是 401；而且 `/api/*` 不回 CORS 头，连不需要登录的接口的响应它都读不到（`fetch` 直接失败）。
   带 JSON 请求体的写接口还要先过预检，`/api/*` 不认预检，请求根本发不出去。
3. **连不上 relay 的 WebSocket**：WebSocket 不受同源策略约束，但 relay 握手只认地址里的登录票（浏览器）或 `x-machine-token` 请求头（开发机，浏览器设不了），
   没有票在升级前就回 HTTP 401，连接根本建不起来。
4. **带不走 Dashboard**：没有 `allow-top-navigation`，面板里的页面导航不了最外层的 Dashboard；没有 `allow-modals`，不能弹 `alert` 卡住面板。
5. **读不到项目根之外、读不到点文件和私钥**：凭据只认签发时的那台机器、那个项目根；路径规则见 11.5。
6. **不能借预览路由做别的**：`/preview/` 只接 `GET` / `HEAD` / `OPTIONS`。
7. **和面板的通信只有一种、而且无害**：Dashboard 只接收**那个 iframe** 发来的、`source` 为 `hare-site-preview` 的 `open-doc`，
   并且只在路径是项目根里的 markdown 时才在面板里打开它（`site-preview.ts` 的 `docRequestFrom`）。页面脚本可以伪造这条消息，结果也只是「面板换一篇本项目的 markdown 看」。
   单文件方式的注入脚本那条通道（`hare-doc-frame`）仍只对单文件方式的 iframe 生效。
8. **Service Worker 管不到它**：不透明源注册不了 Service Worker；Dashboard 自己的 `sw.js` 只收推送、没有 `fetch` 处理器，也不会拦截预览请求
  （将来给它加 `fetch` 处理器时要排除 `/preview/`）。

**没设的头**：`Cross-Origin-Opener-Policy` —— 它管的是与打开者之间的窗口引用：预览页本来就和所有页面不同源，
Dashboard 打开新标签页用的是 `noopener`，已经没有可切断的引用。`frame-ancestors` —— 看板常常用 iframe 嵌自己的子页面，
而那时 iframe 的祖先是不透明源，按 CSP 的匹配规则不等于 `'self'`，会把这种合法用法挡掉（按规范推断，没有在浏览器里逐一核对）；
它要防的是别的网站嵌预览页，而别的网站拿不到凭据也就拿不到地址。

**剩下的风险**（如实列出）：页面能在面板里画一个以假乱真的登录框（钓鱼）—— 面板标题栏一直显示的是文档路径，Dashboard 自己从不在 iframe 里要密码；
页面能向用户浏览器能访问的网络发请求（内网探测），这与单文件方式相同；预览地址被用户自己复制出去，过期前别人也能看（11.2「持有即可读」）。

**对写看板的人的影响**：不透明源里没有 `localStorage` / `IndexedDB` / Cookie（库要 try/catch，或放进内存）；
`<canvas>` 上画了预览路由的图片再 `toDataURL` 会被判为跨源污染，`<img crossorigin>` 即可（预览路由回 `Access-Control-Allow-Origin: *`）。

**浏览器实证**（`tests/site-preview-browser.test.mts`，无头 Chrome + 真 relay + 真 daemon）：Dashboard 源的 `localStorage` 里先存好真登录票、
写一个 Cookie，再分别整页打开、嵌进带同一组 `sandbox` 的 iframe 打开一份看板（模块脚本 → 相对 `import` → `fetch('data.json')` → 画 SVG 柱子）。
两种方式下：图都画出来了，CSS 里的背景图和字体都去取了；`self.origin === 'null'`，`localStorage` 与 `document.cookie` 抛 `SecurityError`，
`fetch('/api/me')`（带不带 `credentials`）都以 `TypeError` 失败，`new WebSocket('/ws')` 没连上就以 1006 关闭（升级被 401 拒绝），嵌在 iframe 里时 `parent.document` 抛 `SecurityError`、
父页面的 `iframe.contentDocument` 是 `null`，而 Dashboard 源里的登录票原样还在；点页面里的相对链接跳到第二页、带着 `#top`，第二页同样是不透明源。

### 11.4 消息

浏览器 ↔ relay（回执按 `requestId` 只回给发起的那条连接）：

```js
{ type: 'site_grant', machineId, path, cwd?, sessionId?, requestId }
// ←
{ type: 'site_granted', requestId, machineId, token, url: '/preview/<凭据>/board/index.html', base: '/preview/<凭据>/',
  root: '/home/kai/shop', rel: 'board/index.html', expiresAt, ttlMs }
{ type: 'site_granted', requestId, machineId, code, error }   // code：offline / machine_outdated / forbidden / not_found / bad_path / revoked …

{ type: 'site_changes', machineId, token, requestId }
// ←
{ type: 'site_changes_result', requestId, machineId, changed: ['board/data.json'], page: 'board/page2.html', tracked: 7 }
{ type: 'site_changes_result', requestId, machineId, code: 'expired' | 'revoked' | 'invalid', changed: [] }
```

relay ↔ 开发机（`requestId` / `streamId` 都是 relay 生成的随机串；回执只认发给的那台机器）：

```js
{ type: 'site_root', requestId, path, cwd? }        → { type: 'site_root_result', requestId, root, rel, kind: 'file' | 'dir' } | { requestId, code, error }
{ type: 'site_open', streamId, root, path, offset, preload, known: ['"etag"'] }
                                                    → { type: 'site_meta', streamId, size, mtime, etag, mime, served, offset, data?, eof }
                                                      | { …, notModified: true } | { redirect: true } | { code, error }
{ type: 'site_pull', streamId, offset, length }     → { type: 'site_chunk', streamId, offset, data, eof } | { streamId, offset, code, error }
{ type: 'site_close', streamId }                    （不回）
{ type: 'site_stat', requestId, root, paths }       → { type: 'site_stats', requestId, etags: { 'board/data.json': '"…"' | null } }
```

- 一块 256 KB（base64 之后约 342 KB 一条消息）；一个响应最多 4 块在路上，relay 内存里每个响应最多压 1 MB；
  浏览器读得慢（`res.write` 返回 false）就等 `drain` 再拉，不替它攒数据。`site_meta` 顺带第一块，多数资源一个来回就够。
- 开发机给每个流开一个文件句柄（内容来自同一个 inode，传到一半文件被替换不会混进新内容；被原地截短时长度对不上，relay 断开这次响应）；
  60 秒没被拉过、relay 断开、浏览器取消（拖视频进度条、关页面）都会关掉它，同时最多 64 个。
- ETag 是 `"<大小十六进制>-<修改时间毫秒十六进制>"`（强校验器）。`If-None-Match` 命中时开发机连文件都不打开（`known`），relay 回 304。
- Range 只认单段（`bytes=a-b` / `bytes=a-` / `bytes=-n`），多段与格式不对的当没有、回整份；越界回 416；`If-Range` 不符回整份。

### 11.5 路径规则

两头各判一遍，判据与文档面板共用（`lib/project-docs.js`）：

- relay（`parsePreviewUrl`）：路径**逐段**解码，解码之后再判 —— 段是 `.` / `..`、段里有 `/`（`%2F`）、`\`（`%5C`）、空字节（`%00`）、
  中间有空段（`a//b`）、编码不合法，一律 400。
- 开发机（`site-files.mts`）：再判一次相对路径的形状；`resolveInsideRoot`（解析软链接之后必须仍在项目根内、不在 `fileAccess` 黑名单里，
  与 `read_project_asset` 共用）；`privatePathReason` 判**请求的路径**和**解析之后的真实路径**两次（`board/data.json → ../.env` 这种软链接也拦得住）：
  任何一段以 `.` 开头（`.env*`、`.git/`、`.npmrc`……）或是私钥 / 证书一类的文件名，403。`node_modules/` 照常提供（看板常从那里引图表库）。
- 只读普通文件（FIFO、设备文件回 404「Not a regular file」）；项目根本身每次请求都重判（被删了、改进了黑名单都会生效）。

### 11.6 目录与入口页

- `…/board`（目录、不带斜杠）→ 301 到 `./board/`（保留查询串）：否则页面里的相对引用会按上一级目录去解。只有凭据、没有路径时同理。
- `…/board/` → 里面的 `index.html`（没有再找 `index.htm`）；都没有回 404「目录里没有 index.html」。**不列目录**，看目录用「目录」Tab。

### 11.7 页面里的链接

| 链接 | 在面板里 | 整页打开时 |
|---|---|---|
| 页间相对链接（`page2.html#top`）、页内锚点 | 浏览器直接在 iframe 里跳 | 同左 |
| 指向项目里的 markdown（`../docs/design.md`） | 浏览器把它当页面打开（`Sec-Fetch-Dest: iframe`），relay 回一页**中转页**：它请父页面打开那一篇，面板换成 markdown 渲染器显示，「←」回到看板 | 中转页说明这是一篇 markdown，给一个「看原文」的链接（`?raw=1` 回纯文本） |
| 页面脚本 `fetch` markdown | 拿到原文（`text/plain`），中转页只给「当页面打开」的请求 | 同左 |
| 站外链接 | 在 iframe 里打开（单文件方式是由面板开新标签页；直接浏览不再往页面里注入脚本，管不到它）。`target="_blank"` 的照常开新标签页 | 照常 |

从 markdown 文档点 `report.html#summary`：在面板里打开这个 HTML，iframe 的地址带着 `#summary`，浏览器自己滚过去。

### 11.8 刷新

relay 按凭据记下这张凭据**取过的每个文件**和它当时的 ETag（入口页、样式、脚本、页面脚本 `fetch` 的数据文件……，一张凭据最多记 1000 个），
以及 iframe 里最近一次打开的页面（`Sec-Fetch-Dest: iframe` 的 HTML 请求）。前端每 3 秒发一次 `site_changes`，relay 让开发机重新 stat 这些文件：

- 有变化（内容变了、被删了）：前端重新载入 **iframe 里当前那一页**（跳到第二页之后不会被拽回入口页），显示「已更新」；同一次变化只报一次。
  新的一页在旧的下面加载，加载好（最多等 5 秒）才换上，中间不闪白。
- 凭据过期 / 被作废：换一张新凭据再载入。

做不到的（写进了 [roadmap.md](roadmap.md)）：重新载入会丢掉页面里的滚动位置和交互状态；页面用 `history.pushState` 换的「页」relay 看不到，重新载入回到最后一次真正导航到的那一页；
relay 重启后记的文件清单是空的，面板发现后重新载入一次页面，接着检测；整页打开的新标签页没有自动刷新。

### 11.9 上限与配置

| 位置 | 键 | 默认 | 管什么 |
|---|---|---|---|
| 开发机 `fileAccess` | `maxSiteFileMB` | `512` | 单个文件；超了回 413「文件太大（NMB，上限 MMB）」 |
| relay `server.preview` | `tokenTtlMinutes` | `60` | 预览凭据的有效期 |
| relay `server.preview` | `maxStreamsPerMachine` | `16` | 每台开发机同时在传的文件数 |
| relay `server.preview` | `maxQueuedPerMachine` | `64` | 超过并发后最多排多少个请求；排满直接 503「同时打开的预览文件太多」 |
| relay `server.preview` | `openTimeoutMs` | `15000` | 等开发机回 `site_open` / `site_root` / `site_stat`、在队里等槽位的时限 |
| relay `server.preview` | `chunkTimeoutMs` | `30000` | 等一块数据的时限 |

relay 的这组在 relay 机器的 `~/.hare/config.json` 里：`node bin/cli.js --server start` 由 CLI 传进去，systemd 直接跑 `packages/server/index.js` 时在启动时读同一份文件。

### 11.10 出错页

中英文各一份，按浏览器要的语言给（[i18n.md](i18n.md) 第 10 节）。

都是带同一组隔离头的小 HTML 页（面板 iframe 里、整页打开时都读得懂），`Cache-Control: no-store`：

| 状态码 | 什么时候 |
|---|---|
| 301 | 目录不带斜杠 |
| 304 / 206 / 416 | 条件请求命中 / 部分内容 / 范围不可满足 |
| 400 | 路径不合法（`..`、编码绕过、空段……） |
| 401 | 凭据签发后改过密码（撤销登录） |
| 403 | 根外、黑名单、点文件、私钥 / 证书；从会话打开的凭据，签发人已看不到那个会话 |
| 404 | 凭据无效（签名不对、格式不对），或文件 / 入口页不存在 |
| 405 | 不是 GET / HEAD / OPTIONS |
| 410 | 凭据过期 |
| 413 | 文件超过 `maxSiteFileMB` |
| 502 | 读到一半开发机出错、超时没回 |
| 503 | 开发机不在线、daemon 不支持直接浏览、并发排满 |

### 11.11 测试

| 文件 | 覆盖 |
|---|---|
| `tests/site-preview-e2e.test.mts` | 真 relay + 真 daemon + 真 HTTP：相对资源与类型、CORS 与预检、Range、条件请求、3 MB 大文件分块与句柄回收、浏览器中途断开、目录与 301、路径穿越与编码绕过、软链接逃逸、点文件与私钥、凭据篡改 / 伪造 / 过期 / 离线机器、改密码后作废、`site_changes` 越权、刷新检测、markdown 中转页、并发排队与 503、开发机离线与重连、从 git 历史检出的旧 daemon、日志里没有凭据 |
| `tests/site-preview-browser.test.mts` | 无头 Chrome 里的隔离实证（11.3 节末） |
| `tests/project-docs.test.js` | 看板目录进清单、`privatePathReason` |
| `packages/server/frontend/tests/docs-site.test.tsx` | 走哪条路、地址拼接、iframe 消息过滤；面板里的直接浏览：iframe 地址与沙箱、新标签页、数据文件变了重新载入当前那一页、markdown 链接、凭据快到期自动续、「目录」Tab 的预览、退回单文件方式的说明、申请失败的说明 |

## 12. 从会话直接展示

在会话里运行下列命令，或对 agent 说「打开训练看板」。agent 知道路径时可以直接调用 `hare_show`。

```sh
hare show board/ --title '训练看板'
hare show docs/report.md
hare show https://relay.example.com/report
```

桌面会在当前终端右侧开一个新标签，原来开着的标签都留着，输入焦点留在终端里。看着其他会话时，展示的会话行会出现标记，切过去才打开。手机在当前终端底部显示「看板」提示，轻触「打开」进入全屏。同一时刻正在前台查看该会话的设备各自收到展示。任一设备显示内容或用户关闭提示后，relay 为当前账号记下这次展示，其他设备的待看标记随之消失。新标签页可以从历史找回它。共享会话中每个账号分别记录；agent 再次展示同一目标会重新提示。

| 操作 | 入口 |
|---|---|
| 自己打开路径或网页 | 「清单」标签顶部的「打开…」，输入目标后回车 |
| 从终端打开文件 | 点绝对路径、`~/` 或相对会话目录的路径，可带 `:行号`。开发机核实文件存在且允许读取后可点。TUI 把路径拆到相邻两行时，两段均可点；能单独打开的单行路径优先 |
| 从终端打开飞书文档 | 点文档链接。在桌面按住 Cmd / Ctrl 点击可开新标签页 |
| 找回、挂到会话或移除一项 | 「清单」标签里的「最近展示」，手机也可从会话 ⋯ 菜单进入 |
| 长期收藏 | 打开内容后选「加到项目文件夹」和目标文件夹 |

支持 `.html`、`.htm`、`.md`、`.markdown` 和有 `index.html` 的目录。HTML 用第 11 节的预览凭据，变更数据文件、脚本或样式会触发刷新。Markdown 沿用文档查看器。飞书用现有文档组件，地区、权限或文档类型不支持时可以打开原文。

普通 HTTP(S) 网页使用第 11.3 节的外部网页沙箱。relay 逐跳核对 DNS，只对公网目标发无凭据的 GET，并将连接固定到核对过的地址。私有（含 CGNAT）、回环、保留及 relay 本机地址直接交给浏览器加载。
超时、连接失败或公网目标未返回可显示的成功响应时，也由浏览器尝试。标题栏下方的小字提供新标签页入口，可单独关闭。Hare 自身源、HTTPS 面板中的 HTTP 目标以及成功响应中明确拒绝嵌入的 CSP `frame-ancestors` 或 `X-Frame-Options` 会显示原因。HTTP 看板可用主按钮在新标签页打开。
登录态、地区和浏览器策略可能影响实际加载结果；标题栏始终保留原文入口。

### 12.1 会话文档

每个会话有一份「会话文档」清单，列在「清单」标签顶部，点一项在新标签里打开。agent 用技能挂上或取下，不弹出展示：

```sh
hare docs attach docs/plan.md --title '迁移计划'   # 挂上，同 hare show 的目标规则
hare docs                                         # 列出（--json 给机器读）
hare docs detach docs/plan.md                     # 取下；文件已删时按原路径取下
```

对应 MCP 工具 `hare_docs({ action: 'list' | 'attach' | 'detach', target?, title? })`，输入框的 Hare 技能菜单里也有这三项。
用户在「最近展示」里点「挂到会话」、在会话文档里点「从会话取下」，效果相同。上下文压缩后，agent 可以用 `list` 找回这个会话该对照的文档。

会话文档就是最近展示里挂上的那些项，所以不会被新展示挤掉，并且和最近展示一起跟着会话改名、迁移。取下后，这一项退回最近展示。
relay 声明 `session-docs/1`。daemon 发现 relay 没有声明它时，直接返回「请升级 relay」。

### 12.2 存储

最近展示按开发机和会话记录在 relay 数据目录的 `session-shows.json`，重复目标更新到最新位置。默认保留 20 条，先淘汰最旧的未挂上的项，会话文档均保留。会话改名、迁移时一起移动，迁移中项目内的绝对路径随目标目录更新。开发机重连或会话列表暂时为空时保留历史，relay 确认用户已停止会话后清理。部署顺序为 relay、开发机 daemon、前端。relay 和开发机声明 `show/1`。

## 13. 还没做的

见 [roadmap.md](roadmap.md)「项目文档」一节。

## 本地文档批注

在项目文档面板或「目录」预览里点「加到项目文件夹…」。打开 Markdown 或 HTML，选中文字后点「批注」并输入内容。没有批注时不显示批注栏。手机上长按选择文字。点正文高亮定位到线程，点线程里的引文返回原文。文件更新时按引文、相邻文字和位置重新定位；找不到时显示「原文已变化」，保留原来的引文和讨论。

浏览器可以回复、编辑或删除自己的留言，解决或重新打开线程。删除最后一条留言时线程消失。「交给 agent」默认选文件夹内最近活跃的 agent，会话收到引文、文件路径和回复命令。agent 的回复带会话名和工具标签。

批注按开发机和绝对路径存在 relay 的 `doc-annotations.json`。每次订阅、修改和 CLI 读取都经 daemon 检查文件（受文件访问策略限制）。网页上的订阅、新建、回复、解决、编辑、删除和派给会话还要求能访问这份文档：管理员；或自己的项目文件夹里挂着它（含同目录及子目录下从它点进去的文档）；或这台开发机上有自己能看到的会话（自己的、共享给自己的），工作目录或所在 git 仓库包含它。都不满足时回 `annotation_forbidden`，也拿不到线程；订阅之后失去访问权（如被取消共享）就不再推送更新。文件夹是个人的，能访问同一文件的用户共享其批注。移除文件夹关联保留文档和讨论。开发机离线时页面提示离线。

HTML 仍在不透明源沙箱中运行。带批注的预览通过页面脚本读取选区、绘制高亮，父页面校验窗口与文档后通过该页专属的 MessagePort 交换引文和定位事件。
