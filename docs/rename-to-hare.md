# 改名：VibeAnything → Hare（狡兔）

产品名从 VibeAnything 改成 **Hare**（中文名「狡兔」）。这份文档是改名的对照表、代码里为旧名字保留的三处兼容、
以及把新代码部署到**已经装过旧版**的机器时要手工做的事。新装的机器不用看，按 README 装就行。

## 1. 名字对照

| 东西 | 旧 | 新 |
|---|---|---|
| 产品名 | VibeAnything | Hare（界面标题、README 标题写「Hare（狡兔）」） |
| 仓库 | `github.com/Tigerdwgth/vibeanything` | `github.com/Tigerdwgth/Hare` |
| 命令 / 包名 | `vibeanything`（`package.json` 的 `name` 与 `bin`） | `hare` |
| relay 包名 | `vibeanything-server` | `hare-server` |
| MCP 入口脚本 | `bin/vibe-mcp.js` | `bin/hare-mcp.js` |
| MCP 服务注册名 | `vibeanything` | `hare` |
| MCP 工具 | `vibe_ask` `vibe_send` `vibe_wait` `vibe_reply` `vibe_inbox` `vibe_whoami` `vibe_list_sessions` `vibe_read_output` `vibe_task_*` `vibe_suggest_target` `vibe_migrate` | 同名，前缀换成 `hare_` |
| 投递标记 | `<vibe-message …>` | `<hare-message …>` |
| 配置 / 状态目录 | `~/.vibeanything` | `~/.hare` |
| 环境变量 | `VIBEANYTHING_HOME` `VIBEANYTHING_MACHINE_ID` `VIBEANYTHING_PASSWORD` | `HARE_HOME` `HARE_MACHINE_ID` `HARE_PASSWORD` |
| | `VIBE_TMUX_SOCKET` `VIBE_TMUX_CONF` `VIBE_TMUX_GUARD` | `HARE_TMUX_SOCKET` `HARE_TMUX_CONF` `HARE_TMUX_GUARD` |
| | `VIBE_REAL_AGENTS` `VIBE_REAL_AGENT_E2E` `VIBE_REAL_AGENT_KEEP` `VIBE_PROBE_PASSWORD`（测试开关） | `HARE_*` |
| | `VIBE_HOOK_*` `VIBE_SESSION_ID` `VIBE_CWD` 等（`hooks/status.js` 父进程传给自己的后台进程） | `HARE_*` |
| daemon 服务 | `com.vibeanything.daemon`（launchd）/ `vibeanything-daemon.service`（systemd 用户级） | `com.hare.daemon` / `hare-daemon.service` |
| 用量上报 | `com.vibeanything.usage-report` | `com.hare.usage-report` |
| crontab 标记行 | `# vibeanything-daemon` | `# hare-daemon` |
| OpenCode 状态插件 | `~/.config/opencode/plugins/vibeanything-status.js`（导出 `VibeAnythingStatus`） | `hare-status.js`（导出 `HareStatus`） |
| tmux 配置块标记 | `# >>> vibeanything agent-restore >>>` | `# >>> hare agent-restore >>>` |
| 跨机迁移的分支 / 工作树 | `vibe/migrate/<id>`、`<仓库>.vibe-<id>` | `hare/migrate/<id>`、`<仓库>.hare-<id>` |
| socket 退路目录 | `$TMPDIR/vibe-<uid>/` | `$TMPDIR/hare-<uid>/` |
| 菜单栏程序 | `VibeMenuBar` / `VibeMenuCore` / `vibe-menubar-probe` | `HareMenuBar` / `HareMenuCore` / `hare-menubar-probe` |
| 菜单栏 bundle id、launchd 服务、钥匙串服务名 | `com.vibeanything.menubar` | `com.hare.menubar` |
| 菜单栏配置、日志 | `~/Library/Application Support/VibeMenuBar/`、`~/Library/Logs/VibeMenuBar.log` | `…/HareMenuBar/`、`…/HareMenuBar.log` |
| 浏览器存储键 | `vibeanything:*`、`va-docs-*` | `hare:*`、`hare-docs-*` |
| 前端样式前缀 | `va-fade` `va-pop` `--va-dur` … | `hare-fade` `hare-pop` `--hare-dur` … |
| Service Worker 消息 | `vibe-open` | `hare-open` |
| Postgres 默认库名 / 用户名（`lib/token-storage.js`） | `vibeanything` | `hare` |

