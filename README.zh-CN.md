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

Hare（狡兔）是一个自托管（self-hosted）的开源 multi-agent 控制台（dashboard）：把分散在多台开发机上的 Claude Code、Codex、OpenCode 会话（默认跑在 zmx 里，也支持 tmux）汇到一个网页里，看状态、开终端、派任务。MIT 协议。

**下一代 ADE（Agentic Development Environment，面向 agent 的开发环境）。** 你的 Claude Code、Codex、OpenCode 会话分散在多台开发机的终端会话里，Hare 把它们汇到一处：

- **Web Dashboard**：有桌面版和手机版 `/m`。在这里看所有会话的状态、打开完整终端。
- **提醒**：macOS 菜单栏状态灯、手机系统通知、飞书群机器人，不开网页也能知道哪个会话在等你。
- **agent 之间的协作**：会话之间可以互相发消息、派任务，也能把一个对话迁到另一台机器上接着跑。

## 架构

```
 开发机 A ─┐  终端会话（默认 zmx，也支持 tmux）：claude / codex / opencode / shell
 开发机 B ─┼─ daemon ──WebSocket──▶ relay（中央服务器）◀── 浏览器：桌面版 / 手机版 /m
 开发机 C ─┘   ├ hooks/status.js      agent 状态事件      ◀── macOS 菜单栏状态灯
               ├ MCP 服务 + 命令行     消息 / 任务 / 迁移   ──▶ Web Push / 飞书群机器人
               └ 负载上报、对话绑定台账、上传落盘
```

| 部分 | 位置 | 职责 |
|---|---|---|
| daemon | `lib/`、`hooks/`、`bin/` | 跑在每台开发机上，负责：<br>• 以 zmx 和 tmux 为准扫描本机会话（两种会话在同一个列表里并存），包括手动建的会话<br>• 给浏览器开 PTY 终端<br>• 读 agent 的 hook 事件，算出会话状态<br>• 上报 CPU、内存、GPU 负载<br>• 通过本机 socket 给 agent 提供 MCP 工具和命令行<br>会话本身托管在 zmx 或 tmux 里、不在 daemon 里，daemon 重启不影响会话 |
| relay | `packages/server/` | 负责账号登录、会话归属与共享、置顶、项目文件夹（`project-folders.json`）、消息收件箱（只存内存）、任务看板（`tasks.jsonl`）、迁移编排和通知下发。转发给浏览器的数据都先按用户过滤 |
| 前端 | `packages/server/frontend/` | React 写的前端，有两个入口：桌面版 `/` 和手机版 `/m` |
| 菜单栏 | `packages/menubar-macos/` | Swift 写的小应用，只显示状态灯和会话名，不显示任何对话内容 |

## 功能

### 会话聚合与终端

