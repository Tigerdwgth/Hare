# Hare（狡兔）

**下一代 ADE（Agentic Development Environment，面向 agent 的开发环境）。** 你的 Claude Code、Codex、OpenCode 会话分散在多台开发机的 tmux 里，Hare 把它们汇到一处：

- **Web Dashboard**：有桌面版和手机版 `/m`。在这里看所有会话的状态、打开完整终端。
- **提醒**：macOS 菜单栏状态灯、手机系统通知、飞书群机器人，不开网页也能知道哪个会话在等你。
- **agent 之间的协作**：会话之间可以互相发消息、派任务，也能把一个对话迁到另一台机器上接着跑。

## 架构

```
 开发机 A ─┐  tmux 会话（claude / codex / opencode / shell）
 开发机 B ─┼─ daemon ──WebSocket──▶ relay（中央服务器）◀── 浏览器：桌面版 / 手机版 /m
 开发机 C ─┘   ├ hooks/status.js      agent 状态事件      ◀── macOS 菜单栏状态灯
               ├ MCP 服务 + 命令行     消息 / 任务 / 迁移   ──▶ Web Push / 飞书群机器人
               └ 负载上报、对话绑定台账、上传落盘
```

| 部分 | 位置 | 职责 |
|---|---|---|
| daemon | `lib/`、`hooks/`、`bin/` | 跑在每台开发机上，负责：<br>• 以 tmux 为准扫描本机会话，包括手动建的会话<br>• 给浏览器开 PTY 终端<br>• 读 agent 的 hook 事件，算出会话状态<br>• 上报 CPU、内存、GPU 负载<br>• 通过本机 socket 给 agent 提供 MCP 工具和命令行<br>会话本身一直留在 tmux 里，daemon 重启不影响会话 |
| relay | `packages/server/` | 负责账号登录、会话归属与共享、置顶、消息收件箱（只存内存）、任务看板（`tasks.jsonl`）、迁移编排和通知下发。转发给浏览器的数据都先按用户过滤 |
| 前端 | `packages/server/frontend/` | React 写的前端，有两个入口：桌面版 `/` 和手机版 `/m` |
| 菜单栏 | `packages/menubar-macos/` | Swift 写的小应用，只显示状态灯和会话名，不显示任何对话内容 |

## 功能

### 会话聚合与终端