**没有改的**：relay 的 systemd 服务名 `claude-dashboard`、`claude-hooks-daemon`（名字里没有旧产品名）；
邀请码与机器 token 的前缀 `vai_` / `vamt_`（已经签发出去的码和各机器配置里的 token 都带着它）；
开发机与 relay、浏览器、菜单栏之间的 WebSocket 消息（没有一条带产品名，所以新旧版本可以混着跑，部署顺序没有要求）；
浏览器里不带产品名前缀的存储键（`token`、`theme`、`openTerminals`、`preferredMachine`、`lastDir:*`、`sidebar-width` 等）。

## 2. 代码里为旧名字保留的三处兼容

旧名字只允许出现在下面这几个文件里，别处一律是新名字。

### 2.1 改名前启动的会话：环境变量

tmux 会话和里面的 agent 进程是长寿命的。改名前启动的会话，环境里只有旧名字的变量；它们之后触发的 hook、
新起的 MCP 服务、在里面敲的命令行，跑的却是新代码。所以**注入进会话、之后才被读**的三个变量按
「新名字优先、旧名字其次」读，写入处只写新名字：

| 新名字 | 旧名字 | 怎么进的会话 | 谁读 |
|---|---|---|---|
| `HARE_HOME` | `VIBEANYTHING_HOME` | service unit / crontab 行写给 daemon，daemon 起的 tmux 会话继承它的环境 | `lib/paths.js` `getBaseDir()`、`hooks/format-python.sh` |
| `HARE_MACHINE_ID` | `VIBEANYTHING_MACHINE_ID` | 有人给 daemon 或 shell 设了才有，同样被会话继承 | `lib/config.js` `getMachineId()` |
| `HARE_TMUX_SOCKET` | `VIBE_TMUX_SOCKET` | 同上 | `lib/tmux-exec.js` `tmuxArgv()`、`hooks/status.js` |

- 读法只有一个函数：`lib/legacy-names.js` 的 `sessionEnv(name)`，对照表是同文件的 `LEGACY_SESSION_ENV`。
- `hooks/format-python.sh` 是 shell 脚本，复用不了这个函数，自己写了同样的两层默认值。
- Codex 不把父进程环境整个透传给 MCP 服务，`lib/messaging/install.js` 的放行名单 `CODEX_ENV_VARS` 里同时列了
  `HARE_HOME` 和它的旧名字，否则旧会话里的 MCP 服务读不到自定义的配置目录。
- 其余变量（测试开关、`HARE_TMUX_CONF` / `HARE_TMUX_GUARD`、`HARE_PASSWORD`、`hooks/status.js` 自己传给后台进程的那几个）
  不进会话，直接改名，不认旧名字。
- 测试：`tests/rename-compat.test.js`（真 hook 脚本 + 私有 tmux，只给旧名字 / 新旧都给两种情况）。

### 2.2 浏览器里存的状态

带旧名字前缀的 localStorage / sessionStorage 键，在页面启动时搬到新前缀下（新键还没有才写，旧键随后删掉）：

- 实现：`packages/server/frontend/src/storage-migration.js`（`vibeanything:` → `hare:`，`va-docs-` → `hare-docs-`，按前缀搬，
  因为像素小镇的布局按机器分开存，键名列不全）。
- 调用：`src/storage-migration-boot.js`，是桌面入口 `src/main.jsx` 和手机入口 `src/mobile/main.jsx` 的**第一条** import，
  赶在别的模块读存储之前。