| 功能 | 说明 |
|---|---|
| 多机会话列表 | 所有在线开发机的会话都汇在一个列表里，zmx 会话与 tmux 会话并存（zmx 会话带一个 `zmx` 小标签），包括手动建的会话。会话可以归进**跨开发机的项目文件夹**：一个文件夹里可以放任意几台机器上的会话，文件夹可以多级嵌套；文件夹树存在 relay 上，每个用户各有一棵，桌面版和手机版看到的是同一份。没归进文件夹的会话按开发机分组。重命名会真的改会话名（tmux 会话改的是 tmux 会话名；zmx 会话的 socket 名不变，新名字记在标签里）（[docs/session-folders.md](docs/session-folders.md)、[docs/terminal-backends.md](docs/terminal-backends.md) 第 5 节） |
| 完整终端 | 浏览器里直接 attach 到 zmx 或 tmux 里的会话。往终端里粘贴截图或拖入文件时，文件会传到这个会话所在的开发机，并把路径敲进终端。桌面版往终端底部的输入框里粘贴 / 拖入图片或文档，会先挂成附件卡片（图片有缩略图，图片和文本类文档可以点开预览），回车时路径才和文字一起发出（有卡片还没传完时回车不发；因为连接断开没传上的卡片可以点「重试」）。「⤓ 最新」回到最新输出（tmux 会话会先退出 copy-mode；zmx 会话的回滚历史回放在浏览器终端里，直接在那里滚回底部）。分屏是 tmux 会话的功能：zmx 不做窗口与分屏，zmx 会话的分屏工具条是置灰的。支持中文输入法 |
| 归属与共享 | 每个会话都属于一个用户。普通用户只看得到自己的会话和别人共享给自己的会话。每台机器可以设一个默认主人，窗口可以共享给指定用户。被共享的人能一起看、一起敲，停止会话、删除对话记录只有主人（或管理员）能做 |
| 置顶 | 不同机器上的会话可以一起置顶到列表最上面。置顶按用户记在 relay 上，所以桌面版和手机版看到的是同一份 |
| git 标记 | 会话行上显示它所在的仓库、分支和工作树（[docs/git-worktree-display.md](docs/git-worktree-display.md)） |
| 项目文档 | 在 Dashboard 里看会话所在项目的 markdown / HTML 文档，文件变了自动刷新。桌面版在侧栏顶部的「文档」（书本图标），手机版在会话的 ⋯ 里（[docs/project-docs.md](docs/project-docs.md)） |
| HTML 看板 | agent 生成的 HTML 看板 / 报告像真正的静态网站一样直接浏览，在文档面板里或新标签页打开：相对的脚本和样式、`fetch` 取数据文件、ES 模块、CSS 里的图片和字体、页间跳转、锚点都能用。「目录」Tab 里点 `.html` 也这样打开。页面取过的任何文件变了就重新载入。页面跑在不透明源的沙箱里，碰不到 Dashboard 的登录态和接口。relay 或 daemon 是旧版本时面板退回单文件方式并写明原因（[docs/project-docs.md](docs/project-docs.md) 第 11 节） |
| 手机版 `/m` | 单独为手机做的界面。工具条和桌面版快捷键对齐（`/clear`、`/compact`、粘贴、Shift+← 等） |

### 状态感知

| 功能 | 说明 |
|---|---|
| 状态灯 | 三家 agent 都通过 hook 上报状态：Claude Code 和 Codex 用 hook，OpenCode 用插件，统一由 `--install-status-hooks` 安装。分三种状态：<br>• **工作中**<br>• **完成 · 等你**<br>• **等你确认**：权限请求，或者提问框（`AskUserQuestion` / `ExitPlanMode` / Codex 的 `request_user_input`） |
| 手机 / 飞书通知 | 会话等你确认、做完了、或者 agent 在问你时，给会话的主人发系统通知（Web Push）和飞书群机器人卡片。通知里只有会话名、状态和机器名（[docs/notifications.md](docs/notifications.md)） |
| 像素小镇 | 每个会话对应一个像素小人，按会话状态走动 |
| macOS 菜单栏状态灯 | 只看属于你的会话。菜单里置顶的会话排在最上面，其余按创建先后排。点一个会话，会切到已经开着的 Dashboard 标签页并打开它（[packages/menubar-macos/README.md](packages/menubar-macos/README.md)） |

### 多 agent 协作

| 功能 | 说明 |
|---|---|
| 会话间消息 | agent 可以给别的机器上的会话发消息、等回复，有两种方式：<br>• MCP 工具 `hare_send` / `hare_wait` / `hare_inbox` / `hare_reply` / `hare_read_output` / `hare_list_sessions`<br>• 命令行 `hare msg`<br>对方空闲时才投递；对方正在跑或停在确认框时，消息先排队。回信会主动粘回发送方，不用挂着 `hare_wait` 轮询。消息只存在 relay 的内存里，不落盘（[docs/session-messaging.md](docs/session-messaging.md)） |
| 向人提问 | agent 用 `hare_ask` 或 `hare msg ask` 提一个带选项的问题。Dashboard 和手机上显示成按钮，状态灯变红；点选项或写一句话后，回答粘回提问的会话（[docs/session-messaging.md](docs/session-messaging.md) 3.7 节） |
| 任务看板 | 跨机器、跨 agent 的工作项，能建任务、认领、交接、review。会话可以标成「接活」，自动指派只派给标了接活的空闲会话，还会按负载推荐派给哪个会话、哪台机器（MCP 工具 `hare_task_*`，命令行 `hare task`，[docs/agent-tasks.md](docs/agent-tasks.md)） |
| 跨机迁移 | 把一个 agent 对话迁到另一台机器继续跑。还没提交、没推送的改动一起带走，在目标机新开一个 worktree（分支 `hare/migrate/<id>`）还原。源机的会话关掉，对话归档 30 天（MCP 工具 `hare_migrate`，命令行 `hare agents migrate`，Dashboard 右键菜单「迁移到…」） |
| 负载感知 | 每台开发机上报 CPU、内存和 GPU 显存。`hare machines --suggest new\|task\|migrate` 按负载推荐机器 |