| 功能 | 说明 |
|---|---|
| 多机会话列表 | 所有在线开发机的 tmux 会话都汇在一个列表里，可以按机器、按文件夹分组。重命名会真的改 tmux 会话名，文件夹可以多级嵌套（[docs/session-folders.md](docs/session-folders.md)） |
| 完整终端 | 浏览器里直接 attach 到 tmux。粘贴截图或拖入文件时，文件会传到这个会话所在的开发机，并把路径敲进终端。「⤓ 最新」退出 tmux 的 copy-mode，回到最新输出。支持中文输入法 |
| 归属与共享 | 每个会话都属于一个用户。普通用户只看得到自己的会话和别人共享给自己的会话。每台机器可以设一个默认主人，窗口可以共享给指定用户 |
| 置顶 | 不同机器上的会话可以一起置顶到列表最上面。置顶按用户记在 relay 上，所以桌面版和手机版看到的是同一份 |
| git 标记 | 会话行上显示它所在的仓库、分支和工作树（[docs/git-worktree-display.md](docs/git-worktree-display.md)） |
| 项目文档 | 在 Dashboard 里看会话所在项目的 markdown / HTML 文档，文件变了自动刷新。桌面版在「📚 文档」，手机版在会话的 ⋯ 里（[docs/project-docs.md](docs/project-docs.md)） |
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
| 崩溃恢复 | daemon 会记下每个 tmux 会话里在跑哪个对话。tmux 崩溃重建后，`hare agents restore` 用 `claude --resume`、`codex resume`、`opencode --session` 把原对话接回来 |
| 用量统计 | Dashboard 的「📊 用量」标签页汇总三家 agent 的花费（见下文[用量统计](#用量统计)） |
| codex 自动续跑 | 从 Dashboard 新建的 codex 会话遇到容量不足或 429 限流时，自动给它发 `continue`（见下文） |
| Claude Code hook | 安装向导可选装四个 hook：`PreToolUse` 拦截危险命令（见下文[危险命令拦截规则](#危险命令拦截规则)）、改完 `.py` 文件自动格式化、`git commit` 前用 `pycodestyle` 检查暂存的 Python 文件、修正 Write 工具的相对路径 |
| 账号 | 管理员建用户，用户可以改密码、改头像和昵称。新开发机用一次性邀请码接入 |

## 快速开始

还没有发布到 npm，要从仓库安装。需要 Node ≥ 18 和 tmux。

### 安装

```bash
git clone https://github.com/Tigerdwgth/Hare.git
cd Hare
npm install        # 依赖里的 node-pty 是原生模块，没有预编译包的平台要现场编译
npm link           # 可选：把 `hare` 命令放进 PATH
```

下文的 `hare …` 都等于 `node <仓库>/bin/cli.js …`。没有执行 `npm link` 的机器用后一种写法。

### 中央服务器

relay 只需要一台所有开发机和浏览器都连得上的机器。步骤见下文[部署](#部署)。

### 接入一台开发机

```bash
hare invite --server http://<relay 地址>:3000 --user <管理员>   # 管理员签发一次性邀请码（哪台机器上跑都行）
hare join --server http://<relay 地址>:3000 --code <邀请码>     # 新机器用邀请码换自己的 token，并写好配置
hare service install             # 交给 launchd / systemd 托管 daemon
hare --install-status-hooks      # 给 Claude Code / Codex / OpenCode 装状态 hook
hare --install-messaging         # 给三家 agent 注册 hare 的 MCP 工具
hare --install-agent-restore     # 可选：tmux 崩溃重建后自动接回对话（会改 ~/.tmux.conf）
```

邀请码也可以在 Dashboard 侧栏的 🖥 面板里点「＋ 添加开发机」签发。已经开着的 agent 会话要重开一次，才能看到新注册的 MCP 工具。
更细的装机说明（换 token、撤销机器、容器里走 SOCKS5、常见问题）见 [DEPLOYMENT.md](DEPLOYMENT.md)。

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

# 装机
hare invite --server <relay 地址> --user <管理员> [--machine-id <机器>] [--label <备注>] [--ttl <分钟>]
hare join --server <relay 地址> --code <邀请码> [--machine-id <名字>] [--label <备注>]

# relay
hare --server start|stop|status          # 前台起 relay，端口和绑定地址读 config.json 的 server 段
sudo hare --deploy dashboard             # 把 relay 写成 systemd 服务 claude-dashboard

# 用量上报（「📊 用量」标签页的数据来源）
hare --usage-report               # 立刻采集并上报一次
hare --usage-schedule install     # macOS：launchd 每小时上报一次；status / remove 查看、卸载
hare --crontab install            # Linux：每小时上报一次，同时装 daemon 的开机自启和每 5 分钟的看门狗；status / remove 查看、卸载
```

`sudo hare --deploy client` 也还在：它写的是系统级的 systemd 服务 `claude-hooks-daemon`，要 root，macOS 上用不了。新装的机器用 `service install`。

## 用量统计

Dashboard 的「📊 用量」标签页汇总各开发机的 Claude Code、Codex 与 OpenCode 花费，按用户、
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

- **生效范围**：只管从 Dashboard 新建的 codex 会话。手动在 tmux 里起的 codex 不管；claude 等其它会话不会触发。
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

**1. 装依赖。** relay 和前端各有自己的 `package.json`：

```bash
git clone https://github.com/Tigerdwgth/Hare.git /opt/hare
cd /opt/hare
npm install
npm install --prefix packages/server
```

仓库里带着构建好的前端 `packages/server/frontend/dist/`。改了前端才需要重新构建：

```bash
cd packages/server/frontend && npm install && npm run build
```

**2. 建管理员账号。** 空库里的第一个用户自动是管理员：

```bash
node packages/server/index.js --create-user <用户名>      # 之后再建管理员要加 --admin
```

**3. 写成 systemd 服务。**

```bash
cat > /etc/systemd/system/claude-dashboard.service << 'EOF'
[Unit]
Description=Hare relay
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/hare
Environment=PORT=3000
Environment=HOST=0.0.0.0
ExecStart=<node 的绝对路径> packages/server/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now claude-dashboard
journalctl -u claude-dashboard -f        # 看日志
```

relay 认这几个环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 绑定地址。只想在 Tailscale 内网里访问，就填这台机器的 Tailscale IP（`tailscale ip -4`） |
| `DB_PATH` | `packages/server/users.db` | 账号库的位置。`jwt-secret`、`tasks.jsonl`、`migrations.jsonl` 和它放在同一个目录 |
| `JWT_SECRET` | 首次启动自动生成 | 不设时生成一把随机密钥，存在账号库旁边的 `jwt-secret` 里 |
| `SSL_CERT` / `SSL_KEY` | `certs/cert.pem` / `certs/key.pem` | 两个文件都存在时用 HTTPS 监听 |
| `MACHINE_TOKENS` | 空 | 旧的开发机凭据名单（逗号分隔，不绑机器）。用邀请码装的机器不需要它 |

账号库默认在代码目录里，更新代码时不要用 `rsync --delete` 覆盖 `packages/server/`。

`sudo hare --deploy dashboard` 可以代替第 3 步：它检测 Tailscale IP、生成同名的服务并启动。它要求 `config.json` 里先填好 `server.machineTokens`，并且会把这份名单写进服务文件。

**4. （可选）反向代理。** 要把 WebSocket 的升级头转过去：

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

按[接入一台开发机](#接入一台开发机)的几条命令装。`service install` 之后：

| 平台 | 托管文件 | 重启 daemon |
|---|---|---|
| macOS | `~/Library/LaunchAgents/com.hare.daemon.plist` | `launchctl kickstart -k gui/$(id -u)/com.hare.daemon` |
| Linux | `~/.config/systemd/user/hare-daemon.service` | `systemctl --user restart hare-daemon` |

Linux 服务器上再执行一次 `sudo loginctl enable-linger <用户名>`，没人登录时 daemon 也能跑。日志在 `~/.hare/daemon.log`。

`lib/`、`hooks/`、`bin/` 的代码跑在开发机上。更新这些代码后，每台开发机都要同步并重启 daemon；tmux 里的会话不受影响。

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
| `hooks.*` | 全开 | 向导装哪些 Claude Code hook |
| `pythonFormatter` | `black` | Python 格式化工具的命令名 |
| `dangerousPatterns` | 见下节 | 危险命令的匹配串 |
| `codexWhip.enabled` / `cooldownMs` | `true` / `30000` | codex 自动续跑 |
| `stats.diskPaths` | `[]` | 负载上报里额外要报余量的分区 |
| `fileAccess.blockedDirs` / `blockedSystemPaths` | `.ssh`、`.gnupg`、`.aws` 等 | 文件浏览和文档面板读不到的路径 |
| `fileAccess.maxFileSizeKB` | `100` | 文件浏览里读单个文件的大小上限 |
| `fileAccess.maxDocSizeKB` / `maxHtmlSizeKB` / `maxAssetSizeKB` | `2048` / `8192` / `5120` | 项目文档面板里 markdown、HTML、单个引用资源的大小上限 |
| `fileAccess.maxUploadMB` | `20` | 单个粘贴 / 拖入文件的大小上限 |
| `fileAccess.uploadDir` | `<HARE_HOME>/uploads` | 上传落盘目录 |
| `usage.*` | 见[用量统计](#用量统计) | 用量采集 |
| `migration.workspaceRoots` | `defaultWorkDir` | 这台机器作迁移目标时，新 worktree 可以落在哪些目录下 |
| `agentRestore.commands.<agent>` | 官方恢复命令 | 接回对话时用自己的启动器，例如 `"codex": "mycodex resume {id}"` |
| `server.port` / `host` / `machineTokens` | `3000` / `0.0.0.0` / `[]` | 只有 `--server start` 和 `--deploy dashboard` 读这一段；直接跑 `packages/server/index.js` 时用上面的环境变量 |

## 危险命令拦截规则

`hooks/guard.js` 在 Claude Code 执行 Bash 命令前检查，命中就拦下并把原因告诉 Claude。两类规则：

- 命令里包含 `dangerousPatterns` 中的任一字符串。默认值：`rm -r /`、`git push --force`、`git push -f`、`git reset --hard`、`DROP TABLE`、`DROP DATABASE`、`mkfs`、`dd if=`、`> /dev/sda`
- `rm -rf` 的目标是系统目录（`/`、`/etc`、`/usr`、`/var` 等）或用户主目录。删普通目录不拦

## 待实现

下面各节**只列还没做的事**。已经做完的功能见上文和 `docs/`。各节按主题归类如下：

| 主题 | 小节 |
|---|---|
| 会话与终端 | 会话归属隔离、终端滚动、终端上传、会话置顶、会话的 git 仓库 / 分支 / 工作树标记、项目文档 |
| 界面 | 个人信息、像素小镇、手机版 `/m`、macOS 菜单栏状态灯 |
| 提醒与协作 | 手机 / 飞书通知、会话间消息、任务看板与跨机迁移、崩溃恢复后接回 agent 对话 |
| 工程 | 装机与分发、测试与 CI、2026-11 全面审核遗留 |

## 会话归属隔离 —— 待实现部分

会话的归属由 relay 登记并强制鉴权，无主会话只有管理员看得到。以下为**尚未实现**的部分：

### 待实现：归属转交的 UI 入口

当前只有 HTTP 接口（`GET/POST /api/session-owners`、`POST /api/session-owners/claim-all`），
管理员需要用 curl 转交归属。侧边栏已显示归属徽章，但右键菜单里还没有「转交给…」的操作项。

**分组文件夹的归属没有转交入口**：`GET /api/session-owners` 会一并返回 `folderLedger`，
但没有对应的写接口，改文件夹归属只能直接改 `folder_owners` 表。存量文件夹里判不出归属的
（根级空文件夹）会一直留在无主状态，只有管理员看得到 —— 需要时得手工指派。

### 待实现：会话列表之外的隔离面

- **`read_file` / `list_dir` 仍对所有登录用户开放**：任何人都能浏览任意开发机的整个文件系统
  （只受开发机侧 `fileAccess` 黑名单限制）。根因是机器本身没有归属概念 —— 普通用户本来就能在
  任意开发机上新建会话。要收口得先引入「谁能用哪台机器」的授权模型，再改 `relay.js`
  `BROWSER_POLICY` 里这两项的 `{ open: true }`。
- **存量历史会话没有归属**：历史列表里的 claude UUID 只有在 hook 事件把它和一个有主的 tmux
  会话对上之后才有主人。在此之前就已存在、再没跑过 hook 的历史会话一直无主，只有管理员看得到；
  需要的话得补一次性迁移（例如按 cwd 匹配已登记会话）或由管理员手工转交。
- **用量上报的 username 未绑定机器归属**：`POST /api/usage/report` 只校验 machineToken，
  记录里的 `username` / `machineId` 由采集器自报，任何一把有效 token 都能替任何人写用量。
  要绑定同样得先有「机器属于谁」的模型。

### 待实现：尺寸声明的服务端兜底

权威尺寸取所有观众的最小值，而「我还在看、我有多大」完全靠前端主动上报：面板可见才声明
尺寸，切到后台发 `release_size` 撤销声明。浏览器被系统冻结、或页面进程被杀而 WS 尚未断开时，
滞留的声明在心跳判死前（最长 `PING_INTERVAL + PONG_TIMEOUT` = 40s）仍会当天花板压着其他观众。

relay 目前没有独立判据能识别「这个观众其实已经不看了」。要补的话，方向是给尺寸声明加 TTL，
或让浏览器带 `document.visibilityState` 定期续约，过期即自动降级为「不参与协商」。

### 待实现：等宽字体自托管

界面的 JetBrains Mono / Plus Jakarta Sans 现在从 fonts.googleapis.com 取。网页字体是异步到的，
终端的格子尺寸因此会在字体到位后变一次（已有 `installWebFontRefit` 负责重量并重新宣告尺寸，
见 `src/terminal-io.js`），代价是首屏会看到一次重排；网络取不到字体时（离线内网、被墙）
整个界面只能用回退字体。

把两套字体的 latin 子集放进 `public/fonts/` 自己用 `@font-face` 声明，就能同时去掉这两条：
同源取字体 ≈ 瞬时可用，首屏不再重排，也不再依赖外网。要做的话注意 woff2 子集别漏
latin-ext（界面里有带音标的字符），中文本来就是走系统回退字体，不需要打包。

## 终端滚动 —— 待实现部分

「⤓ 最新」按钮靠开发机侧退出 tmux 的 copy-mode 回到最新输出。以下为**尚未实现**的部分：

### 待实现：查清「自动滚到最顶端」的根因

用户反馈的原始现象是「窗口自动滑到最顶端，然后回不到底部」。当前只补了「回不到底部」
这半边的出口，**为什么会自己滚上去没有查**。可疑的地方有两处，都还没有证据：

- 触摸/滚轮的位移累计（`terminal-touch-scroll.js` 的 `takeWheelSteps`）在某些情况下
  可能一次合成出远超预期的滚轮步数 —— `MAX_WHEEL_STEPS_PER_MOVE` 只卡单次 touchmove，
  累计值 `accum` 本身没有上限
- 重连 / 尺寸协商触发的重绘可能让 tmux 进 copy-mode

复现条件也还不清楚（用户是在一个长时间运行的会话里遇到的）。在拿到稳定复现之前不猜着改。

### 待实现：手机上够不着的那些控制键

工具条现在与桌面版对齐了，但两端**都**没有的键在手机上是真的打不出来 ——
手机软键盘给不了 Ctrl 组合键，`⌨直连` 模式也只能转发键盘本身能产生的按键：

- `Ctrl+D`（退出 shell / EOF）、`Ctrl+Z`（挂起）、`Ctrl+R`（历史反查）、`Ctrl+L`（清屏）
- `Home` / `End` / `PageUp` / `PageDown`
- `F1`–`F12`

字节序列本身很简单（都能加进 `mobile/key-sequences.js`），没做是因为工具条是单行横向滚动，
再往里塞会把常用键挤到要滑动才看得见的位置。要加得先决定分组方式 ——
比如常用键留在第一行，其余收进一个可展开的「更多」抽屉。

### 待实现：按钮只在「真的滚上去了」时才出现

现在按钮是常驻的。想做成「滚上去才浮出来」，前端需要知道 tmux 的 `pane_in_mode`，
而那个状态只有开发机侧查得到 —— 要么让 ws-client 把它随 `active_sessions` 一起上报
（多一次 `tmux display-message`，得掂量轮询开销），要么解析终端内容里的 copy-mode 指示器
（脆，tmux 配置一改就失效）。

### 待实现：键盘快捷键

终端里所有按键都归 PTY，抢不到快捷键。要做只能加在 composer 输入框上（那里焦点不在终端），
或者走一个全局组合键并显式排除终端聚焦的情况。

## 个人信息 —— 待实现部分

昵称与头像存在 `users` 表里，读写走 `GET /api/me` 与 `PATCH /api/profile`，只能改自己的。
以下为**尚未实现**的部分：

### 待实现：昵称在别人眼里也生效

昵称目前只用在「自己那一行」（侧边栏用户条、手机版顶栏、个人信息弹窗）。管理员看到的
会话归属徽章、用量面板的用户列仍然显示**用户名**，因为后端只有 `/api/me` 能读 profile，
没有批量口。要打通得加一个 `GET /api/profiles`（返回 username → {nickname, avatar}），
并想清楚缓存策略 —— 归属徽章是跟着会话列表每次推送一起渲染的，不能每条都发一次请求。

### 待实现：管理员代改 / 重置他人头像

没有任何代改入口，头像昵称只有本人能动。真要加（比如有人传了不合适的头像），
需要一个管理员专用的 `PATCH /api/admin/users/:username/profile`，并决定是否留审计记录。

### 待实现：头像挪出 users.db

头像以 data URI 存在 `users.avatar` 列里 —— 部署流程只把 `users.db` 当持久数据，
另开一个头像目录会多一条容易漏同步的运维路径，所以先塞进库里，
并把尺寸卡在 256KB（实际 256×256 的 JPEG 通常 15–25KB）。

代价是 sql.js 每次 `saveDb` 都全量导出整个库，而**会话归属的每一次写入都会触发它**。
用户数上到几十人时这里会开始拖慢归属登记。届时的方向是把头像挪到独立文件/对象存储，
`users.avatar` 只存 URL，并给它配 ETag 缓存；同时 `/api/me` 就不必每次把整段 data URI
带回来了。

### 待实现：自选裁剪框

现在是无条件取原图中间最大的正方形。想把人脸挪到框里、或只取图的一角，都做不到 ——
需要一个可拖拽缩放的裁剪框（`squareCropOf` 已经把「取哪一块」和「怎么画」分开了，
接裁剪框只需换掉这个函数的来源）。

## 装机与分发 —— 待实现部分

装机是「邀请码 → `join` → `service install`」三步。以下几项是这条线上还没做的：

### 待实现：版本握手与 `hare update`

开发机 `register` 消息里带了能力清单（`capabilities`，如 `tasks/1`、`migrate/1`），**不带版本号和提交号**。
各机器 `package.json` 写的版本号都一样，relay 看不出哪台机器的代码旧了。症状不是报错，
是「某台机器没有某个功能」—— 得 ssh 上去 grep 才知道。

要做的是两件事：① `register` 带上 version / commit，relay 比对后在机器列表上
打「旧版本」徽章、日志打一行；② 一条 `hare update`（从 release 拉包换目录 + 重启
托管服务），替掉现在逐个文件 rsync 的手术 —— 那个手术在 2026-09-25 已经把一台机器的
daemon 打挂过一次。

### 待实现：各机器上旧名字（VibeAnything）的收尾

代码已经全部改叫 Hare，但已装机器上的目录、服务、注册条目要按 [docs/rename-to-hare.md](docs/rename-to-hare.md) 第 3 节逐台手工迁移，
这件事还没做。另外有三样代码里没做：

- Claude `settings.json` / Codex `hooks.json` 里旧路径的 hook 只是被认作「已经装过」，路径不会自动改写到新目录（现在靠软链接 + 手工 `sed`）。
- 旧的 launchd / systemd 服务、crontab 里旧的标记注释行不会自动卸；OpenCode 的旧 MCP 条目只能提示手动删（它没有 remove 子命令）。
- 菜单栏的 Swift 单测（`packages/menubar-macos/Tests/`）改名和改默认值之后只编译过库与两个可执行目标，还没有在装了 Xcode 的机器上跑过；
  `e2e/relay-e2e.test.js` 第 2 步对菜单顺序的断言与现在的排序规则（置顶在上、其余按创建先后）对不上，在改名之前就是失败的。

### 待实现：还有一台开发机的 daemon 是旧版

这台机器没有 sshd，只能经 Dashboard 的网页终端更新。更新之前，它上面这些功能不可用：
粘贴 / 拖入文件（会收到失败回执）、跨机迁移（不声明 `migrate/1`，不能作源或目标）、对话绑定台账、
会话行的 git 标记、项目文档面板（15 秒后提示「开发机没有回应」）。

### 待实现：状态与代码分离

relay 的 `users.db` 默认落在 `packages/server/users.db`，也就是**代码树里**；`jwt-secret`、`tasks.jsonl`、
`migrations.jsonl` 跟它同目录。2026-06-01 全部账号丢失就是改名搬目录时没带它；
今天任何一次 `rsync --delete packages/server/` 还能再丢一次。现在只能靠 `DB_PATH` 环境变量手动挪。
要把默认位置挪到 `~/.hare/`（或 `/var/lib/hare`）并在启动时自动搬一次。这件事要配数据迁移，所以单独做。

### 待实现：客户端真正可分发

`npm publish` 没做，装机前要 clone 仓库（没有 GitHub 凭据的机器只能走 `git bundle` 手搬）。要先解决三件事：

- `package.json` 的 `files` 白名单漏了 relay 的 5 个文件：`agent-questions.js`、`session-phase.js`、
  `session-notifier.js`、`notify-store.js`、`notify-delivery.js`，照现在的名单发出去的包起不了 relay。
- `packages/server` 的依赖（express、sql.js、web-push 等）在它自己的 `package.json` 里，根目录 `npm install` 不会装。
- `node-pty` 是原生模块：新机器 `npm install` 要么有匹配 Node ABI 的 prebuild、要么得现场编译。先把目标机器集合
  （macOS arm64 / Linux x64 × 几个 Node 大版本）的 prebuild 覆盖情况摸清，再决定是发 npm 还是发 GitHub Release tarball。

另外 daemon 和 relay 都用不到 `pg`（只有 `lib/token-storage.js` 引用它），可以降成可选依赖。

### 待实现：前端产物由 CI 发布

`dist/` 进 git，靠的是「构建完记得一起提交、一起同步」的**人工纪律**，不是机制，
2026-07-14 已经因此把线上功能删掉过一次。CI 已经在跑 build，把 dist 作为 release 资产、
服务端只拉资产即可（relay 所在的机器内存小，拉资产比本地 build 现实）。

## 测试与 CI —— 待实现部分

CI 定义在 `.github/workflows/ci.yml`：前端 job 跑 `npm test`（vitest + jsdom，含终端
「能选中 / 能点链接」的真 DOM 回归）与 `npm run build`；后端 job 起 postgres service 与 tmux
后跑 `npm test`。以下几项尚未做：

### 待实现：Lint 转为硬门禁

存量文件（`Dashboard.jsx`、`sound.js`、`useFolderCollapse.js` 等）还有一批 `no-unused-vars`
等历史问题，所以 lint job 现在挂着 `continue-on-error: true`，只提供可见性、不挡合并。
存量清零后应去掉该标记，改成与测试同级的硬门禁。

### 待实现：终端选区的像素级断言

`packages/server/frontend/tests/terminal-pointer.test.js` 验的是事件接线（该放行的有没有被吞、补交的形状对不对），
不验「拖过去到底选中了哪几个字」—— jsdom 没有真实布局，xterm 的坐标换算在那里算不出结果。
要覆盖这一层得上真浏览器（Playwright / vitest browser mode），届时可以直接断言
`term.getSelection()` 的内容，并顺带覆盖「HTTP 非 secure context 下 execCommand 兜底复制」
这条目前只能靠人工验的路径。

### 待实现：跨 workspace 的测试归位

根目录 `tests/` 里有两个测试其实不属于后端：`dnd-activation.test.js` 跑的是前端
`@dnd-kit` 的真 sensor（还把包路径硬编码成 `../packages/server/frontend/node_modules/...`），
`usage-store.test.js` 依赖 `packages/server` 的 `bcryptjs`。目前靠 CI 里多装两处依赖绕过，
更合理的做法是把前者迁进 `packages/server/frontend/tests/`（需从 CommonJS 改写为 ESM，
并处理它手搓的 FakeWindow 与 jsdom 全局的冲突），后者留在后端但改用包名解析。

## 终端上传 —— 待实现部分

粘贴图片与拖入文件由开发机的 daemon 落盘（`lib/upload-store.js`），再把路径敲进终端。以下几项尚未做：

### 待实现：输入框附件的剩余部分

往桌面版终端底部的输入框里粘贴 / 拖入图片或文档，会先挂成附件卡片（图片有缩略图，可点开检查），
回车时路径才和文字一起发出。还没做的：

- 手机版的输入框不接管粘贴的文件，仍然只有「相册」按钮（传完直接把路径敲进终端）。
- 卡片被移除后，已经传到开发机的那个文件不会删除，留在上传目录里。
- 预览只支持图片和文本类文档；PDF、Office 文档只显示文件名和大小。
- 上传没有超时：开发机一直不回执的话卡片会停在「上传中」，需要手动移除。

### 待实现：上传目录的自动清理

`uploads/<日期>/` 只增不减，长期使用会累积。需要一个保留期策略（按天数或总大小）
在 daemon 启动时或定时清理，目前只能手工删。

### 待实现：大文件的分片与进度

整个文件编码成 base64 放在**一条** ws 消息里发送，因此有 20MB 的硬上限，
且上传过程只有「上传中…」一句提示，没有百分比。要支持更大的文件得改成分片 +
断点，并把进度回报给前端。

### 待实现：移动端与「粘贴」按钮

手机端 xterm 的 helper textarea 被设成 `readonly`（防止自动弹键盘），系统粘贴能不能
把文件事件送进来未经验证。工具条上的「粘贴」按钮走的是 `navigator.clipboard.readText`：
https 页面上能读文本，读不了图片；http 页面上浏览器不给这个接口，只能弹手动粘贴框。
图片粘贴依赖的是 paste **事件**上的 `clipboardData`，和按钮是两条路。手机上传图片现在只能用「＋图片」从相册选。

## 会话置顶 —— 待实现部分

置顶按登录用户记在 relay 上（`packages/server/session-pins.js`，`session_pins` 表）。以下为**尚未实现**的部分：

### 待实现：置顶组内手动排序

置顶组按置顶先后排，先置顶的在上，不能调顺序。要调得给 `session_pins` 加一列序号，
桌面用拖拽、手机用「上移 / 下移」（手机上不能用拖拽，原因见 `packages/server/frontend/src/mobile/README.md`）。

### 待实现：多个自定义的跨机器分组

现在只有「置顶」这一个跨开发机的组。文件夹树存在各开发机本地（`session-folders.json`），
天生不能装别的机器的会话；要做「自己起名的跨机器分组」，分组本身得和置顶一样搬到 relay 上，
按用户存。

### 待实现：在置顶组里直接挪文件夹

置顶组里的菜单没有「移动到文件夹」：手机版手头只有当前选中那台开发机的文件夹树，
桌面版管理员视图的文件夹还按归属人切过。现在要挪得先取消置顶。

### 待实现：会话自己退出后的置顶记录清理

点「停止」、删除、改名时置顶记录会跟着清掉或迁移；但会话是自己退出的（在里面敲 `exit`、
tmux 崩了）时 relay 不知道，记录会留着 —— 以后这台机器上再出现同名会话，它一出现就是置顶的。
对 `claude --resume` 恢复的会话这正好是想要的，对随手起的 `main` 之类不一定。
不能简单按「列表里没有就删」做：开发机扫描偶发失败会报一份空列表，那样会把所有置顶清空。

## 会话的 git 仓库 / 分支 / 工作树标记 —— 待实现部分

已落地的部分见 `docs/git-worktree-display.md`。以下为**尚未实现**的部分：

### 待实现：把读对话记录尾部的版本部署到各开发机

claude 会话改成按对话记录尾部的 cwd 认仓库（`lib/transcript-cwds.js`，新文件）之后还没有部署：各开发机要同步
`lib/git-info.js` + `lib/transcript-cwds.js` + `lib/ws-client.js` 并重启 daemon（三个文件必须一起到，否则 daemon 起不来）。前端不用动。

### 待实现：台账里没有的会话对不上对话记录

手动起名的 tmux 会话只能靠对话台账（hook 事件）知道它在跑哪个 claude 对话。很久没动过的会话不在台账里，
只能看启动目录，多半没有标记；它下一次有 hook 事件后才标得上。实测一台开发机上 34 个会话里有 20 个是这种。
Claude 自己有一份进程登记（`~/.claude/sessions/<进程号>.json`，带对话 ID），顺着 tmux 窗格的进程树能把其中一部分对上
（实测能多对上 5 个会话：4 个当时不在仓库里；另 1 个的窗格下有 3 个 claude 进程，只有后台那个在仓库里）。
没有做：这个文件不是公开接口，而且一个窗格下面有几个 claude 进程时对哪个得另定规则。

### 待实现：codex 会话跟着它干活的目录变

codex 只看窗格当前目录（codex 进程的 cwd，即启动目录）。它的记录里没有逐条的 cwd，去别的仓库是在命令里
`cd 别处 && …`，要跟上得解析命令文本。在仓库 / 工作树里启动的 codex 会话不受影响。`codex -C <目录>` 启动时
进程 cwd 是不是那个目录没有核对过。

### 待实现：新对话与超大记录

刚开始的对话要等 jsonl 文件列表的 15 秒缓存过期后的那轮全量扫描才被看到；最后一条记录超过 256KB 时这一轮读不到 cwd。

### 待实现：没有会话的工作树也列出来

现在只标「有会话的工作树」。仓库里还有哪些工作树（`git worktree list`）没有会话在用、
能不能点一下在里面起一个会话，都没有做。

### 待实现：切分支后立刻刷新

切分支、新建 / 删除工作树最迟一分钟后才显示（靠每 60 秒的全量扫描）。要即时得监听各仓库的 `HEAD` 文件。

### 待实现：工作区状态

有没有未提交的改动、比远端领先 / 落后几个提交都不显示（那要多跑 `git status`，开销比现在的一次 `rev-parse` 大得多）。

### 待实现：按仓库 / 工作树筛选或分组

标记只是每一行上的显示。文件夹树是用户自己建、自己排的，没有动；「只看某个仓库的会话」「同一仓库的会话聚在一起」没有做。

## 项目文档 —— 待实现部分

已落地的部分见 `docs/project-docs.md`。以下为**尚未实现**的部分：

### 待实现：在浏览器里编辑文档

面板只读。改文档要靠 agent 或自己的编辑器；面板上只有「把路径给 agent」和「复制路径」。

### 待实现：跨文档搜索

清单上的过滤框只按路径过滤。在所有文档的正文里搜一个词（要开发机跑一次全文检索）没有做。

### 待实现：HTML 文档里更多种类的本地资源

只内联 `<img src>`、`<script src>`、`<link rel="stylesheet">` 三种。以下都加载不出来：

- 样式表里的 `url(...)`（背景图、字体）和 `@import`，以及 `<style>`、`style=""` 里的 `url(...)` ——
  **这几种连「没有加载」的提示都不会出现**（面板只检查元素上的引用，不解析 CSS）。
- `<img srcset>`、`<picture><source>`：内联的图片会去掉 `srcset`，只留 `src` 那一张。
- `<video>`、`<audio>`、`<iframe>`、图标：会列进「没有加载」的清单。
- 页面脚本自己用 `fetch` / `XMLHttpRequest` 去取同目录的数据文件（`data.json` 之类）：取不到，面板也发现不了。
- 模块脚本里的相对 `import`：入口脚本内联了，它再引用的模块取不到。

### 待实现：文档引用的资源变了自动刷新

自动刷新只盯正文文件的修改时间。markdown 里的图片、html 引用的样式 / 脚本 / 图片换了内容，要点「刷新」才重读。

### 待实现：打开 HTML 文档时定位到锚点

从别的文档点 `report.html#summary` 这样的链接，HTML 会在面板里打开，但不会滚到 `#summary`（markdown 文档的锚点是生效的）。

### 待实现：核心文档的范围可配置

哪些目录算文档目录（`docs/` `spec/` `design/`……）、跳过哪些目录、清单上限（400 篇 / 6 层 / 20000 项）都写在
`lib/project-docs.js` 里，不能按项目或按机器配置。指向目录的软链接也不跟进去。

### 待实现：不打开会话也能看某个项目的文档

桌面版的「📚 文档」要先打开一个会话，按那个会话所在的项目列文档；手机版从会话的 ⋯ 进。
从文件夹树、或者直接指定一个目录看它的文档，没有入口。

### 待实现：清单的手动刷新与读取范围收紧

清单每 10 秒自动重读，没有手动刷新按钮。`list_project_docs` / `read_project_asset` 与 `read_file` 同一档权限
（登录用户都能发，只受开发机 `fileAccess.blockedDirs` 约束），随上文「会话列表之外的隔离面」一起收紧。

## 像素小镇 —— 待实现部分

「像素」视图是从 VS Code 扩展 **pixel-agents**（MIT）移植来的子系统（`packages/server/frontend/src/pixel-*`）：
一台开发机一个标签页，一间房对应一个文件夹，房里的工位就是会话。以下几项尚未做：

### 待实现：TypeScript 真的被检查

项目没有 `tsconfig.json`，`npm run build` 只跑 vite（esbuild 擦掉类型、不做检查），
所以这个子系统的一万多行 TS **零类型检查** —— `import type` 写错路径都不会报错
（已经踩过两处）。要补得先加一份 `tsconfig.json` 并把现存错误清一遍，再把
`tsc --noEmit` 挂进 CI，否则加了也是红的。

### 待实现：美术资产由服务端下发

地板现在是纯色块、家具只有内置 8 件、墙是扁平填色。子系统本来支持
`floorTilesLoaded` / `wallTilesLoaded` / `furnitureAssetsLoaded` / `characterSpritesLoaded`
四条资产消息（上游由扩展宿主读 PNG 后发过来），移植后**没有任何一端发它们**。
要让小镇真的像镇子，得在服务端放一份资产目录并按这四条消息下发。

### 待实现：工具级进度与子 agent

名牌上只有「正在跑 / 空闲 / 等待确认 / 离线」四档，看不出在用什么工具；
子 agent（Task 工具派生的小人）和授权气泡同理 —— 它们依赖
`agentToolStart` / `subagentToolStart` / `agentToolPermission` 这些消息里的工具粒度，
而 relay 从不下发 `agent_status`，要做只能走 Claude Code 的
`PreToolUse` / `PostToolUse` hook，两端都得加。

### 待实现：渲染的墙体与 z 排序缓存

`engine/renderer.ts` 每帧重建全部墙体实例并对 drawable 做一次全量 z 排序。墙与家具在
两次布局变更之间是不变量，可以缓存；地板瓦片已经做了视口裁剪，墙与家具还没有。
地图大（比如十几台开发机）时这一项会先成为瓶颈。

### 待实现：离开编辑模式时的未保存改动

带着未保存改动退出编辑模式，Save / Reset 按钮会消失（改动还在，只是没有入口）——
`editorState` 是模块级单例而 `isEditMode` 是组件级 state，两者生命周期不一致。
要修得把「有未保存改动」提升到与编辑模式同一层。

### 待实现：布局重建时保住用户摆的家具

楼层只在构成（分类树及名称 / 工位台阶 / **画布尺寸**）变化时重建，期间用户在编辑模式里摆的家具
都留着；但一旦重建，手摆的那些就被新生成的布局顶掉了 —— 现在网格跟着画布走，
拖一次窗口或侧栏分隔条就可能重建一次。要保住得把「用户的改动」存成相对房间的增量叠加层，
而不是整张布局存档。

### 待实现：所有开发机的总览

一台开发机一个标签页之后，没有「一眼看完全部机器」的视图了（四台机器挤一张图时，
取整缩放只剩 1×、谁都看不清，所以才改成标签页）。要做得是另一种画法 ——
比如每台机器缩成一个带人数的小方块，而不是把四层楼按原尺寸拼在一起。

## 手机版 `/m` —— 待实现部分

手机版是**独立的第二个前端入口**（`packages/server/frontend/mobile.html` + `src/mobile/`），
不是桌面版的响应式变体。已有的功能和设计取舍见 `packages/server/frontend/src/mobile/README.md`。以下几项尚未做：

### 待实现：真机验收

目前只做了 jsdom 级回归（真 xterm、真事件）与生产构建，**没有在 iOS / Android
真机上逐项走过**。需要真机确认的几件事互相独立，出问题也各查各的：软键盘弹出后
`--app-height` 是否跟手、`env(safe-area-inset-bottom)` 有没有把工具条顶到 home indicator 之上、
中文输入法在「⌨ 直连」模式下候选框是否跟着光标、长按选中整行后系统菜单会不会抢走手势、
相册选图在 iOS 上是否直接调起图库。

### 待实现：软键盘弹起时的底部留白

底部工具条恒定按 `env(safe-area-inset-bottom)` 留出 home indicator 的高度。软键盘弹起时
home indicator 其实盖在键盘上、不在页面上，那 34px 就成了工具条与键盘之间的一条空隙。
要消掉得先判断键盘是否弹起（`window.innerHeight - visualViewport.height` 超过阈值），
判据是启发式的，需要真机标定后再加。

### 待实现：文件浏览器与历史会话

新建会话的工作目录只能手输，或从「这台机器上已有会话的 cwd」里挑一个。桌面版那棵目录树
（`list_dir` / `read_file`）和历史会话列表（`scan_history`，即 `~/.claude/projects/**/*.jsonl`
扫出来的记录，含「恢复历史会话」）手机版都没接。

### 待实现：分屏

tmux 分屏（`split_terminal` / `select_pane` / `kill_pane`）没有入口 —— 窄屏上分屏不实用，
但手机版**能**通过 tap 切换已有分屏的焦点（tmux 鼠标上报开着时 tap 会合成 SGR 左键）。

文件夹分组的**跨机器移动**没有：文件夹台账是每台开发机各存一份，移动只能在同一台机器的树里进行，
把会话从 A 机挪到 B 机的分组做不到（协议层面也没有这个消息）。

### 待实现：终端之外的面板

手机版在终端之外已经有消息、任务看板、提问卡片、项目文档和个人信息（含通知设置）。
用量统计、像素视图、文件浏览里的 Markdown 预览、添加用户、修改密码这几个桌面版面板手机版还没有。
管理员的「隐藏他人会话」开关也没有 UI —— 手机版握手时直接沿用桌面版存下的那份偏好
（`localStorage` 的 `hideOthers`），要改只能先去桌面版切。

### 待实现：桌面浏览器打开 `/m` 时的鼠标能力

`terminal-pointer.js`（修饰键豁免的拖选、可点链接、点击切 pane）是桌面版的接线，手机版没挂。
用桌面浏览器打开 `/m` 时终端只有触摸那套能力：能滚、能长按选整行，但拖选和点链接不可用。

### 待实现：离线可用

`public/mobile.webmanifest` 让页面能「添加到主屏幕」并以独立窗口启动。Service Worker（`public/sw.js`）只收推送，
不缓存任何页面资源，断网状态下打开的是浏览器的离线页。要真正离线可用得缓存入口 HTML 与 `assets/` 下的 chunk。

### 待实现：已打开会话的跨端同步

手机版的「已打开哪些会话」存在自己的 localStorage 键（`mobileOpenTerminals` /
`mobileActiveSession`），与桌面版的 `openTerminals` 互不干扰 —— 在手机上随手关一个标签
不会动到桌面的工作区。反过来说两端也不同步，要同步得把这份状态挪到服务端。

## 2026-11 全面审核遗留 —— 待实现部分

第二轮全面审核（服务端、开发机、桌面、手机、交互走查、性能实测）里只报告、没有改的问题。

### 待实现：安全与隐私

- **登录没有限速**；用户名不存在时不跑 bcrypt，可凭响应时间判断用户名是否存在。加锁定要先定反向代理后取客户端 IP 的方式。
- **登录票放在 WebSocket 地址的查询串里**（`?token=`），会进反向代理的访问日志。要改成连上后第一条消息再交票，前后端协议一起改。
- **WebSocket 不校验 Origin**；单条消息上限是 `ws` 默认的 100MB，应按上传上限收紧。
- **用量上报不限制写哪个用户名和机器**：见上文「会话列表之外的隔离面」。
- **开发机连 relay 时 `rejectUnauthorized:false`**，令牌可能被中间人截获。
- **`lib/deploy.js`（`--deploy dashboard`）把 `MACHINE_TOKENS` 写进 `/etc/systemd/system/claude-dashboard.service`**（所有用户可读），应改用 0600 的 `EnvironmentFile`。
- **界面字体从 Google Fonts 加载**（见上文「等宽字体自托管」）、Markdown 预览会加载文件里的外链图片：都会把访问暴露给第三方。

### 待实现：稳定性

- 开发机 `_send` 不看发送缓冲积压，终端狂刷输出且网络慢时内存会一直涨。
- `_debouncedScanHistory` / `_deleteSession` 的 Promise 没有 `.catch`，出错会让 daemon 崩溃。
- `_hookStates` 和 `sessions/` 目录只增不减；事件轮询每 500ms 读 4 次 config.json，坏掉的 evt 文件会被反复重读。
- `--remove` 不停 daemon，也不卸 launchd / systemd / crontab。
- iOS 恢复页面后连接可能「看着开着其实已死」，需要应用层 ping/回包。
- 归属台账（`session-owners.js`）的内存键仍用冒号拼接，依赖 machineId 里没有冒号。

### 待实现：性能

- 每个浏览器连上，relay 都让所有开发机全量重扫一次；relay 重启后大家一起重连会形成风暴。应改为 relay 缓存每台机器最近一份列表直接下发。
- 会话的 `mtime` 每分钟都变，导致开发机几乎每分钟都要重发一次完整列表；可以只在会话增减、状态变化时发，时间由前端按上次值推算。
- `SessionTabs` 回调没有 memo，任意状态变化都会重渲染整棵会话列表。

### 待实现：交互

- 桌面终端区看不出当前是哪台机器的哪个会话，多开时没有标签栏和切换快捷键；手机标题不显示机器名。
- 开发机、个人信息弹窗、Markdown 预览按 Esc 关不掉；会话行按 Enter 打不开、Shift+F10 不出菜单。
- 文件浏览里点文档（markdown / HTML）以外的文件没反应，只能点旁边的 vim 按钮；长文件名悬停看不到全名；「双击改名」写在 `docs/session-folders.md` 里但没实现。
- 桌面断线时只有左上角一个小红点，输入框照常能打字回车；应像手机版一样给明显的横幅并暂停发送。
- 日间模式下「工作中」的淡黄灯对比度太低。

## 手机 / 飞书通知 —— 待实现部分

设计见 `docs/notifications.md`。下面只列还没做的。

- **安卓 Chrome 推送**：推送服务是 Google 的 FCM，relay 在境内的云主机上，连不上 `fcm.googleapis.com`。
  要么给 relay 配一个能出境的代理（`web-push` 的 `proxy` 选项），要么安卓改用飞书。
- **订阅轮换**：浏览器换了推送订阅（`pushsubscriptionchange`）时 Service Worker 拿不到登录票据，没法自己报给服务端。
  现在要人重新点一次「开启」。
- **真机走查**：iPhone 加到主屏幕后开推送、点通知跳到会话，以及飞书真群机器人，都还没在真设备上走一遍。
- **人在电脑前时不推**：现在不看你是不是正开着那个会话的终端，坐在电脑前也会收到手机通知。

## 会话间消息 —— 待实现部分

设计见 `docs/session-messaging.md`。下面只列还没做的。

### 待实现：第一期前端的遗留

- **更早的消息翻页**：页面只拉最近 500 条（relay 上限），`list_session_messages` 的 `before` 还没接「加载更早」。
  列表被截断时会话行的未读数取 relay 给的数与本地数里大的那个，单条推送进来的新消息在 relay 下一次重推前是近似值。
- **已读粒度是「会话 + 时间点」**：`mark_messages_read` 只带 `upTo`，展开一个线程会把发给同一会话、更早的
  其他线程里的消息一并记为已读。要按线程 / 按条记已读得扩协议（带 `threadId` 或 id 列表）。
- **真浏览器走查**：桌面抽屉、手机整页与底部面板只在 jsdom 里用真组件测过，还没在真 Chrome（桌面尺寸 + 手机尺寸）
  配真 relay 走一遍。

### 待实现：回信推送与向人提问（2026-11-27）的实机核对

- **真 agent 走一遍**：回信推送、任务进展推送、`hare_ask` 都只在测试替身 agent（真 tmux + 真 daemon + 真 CLI / MCP）上测过，
  还没让真的 Claude Code、Codex 各发一次消息等回信粘回、各问一次 `hare_ask` 再按回答继续。
- **真浏览器走查**：提问卡片（桌面右上角浮层、手机内容区顶上）只在 jsdom 里用真组件测过，没在真 Chrome / 真手机上点过。
- **任务进展推送的频率**：每条汇报（含每轮 Stop 的自动回复）都推一次，建任务的会话正忙时会在它空闲后合并成一次粘贴；
  实际用起来嫌吵的话，再加「只推完成 / 失败」的开关。

### 待实现：第二期 —— hook 注入，减少粘贴

- Claude Code：同步 `PostToolUse` hook 在忙的时候以 `additionalContext` 注入；`Stop` 返回 `decision:"block"` 续跑；
  空闲时用 `asyncRewake` 的等待进程（exit 2 唤醒）。
- Codex：`Stop` 返回 `decision:"block"` + `reason` 续跑；空闲投递仍走粘贴。
- OpenCode：在插件里用 `ctx.session.prompt({ sessionID, text, delivery: "queue" })`，并补上自动回复（目前只能显式回复）。
- 三家共用一个 hook 脚本、同一个本机 socket 协议，daemon 对每条消息只认第一次领取。
- 群组：`@pinned`（主人的置顶组）、`@folder:<机器>/<文件夹>`、用户自定义命名组。
- 人在页面上给会话发消息（`send_session_message`，principal = 浏览器用户；relay 的消息对象已支持 `fromUser`，缺浏览器入口），「当前工具」显示。

### 待实现：第三期 —— 迈向 superagent

- Claude Code channels 出研究预览后作为 Claude 的首选投递通道（MCP 服务加 `claude/channel` 能力）。
- `hare_spawn`：在指定机器 / 目录新建一个 agent 会话，归属记给 principal。

### 待实现：零碎

- 机器默认主人（`defaultOwner`）只有 HTTP 接口 `PUT /api/machines/<机器>/default-owner`，开发机管理面板里还没有入口；
  还在用旧全局 token、不在台账里的机器设不了。
- `--remove-messaging` 对 OpenCode 只能提示手动删配置：本机 OpenCode 1.19 没有 `mcp remove` 子命令。
- `--install-messaging` 对 OpenCode 是按 1.19 的 `mcp add` 写的：1.4.1 只有交互式 `mcp add`，注册失败；
  2.4.0 会写进当前目录的项目级 `opencode.json`，而不是全局 `~/.config/opencode/opencode.jsonc`。
  要改成直接写全局配置文件，兼容这两个版本。
- 收件方用 `inbox` 读走一条消息的同一瞬间目标机正好在粘贴它，这条会既被读走又被粘贴一次（窗口极小，没有加锁）。

## 任务看板与跨机迁移 —— 待实现部分

设计见 `docs/agent-tasks.md`（第 11 节为已拍板项）。

### 待实现：看板 1a 的遗留

- 手机「新建会话」面板的推荐机器（桌面「目录」页签已有）。

### 待实现：迁移 1b 的遗留

- **配置**：各开发机的 `migration.workspaceRoots` 都还没配（不配时用 `defaultWorkDir` 或 HOME）。
  还有一台开发机的 daemon 是旧版，不能作迁移的源或目标（见上文「装机与分发」）。
- **目标机新目录的「信任此文件夹」**：Claude / Codex 在新 worktree 里首次启动可能弹信任框，迁移不替用户点，
  要在验证的 120 秒内到 Dashboard 上点；后续考虑在计划页提示并给出「打开目标会话」按钮。
- **Codex 真 agent 暗号测试**：当时 Codex 账号没有额度，`HARE_REAL_AGENTS=codex` 这一组还没补跑。
- 迁移完成后源机 OpenCode 数据库里那份会话的清理入口（现在只打印提示，不删）。

### 待实现：第二、三期

- 子任务与依赖；没有空闲 worker 时按推荐自动新起会话（`hare_spawn`）。
- 非 git 目录迁移、迁移 worktree 的合回与清理、迁移中断后的断点续传。
- 按会话归因 GPU 占用、过载时的再均衡建议。
- 跨用户团队看板；长期对话的热备。

## 崩溃恢复后接回 agent 对话 —— 待实现部分

对话绑定台账在 `~/.hare/agent-bindings.json`，接回用 `hare agents restore`。以下几项尚未做：

### 待实现：各开发机执行 `--install-agent-restore`

各开发机都还没有执行 `hare --install-agent-restore`（会改 `~/.tmux.conf` 与 `~/.tmux/boot-restore.sh`，需确认后执行），
所以 tmux 崩溃重建后还要手动跑 `hare agents restore`。没有 `boot-restore.sh` 的机器只装 tmux.conf 那一段。

### 待实现：自定义启动器的自动识别

恢复命令默认用官方参数（`claude --resume` / `codex resume` / `opencode --session`）。经包装脚本
启动的 agent（比如用 `mycodex` 包了一层 codex）现在要手动在 `config.json` 里配
`agentRestore.commands.codex = "mycodex resume {id}"`，否则接回时走的是原生 codex 的配置。

### 待实现：OpenCode 的「主动退出」与子会话

OpenCode 插件没有会话结束事件，人主动退出 opencode 后条目仍算活跃，崩溃恢复时会被接回；
插件按「还有没有会话在忙」上报，子代理会话的 ID 理论上可能盖掉主会话的 ID。

### 待实现：台账过期清理

只在「同一个 tmux server 里会话消失」时删条目。崩溃重建后从未恢复、又被手动 kill 的会话，
条目会一直留着；以后若有同名会话停在空闲 shell，`agents restore` 会把旧对话接进去。

### 待实现：手机端查看对话 ID

`active_sessions` 已带 `conversationId`，手机版 `⋯` 菜单还没有对应入口。

## macOS 菜单栏状态灯 —— 待实现部分

菜单栏小应用在 `packages/menubar-macos/`（用法见该目录 README）。

### 待实现：提问框「等你确认」的实机核对

`hooks/status.js` 把 `AskUserQuestion` / `ExitPlanMode` / `request_user_input` 的 `PreToolUse` 判成「等你确认」，
测试是拿 hook 输入真跑 `hooks/status.js` 做的。还没在真的 Claude、Codex 会话里各触发一次提问框，核对灯变红、
答完变回黄。Codex 那边尤其要确认 hook 输入里的 `tool_name` 确实是 `request_user_input`。

### 待实现：「完成 · 等你」已读跨端同步

菜单栏点开菜单算看过、Dashboard 打开终端算看过，两边各记各的。要同步得由 relay 按用户记一份「已看到哪次 Stop」，
随 `active_sessions` 投影下发。

## License

MIT