- 涉及的键：提示音开关、像素小镇的布局 / 签名 / 座位 / 选中的机器 / 名单开合、文档面板的开合与宽度、清单与目录的开合。
- 登录 token、主题、开着的终端标签、侧栏宽度、默认开发机这些键本来就不带产品名，没有改，不会因为改名被登出或丢标签。
- 测试：`packages/server/frontend/tests/storage-migration.test.jsx`（含两个真入口各跑一遍）。
- Service Worker 的消息类型 `vibe-open` → `hare-open` 是页面和 `public/sw.js` 两端一起改的，没有兼容。

### 2.3 改名前的安装：写进别人配置里的条目

重跑安装 / 卸载时要认得出「这是我们以前装的」，否则新旧两套同时生效。旧名字集中在 `lib/legacy-names.js`：

| 条目 | 怎么认 | 认出来之后 | 位置 |
|---|---|---|---|
| Claude `settings.json`、Codex `hooks.json` 里的 hook | 脚本路径在 `<.vibeanything 或 vibeanything / VibeAnything>/hooks/` 下（`LEGACY_DIR_NAME`） | 算已经装过，不再加一套；卸载时一并摘掉。**路径不会自动改写**，见 3.4 | `lib/claude-hooks.js` `isLegacyScriptPath()` |
| OpenCode 状态插件 | 文件名 `vibeanything-status.js`（`LEGACY_OPENCODE_PLUGIN`） | 安装、卸载时删掉 | `lib/agent-hooks.js` |
| MCP 服务注册 | 服务名 `vibeanything`（`LEGACY_MCP_SERVER`） | Claude / Codex：安装时先摘掉再注册新名字，卸载时两个名字都摘。OpenCode 没有 remove 子命令，只提示手动删 | `lib/messaging/install.js` |
| `~/.tmux.conf`、`~/.tmux/boot-restore.sh` 里的块 | 旧的块标记（`LEGACY_RESTORE_MARKERS`） | 重装时换成新标记的一个块，卸载时摘掉 | `lib/agent-restore-install.js` `stripBlock()` |

更早一代的名字（`claude-hooks-feishu` / `claude-code-hooks-feishu`，`lib/claude-hooks.js`、`lib/ipc.js`、`hooks/format-python.sh`）原样保留。

测试：`tests/claude-hooks.test.js`、`tests/agent-hooks.test.js`、`tests/messaging-install.test.js`（各家真 CLI、临时 HOME）、
`tests/agent-restore-install.test.js`。

### 2.4 没做的（靠手工，见第 3 节）

- `~/.vibeanything` → `~/.hare` 不自动搬；新代码默认只看 `~/.hare`。
- 旧服务（launchd / systemd / crontab 标记行）不自动卸。
- 旧的 MCP 工具名没有别名：agent 重开之后只有 `hare_*`。
- 菜单栏不读旧的钥匙串项：换成新程序后重新登录一次。

## 3. 已装机器的手工迁移

下面假设仓库在 `~/VibeAnything`、配置在 `~/.vibeanything`（各机器按实际路径换）。旧路径都留一个软链接，
这样改名前启动的会话、没来得及改的配置还能照常工作。

> **在跑的会话直接执行仓库里的 hook 脚本。** 如果某台机器的 hook 注册的是仓库路径（`<仓库>/hooks/status.js`），
> 代码一更新，这台机器上所有会话的 hook 就立刻改用新代码、往 `~/.hare/ipc/` 写事件，而旧 daemon 还在读
> `~/.vibeanything/ipc/` —— 状态灯和通知会一直不动，直到做完 3.2。所以更新代码和 3.2、3.3 要连着做。

### 3.1 仓库目录

```bash
cd ~ && mv VibeAnything Hare && ln -s Hare VibeAnything     # 旧路径留软链接
cd ~/Hare && git remote set-url origin https://github.com/Tigerdwgth/Hare.git   # GitHub 上的仓库先改名（旧地址会自动跳转）
git pull && npm install
npm link            # 用 npm link 的机器：重新链一次，PATH 里才有 hare；旧的 vibeanything 链接可以删
```

