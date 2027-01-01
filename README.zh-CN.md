<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
    <img src="docs/brand/lockup.svg" alt="Hare（狡兔）" width="240">
  </picture>
</p>

# Hare（狡兔）

[English](README.md) | 简体中文

> 「狡兔有三窟。」——《战国策·齐策四》
> *A cunning hare has three burrows.*
>
> 名字取自这句话：聪明的兔子不会只守一个窝。你的 agent 住在很多个窝里——多台开发机上的终端会话，Hare 是通向它们的同一个入口。

[官网](https://tigerdwgth.github.io/Hare/) · [快速开始](#快速开始) · [命令](#命令) · [部署](#部署) · [文档](#文档)

[![License: MIT](https://img.shields.io/badge/license-MIT-2fa35c.svg)](LICENSE)
[![Node.js >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-2fa35c.svg)](package.json)
[![GitHub: Tigerdwgth/Hare](https://img.shields.io/badge/GitHub-Tigerdwgth%2FHare-1d1b16.svg?logo=github)](https://github.com/Tigerdwgth/Hare)

Hare（狡兔）是一个自托管（self-hosted）的开源 multi-agent 控制台（dashboard）：把分散在多台开发机上的 Claude Code、Codex、OpenCode 会话（跑在 zmx 里）汇到一个网页里，看项目进展和文档、看状态、开终端。MIT 协议。

**下一代 ADE（Agentic Development Environment，面向 agent 的开发环境）。** 你的 Claude Code、Codex、OpenCode 会话分散在多台开发机的终端会话里，Hare 把它们汇到一处：

- **飞书文档同步**：项目 Markdown 绑定个人飞书 / Lark docx，按修订号同步并处理冲突。[配置与当前格式限制](docs/feishu-doc-sync.md)。
- **每个项目一页**：agent 记得住很长的上下文，人记不住，所以 Hare 按项目把它们整理给人看。点文件夹先看到什么在等你、项目做到哪了、最近改过的文档，再往下是待办和会话。整个目录也能加进来，里面的文档一改就跟着变。桌面和手机都行。[详情](docs/project-page.md)。
- 项目文件夹可直接打开本地 Markdown 和 HTML，选中文字即可批注。人和 agent 都能回复，桌面和手机实时同步。
- **Web Dashboard**：有桌面版和手机版 `/m`。在这里看所有会话的状态、打开完整终端。
- **提醒**：macOS 菜单栏状态灯、手机系统通知、飞书群机器人，不开网页也能知道哪个会话在等你。
- **会话之间**：agent 可以给别的会话发消息、新开一个会话，也能把一个对话迁到另一台机器上接着跑。

## 架构

```
 开发机 A ─┐  终端会话（zmx）：claude / codex / opencode / shell
 开发机 B ─┼─ daemon ──WebSocket──▶ relay（中央服务器）◀── 浏览器：桌面版 / 手机版 /m
 开发机 C ─┘   ├ hooks/status.js      agent 状态事件      ◀── macOS 菜单栏状态灯
               ├ MCP 服务 + 命令行     消息 / 迁移          ──▶ Web Push / 飞书群机器人
               └ 负载上报、对话绑定台账、上传落盘
```

| 部分 | 位置 | 职责 |
|---|---|---|
| daemon | `lib/`、`hooks/`、`bin/` | 跑在每台开发机上，负责：<br>• 扫描本机的 zmx 会话，包括手动建的会话<br>• 给浏览器开 PTY 终端<br>• 读 agent 的 hook 事件，算出会话状态<br>• 上报 CPU、内存、GPU 负载<br>• 通过本机 socket 给 agent 提供 MCP 工具和命令行<br>会话本身托管在 zmx 里、不在 daemon 里，daemon 重启不影响会话 |
| relay | `packages/server/` | 负责账号登录、会话归属与共享、置顶、项目文件夹（`project-folders.json`）、会话间消息（只存内存）、迁移编排和通知下发。转发给浏览器的数据都先按用户过滤 |
| 前端 | `packages/server/frontend/` | React 写的前端，有两个入口：桌面版 `/` 和手机版 `/m` |
| 菜单栏 | `packages/menubar-macos/` | Swift 写的小应用，在菜单栏和刘海两侧显示会话的状态和名称，不显示消息。下拉菜单里的名称和会话列表一样，可能是 agent 按你的提问生成的标题；刘海两侧自己展开的部分从不显示标题 |

## 功能

### 会话聚合与终端

| 功能 | 说明 |
|---|---|
| 多机会话列表 | 所有在线开发机的会话都汇在一个列表里，包括手动建的会话。会话可以归进**跨开发机的项目文件夹**：一个文件夹里可以放任意几台机器上的会话，文件夹可以多级嵌套；文件夹树存在 relay 上，每个用户各有一棵，桌面版和手机版看到的是同一份。没归进文件夹的会话在桌面和手机均按最近活动时间平铺，逐行标出开发机；管理员仍可按人分组。重命名会真的改会话名（zmx 会话的 socket 名不变，新名字记在标签里）（[docs/session-folders.md](docs/session-folders.md)、[docs/terminal-backends.md](docs/terminal-backends.md)）。新建会话时在表单里选择开发机并记住上次选择；目录页单独选择并记忆开发机。文件夹直接显示在置顶区之后、未归类列表之前，各自可折叠并显示等你处理的件数，每个文件夹还能把一个会话置顶在文件夹最前面；顶部「新建」旁的文件夹图标用于新建文件夹。 |
| 完整终端 | 浏览器里直接 attach 到 zmx 里的会话。往终端里粘贴截图或拖入文件时，文件会传到这个会话所在的开发机，并把路径敲进终端。往终端底部的输入框里粘贴 / 拖入图片或文档，会先挂成附件卡片（图片有缩略图，图片和文本类文档可以点开预览），回车时路径才和文字一起发出（有卡片还没传完或没传上去时回车不发；因为连接断开没传上的卡片可以点「重试」）。手机和平板上，「图片/文件」键选的、拖进终端的、从别的 app 分享来的，和 https 页面上「粘贴」键贴进来的图片，也都先成为卡片。终端一直停在最新输出，往回翻了才离开；「⤓ 最新」回到最新输出（zmx 会话的回滚历史回放在浏览器终端里，直接在那里滚回底部）。支持中文输入法。桌面版的输入框里按 Shift+Tab 直接发给程序（Claude Code 用它切换模式），框里的字不动。终端里的网址点一下就打开，被折成几行的也是完整地址；复制多行代码时，被屏幕宽度折开的行会拼回去，粘贴即可执行；Codex 回复里的图片直接显示在终端里（[docs/terminal-backends.md](docs/terminal-backends.md)） |
| 终端直连 | 浏览器和开发机在同一个 Tailscale 网络里时，终端输出和按键直接在两者之间走，不再绕 relay；登录、权限和会话列表仍经 relay，由它给每个终端签一张短时有效的票。连不上或连接断了（换 Wi-Fi 约 10 秒内会发现），终端自动改经 relay 重新打开，之后再自己切回直连：开发机报了新地址（daemon 重启后端口会变）或面板重新显示时马上试，否则 10 秒后试，间隔翻倍到 5 分钟一次。没有人经 relay 看某个会话时，开发机不再把它的输出发给 relay。https 页面要 `wss://` 地址（[docs/direct-terminal.md](docs/direct-terminal.md)） |
| 多入口 relay | 几台机器各跑一个 relay 组成集群（各自的数据目录里放一份 `cluster.json`）：打开任意一台都能用，账号、开发机、会话、文件夹、任务都是同一套。一台当主、数据只在它这里写，其余几台把请求原样转给它、每秒同步它的数据文件，页面资源（`/assets/*`）本机构建里有的就自己出；主挂了，名单里排在最前、有数据的那台约 10–15 秒内接任，开发机和浏览器自己重连。daemon 从 relay 那里记下各台地址，连不上就换下一台，不用改配置。tailnet 里的每台开发机也都是入口：daemon 在 `http://<这台开发机>:7383` 提供 Dashboard，转给它连着的 relay，自己不存数据。管理员可以在「开发机」面板把自己的开发机标成「可接任」：它会跑一个 relay 节点、存一份完整数据，固定的 relay 全挂了时由它当主，不用手改 `cluster.json`（[docs/multi-relay.md](docs/multi-relay.md)）入口配了 `server.httpsEntry` 时，用 http 打开的页面会跳到这个 https 地址（docs/multi-relay.md 第 5 节）。 |
| 归属与共享 | 每个会话都属于一个用户。普通用户只看得到自己的会话和别人共享给自己的会话。每台机器可以设一个默认主人，窗口可以共享给指定用户。被共享的人能一起看、一起敲，停止会话、删除对话记录只有主人（或管理员）能做。管理员可以在会话右键菜单（手机上是会话操作）里「转交给…」别的用户 |
| 置顶 | 任意层级的文件夹和不同机器上的会话都可以置顶到列表最上面。文件夹带完整子树，排在置顶会话前面，可调整置顶顺序。置顶按用户记在 relay 上，所以桌面版和手机版看到的是同一份 |
| git 标记 | 会话行上显示它所在的仓库、分支和工作树（[docs/git-worktree-display.md](docs/git-worktree-display.md)） |
| 项目文档 | 在 Dashboard 里看会话所在项目的 markdown / HTML 文档，文件变了自动刷新。桌面版在侧栏顶部的「文档」，手机版在会话的 ⋯ 里。手机和平板上点一下 Markdown 文档里的图或流程图就能放大看。每个会话还有一份「会话文档」清单，列在面板顶部，agent 用 `hare_docs` / `hare docs` 挂上或取下（[docs/project-docs.md](docs/project-docs.md)）。在[项目页](docs/project-page.md)上可以把一份 Markdown 或 HTML 设为项目文档：页面显示里面的「现状」，agent 开工前用 `hare_project` / `hare project` 查它 |
| HTML 看板 | agent 生成的 HTML 看板 / 报告像真正的静态网站一样直接浏览，在文档面板里或新标签页打开：相对的脚本和样式、`fetch` 取数据文件、ES 模块、CSS 里的图片和字体、页间跳转、锚点都能用。「目录」Tab 里点 `.html` 也这样打开。有目录；页面取过的任何文件变了就重新载入，停在正在看的地方。页面跑在不透明源的沙箱里，碰不到 Dashboard 的登录态和接口。relay 或 daemon 是旧版本时面板退回单文件方式并写明原因（[docs/project-docs.md](docs/project-docs.md) 第 11 节） |
| 手机版 `/m` | 单独为手机做的界面。桌面版「设置 → 手机」有它的二维码，相机一扫就能在手机上打开。发送键在输入框里；下面一排是 Esc、^C、Tab、方向键（按住连发）、回到最新输出，「更多」里是桌面版的其他快捷键（`/clear`、`/compact`、粘贴、Shift+← 等）。大平板的左边一直放着会话列表。平板上（半屏也算）`/clear`、`/compact` 直接排在这一排里，再宽一点「模型」也在。「模型」显示这个会话用的模型和思考强度，切换时不打断它 |
| 断线与重连 | 打开页面还没连上时，会话列表显示「连接中…」，不会误报没有开发机。连接断开两秒还没连回来，终端的标题行里倒数下一次重试，点一下马上重连（没开着终端时是顶部横幅）；这期间终端的大小、位置都不变，选中的字留到重新连上为止。relay 重启后，会话列表照原样留着等开发机回来；等了五秒还没报来会话的开发机，会话才从列表里去掉，标题行和列表末尾会说它不在线还是正在连；管理员移除了的开发机，会话当场去掉。手机锁屏、换网之后回到页面，会先确认原来的连接还通不通，不通就马上换一条。断线期间（或开发机掉线时）在终端里敲的字先存着，最多 4 KB，连上并重新打开终端后按原顺序发出，会话已经结束的不再存；终端底部的输入框照样能打字，连上后再按一次回车发出。刚发出去的一句如果连接先断了、没得到确认，或者开发机刚好不在了，会放回输入框并提示，由你决定要不要再发。重新打开终端时（重连、从后台回来）历史不在眼前从头滚一遍，放完了画面一次换上；正往回翻着的一直停在那几行，别的设备打开同一个会话时也是。没发出的字、还没得到确认的一句，在刷新页面、手机系统收掉页面之后还在（已经传到开发机的附件变成字里的一段路径；手机上保留一天，退出登录就删）。「目录」里开发机不在线时当场报错，15 秒没有回应也提示，都能点「重试」 |
| 停止与改名 | 停止会话、退出登录用页面里的确认框。确认停止后行上显示「停止中…」，按钮变灰，不会重复发送，20 秒没回应会提示。改名后行上立即显示新名字（空格、点、冒号按开发机的规则换成连字符），失败或断线时恢复原名 |
| 会话标题 | 会话可以显示它在 agent 里的名字：Claude Code、Codex、OpenCode、agy 生成的标题代替 `new-claude-…` 这类自动起的名字，在 Claude Code 里 `/rename` 也会代替 Hare 里的名字。在 Hare 里起的名字，只有之后又在 Claude Code 里改成另一个名字才会被换掉。会话菜单里有一项可以在两个名字之间切换。会话地址和链接不变，标题不会出现在通知里（[docs/session-folders.md](docs/session-folders.md#会话标题session-titles)） |
| 顶部标签 | 开着的会话可以像浏览器标签一样排在终端上方，侧栏收成窄条：设置 → 外观 →「会话标签位置」（[docs/appearance.md](docs/appearance.md#会话标签位置)） |
| 左右分屏 | 终端区分成两半，每半放一个会话或一页（项目页、文档、网页）：两个会话并排看，不在同一台开发机上也行，或者一边文档一边终端。点终端上方的分屏按钮、会话菜单里的「分屏打开」，或者把会话从列表、标签上拖到一边。有强调色线的那一半拿着键盘，会话的文档盖在它自己那一半上。拖分隔条调宽度，拖到边上收起那一边。平板横着拿时手机版和 app 也能分屏，左右各一台手机的样子，做法照 iPhone Duo：拖顶栏分屏和对调，点一下分隔条把两个会话配成一对，以后一起打开（[docs/split-view.md](docs/split-view.md)） |
| 键盘与触屏 | 桌面版：⌘K（Mac）/ Ctrl+K 聚焦会话搜索（焦点在终端里时 Ctrl+K 仍交给终端），搜索框里回车打开第一条结果、↑↓ 在结果间移动；Alt+Shift+↑/↓ 按侧栏顺序切换会话（标签放在顶部时按标签顺序），Alt+J 跳到下一个需要你处理的会话；AGY 会话里 Alt+M（Mac 上是 Option+M，手机上是输入框里的「Alt M」键）发出输入框里的内容且不排队；点当前会话的行会把焦点放回终端。平板接着键盘时这几个键也能用，没点输入框就打字，字也进眼前这个会话的输入框；接着触控板、鼠标时，终端里的链接和文件一点就开，拖过去就选中并复制，右键就是那里的「⋯」。侧栏的分隔条、左右两边之间的分隔条可以用 Tab 选中后按 ←/→ 挪。没有悬停的触屏设备上，会话行常驻停止按钮和「⋯」菜单按钮，「需要你」里的行只有「⋯」 |

### 状态感知

| 功能 | 说明 |
|---|---|
| 状态灯 | 桌面、手机和菜单栏共用五种状态：工作中、等你确认、等你回答、已完成、空闲。「需要你」集中显示自己的会话和共享给你的会话里的权限、提问和未读的完成事件；管理员能在列表里看到别人的会话，但它们不进「需要你」。在任一端打开会话，即可同步已读。浏览器标签页标题前显示有几个会话在等你，例如「(2) 」，切到像素、用量页也保留；这时标签页图标多一个圆点。 |
| 手机 / 飞书通知 | 会话等你确认、做完了、或者 agent 在问你时，给会话的主人发系统通知（Web Push）和飞书群机器人卡片。通知里只有会话名、状态和机器名（[docs/notifications.md](docs/notifications.md)） |
| 像素小镇 | 每个会话对应一个像素小人，按会话状态走动 |
| macOS 菜单栏状态灯和岛 | 只看属于你的会话。刘海两侧的岛（样式参考 Claude Island）显示哪些会话在工作、做完了、在等你，有会话等你时自己展开。菜单里置顶的会话排在最上面，其余按创建先后排。点一个会话，会切到已经开着的 Dashboard 标签页（从哪个入口打开的都算）并打开它（[packages/menubar-macos/README.md](packages/menubar-macos/README.md)） |

### 多 agent 协作

| 功能 | 说明 |
|---|---|
| 会话间消息 | agent 可以看有哪些会话、读别的会话的输出，给它发一句话，也能新开一个会话把一件事交给它：<br>• MCP 工具 `hare_list_sessions` / `hare_read_output` / `hare_send` / `hare_reply` / `hare_spawn`<br>• 命令行 `hare msg`<br>对方空闲时才送到；对方正在跑或停在确认框时先排队。回信会粘回发送方的会话，不用等。消息只存在 relay 的内存里，不落盘（[docs/session-messaging.md](docs/session-messaging.md)） |
| 跨机迁移 | 把一个 agent 对话迁到另一台机器继续跑。还没提交、没推送的改动一起带走，在目标机新开一个 worktree（分支 `hare/migrate/<id>`）还原。源机的会话关掉，对话归档 30 天（MCP 工具 `hare_migrate`，命令行 `hare agents migrate`，Dashboard 右键菜单「迁移到…」） |
| 负载感知 | 每台开发机上报 CPU、内存和 GPU 显存，在「设置 → 开发机负载」和 `hare machines` 里看。新建会话和迁移时按负载推荐机器；机器持续吃紧时，提示哪些空闲会话可以迁走 |

### 运维与账号

| 功能 | 说明 |
|---|---|
| 崩溃恢复 | daemon 启动时在 **zmx** 里建回台账中丢失的 agent 会话。面板名称、归属和工作目录沿用原值，agent 按登记的对话 ID 接回。装成服务后开机自动恢复。[恢复与迁移步骤](docs/terminal-backends.md#8-开机恢复-agent-会话) |
| 用量统计 | Dashboard 的「用量」视图（桌面版在侧栏顶部的视图切换里）汇总三家 agent 的花费（见下文[用量统计](#用量统计)） |
| 账号额度 | 顶部浮条显示 Claude Code、Codex、agy、Grok Build、Grok Bot 和 OpenCode Go 各账号，以及自建 claude-relay-service 中转上的 Codex 账号的周剩余额度，点开可看五小时等全部窗口及重置时间，也可以隐藏某个账号或整条浮条。[账号额度](docs/usage.md#account-quota--账号额度) |
| codex 自动续跑 | 从 Dashboard 新建的 codex 会话遇到容量不足或 429 限流时，自动给它发 `continue`（见下文） |
| Claude Code hook | 安装向导可选装四个 hook：`PreToolUse` 拦截危险命令（见下文[危险命令拦截规则](#危险命令拦截规则)）、改完 `.py` 文件自动格式化、`git commit` 前用 `pycodestyle` 检查暂存的 Python 文件、修正 Write 工具的相对路径 |
| 账号 | 管理员建用户，用户可以改密码、改头像和昵称。要设置的都在「设置」里（桌面版点侧栏的齿轮，手机版点顶栏的头像）：账号、改密码与退出登录，主题、额度条、语言和强调色，提示音与通知，开发机负载，飞书同步；管理员还有显示哪些会话、用户和开发机。会话标签位置和手机版的二维码只在桌面版。新开发机用一次性邀请码接入 |
| 界面语言 | 简体中文与英文。第一次打开 Dashboard（桌面版或手机版）时选择，按浏览器语言预选；之后可在「设置 → 外观」或登录页的小开关里随时切换。选择存在账号里，换设备登录也一样（[docs/i18n.md](docs/i18n.md)） |
| 强调色 | 在「设置 → 外观」里选八个预设之一或自定义一个颜色，立即生效；深浅两套主题各自推出达到 WCAG AA 对比度的配色，和语言一样存在账号里（[docs/appearance.md](docs/appearance.md)） |

## 快速开始

### 让 agent 帮你装好 Hare

替换方括号里的内容，把这段话发给你用的 agent：Claude Code、Codex、OpenCode……都可以。

```text
帮我安装 Hare（https://github.com/Tigerdwgth/Hare），按 docs/install.md 的步骤来。
在 [relay 机器及 SSH 方式] 装好 relay，创建管理员 [管理员用户名]，将 Dashboard 配置在 [浏览器和开发机都能访问的完整地址]。
把 [开发机列表及各自的 SSH 方式] 中每台机器接进来；单机时 relay 和开发机填同一台，远程机器请通过 SSH 完成安装。
在每台开发机运行 hare doctor，并在浏览器里登录 Dashboard，确认所有开发机都在线。
全过程你盯着，有问题直接修复，最后把访问地址和验证结果给我。
如果是 Hare 本身的兼容性问题，顺手在项目 GitHub 提 issue，附复现步骤和脱敏日志，隐去密码、令牌和机器的私有信息。
```

### 手动安装

支持 macOS 与 Linux（arm64 / x86_64）。三条命令：起 relay、加开发机、升级。安装脚本自己准备 Node（PATH 里没有 ≥ 22.18 的就装一份私有的，不动系统那份）和 zmx 1.0.2，不用 sudo、不改 shell 配置。Node、zmx 和 Hare Release 整包下载会核对 SHA-256；`--ref` 源码包没有校验和，仅靠 HTTPS。

**终端会话使用 zmx。** 新建的 agent 会话默认托管在 [zmx](https://zmx.sh) 里，开发机需要 zmx ≥ 1.0.0（Hare 实测并固定 1.0.2），安装脚本会装好它；自己装时用官方二进制：`curl -fsSL https://zmx.sh/a/zmx-1.0.2-<linux|macos>-<x86_64|aarch64>.tar.gz | tar -xz -C ~/.local/bin zmx`，或 `brew install neurosnap/tap/zmx` 后 `brew pin zmx`。不要用会自动升级的装法：升级 zmx 可能结束所有正在跑的会话。由 launchd / systemd 托管的 daemon 只认 `hare service install` 时的 PATH，装好 zmx 后在能找到它的 shell 里重跑一次。详见 [docs/terminal-backends.md](docs/terminal-backends.md)。

### 起 relay

找一台所有开发机和浏览器都连得上的机器：

```bash
curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --ref main --no-zmx
hare server init --admin alice      # 数据目录、第一个管理员（会问密码）、托管成 launchd / systemd 用户服务，最后打印访问地址
```

浏览器打开它打印的地址（手机版是 `/m`），用 alice 登录。HTTPS 与公网访问见[部署](#部署)。

### 加一台开发机

```bash
hare invite --server http://relay.example.com:3000 --user alice    # 在任何一台装了 hare 的机器上签发邀请码，它会打印下一行
curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --ref main --server http://relay.example.com:3000 --code <邀请码>   # 在新开发机上执行
```

第二行装好之后接着做 `hare join`：自检终端后端 → 用邀请码加入 relay → 把 daemon 交给 launchd / systemd 托管 → 给本机装了的 Claude Code / Codex / OpenCode / agy 装状态 hook、给 Claude Code / Codex / OpenCode 装 MCP 工具 → 确认 relay 上看得到这台机器在线。每一步都能重跑，做过的会跳过（同一个邀请码不会被用掉第二次）；用不了用户级 systemd 的容器里改为直接在后台起 daemon，并说明原因。`--no-service`、`--no-hooks`、`--no-messaging` 跳过对应的一步。

邀请码也可以在「开发机」面板里（设置 → 管理 → 管理开发机）点「＋ 添加开发机」签发，它给出两条命令：没装 Hare 或 zmx 的电脑用上面那一行，两样都装了的用另一行；给已有机器换 token（在那台机器上执行它给出的那一行，旧的当场失效；原来带着 `--no-…` 选项装的，在 `hare setup` 后面带上同样的选项）、撤销某台机器也在这个面板里。已经开着的 agent 会话要重开一次，才能看到新注册的 MCP 工具。没有 Tailscale 网卡的容器可以经 SOCKS5 代理连 relay，见[配置文件](#配置文件)的 `centralServer.socks5Proxy`。

### 新电脑不登录 Tailscale 访问原来的 Dashboard

新电脑装好 Hare 即可。已连上 relay 的旧开发机运行 `hare pair host`，回车生成 Key，私下传给新电脑。新电脑在五分钟内运行 `hare pair connect`，粘贴 Key，打开 <http://127.0.0.1:7383>，用原来的 Hare 账号登录。原有开发机、会话和权限都保留。以后用 `hare pair open` 重连。

也可以在任一端用 `hare pair key` 离线生成 Key，两端输入同一串。要把新电脑也登记成开发机，用管理员签发的邀请码执行 `hare pair join`。详见 [Tailcat 配对](docs/tailcat.md)。

### 通过 Tailcat 传文件

发送方执行 `hare pair send "报告.pdf" data.bin`，接收方执行 `hare pair recv ~/Downloads`，五分钟内粘贴一次性接收码。两端装好 Hare 就能用，无需登录、启动 daemon 或提前配对。重名文件会自动改名，详见[一次性收发文件](docs/tailcat.md#一次性收发文件)。

新机在项目目录运行一次 `hare pair share laptop-a --always --codex codex`，以后登录桌面自动共享。入口机直接执行 `hare pair send --to laptop-a test.txt` 或 `hare pair task laptop-a "运行测试"`。新机逐次弹窗确认。只收文件可省略 `--codex codex`。运行 `hare pair unshare` 关闭常驻共享。 对于信任的入口机，可把 `--always` 换成 `--trust` 自动收件并执行任务。首次配对也能直接用 `hare pair connect laptop-a --trust --codex codex`。

共享时加 `--ssh`，入口机用 `hare pair ssh-on laptop-a` 授权反向连接。按[双向 SSH](docs/tailcat.md#双向-ssh) 配置 OpenSSH 后，双方可以直接使用 `ssh laptop-a.hare` 和 `ssh host.hare`。

### 自检与升级

```bash
hare doctor                 # 逐项检查 Node、node-pty、zmx、托管、relay 连通与令牌、hook / MCP、磁盘，每项给修法（--json 机器可读）
hare upgrade --ref main     # 换到新版本并重启 daemon（会话不受影响），限定时间内没连上 relay 就自动回滚
```

先升 relay 所在的机器（那里的 `upgrade` 先重启 relay、再重启 daemon），再升各开发机。

**行为变化：daemon 现在校验 relay 的 TLS 证书。** 以前 `wss://` 上任何证书都接受。relay 用自签 / 内网 CA 证书的开发机升级后会连不上，daemon 日志和 `hare doctor` 会说明原因。在[配置文件](#配置文件)里二选一：`centralServer.caFile`（信任那个 CA）或 `centralServer.insecureSkipTlsVerify`（关掉校验，不推荐），再重启 daemon。明文 `ws://` 的 relay 不受影响（[docs/install.md](docs/install.md) 第 13 节）。

- `--ref main` 装的是 main 分支的源码，会在本机执行 `npm ci`（要能连 npm registry）。还没有发布过 Release 整包；发布之后不带 `--ref` 就是装最新 Release，整包自带全部依赖、目标机不用连 npm。
- 国内网络：把镜像变量放在 `sh` 前面，例如 `curl -fsSL … | HARE_NODE_MIRROR=https://npmmirror.com/mirrors/node HARE_NPM_REGISTRY=https://registry.npmmirror.com sh -s -- …`；GitHub 慢时加 `HARE_GITHUB_PROXY=<代理前缀>`，或用标准的 `https_proxy`。下载失败时脚本会把这几个变量列出来。
- 装在 `~/.local/share/hare`（`HARE_PREFIX` 可改），`hare` 命令链接在 `~/.local/bin`；配置与状态照旧在 `~/.hare`。目录结构、所有选项与镜像变量见 [docs/install.md](docs/install.md)。
- 从 git 检出运行（开发 Hare 本身）：`git clone` 后在根目录与 `packages/server` 各 `npm install`，下文的 `hare …` 换成 `node <仓库>/bin/cli.js …`；`hare join` / `doctor` / `server init` 同样可用，`upgrade` 只管安装脚本装的目录。

### Claude Code 的本地 hook（可选）

```bash
hare        # 交互式向导
```

向导会把 Hare 的 hook 脚本注册进 `~/.claude/settings.json`：会话状态与事件上报、危险命令拦截、Python 格式化、commit 前检查、Write 路径修正。命令直接指向 Hare 的安装目录，升级后 hook 跟着更新。用 `join` 装过机的机器不跑向导也能用 Dashboard。

注意：向导会整份重写 `config.json`。在已经 `join` 过的机器上跑，要在「Web Dashboard 配置」那一步重新填 relay 地址和 token，否则原来的连接配置会被清掉。

## 命令

```bash
hare                          # 安装向导（Claude Code hook + 手填中央服务器地址）
hare --help                   # 列出全部命令
hare --remove                 # 摘掉本项目的 hook，删除 ~/.hare
hare --daemon start|stop|status      # 手动起停 daemon（start 默认脱离到后台；加 --foreground 留在前台）
hare service install|uninstall|status   # daemon 交给 launchd（macOS）/ systemd 用户级服务（Linux）托管

# agent 集成
hare --install-status-hooks  # Claude Code / Codex / OpenCode / agy 的状态；被另一个 agent 起的 agent 不改所在会话
hare --install-messaging      # --remove-messaging 卸载

# 协作（在 agent 会话里或终端里用；加 --json 输出机器可读结果）
hare msg whoami|ls|send|read|reply|spawn           # 会话间消息；spawn 新开一个会话并交代要做的事
hare project                              # 本会话所在的项目：项目文档、待办、会话
hare docs [ls] | attach <target> [--title <title>] | detach <target>   # 本会话的会话文档：列出、挂上（不弹出）、取下
hare machines                                  # 机器负载
hare agents restore [--dry-run] [--session <会话名>]   # 手动在已有的空闲窗格里接回对话
hare agents migrate …                           # 跨机迁移（--help 看参数）

# 装机、自检、升级
hare invite --server <relay 地址> --user <管理员> [--machine-id <机器>] [--label <备注>] [--ttl <分钟>]   # 打印要在那台机器上执行的命令
hare join --server <relay 地址> --code <邀请码> [--machine-id <名字>] [--label <备注>]   # 加入 + 托管 + hook + MCP + 确认连上
          [--no-service] [--no-hooks] [--no-messaging] [--wait <秒>] [--join-only]
          [--ca-file <CA 证书>] [--insecure-skip-tls-verify]                    # wss:// 的 relay 用自签 / 内网 CA 证书时
hare setup [--no-service] [--no-hooks] [--no-messaging]   # 已加入的机器重跑 join 除加入以外的各步
hare doctor [--json]                                   # 逐项自检并给修法；有问题时退出码 1
hare upgrade [--version <vX.Y.Z> | --ref <分支|tag|提交> | --bundle-url <地址>] [--timeout <秒>] [--force]

# relay
hare server init --admin <用户名> [--port 3000] [--host 0.0.0.0] [--data-dir <目录>] [--no-service]
hare --server start|stop|status          # 前台起 relay，端口和绑定地址读 config.json 的 server 段
sudo hare --deploy dashboard             # 把 relay 写成 systemd 服务 claude-dashboard

# 用量上报（「用量」视图的数据来源；daemon 已经每小时自动上报）
hare --usage-report               # 立刻采集并上报一次
hare --usage-schedule install     # macOS：没跑 daemon 的机器用 launchd 每小时上报一次；status / remove 查看、卸载
hare --crontab install            # Linux：每小时上报一次，同时装 daemon 的开机自启和每 5 分钟的看门狗；status / remove 查看、卸载
```

`hare --deploy client` 不再安装任何东西：改用 `hare service install`，不加 `sudo`。机器上还留着旧的系统级服务时，用 `sudo systemctl disable --now claude-hooks-daemon` 停掉。

## 用量统计

Dashboard 的「用量」视图汇总各开发机的 Claude Code、Codex 与 OpenCode 花费，支持按开发机、用户、harness、模型切换，并显示每日堆叠趋势。桌面与 `/m` 均可多选开发机，选择今天、近 7 天、近 30 天或自定义范围，展开机器查看 harness、模型与每日明细。金额用 USD，token 用 billion。详见[用量视图与接口](docs/usage.md)。数据由每台开发机的 daemon 上报：daemon 启动 2 分钟后报第一次，之后每小时一次，以低优先级调 [ccusage](https://ccusage.com)
读本地会话日志，归一化后经当前连着的 relay POST 到 `/api/usage/report`。ccusage 是 Hare 自带的依赖，不用另装。
加入后第一次上报会把本机全部历史一起报上去，之后每次回溯 `lookbackDays` 天；机器改名或换了 relay 会再报一次全部历史。

采集器读 `~/.hare/config.json` 的 `usage` 段（都可省略）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoReport` | `true` | 写 `false` 关掉 daemon 的每小时上报 |
| `username` | 机器名 | 用量归到哪个 Dashboard 用户名下，**必须是平台已有用户** |
| `ccusageCmd` | Hare 自带的 ccusage | 改用别的 ccusage 可执行文件（需 20.x 及以上）时填它的路径 |
| `lookbackDays` | `7` | 每次回溯上报的天数，用于补齐漏报 |
| `codexHome` | `~/.codex` | Codex 日志目录，多份用逗号分隔 |
| `proxy` | 无 | ccusage 联网拉价格表用的 HTTP 代理，如 `http://127.0.0.1:7890`。拉不到价格表时新的 Claude / Codex 模型算出来是 0 元，这些记录先不报 |

上报口用 `centralServer.machineToken` 鉴权（和 WS 握手同一份名单），因此不需要
额外配置凭证。按 `(用户, 机器, agent, 日期, 模型)` 幂等落库，重复上报只覆盖不累加。

普通用户在页面上只能看到自己的用量，管理员默认看全员，可切换「仅我」。

## codex 容量/限流自动续跑

codex 会话在终端输出里出现模型容量（`model at capacity`）或 429 限流
（`exceeded retry limit, last status: 429 Too Many Requests`）错误时，自动向出错的那个窗格
发 `continue`（回车），等效于用户敲 "continue" 推卡住的 codex 继续执行。

- **生效范围**：只管从 Dashboard 新建的 codex 会话。手动在自己终端里（zmx）起的 codex 不管；claude 等其它会话不会触发。
- **防抖冷却**：同一会话每次自动发送后默认 30 秒内不再重复触发；挂上监控那一刻屏幕上已有的错误不算。
- **错误匹配**：不区分大小写，基于最近 2048 字符的输出尾部匹配，错误文本被输出流分块切碎也能命中。
- **关闭/调参**：编辑 `~/.hare/config.json` 的 `codexWhip` 段，改完重启 daemon：

```json
{
  "codexWhip": {
    "enabled": false,
    "cooldownMs": 30000
  }
}
```

## 部署

### relay（中央服务器）

用[起 relay](#起-relay) 的两条命令。`hare server init` 做三件事，重跑不会重复建用户：

- **数据目录** `~/.hare/relay/`（`--data-dir` 可改）：`users.db`、`jwt-secret`、`migrations.jsonl`、`project-folders.json`、`traffic.jsonl`（每小时的流量汇总，[docs/traffic-stats.md](docs/traffic-stats.md)）都在这里，不在代码目录里，升级换代码不会丢账号；
- **第一个管理员**：库里还没有用户时才建，密码在终端里输两次，或用环境变量 `HARE_ADMIN_PASSWORD`；
- **托管**（用户级，不要 root），环境里写好 `HARE_HOME` / `DB_PATH` / `PORT` / `HOST`。自定义了 `HARE_HOME`、托管又是写入这个变量之前装的，要重跑一次 `hare server init`，`hare upgrade` 不会补上它。用不了用户级 systemd 时打印前台运行的命令，交给你自己的进程监管（`--no-service` 同此）。端口被别的程序占着时什么都不装；relay 应答了才报成功。

| 平台 | 托管文件 | 重启 relay | 日志 |
|---|---|---|---|
| macOS | `~/Library/LaunchAgents/com.hare.relay.plist` | `launchctl kickstart -k gui/$(id -u)/com.hare.relay` | `<数据目录>/relay.log` |
| Linux | `~/.config/systemd/user/hare-relay.service` | `systemctl --user restart hare-relay` | `journalctl --user -u hare-relay -f` |

Linux 服务器上再执行一次 `sudo loginctl enable-linger <用户名>`，没人登录时 relay 也能跑。

relay 认这几个环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 绑定地址。只想在 Tailscale 内网里访问，就填这台机器的 Tailscale IP（`tailscale ip -4`） |
| `DB_PATH` | `packages/server/users.db` | 账号库的位置（`server init` 写成 `~/.hare/relay/users.db`）。`jwt-secret`、`migrations.jsonl`、`project-folders.json`、`traffic.jsonl` 和它放在同一个目录 |
| `JWT_SECRET` | 首次启动自动生成 | 不设时生成一把随机密钥，存在账号库旁边的 `jwt-secret` 里 |
| `SSL_CERT` / `SSL_KEY` | `certs/cert.pem` / `certs/key.pem` | 两个文件都存在时用 HTTPS 监听 |
| `MACHINE_TOKENS` | 空 | 旧的开发机凭据名单（逗号分隔，不绑机器）。用邀请码装的机器不需要它 |
| `HARE_PUSH_EXTRA_HOSTS` | 空 | Web Push 订阅额外接受的推送服务主机，逗号分隔：`push.example.com`、`*.push.example.com`（子域）、`push.example.com:8443`（只认这个端口）。默认只收已知的推送服务（[docs/notifications.md](docs/notifications.md) 第 6 节） |
| `HARE_FEISHU_EXTRA_HOSTS` | 空 | 飞书机器人 webhook 额外接受的主机，写法同上。默认只收 `open.feishu.cn` 与 `open.larksuite.com` |
| `HARE_PUBLIC_HTTPS_ORIGIN` | 未设置 | 此面板的公开 HTTPS 地址，例如 `https://relay.example.com`。通过非安全 HTTP 页面查看飞书文档时，面板用它生成返回同一文档的 HTTPS 链接。「设置 → 手机」的二维码也用它。环境变量优先于 relay 的 `~/.hare/config.json` 中的 `server.publicHttpsOrigin`。修改后重启 relay。 |
| `HARE_OUTBOUND_ALLOW_PRIVATE` | 关 | 设为 `1` 时通知可以发往回环、私有网段、CGNAT 与 IPv6 ULA 地址（自建推送服务在内网时）。链路本地与云厂商元数据地址仍然拒绝 |
| `HARE_OUTBOUND_CA_FILE` | 无 | 这些请求额外信任的 CA 证书（PEM），自建推送服务用内网 CA 时 |

**从 git 检出部署**（不用安装脚本时）：

```bash
git clone https://github.com/Tigerdwgth/Hare.git /opt/hare && cd /opt/hare
npm install && npm install --prefix packages/server
node bin/cli.js server init --admin alice     # 同上；或者 node packages/server/index.js --create-user alice 再自己写服务
```

没设 `DB_PATH` 时账号库在代码目录里，更新代码时不要用 `rsync --delete` 覆盖 `packages/server/`。仓库里带着构建好的前端 `packages/server/frontend/dist/`，改了前端才需要 `cd packages/server/frontend && npm install && npm run build`。
`sudo hare --deploy dashboard` 仍然可用：它写系统级的 systemd 服务 `claude-dashboard`，要求 `config.json` 里先填好 `server.machineTokens`。令牌写在只有 root 可读的 `/etc/claude-dashboard.env` 里。旧版本把令牌写进 unit 文件，本机所有用户都读得到：重跑一次这条命令就会挪走；机器上还有别人的账号时，把令牌也换掉。这条命令会重启 relay，新的令牌名单立即生效。

**（可选）反向代理。** 要把 WebSocket 的升级头转过去：
```nginx
location / {
    proxy_pass http://localhost:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
}
```

### 开发机

按[加一台开发机](#加一台开发机)的命令装。托管装好之后：

| 平台 | 托管文件 | 重启 daemon |
|---|---|---|
| macOS | `~/Library/LaunchAgents/com.hare.daemon.plist` | `launchctl kickstart -k gui/$(id -u)/com.hare.daemon` |
| Linux | `~/.config/systemd/user/hare-daemon.service` | `systemctl --user restart hare-daemon` |

Linux 服务器上再执行一次 `sudo loginctl enable-linger <用户名>`，没人登录时 daemon 也能跑。日志在 `~/.hare/daemon.log`。Linux 的单元带 `KillMode=process`：重启 daemon 不会结束 zmx 里的会话。macOS 的 LaunchAgent 声明了 `ProcessType=Interactive`：不写的话 launchd 会给它限速，机器忙的时候 daemon 回不了 relay 的心跳，终端会掉线。旧版本装的 LaunchAgent 在下次 `hare upgrade` 时自动补上，也可以重跑 `hare service install`。

升级用 `hare upgrade`（见[自检与升级](#自检与升级)）：会话不受影响，没连上 relay 就自动回滚。git 检出的机器 `git pull` 后重启 daemon。

### 访问

浏览器打开 `http://<relay 地址>:3000`（手机版是 `/m`），用管理员账号登录。

- **内网访问**：推荐把 relay 和开发机都放进同一个 Tailscale 网络，`HOST` 绑 Tailscale IP，不向公网开端口。
- **HTTPS**：系统通知（Web Push）和读剪贴板要求页面是 https。可以给 relay 配证书（`SSL_CERT` / `SSL_KEY`），也可以在前面放一层带证书的反向代理（比如 `tailscale serve`）。
- **登录限速**：同一个用户名（不论存不存在）连续输错 5 次就锁 30 秒，之后每再错一次翻倍，最长 15 分钟；登录页会提示要等几秒，登录成功一次就清零。因此别人故意输错也能把某个账号锁上一阵。
- **页面嵌入**：Dashboard 的页面和 `/api` 只许同源页面用 iframe 嵌入（`X-Frame-Options: SAMEORIGIN`、CSP `frame-ancestors 'self'`）。

## 配置文件

开发机的配置在 `~/.hare/config.json`（`HARE_HOME` 可以换目录），权限 0600，不在仓库里。配置和内置默认值逐层合并，文件里只需要写改过的键；`join` 只写 `machineId` 和 `centralServer` 两项。

| 键 | 默认 | 说明 |
|---|---|---|
| `machineId` | 主机名 | 这台机器在 Dashboard 上的名字 |
| `defaultWorkDir` | 用户主目录 | 文件浏览器的起始目录 |
| `launchOptions` | `[]` | 新建会话表单和文件浏览器里这台机器专有的启动选项，每项 `{ "label": "…", "command": ["claude", "--settings", "/绝对路径/settings.json"] }`。命令是不经过 shell 的参数列表，路径要写绝对路径。典型用法是让 Claude Code 用别的模型：把那个模型的 `env`（地址、密钥、模型名）写进单独的 settings 文件，文件只留在开发机上。daemon 每次连上 relay 时读取 |
| `centralServer.enabled` / `url` / `machineToken` | 关 | daemon 连哪个 relay。`url` 形如 `ws://<relay 地址>:3000/ws` |
| `centralServer.socks5Proxy` | 无 | 经 SOCKS5 代理连 relay（没有 Tailscale 网卡的容器里用） |
| `centralServer.caFile` | 无 | `wss://` 的 relay 用自签 / 内网 CA 证书时，额外信任的 CA 证书（PEM；自签就是证书本身）。系统 CA 照样信任；相对路径按 `~/.hare` 算。`hare join --ca-file <文件>` 会写入 |
| `centralServer.insecureSkipTlsVerify` | `false` | **不校验** relay 的证书。能篡改网络的人可以冒充 relay、拿走机器令牌并在这台机器上执行命令；`hare doctor` 会标红。`hare join --insecure-skip-tls-verify` 会写入 |
| `directTerminal` / `.host` / `.port` / `.advertise` / `.tls` | 开 / 本机的 Tailscale IPv4 / `0`（随便一个空闲端口）/ 自动 / 无 | 终端直连。写 `false` 关掉；没有 Tailscale 地址时不开，终端照常经 relay。`tls`（`cert`、`key`、`hostname`）用 `wss://` 监听，用 https 打开 Dashboard 时必须这样（[docs/direct-terminal.md](docs/direct-terminal.md)） |
| `hooks.*` | 全开 | 向导装哪些 Claude Code hook |
| `pythonFormatter` | `black` | Python 格式化工具的命令名 |
| `dangerousPatterns` | 见下节 | 危险命令的匹配串 |
| `codexWhip.enabled` / `cooldownMs` | `true` / `30000` | codex 自动续跑 |
| `stats.diskPaths` | `[]` | 负载上报里额外要报余量的分区 |
| `fileAccess.blockedDirs` / `blockedSystemPaths` | `.ssh`、`.gnupg`、`.aws` 等 | 文件浏览和文档面板读不到的路径 |
| `fileAccess.maxFileSizeKB` | `100` | 文件浏览里读单个文件的大小上限 |
| `fileAccess.maxDocSizeKB` / `maxHtmlSizeKB` / `maxAssetSizeKB` | `2048` / `8192` / `5120` | 项目文档面板里 markdown、HTML、单个引用资源的大小上限 |
| `fileAccess.maxSiteFileMB` | `512` | HTML 看板单个文件的大小上限（MB） |
| `fileAccess.maxUploadMB` | `20` | 单个粘贴 / 拖入文件的大小上限 |
| `fileAccess.uploadDir` | `<HARE_HOME>/uploads` | 上传落盘目录 |
| `usage.*` | 见[用量统计](#用量统计) | 用量采集 |
| `migration.workspaceRoots` | `defaultWorkDir` | 这台机器作迁移目标时，新 worktree 可以落在哪些目录下 |
| `agentRestore.commands.<agent>` | 官方恢复命令 | 接回对话时用自己的启动器，例如 `"codex": "mycodex resume {id}"` |
| `server.port` / `host` / `machineTokens` | `3000` / `0.0.0.0` / `[]` | 只有 `--server start` 和 `--deploy dashboard` 读这一段；直接跑 `packages/server/index.js` 时用上面的环境变量 |
| `server.preview.tokenTtlMinutes` / `maxStreamsPerMachine` / `maxQueuedPerMachine` / `openTimeoutMs` / `chunkTimeoutMs` | `60` / `16` / `64` / `15000` / `30000` | HTML 看板：预览链接的有效期、每台开发机同时在传的文件数、排队上限、超时 |

## 危险命令拦截规则

`hooks/guard.js` 在 Claude Code 执行 Bash 命令前检查，命中就拦下并把原因告诉 Claude。两类规则：

- 命令里包含 `dangerousPatterns` 中的任一字符串。默认值：`rm -r /`、`git push --force`、`git push -f`、`git reset --hard`、`DROP TABLE`、`DROP DATABASE`、`mkfs`、`dd if=`、`> /dev/sda`
- `rm -rf` 的目标是系统目录（`/`、`/etc`、`/usr`、`/var` 等）或用户主目录。删普通目录不拦

## 文档

下面这些文档是中文写的。命令行安装向导与 daemon 的输出目前也只有中文。

| 文档 | 内容 |
|---|---|
| [docs/session-folders.md](docs/session-folders.md) | 会话重命名、会话标题、跨开发机的项目文件夹、置顶 |
| [docs/project-page.md](docs/project-page.md) | 项目页：什么在等你、做到哪了、文档、待办和会话 |
| [docs/git-worktree-display.md](docs/git-worktree-display.md) | 会话行上的 git 仓库 / 分支 / 工作树标记 |
| [docs/project-docs.md](docs/project-docs.md) | 项目文档面板 |
| [docs/notifications.md](docs/notifications.md) | 手机系统通知（Web Push）与飞书群机器人 |
| [docs/session-messaging.md](docs/session-messaging.md) | 会话间消息、投递规则、新开会话 |
| [docs/machine-load-and-migration.md](docs/machine-load-and-migration.md) | 负载感知、跨机迁移 |
| [docs/traffic-stats.md](docs/traffic-stats.md) | relay 流量统计：记什么（只有元数据）、每小时一行的 `traffic.jsonl`、管理员接口 `GET /api/admin/traffic` |
| [docs/rename-to-hare.md](docs/rename-to-hare.md) | 从旧名字 VibeAnything 升级时的对照表与迁移步骤 |
| [packages/menubar-macos/README.md](packages/menubar-macos/README.md) | macOS 菜单栏状态灯的安装与用法 |
| [packages/server/frontend/src/mobile/README.md](packages/server/frontend/src/mobile/README.md) | 手机版 `/m` 的功能与设计取舍 |
| [docs/direct-terminal.md](docs/direct-terminal.md) | 浏览器与开发机之间的终端直连：票、退回 relay、换网络、配置 |
| [docs/terminal-backends.md](docs/terminal-backends.md) | zmx 会话、开机恢复与升级步骤 |
| [docs/appearance.md](docs/appearance.md) | 外观：主题与强调色的预设、从一个颜色推出整套配色的规则、存在哪里 |
| [docs/i18n.md](docs/i18n.md) | 界面多语言（简体中文 / 英文）：语言怎么选、存在哪，怎么加词条或加一种语言，relay 错误的 code 约定，覆盖率检查 |
| [docs/typescript.md](docs/typescript.md) | TypeScript 约定：新代码一律用 TypeScript 写、由 Node 直接运行（没有构建步骤），怎么做类型检查，新 TS 与旧 JS 模块怎么互相引用 |
| [docs/roadmap.md](docs/roadmap.md) | 待实现清单：还没做的事都列在这里，本文件只写已经能用的功能 |

## 项目历史

项目从 2026 年 2 月开始开发，GitHub 仓库创建于 2026-02-26。它原名 VibeAnything，2026-11-29 改名为 Hare（[docs/rename-to-hare.md](docs/rename-to-hare.md)）。公开的 git 历史在改名时重新开始，所以从提交日期看不出项目的实际年龄。

## License

MIT