### 运维与账号

| 功能 | 说明 |
|---|---|
| 崩溃恢复 | daemon 会记下每个会话里在跑哪个对话，用 `claude --resume`、`codex resume`、`opencode --session` 把原对话接回来：<br>• **zmx 会话**机器重启后就没了。daemon 再次启动时（用 `hare service install` 装成服务的，开机即启动）按原名、原目录把丢了的会话建回来，并自动接回对话。只恢复跑过 agent 对话的会话；daemon 运行期间你自己关掉的会话不会回来<br>• **tmux 会话**：tmux server 崩溃、被重建后（靠 `--install-agent-restore` 接入的 tmux-resurrect 钩子），`hare agents restore` 把原对话接回来<br>详见 [docs/terminal-backends.md](docs/terminal-backends.md) 第 8 节 |
| 用量统计 | Dashboard 的「用量」视图（桌面版在侧栏顶部的视图切换里）汇总三家 agent 的花费（见下文[用量统计](#用量统计)） |
| codex 自动续跑 | 从 Dashboard 新建的 codex 会话遇到容量不足或 429 限流时，自动给它发 `continue`（见下文） |
| Claude Code hook | 安装向导可选装四个 hook：`PreToolUse` 拦截危险命令（见下文[危险命令拦截规则](#危险命令拦截规则)）、改完 `.py` 文件自动格式化、`git commit` 前用 `pycodestyle` 检查暂存的 Python 文件、修正 Write 工具的相对路径 |
| 账号 | 管理员建用户，用户可以改密码、改头像和昵称。桌面版的账号、通知设置和各开发机负载都在侧栏的「设置」面板里（齿轮图标）；手机版点顶栏的头像。新开发机用一次性邀请码接入 |
| 界面语言 | 简体中文与英文。第一次打开 Dashboard（桌面版或手机版）时选择，按浏览器语言预选；之后可在桌面版「设置」、手机版「个人信息」或登录页的小开关里随时切换。选择存在账号里，换设备登录也一样（[docs/i18n.md](docs/i18n.md)） |
| 强调色 | 在「设置 → 外观」（手机版在「个人信息」）里选八个预设之一或自定义一个颜色，立即生效；深浅两套主题各自推出达到 WCAG AA 对比度的配色，和语言一样存在账号里（[docs/appearance.md](docs/appearance.md)） |

## 快速开始

### 让 agent 帮你装好 Hare

把下面这段话发给你用的 agent 就行，Claude Code、Codex、OpenCode……都可以。替换方括号里的内容；单机把同一台填作 relay 和开发机，多机则需要 agent 能 SSH 登录每一台。

```text
帮我安装 Hare（https://github.com/Tigerdwgth/Hare）。先阅读项目当前的 README 和 docs/install.md。

relay 机器：[relay 机器地址或 SSH 目标]
Dashboard 地址：[浏览器和所有开发机都能访问的完整 URL，含协议和端口]
开发机列表：[逐台填写 SSH 目标和不重复的机器 ID]
Dashboard 管理员：[管理员用户名]

只有一台机器时，relay 和开发机填同一台。多机时，你需要能通过 SSH 登录 relay 和每台开发机；开发机上的安装用运行 agent 的那个系统账号执行。

1. 在 relay 机器上执行：
curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --ref main
只有这台机器专门做 relay 时才加 --no-zmx。hare 不在 PATH 里时，用安装脚本打印的启动器路径。
2. 执行 hare server init --admin "[管理员用户名]"，初始化数据目录、创建管理员并启动 relay 服务。非交互设密码用 HARE_ADMIN_PASSWORD，hare invite 读密码用 HARE_PASSWORD。按 README 的「部署」一节配置 Dashboard 地址的访问；没有可用的用户级服务时，用它打印的前台命令配合进程监管启动。
3. 为每台开发机分别执行 hare invite --server "[Dashboard 地址]" --user "[管理员用户名]"，各领一个一次性邀请码。在对应开发机执行它打印的安装命令，末尾加 --machine-id "[该机的不重复 ID]"。已经装过 Hare 的机器（包括 relay 兼开发机）改用 hare join --server "[Dashboard 地址]" --code "[刚生成的邀请码]" --machine-id "[该机的不重复 ID]"。完成 daemon 启动、状态 hook、MCP 注册和在线确认；加入后中断的配置用 hare setup 补完。
4. 在每台开发机运行 hare doctor，修好报错；在浏览器登录 Dashboard，确认「开发机」面板里上述机器全部在线，最后把访问地址和验证结果给我。

全过程你盯着，有问题直接修复。如果发现 Hare 本身的兼容性问题，顺手到 https://github.com/Tigerdwgth/Hare/issues 提 issue，附复现步骤和脱敏日志，不要带上密码、令牌或机器的私有信息。
```

### 手动安装

支持 macOS 与 Linux（arm64 / x86_64）。三条命令：起 relay、加开发机、升级。安装脚本自己准备 Node（PATH 里没有 ≥ 22.18 的就装一份私有的，不动系统那份）和 zmx 1.0.2，核对每个下载的 sha256，不用 sudo、不改 shell 配置。

**终端后端：zmx（默认）与 tmux。** 新建的 agent 会话默认托管在 [zmx](https://zmx.sh) 里，开发机需要 zmx ≥ 1.0.0（Hare 实测并固定 1.0.2），安装脚本会装好它；自己装时用官方二进制：`curl -fsSL https://zmx.sh/a/zmx-1.0.2-<linux|macos>-<x86_64|aarch64>.tar.gz | tar -xz -C ~/.local/bin zmx`，或 `brew install neurosnap/tap/zmx` 后 `brew pin zmx`。不要用会自动升级的装法：升级 zmx 可能结束所有正在跑的会话。由 launchd / systemd 托管的 daemon 只认 `hare service install` 时的 PATH，装好 zmx 后在能找到它的 shell 里重跑一次。不想用 zmx 的机器在 `~/.hare/config.json` 里写 `"terminal": { "backend": "tmux" }`。已有的 tmux 会话在任何配置下都照常可用；zmx 会话没有分屏。详见 [docs/terminal-backends.md](docs/terminal-backends.md)。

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

第二行装好之后接着做 `hare join`：用邀请码加入 relay → 自检终端后端 → 把 daemon 交给 launchd / systemd 托管 → 给本机装了的 Claude Code / Codex / OpenCode 装状态 hook 和 MCP 工具 → 确认 relay 上看得到这台机器在线。每一步都能重跑，做过的会跳过（同一个邀请码不会被用掉第二次）；用不了用户级 systemd 的容器里改为直接在后台起 daemon，并说明原因。`--no-service`、`--no-hooks`、`--no-messaging` 跳过对应的一步。

邀请码也可以在 Dashboard 侧栏的「开发机」面板里（显示器图标）点「＋ 添加开发机」签发；给已有机器换 token、撤销某台机器也在这个面板里。已经开着的 agent 会话要重开一次，才能看到新注册的 MCP 工具。没有 Tailscale 网卡的容器可以经 SOCKS5 代理连 relay，见[配置文件](#配置文件)的 `centralServer.socks5Proxy`。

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

向导会把 hook 脚本复制到 `~/.hare/hooks/`，并写进 `~/.claude/settings.json`：危险命令拦截、Python 格式化、commit 前检查、Write 路径修正、会话事件上报。用 `join` 装过机的机器不跑向导也能用 Dashboard。

注意：向导会整份重写 `config.json`。在已经 `join` 过的机器上跑，要在「Web Dashboard 配置」那一步重新填 relay 地址和 token，否则原来的连接配置会被清掉。

## 命令

```bash
hare                          # 安装向导（Claude Code hook + 手填中央服务器地址）
hare --remove                 # 摘掉本项目的 hook，删除 ~/.hare
hare --daemon start|stop|status      # 手动起停 daemon（start 默认脱离到后台；加 --foreground 留在前台）
hare service install|uninstall|status   # daemon 交给 launchd（macOS）/ systemd 用户级服务（Linux）托管

# agent 集成
hare --install-status-hooks
hare --install-messaging      # --remove-messaging 卸载
hare --install-agent-restore  # --remove-agent-restore 卸载

# 协作（在 agent 会话里或终端里用；加 --json 输出机器可读结果）
hare msg whoami|ls|send|read|wait|inbox|reply|ask   # 会话间消息；ask 向人提问
hare task ls|show|new|claim|note|done|review|handoff|release|cancel|approve|reject|suggest|worker|wait
hare machines [--suggest new|task|migrate]      # 机器负载与推荐
hare agents restore [--dry-run] [--session <tmux 会话名>]   # 崩溃后接回对话
hare agents migrate …                           # 跨机迁移（--help 看参数）

# 装机、自检、升级
hare invite --server <relay 地址> --user <管理员> [--machine-id <机器>] [--label <备注>] [--ttl <分钟>]   # 打印新机器上的一行安装命令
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

# 用量上报（「用量」视图的数据来源）
hare --usage-report               # 立刻采集并上报一次
hare --usage-schedule install     # macOS：launchd 每小时上报一次；status / remove 查看、卸载
hare --crontab install            # Linux：每小时上报一次，同时装 daemon 的开机自启和每 5 分钟的看门狗；status / remove 查看、卸载
```

`sudo hare --deploy client` 也还在：它写的是系统级的 systemd 服务 `claude-hooks-daemon`，要 root，macOS 上用不了。新装的机器用 `service install`。

## 用量统计

Dashboard 的「用量」视图汇总各开发机的 Claude Code、Codex 与 OpenCode 花费，按用户、
日期、模型三个维度看。数据由每台开发机上的采集器上报：调 [ccusage](https://ccusage.com)
读本地会话日志，归一化后 POST 到 `/api/usage/report`。

前置条件：

```bash
npm install -g ccusage          # 需要 20.x 及以上，Codex / OpenCode 支持从这一版开始
```

采集器读 `~/.hare/config.json` 的 `usage` 段（都可省略）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `username` | `centralServer.machineId` | 用量归到哪个 Dashboard 用户名下，**必须是平台已有用户** |
| `ccusageCmd` | `ccusage` | ccusage 可执行文件路径，定时任务下建议写绝对路径 |
| `lookbackDays` | `7` | 每次回溯上报的天数，用于补齐漏报 |
| `codexHome` | `~/.codex` | Codex 日志目录，多份用逗号分隔 |

上报口用 `centralServer.machineToken` 鉴权（和 WS 握手同一份名单），因此不需要
额外配置凭证。按 `(用户, 机器, agent, 日期, 模型)` 幂等落库，重复上报只覆盖不累加。

普通用户在页面上只能看到自己的用量，管理员默认看全员，可切换「仅我」。

## codex 容量/限流自动续跑

codex 会话在终端输出里出现模型容量（`model at capacity`）或 429 限流
（`exceeded retry limit, last status: 429 Too Many Requests`）错误时，自动向出错的那个窗格
发 `continue`（回车），等效于用户敲 "continue" 推卡住的 codex 继续执行。

- **生效范围**：只管从 Dashboard 新建的 codex 会话。手动在自己终端里（zmx 或 tmux）起的 codex 不管；claude 等其它会话不会触发。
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

- **数据目录** `~/.hare/relay/`（`--data-dir` 可改）：`users.db`、`jwt-secret`、`tasks.jsonl`、`migrations.jsonl`、`project-folders.json`、`traffic.jsonl`（每小时的流量汇总，[docs/traffic-stats.md](docs/traffic-stats.md)）都在这里，不在代码目录里，升级换代码不会丢账号；
- **第一个管理员**：库里还没有用户时才建，密码在终端里输两次，或用环境变量 `HARE_ADMIN_PASSWORD`；
- **托管**（用户级，不要 root），环境里写好 `DB_PATH` / `PORT` / `HOST`。用不了用户级 systemd 时打印前台运行的命令，交给你自己的进程监管（`--no-service` 同此）。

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
| `DB_PATH` | `packages/server/users.db` | 账号库的位置（`server init` 写成 `~/.hare/relay/users.db`）。`jwt-secret`、`tasks.jsonl`、`migrations.jsonl`、`project-folders.json`、`traffic.jsonl` 和它放在同一个目录 |
| `JWT_SECRET` | 首次启动自动生成 | 不设时生成一把随机密钥，存在账号库旁边的 `jwt-secret` 里 |
| `SSL_CERT` / `SSL_KEY` | `certs/cert.pem` / `certs/key.pem` | 两个文件都存在时用 HTTPS 监听 |
| `MACHINE_TOKENS` | 空 | 旧的开发机凭据名单（逗号分隔，不绑机器）。用邀请码装的机器不需要它 |
| `HARE_PUSH_EXTRA_HOSTS` | 空 | Web Push 订阅额外接受的推送服务主机，逗号分隔：`push.example.com`、`*.push.example.com`（子域）、`push.example.com:8443`（只认这个端口）。默认只收已知的推送服务（[docs/notifications.md](docs/notifications.md) 第 6 节） |
| `HARE_FEISHU_EXTRA_HOSTS` | 空 | 飞书机器人 webhook 额外接受的主机，写法同上。默认只收 `open.feishu.cn` 与 `open.larksuite.com` |
| `HARE_OUTBOUND_ALLOW_PRIVATE` | 关 | 设为 `1` 时通知可以发往回环、私有网段、CGNAT 与 IPv6 ULA 地址（自建推送服务在内网时）。链路本地与云厂商元数据地址仍然拒绝 |
| `HARE_OUTBOUND_CA_FILE` | 无 | 这些请求额外信任的 CA 证书（PEM），自建推送服务用内网 CA 时 |

**从 git 检出部署**（不用安装脚本时）：

```bash
git clone https://github.com/Tigerdwgth/Hare.git /opt/hare && cd /opt/hare
npm install && npm install --prefix packages/server
node bin/cli.js server init --admin alice     # 同上；或者 node packages/server/index.js --create-user alice 再自己写服务
```

没设 `DB_PATH` 时账号库在代码目录里，更新代码时不要用 `rsync --delete` 覆盖 `packages/server/`。仓库里带着构建好的前端 `packages/server/frontend/dist/`，改了前端才需要 `cd packages/server/frontend && npm install && npm run build`。
`sudo hare --deploy dashboard` 仍然可用：它写系统级的 systemd 服务 `claude-dashboard`，要求 `config.json` 里先填好 `server.machineTokens`。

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

Linux 服务器上再执行一次 `sudo loginctl enable-linger <用户名>`，没人登录时 daemon 也能跑。日志在 `~/.hare/daemon.log`。Linux 的单元带 `KillMode=process`：重启 daemon 不会结束 zmx / tmux 里的会话。

升级用 `hare upgrade`（见[自检与升级](#自检与升级)）：会话不受影响，没连上 relay 就自动回滚。git 检出的机器 `git pull` 后重启 daemon。

### 访问

浏览器打开 `http://<relay 地址>:3000`（手机版是 `/m`），用管理员账号登录。

- **内网访问**：推荐把 relay 和开发机都放进同一个 Tailscale 网络，`HOST` 绑 Tailscale IP，不向公网开端口。
- **HTTPS**：系统通知（Web Push）和读剪贴板要求页面是 https。可以给 relay 配证书（`SSL_CERT` / `SSL_KEY`），也可以在前面放一层带证书的反向代理（比如 `tailscale serve`）。

## 配置文件

开发机的配置在 `~/.hare/config.json`（`HARE_HOME` 可以换目录），权限 0600，不在仓库里。配置和内置默认值逐层合并，文件里只需要写改过的键；`join` 只写 `machineId` 和 `centralServer` 两项。

| 键 | 默认 | 说明 |
|---|---|---|
| `machineId` | 主机名 | 这台机器在 Dashboard 上的名字 |
| `defaultWorkDir` | 用户主目录 | 文件浏览器的起始目录 |
| `centralServer.enabled` / `url` / `machineToken` | 关 | daemon 连哪个 relay。`url` 形如 `ws://<relay 地址>:3000/ws` |
| `centralServer.socks5Proxy` | 无 | 经 SOCKS5 代理连 relay（没有 Tailscale 网卡的容器里用） |
| `centralServer.caFile` | 无 | `wss://` 的 relay 用自签 / 内网 CA 证书时，额外信任的 CA 证书（PEM；自签就是证书本身）。系统 CA 照样信任；相对路径按 `~/.hare` 算。`hare join --ca-file <文件>` 会写入 |
| `centralServer.insecureSkipTlsVerify` | `false` | **不校验** relay 的证书。能篡改网络的人可以冒充 relay、拿走机器令牌并在这台机器上执行命令；`hare doctor` 会标红。`hare join --insecure-skip-tls-verify` 会写入 |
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
| [docs/session-folders.md](docs/session-folders.md) | 会话重命名、跨开发机的项目文件夹、置顶 |
| [docs/git-worktree-display.md](docs/git-worktree-display.md) | 会话行上的 git 仓库 / 分支 / 工作树标记 |
| [docs/project-docs.md](docs/project-docs.md) | 项目文档面板 |
| [docs/notifications.md](docs/notifications.md) | 手机系统通知（Web Push）与飞书群机器人 |
| [docs/session-messaging.md](docs/session-messaging.md) | 会话间消息、投递规则、向人提问 |
| [docs/agent-tasks.md](docs/agent-tasks.md) | 任务看板、负载感知、跨机迁移 |
| [docs/traffic-stats.md](docs/traffic-stats.md) | relay 流量统计：记什么（只有元数据）、每小时一行的 `traffic.jsonl`、管理员接口 `GET /api/admin/traffic` |
| [docs/rename-to-hare.md](docs/rename-to-hare.md) | 从旧名字 VibeAnything 升级时的对照表与迁移步骤 |
| [packages/menubar-macos/README.md](packages/menubar-macos/README.md) | macOS 菜单栏状态灯的安装与用法 |
| [packages/server/frontend/src/mobile/README.md](packages/server/frontend/src/mobile/README.md) | 手机版 `/m` 的功能与设计取舍 |
| [docs/terminal-backends.md](docs/terminal-backends.md) | 终端后端：新会话默认用 zmx，已有会话与显式配置的机器继续用 tmux；重启后的恢复方式，两种后端的差异 |
| [docs/appearance.md](docs/appearance.md) | 外观：主题与强调色的预设、从一个颜色推出整套配色的规则、存在哪里 |
| [docs/i18n.md](docs/i18n.md) | 界面多语言（简体中文 / 英文）：语言怎么选、存在哪，怎么加词条或加一种语言，relay 错误的 code 约定，覆盖率检查 |
| [docs/typescript.md](docs/typescript.md) | TypeScript 约定：新代码一律用 TypeScript 写、由 Node 直接运行（没有构建步骤），怎么做类型检查，新 TS 与旧 JS 模块怎么互相引用 |
| [docs/roadmap.md](docs/roadmap.md) | 待实现清单：还没做的事都列在这里，本文件只写已经能用的功能 |

## 项目历史

项目从 2026 年 2 月开始开发，GitHub 仓库创建于 2026-02-26。它原名 VibeAnything，2026-11-29 改名为 Hare（[docs/rename-to-hare.md](docs/rename-to-hare.md)）。公开的 git 历史在改名时重新开始，所以从提交日期看不出项目的实际年龄。

## License

MIT