relay 那台机器的 `users.db`、`jwt-secret`、`tasks.jsonl`、`migrations.jsonl` 在 `packages/server/` 里（除非设了 `DB_PATH`）：
**整个目录 `mv`，不要重新 clone**，否则账号和任务全丢。

### 3.2 配置目录

```bash
ls -A ~/.hare 2>/dev/null     # 如果已经存在：里面应该只有新 hook 写出来的 ipc/（evt-*.json），确认后删掉 rm -rf ~/.hare
mv ~/.vibeanything ~/.hare && ln -s .hare ~/.vibeanything
```

- 自定义过配置目录（unit 里写了 `VIBEANYTHING_HOME=<目录>`）的机器，目录不用动，3.3 重装服务时会写成 `HARE_HOME`。
- shell 配置、脚本里自己设的 `VIBEANYTHING_HOME` / `VIBEANYTHING_MACHINE_ID` / `VIBE_TMUX_SOCKET` / `VIBEANYTHING_PASSWORD` 改成新名字
  （前三个新代码还认旧名字，最后一个不认）。

### 3.3 服务单元

先用**旧名字**把旧服务卸掉，再装新的（新代码不会卸旧服务，两个都在的话会起两个 daemon 抢同一个 pid 文件）。

```bash
# macOS
launchctl bootout gui/$(id -u)/com.vibeanything.daemon;       rm -f ~/Library/LaunchAgents/com.vibeanything.daemon.plist
launchctl bootout gui/$(id -u)/com.vibeanything.usage-report; rm -f ~/Library/LaunchAgents/com.vibeanything.usage-report.plist
hare service install
hare --usage-schedule install          # 原来装过用量上报的机器

# Linux（systemd 用户级服务）
systemctl --user disable --now vibeanything-daemon.service
rm -f ~/.config/systemd/user/vibeanything-daemon.service && systemctl --user daemon-reload
hare service install

# Linux（crontab 装法）
hare --crontab install                 # 旧的三行命令按「cli.js --daemon start / --usage-report」认出并换掉
crontab -e                             # 手动删掉留下的那行注释：# vibeanything-daemon
```

手动起的 daemon：`hare --daemon stop && hare --daemon start`（pid 文件跟着配置目录走，3.2 做完后新旧命令看到的是同一个）。
手写的 unit（例如只写了 `ProgramArguments` 没有 `VIBEANYTHING_HOME` 的 plist）同理：卸掉，换 `hare service install`。
relay 的 `claude-dashboard.service`：把里面的 `WorkingDirectory` / `ExecStart` 路径改成新目录，`systemctl daemon-reload && systemctl restart claude-dashboard`。

验证：`hare doctor`（逐项检查 Node、托管单元、relay 连通与令牌、hook；每项给修法），或 `hare --daemon status` + `tail ~/.hare/daemon.log` 里有「WebSocket 连接成功」。

### 3.4 Claude / Codex / OpenCode 的 hook 与 MCP 注册

```bash
hare --install-messaging        # Claude / Codex：摘掉旧名字的 MCP 条目，注册 hare；OpenCode 按提示手动删旧条目
# 状态 hook：旧条目被认作「已经装过」，不会重复加，但路径还是旧的（靠 3.1 / 3.2 的软链接在工作）。把路径改成新的：
sed -i.bak -e 's#/VibeAnything/hooks/#/Hare/hooks/#g' -e 's#/\.vibeanything/hooks/#/.hare/hooks/#g' \
  ~/.claude/settings.json ~/.codex/hooks.json
hare --install-status-hooks     # 补齐缺的事件；Codex 的 hook 命令变了要重新信任，这一步会做；OpenCode 换成 hare-status.js 并删掉旧插件
```

- OpenCode 的 MCP：打开 `~/.config/opencode/opencode.json(c)`，从 `mcp` 里删掉 `"vibeanything"` 那一项。
- 用安装向导复制过 hook 的机器（`~/.hare/hooks/` 里那几份）：那是旧代码的拷贝，靠软链接还能用。要换成新的就手工复制
  `hooks/*` 到 `~/.hare/hooks/`、`lib/{config,paths,legacy-names,ipc,daemon,session-registry}.js` 到 `~/.hare/lib/`。
  **不要为此重跑向导**：向导会按默认值重写 `config.json`。
- 已经开着的 agent：Claude 的 hook 下次工具调用就用新路径；MCP 工具要重开 agent 才变成 `hare_*`，重开之前旧的 `vibe_*` 照常能用
  （那是改名前起的进程）。提示文字、`<hare-message>` 标记从 daemon 重启后生效。

### 3.5 tmux 配置

装过 `--install-agent-restore` 的机器：

```bash
hare --install-agent-restore && tmux source-file ~/.tmux.conf   # 旧标记的块换成新的，命令指向新路径
rm -f ~/.tmux.conf.bak-vibeanything ~/.tmux/boot-restore.sh.bak-vibeanything   # 旧备份，确认不要了再删
```

### 3.6 菜单栏程序与钥匙串（装了的 Mac）

```bash
launchctl bootout gui/$(id -u)/com.vibeanything.menubar; rm -f ~/Library/LaunchAgents/com.vibeanything.menubar.plist
rm -rf ~/Applications/VibeMenuBar.app ~/Library/Logs/VibeMenuBar.log
mv ~/Library/Application\ Support/VibeMenuBar ~/Library/Application\ Support/HareMenuBar   # 保住 serverURL 与排除规则
security delete-generic-password -s com.vibeanything.menubar     # 旧登录票，可选
defaults delete com.vibeanything.menubar                          # 旧的菜单栏位置记录，可选
cd ~/Hare/packages/menubar-macos && ./install.sh
```

- 第一次启动要**重新登录一次**（钥匙串服务名换了，不读旧项）。
- bundle id 换了，macOS 会再问一次「HareMenuBar 想要控制 Chrome / Safari」，点允许。
- 默认配置不再排除任何人：`excludeOwners`、`excludeCwdPrefixes` 默认是空的。旧配置文件里写着的规则照样生效（上面那条 `mv` 保住了它）；
  没带过来、又需要排除的，照 `packages/menubar-macos/README.md` 自己写。

### 3.7 浏览器

不用做什么：打开新版页面时自动把旧前缀的键搬到新前缀（2.2）。两件小事：

- 部署新前端后，**已经开着的旧页面刷新一次**。Service Worker 会自己更新，更新后它发的是 `hare-open`，旧页面只认 `vibe-open`，
  点系统通知跳不到对应会话。
- 手机上「添加到主屏幕」的图标名字是添加时定的，想显示新名字就删掉重新添加。

### 3.8 其它

- **Postgres**（只有 `lib/token-storage.js` 用，daemon 和 relay 都不依赖它）：默认库名 / 用户名从 `vibeanything` 变成 `hare`。
  继续用旧库就在 `config.json` 的 `database` 段写明 `database` / `user`，或设 `DB_NAME` / `DB_USER`。
- **跨机迁移留下的分支和工作树**：改名前迁过的对话，目标机上的分支 `vibe/migrate/<id>`、目录 `<仓库>.vibe-<id>` 保持原名，
  之后新迁的才用 `hare/…`。
- **CI**：`.github/workflows/ci.yml` 里 Postgres 的库名 / 用户名已改，没有要手工做的。

## 4. 每台机器做完后的自查

```bash
hare --daemon status && tail -3 ~/.hare/daemon.log
launchctl list | grep -i -e vibeanything -e hare        # macOS：只剩 com.hare.*
systemctl --user list-units | grep -i -e vibeanything -e hare   # Linux：只剩 hare-daemon.service
grep -n -i vibeanything ~/.claude/settings.json ~/.claude.json ~/.codex/hooks.json ~/.codex/config.toml \
  ~/.config/opencode/opencode.json* ~/.tmux.conf 2>/dev/null   # 应该没有输出（~/.claude.json 里的项目路径记录除外）
```
