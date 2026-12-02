# 终端后端：zmx 与 tmux

> agent 会话（Claude Code / Codex / OpenCode / 普通 shell）托管在「终端后端」里。**默认是 zmx**（<https://zmx.sh> ，
> 每个会话一个独立守护进程、终端原生回滚）；**tmux 作为兼容后端保留**。
> 选择只影响**新建**的会话：已经存在的 tmux 会话在任何配置下都照常列出、照常可用（不杀、不迁），两种会话在同一个列表里并存。
> 配置里显式写 `"terminal": { "backend": "tmux" }` 的机器，新建会话仍然全部用 tmux。
>
> 适用 zmx 版本：≥ 1.0.0（`history --screen` / `--scrollback` 与冻结的 IPC 布局自 1.0.0 起）；实测版本 1.0.2（macOS arm64）。
> 文档、报错、CI 里固定的版本都是 1.0.2。

新建会话前会检查工作目录存在、是目录且有进入权限；失败会在新建表单内显示路径并保留输入，tmux / zmx 都不会在其它目录代建会话。

## 1. 默认后端与向前兼容

### 1.1 各种配置下的行为

| 配置（`<HARE_HOME|~/.hare>/config.json`） | 机器上的 zmx | daemon 启动 | 新建的会话 | 已有的 tmux 会话 | 已有的 zmx 会话 |
|---|---|---|---|---|---|
| 没写 `terminal.backend`（默认） | 装着、版本够 | 正常 | zmx | 照常列出 / 附着 / 输入 / 关闭 | 照常 |
| 没写（默认） | 没装 / 太旧 / socket 目录不可用 | **报错退出**（文案见 1.3） | — | — | — |
| `"backend": "zmx"` | 装着 | 正常 | zmx | 照常 | 照常 |
| `"backend": "zmx"` | 没装 / 太旧 | **报错退出** | — | — | — |
| `"backend": "tmux"` | 无所谓 | 正常（不检查 zmx） | tmux | 照常 | socket 目录还在且装着 zmx 时照常列出、可用；否则一次 zmx 都不调 |

- **按会话名分派**（第 3 节）：开机恢复的 zmx agent 保留原名对应的面板入口，其余同名会话优先显示 tmux。
- **没装 tmux 的新机器**：默认配置下照常工作。tmux 一侧的查询（列表、对账、状态轮询）只是拿到空结果（`spawn` 失败），
  不报错、不写日志（`tests/zmx-default-backend.test.mts`「没装 tmux 的机器」）。
- 后端在 daemon 运行期间不能换（已经开着的网页终端、台账都按启动时的选择建的）：改完配置要重启 daemon。

### 1.2 安装 zmx

**用安装脚本装 Hare 的机器不用单独装**（[install.md](install.md) 第 4 节）：PATH 里没有 ≥ 1.0.0 的 zmx 时它下载官方 1.0.2、核对写死的 sha256，放在 `<HARE_PREFIX>/bin/zmx`；
`hare` 启动器把这个目录放在 PATH 最前面，托管单元跑的也是启动器，所以 daemon 一定找得到它。`hare upgrade` 从不动 zmx。

**版本固定**：Hare 按 1.0.2 实测。不要用会自动升级的装法 —— **升级 zmx 可能结束所有正在跑的 zmx 会话**（官方已知问题：
新版本若改了 IPC 协议，旧守护进程会被结束；重启恢复对这种情况无效，见第 9 节），升级前先在 Dashboard 里收尾。

官方二进制（<https://zmx.sh/getting-started> ，文件名 `zmx-<版本>-<linux|macos>-<aarch64|x86_64>.tar.gz`，包里只有一个 `zmx`）：

```sh
mkdir -p ~/.local/bin
curl -fsSL https://zmx.sh/a/zmx-1.0.2-linux-x86_64.tar.gz | tar -xz -C ~/.local/bin zmx   # 按系统 / 架构换文件名
```

其它装法（Homebrew `brew install neurosnap/tap/zmx`，装完 `brew pin zmx`；mise、Nix、发行版包、从源码 `zig build`）见官方页面。

**daemon 的 PATH 里要有它**：由 launchd / systemd 托管的 daemon 用的是执行 `hare service install` 那一刻 shell 的 PATH
（`lib/service.js` 把它写进 plist / unit），比交互 shell 短的情况很常见。装好 zmx 后，在能找到 zmx 的那个 shell 里重跑
一次 `hare service install`。

### 1.3 找不到 zmx 时的报错

daemon 启动时（脱离到后台之前）检查：配置写了不认识的值、新建会话用 zmx（默认或显式）却找不到 zmx、zmx 版本低于 1.0.0、
socket 目录太深或不属于当前用户 —— 都**直接报错退出**，不会悄悄退回 tmux。默认配置、PATH 里没有 zmx 时的原文（macOS arm64）：

```
启动失败: 新建会话的默认后端已经是 zmx（/home/me/.hare/config.json 里没有写 terminal.backend）。daemon 的 PATH 里找不到 zmx。（PATH=/usr/bin:/bin）
二选一，然后重启 daemon（已有的 tmux 会话两种做法下都照常可用）：
  1. 装 zmx（需要 ≥ 1.0.0，Hare 实测 1.0.2；请固定版本，不要用会自动升级的装法 —— 升级 zmx 可能结束所有正在跑的会话）：
       mkdir -p ~/.local/bin && curl -fsSL https://zmx.sh/a/zmx-1.0.2-macos-aarch64.tar.gz | tar -xz -C ~/.local/bin zmx
     其它装法（Homebrew：brew install neurosnap/tap/zmx 并 brew pin zmx）见 https://zmx.sh/getting-started 。
     装好后确认 daemon 的 PATH 里有它：由 launchd / systemd 托管的 daemon 用的是 `hare service install` 时写进去的 PATH，
     在能找到 zmx 的那个 shell 里重跑一次 `hare service install`
  2. 继续用 tmux：在 /home/me/.hare/config.json 里写 "terminal": { "backend": "tmux" }
```

配置里显式写了 `"zmx"` 时开头换成「配置里写了 terminal.backend = "zmx"（…）。」，第 2 条换成「把 … 里的 terminal.backend 改成 "tmux"」。
版本太旧、socket 目录不可用时第一句换成对应的问题（socket 目录的第 1 条出路是把 `terminal.zmx.socketDir` 指到短路径）。

### 1.4 安装与自检入口

都调 `lib/terminal/report.mts` 的 `backendReport`（只读：读版本用一个用完即删的临时 `ZMX_DIR`，不建 Hare 的 socket 目录）：

| 入口 | 做什么 |
|---|---|
| 安装向导（`hare`） | 保存配置后打印：新建会话用哪个后端（默认 / 显式）、zmx 的路径与版本，或问题 + 两条出路。向导**不改**原有的 `terminal` 段（显式选了 tmux 的机器重跑向导不会被换成 zmx），没写过的不写（吃默认值） |
| `hare join` | 装机完成后打印同样的自检；zmx 不可用时「下一步」提示先二选一再 `hare service install` |
| `hare service install` | **按将要写进托管单元的 PATH** 查 zmx（`assertTerminalBackendReady`）：找不到 / 太旧就不装（装上也只会被 launchd / systemd 反复拉起、反复报错退出）。zmx 装在常见位置（`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.nix-profile/bin`）却不在这个 PATH 里时明说是 PATH 的问题。装成功后把自检结果打在提示里 |
| `hare --daemon status` | 状态之后打印自检（当前 shell 的 PATH） |
| `hare doctor` | 装了托管时**按托管单元里的 PATH** 查（没装时按当前 PATH），另查 socket 目录留给会话名的长度、tmux 后端的 `tmux -V`（[install.md](install.md) 第 5 节） |
| `hare join` / `hare setup` | 流水的第 2 步；不可用时停在这里，不装托管 |
| `hare --daemon start` | 1.3 的报错 |

systemd user unit 另加了 `KillMode=process`：zmx 会话的守护进程（以及 daemon 顺带起来的 tmux server）是从 daemon 的进程树
fork 出去的，虽然 `setsid` 脱离了终端，却还在这个 unit 的 cgroup 里，默认的 `KillMode=control-group` 会在
`systemctl --user restart hare-daemon` 时把它们连同里面的 agent 一起杀掉。macOS 的 launchd 只结束 job 的进程组，不受影响。
Linux（systemd 249）上用瞬时用户单元实测过：单元里 fork 出的 zmx 会话守护进程确实落在单元的 cgroup 里；`KillMode=process` 时
`systemctl --user stop` 之后会话还在，默认的 `control-group` 时会话随单元一起没了。

### 1.5 回到 tmux

在配置里写 `"terminal": { "backend": "tmux" }` 并重启 daemon。之后新建的会话进 tmux；**还活着的 zmx 会话照常列出、
照常可用**（列表、网页终端、消息、抓屏、改名、关闭都还走 zmx）：只要 socket 目录还在、机器上还装着 zmx，daemon 就继续看它。
zmx 会话都结束后可以删掉 socket 目录，此后这台机器上一次 zmx 都不再调用。

### 1.6 socket 目录

```json
{ "terminal": { "zmx": { "socketDir": "" } } }
```

`socketDir` 留空即 `<HARE_HOME|~/.hare>/zmx`；`HARE_HOME` 很深时指到一个短路径（见第 4 节）。

## 2. 接口

代码在 `lib/terminal/`（TypeScript，`.mts`，Node ≥ 22.18 直接加载，不需要构建）：

| 文件 | 内容 |
|---|---|
| `types.mts` | 数据结构与接口：`TerminalBackend`、`ListedSession`、`Pane`、`PaneRef`、`PaneLocation`、`PaneProcess`、`Capture`、`SessionTarget` |
| `settings.mts` | `config.json` 的 `terminal` 段（进程内只读一次） |
| `tmux-backend.mts` | tmux 实现：**不重写** tmux 逻辑，每个方法转给原来的函数（`pty-manager` / `messaging/delivery` / `messaging/capture` / `agent-restore` / `agent-bindings` / `migration/prepare`，原函数留在原处、原样导出）。会话列表 `getTmuxSessions` 从 `ws-client.js` 整段挪到这里（代码原样，`ws-client` 照旧导出） |
| `zmx-exec.mts` | **所有 zmx 调用的唯一出口**：socket 目录、子进程环境、测试哨兵、版本检查（与 `lib/tmux-exec.js` 对 tmux 做的事相同；`tests/zmx-isolation.test.mts` 静态扫描保证别处不直接起 zmx） |
| `zmx-backend.mts` | zmx 实现 |
| `proc.mts` | 按 pid 查前台进程组、命令名、当前目录、祖先链（zmx 后端补齐 tmux 格式串能直接给的那几项） |
| `session-name.mts` | Hare 会话名 ↔ zmx 标签值的编码（第 5 节） |
| `identity.mts` | 「这个进程在哪个 zmx 会话里」：hook 与命令行 / MCP 共用 |
| `index.mts` | 注册表与分派：`locate`、合并的会话列表 / 窗格表、按窗格 id 分派的各项操作、`assertUsable`、`currentBootId` |
| `report.mts` | 终端后端自检（1.4 节）：向导、`join`、`service install`、`--daemon status` 共用 |
| `zmx-restore.mts` | daemon 的开机恢复（第 8 节）。`planRecovery` 判定条目，`recreateLostSessions` 建立 zmx 会话并启动对话 |

`TerminalBackend`（两种后端各实现一份，`index.mts` 里 `const BY_ID: Record<BackendId, TerminalBackend> = { tmux, zmx }` 同时是编译期核对）：

```ts
interface TerminalBackend {
  readonly id: 'tmux' | 'zmx';
  // 会话
  hasSession(name): boolean;
  listSessions(): ListedSession[];            // 形状同原来的 getTmuxSessions，zmx 的多一个 backend: 'zmx'
  listNames(): string[];
  createShellSession(name, { cwd, env, tool?, real? }): Outcome;   // 只有登录 shell 的会话（迁移目标机、重启恢复）
  killSession(name): Outcome;
  // 窗格
  snapshotPanes(): Map<会话名, Pane[]>;
  listPanes(name): CapturePane[];
  paneLocation(paneId): PaneLocation | null;  // 台账
  paneProcess(paneId): PaneProcess | null;    // 迁移
  resolvePane(name, preferredPane?): PaneRef | null;  // 投递
  // 输入（返回失败原因，成功为 null）
  paste(paneId, text, key?): string | null;   // 括号粘贴 + 回车
  sendLine(paneId, text): string | null;
  sendEnter(paneId): void;
  notify(pane, text): void;                   // 在窗格显示里写一行提示，不进程序输入
  // 读屏
  capturePane(paneId, lines): Capture | null;
  cursorLine(paneId): string | null;
}
```

网页终端（`lib/pty-manager.js` 的 `PtyManager`）不在这个接口里：attach 客户端、尺寸、回放这些是 PTY 层的事，
`PtyManager` 按会话状态上的 `backend` 字段分两路（见 6.3）。

## 3. 会话怎么标后端、按什么分派

- **sessionId 命名空间共用**：浏览器、relay、台账、消息地址都只认会话名 / sessionId，不认后端。Dashboard 新建的会话
  名字仍是 `cc-<sessionId>`，手动会话的 sessionId 就是会话名，规则与 tmux 一字不差。
- **按会话名分派**（`index.mts` 的 `locate(sessionId)`，是 `pty-manager` `tmuxName()` 的延伸）：已有同名会话 → 就是它；
  已有 `cc-<id>` → 就是它；都没有 → 将要用**配置的后端**新建的 `cc-<id>`。同名时使用下面的规则。
  zmx 不在用（见下）时 `locate` 就是原来的 `tmuxName()`，一次 zmx 都不调。
- **按窗格 id 分派**：窗格 id 自己带着后端 —— tmux 的是 `%12`，zmx 的是 `zmx:<zmx 会话名>`。hook 事件的 `tmuxPane`、
  对话绑定台账的 `tmuxPane`、投递 / 抓屏 / 恢复 / 迁移拿到的窗格 id 都是这个形式，`index.mts` 按前缀分派。
- **列表**：`active_sessions` 里**只有 zmx 会话带 `backend: "zmx"`**；tmux 会话的列表项与从前一个字段都不差（旧前端、
  旧 relay 不受影响；relay 对会话对象原样透传，不用改）。
- **同名**：daemon 恢复后，若外部工具又创建了同名 tmux，列表、网页终端都指向已恢复的 zmx。
  其它手动建立的跨后端同名会话仍优先显示 tmux。新建与改名都会检查两边。
- **zmx 什么时候算「在用」**（`zmxActive()`）：新建会话用 zmx（默认，或显式选了它）；或者显式选了 tmux、但 Hare 的 zmx
  socket 目录存在且机器上装着 zmx（回退之后还活着的 zmx 会话）。显式选 tmux、从没用过 zmx 的机器上这个目录不存在，
  所有入口直接走 tmux 分支，行为与引入本层之前逐字节一致。
- **迁移 journal** 记下目标机新建会话的后端（`backend`），回滚按它删；旧版本的 journal 没有这个字段，按 tmux。

## 4. socket 目录

zmx 每个会话一个 unix socket，全放在一个目录里。zmx 自己的默认值依次是 `ZMX_DIR` > `XDG_RUNTIME_DIR/zmx` >
`TMPDIR/zmx-<uid>` > `/tmp/zmx-<uid>`，后三个变量在 launchd / systemd / cron / ssh 登录 / 交互终端里各不相同，
daemon、hook、命令行各算各的就会看到不同的会话。所以 **Hare 的每一次 zmx 调用都显式给 `ZMX_DIR`**：

1. 环境变量 `HARE_ZMX_DIR`（测试用；也可以临时指到别处）
2. 配置 `terminal.zmx.socketDir`
3. `<HARE_HOME|~/.hare>/zmx`

- **一致性**：daemon、hook（`hooks/status.js`）、命令行（`hare msg` / `hare agents` / `hare zmx`）、MCP 服务都按上面的顺序
  算出同一个目录；会话里的进程还从环境继承 daemon 给的 `ZMX_DIR`，用户在会话里直接敲 `zmx …` 看到的也是这一批。
- **长度**：unix socket 路径上限 104 字节（macOS）/ 108 字节（Linux），zmx 按 `目录 + "/" + 会话名` 算。目录留给会话名的
  不足 24 字节时直接报错，让用户把 `socketDir` 配到短路径（不自动换到 TMPDIR —— 那正是上面要避免的「各算各的」）。
  会话名本身放不下时换成短哈希名（第 5 节）。
- **多用户隔离**：目录在用户自己的 `HARE_HOME` 下；Hare 先把它建成 `0700`（zmx 自己建是 `0750`，且不改已存在目录的权限），
  属主不是当前用户时报错，权限过宽时收紧。
- **日志**：设了 `ZMX_DIR` 时 zmx 的日志在 `<socketDir>/logs/`。

## 5. 改名

**产品里「改名」承担的是什么**：会话名就是 sessionId —— 列表标题、消息地址（`machine/name`）、对话绑定台账的键、
归属 / 置顶 / 消息记录的键。tmux 下改名 = `tmux rename-session`，随后 daemon 发 `session_renamed`，relay 迁移归属、置顶、
消息，前端换标签，台账 `rename`。

**zmx 没有改名命令**，会话的 socket 文件名建好就不变。做法：zmx 会话有两个名字 ——

- **zmx 会话名**（socket 文件名，不变）：窗格 id `zmx:<zmx 会话名>` 用它，所以改名后台账、正在等的投递都不受影响；
- **Hare 会话名**（列表、hook、消息、台账用的那个）：存在标签 `hare.name` 里，没有这个标签时就是 zmx 会话名。

改名 = `zmx set <zmx 会话名> hare.name=<编码后的新名>`（改回 zmx 会话名本身就摘掉标签）。之后的流程与 tmux 完全相同：
sessionId 变成新名、`session_renamed`、台账 rename、旧 sessionId 的网页终端断开、前端用新名重新打开 —— 前端与 relay 不用改。
hook 与命令行身份解析在事件发生时现查标签，报的是 Hare 会话名（等价于 tmux 的 `#S`）。

**编码**：zmx 的标签值只允许 `[A-Za-z0-9-_.]`（实测 `zmx set s k=中文` 报错），会话名却可以是中文。规则：字母、数字、连字符原样，
其余每个码点写成 `_<十六进制码点>_`（`_` 自己也转义，解码无歧义）。ASCII 名字在 `zmx list` 里肉眼可读。

**新建时名字放不下**（中文占字节超出 socket 路径余量）或含 `/`（zmx 不允许）：zmx 会话名用 `cc-<sha256 前 12 位>`，
Hare 会话名照样记在 `hare.name`。另有标签 `hare.tool`：新建时记下的程序名（`zmx list` 的 `cmd` 最多 256 字节，
外面又包着 `bash -l -c`，真正的程序名可能被截掉），供 agent 类型识别。

改名后，原 socket 仍属于原会话。用释放的显示名新建会话时，Hare 为新会话分配另一个 socket。首进程先写本次创建的随机标识 `hare.created` 和显示标签，再执行启动命令。daemon 收到对应标识后才开放网页终端。

## 6. 在自己的终端里附着 zmx 会话

daemon 建的 zmx 会话在 Hare 的 socket 目录里，不在 zmx 自己的默认目录里。两种做法：

```sh
hare zmx list                 # 列出 Dashboard 里的那一批 zmx 会话
hare zmx attach cc-1a2b3c     # 附着（参数原样交给 zmx，退出码原样带回）
hare zmx history cc-1a2b3c    # 其余 zmx 子命令同理
```

或者在 shell 配置里 `export ZMX_DIR="$HOME/.hare/zmx"`（配了 `socketDir` 就写那个），之后直接用 `zmx …`。

注意：

- `zmx attach` 的名字是 **zmx 会话名**（`hare zmx list` 第一列）。改过名的会话，Hare 会话名在标签 `hare.name` 里
  （`hare zmx list` 行尾能看到编码后的值）。
- `zmx attach <不存在的名字>` 会**新建**一个会话 —— 打错名字会多出一个空 shell 会话（它也会出现在 Dashboard 里）。
- 脱离键是 zmx 默认的 `ctrl+\`（Dashboard 的网页终端关掉了脱离键，用户按的 `ctrl+\` 原样送进程序）。
- 在某个 zmx 会话里再敲 `hare zmx attach 别的会话`，是 zmx 自己的「切换会话」（外层客户端切过去）。
- 尺寸：同一个会话有多个客户端时，会话尺寸跟 **leader 客户端**（最后在其中敲过键盘的那个）。你在自己的终端里附着着并打过字，
  Dashboard 的网页终端要等你在网页里打字才会把尺寸抢回来；反之亦然。这是 zmx 自己的规则（`src/loop.zig`），Hare 不去抢。

## 7. 能力对照

「测试」一栏是覆盖它的真实测试（真 zmx + 私有 `ZMX_DIR`、真 tmux 私有 socket、真 daemon / relay / node-pty / CLI）。

| 能力 | tmux（原有，代码未动） | zmx | 测试 |
|---|---|---|---|
| 新建会话（命令 / 目录 / 环境变量） | `new-session -d … bash -l -c <脚本>`，再 node-pty `attach-session` | node-pty 起 `zmx attach`，首进程发布创建标识并 exec 启动命令。会话继承 `getCleanEnv()` 的环境与 cwd，清除外层 `TMUX`、`TMUX_PANE`、`ZMX_SESSION`。`create()` 核对创建标识后返回 | `terminal-zmx-backend`「新建」、`terminal-backends`「网页终端」「新建带命令的会话」 |
| 会话里认自己 | `$TMUX_PANE` → `display-message '#S'` | `ZMX_SESSION`（zmx 会话名）+ 继承的 `ZMX_DIR` | 同上 |
| 会话列表：名字 / pid / 创建时间 | `list-panes -a -F …` | `zmx list`（制表符分隔，字段顺序固定，名字可含空格 / `=` / 制表符） | `terminal-zmx-backend`「list 行解析」 |
| 当前目录（git 标记用） | `pane_current_path`（前台进程组的目录） | 对齐同一语义：`ps -o tpgid=` 取前台进程组组长，macOS `lsof -a -p … -d cwd`、Linux `/proc/<pid>/cwd`。**不用** `zmx list` 的 `cwd`（那是 OSC 7 上报值，shell 不发就停在创建时的目录） | `terminal-backends`「新建带命令的会话」、`zmx-e2e`「会话列表」 |
| 当前命令 / agent 类型 | `pane_current_command` / `pane_start_command` | 前台进程组组长的命令名；启动命令取标签 `hare.tool`，没有时取 `zmx list` 的 `cmd` | 同上 |
| 最后活动时间（状态灯熄灭判据） | `window_activity` | zmx 不记。按屏幕内容判：对 `zmx history --screen` 做哈希，记「上一次看到变化的时刻」（首次见到记创建时间）；运行中的灯每 2.5 秒采样一次，全量扫描时也采一次。15 秒没变 → 转绿 | `zmx-e2e`「状态灯熄灭」 |
| 网页终端：附着 / 输入 / 输出 | node-pty `attach-session` | node-pty `zmx attach <名>`，`ZMX_NO_DETACH_KEY=1`（`ctrl+\` 原样送进程序） | `terminal-backends`「网页终端」、`zmx-e2e`「网页终端经 relay」 |
| 补屏（新观众） | 换 attach 客户端，tmux 重绘整屏 | 同样换客户端；zmx 的回放是**整份回滚历史（最多 10000 行）+ 当前屏 + 终端模式**，浏览器 xterm 直接滚得到历史。换客户端前先给已经在看的观众发 RIS（`\ec`），否则历史在他们那里叠成两份 | `terminal-backends`「网页终端」 |
| 调尺寸 | `resize-window` | 客户端 PTY `resize` + 给客户端发 `SIGWINCH` 让它把尺寸报给会话。会话尺寸只听 leader 客户端（第 6 节）：Hare 换客户端时旧客户端被杀、leader 空出来，新客户端首包数据后发 `SIGWINCH` 认领（实测 5/5） | `terminal-backends`「网页终端」 |
| 回到底部（`pty_scroll_bottom`） | 退出 copy-mode | 成功的空操作（没有 copy-mode；前端每次发送整段文字前都会调，不能报错） | 同上 |
| hook 状态灯 | Claude / OpenCode 可通过 `TMUX_PANE` 查窗格。Codex 的会话识别见第 8 节 | 进程祖先可定位实际 zmx 会话。事件的 `tmuxSession` 是显示名，`tmuxPane` 是带 `zmx:` 前缀的实际窗格 | `zmx-e2e`、`terminal-backends`、`agent-bindings-daemon` |
| 嵌套（zmx 里起 tmux / tmux 里起 zmx） | — | 按进程祖先中更近的窗格识别。hook 主进程在 worker 脱离前保存祖先链，通过 `HARE_HOOK_ANCESTORS` 传递，Codex 过滤 zmx 环境变量时仍可识别 | `terminal-backends`「会话身份」 |
| 命令行 / MCP 身份（`hare msg whoami` 等） | `$TMUX_PANE`，或沿父进程链找 `pane_pid` | zmx 在用时先按祖先链 / 环境认 zmx 会话，再走原来的 tmux 判定。Codex 的 MCP 白名单环境里没有 `ZMX_SESSION`，靠祖先链认 | `zmx-e2e`「whoami」 |
| 会话间消息投递 | `copy-mode -q` + `load-buffer` + `paste-buffer -p -d` + `send-keys Enter`；回执 `via: "tmux"` | `zmx send`（经 stdin 送原始字节，不受 argv 长度与选项解析影响）。先看 `zmx history --vt --screen` 里有没有 `\e[?2004h`：程序开了括号粘贴 → `\e[200~<正文，\n 写成 \r>\e[201~\r` **一次写入**；没开 → 原文 + `\r`（与 tmux `paste-buffer -p` 看窗格模式同理）。回执 `via: "zmx"`。200KB 正文实测完整到达 | `terminal-zmx-backend`「paste」、`zmx-e2e` 三条投递用例 |
| 门控（普通 shell 永不粘贴） | 窗格当前命令是 shell → `not_agent` | 同一判据（当前命令取前台进程组组长） | `zmx-e2e`「普通 shell」 |
| 抓屏（`hare msg read`） | `capture-pane -p -J -S -N` | `zmx history --scrollback N`，取最后 N 行。**差异**：折行不会拼回逻辑行（tmux 的 `-J` 会） | `terminal-zmx-backend`「抓屏」、`zmx-e2e`「read」 |
| 关闭会话 | `kill-session` | `zmx kill`，并等 socket 真的消失再返回（`zmx kill` 发完请求就返回，几十毫秒内还列得出来） | `zmx-e2e`「改名与停止」 |
| 改名 | `rename-session` | 改标签 `hare.name`（第 5 节） | `terminal-zmx-backend`「改名」、`terminal-backends`「改名」、`zmx-e2e`「改名与停止」 |
| 对话绑定台账 | 条目带 tmux server pid；同一 server 里会话没了才摘（server 换了 = 崩溃，留着给恢复） | 条目的 `tmuxPane` 是 `zmx:<zmx 会话名>`、`serverPid` 为 0。没有共用的 server，改用「daemon 亲眼看着它没了 + 开机标识」（第 8 节）：第一次看到会话不在 `zmx list` 里只打标记（`zmxGoneAt` / `zmxGoneBoot`），同一个 daemon 隔 10 秒再看仍不在才摘；`zmx list` 本身失败时不动；探测超时的会话算活着 | `zmx-e2e`「会话在别处被结束」、`terminal-backends`「并存」 |
| `hare agents restore` | 往空闲 shell 窗格送官方恢复命令 | 同一流程：窗格表合并两种后端，光标行用 `--vt` 快照结尾的光标位置对 `--screen` 纯文本取行，送命令用 `zmx send`。只对**还活着**的 zmx 会话（agent 退了、shell 还在）有效 | `zmx-e2e`「agents restore」 |
| 崩溃 / 开机后重建会话 | 原 tmux server 消失后，daemon 在 zmx 恢复登记的对话。装有 tmux-resurrect 的机器用 `--install-agent-restore` 调整窗格恢复 | daemon 在 zmx 按原名、原目录接回登记的对话（第 8 节） | `zmx-restore`、`agent-restore` |
| 跨机迁移：源机冻结 / 打包 / 关会话 | `paneInfo`、结束 agent 进程组、写 tty 提示、`send-keys Enter` | 进程信息按 pid 查；提示用 `zmx print`（只进显示，程序收不到）；回车用 `zmx send`。**会话首进程就是 agent**（`zmx attach x claude` 这样起的）在规划阶段明确拒绝：agent 一退会话即消失，没有 tmux 的 `remain-on-exit` / `respawn-pane`，冻结后无法回滚。Dashboard 新建的会话（命令外面包着登录 shell）不受影响 | `zmx-migration-e2e` 三条 |
| 跨机迁移：目标机建会话 / 回滚 | `new-session -d` / `kill-session` | 目标机按**它自己配置的后端**建：zmx 下用 node-pty 起一个 attach 客户端建出登录 shell 会话、会话出现后断开；journal 记后端，回滚按它删 | 同上 |
| codex 容量 / 限流自动续跑（抽鞭子） | 每个窗格「最近一处错误」的行号（`history_size` + 屏内行号）判重，`send-keys continue Enter` | 整份 `zmx history` 里最后一处错误的行号判重（重新 attach 回放多少遍都是同一个值，新错误才更大），`zmx send "continue\r"`。挂上时屏幕上已有的错误算见过 | `terminal-zmx-backend`「codex 续跑」、`terminal-backends`「codex 抽鞭子」 |
| 在自己终端里附着 | `tmux attach -t …` | `hare zmx attach <zmx 会话名>`，或 `export ZMX_DIR=…`（第 6 节） | `terminal-backends`「hare zmx」 |

`lib/tmux-codex-whip.js` 在生产代码里没有被引用（只有它自己的测试），没有动。

网页终端通过 `attach-session` 显示整个 tmux 窗口。用户用 tmux 快捷键创建的窗格照常显示，键盘和鼠标输入直接交给 tmux。

## 8. 开机恢复 agent 会话

开发机应安装 zmx，并让 daemon 能从 PATH 找到各 agent 的启动命令。`hare service install` 装好后，launchd 或 systemd 在开机时拉起 daemon。手动启动 daemon 也会执行同一套恢复。

daemon 在首次上报 relay 前读取 `~/.hare/agent-bindings.json` 的 tmux 和 zmx 两张表，按原工作目录创建 zmx 会话。原 Hare 名称和面板 sessionId 沿用，relay 上按机器和 sessionId 保存的归属继续生效。`terminal.backend` 只决定普通新建会话的后端，开机恢复目标固定为 zmx。

启动命令使用台账里的对话 ID，默认是 `claude --resume <id>`、`codex resume <id>` 或 `opencode --session <id>`。包装脚本可在 `agentRestore.commands` 中配置。原 zmx 会话沿用实际 socket 名。原 tmux 条目在 zmx 创建成功后原子地移入 zmx 表，窗格改记为 `zmx:<实际名>`。daemon 和手动 `hare agents restore` 共用恢复锁。

恢复目录取自对话记录。Claude 使用该对话主线最后一次记录的 `cwd`，Codex 使用最新回合的 `turn_context.cwd`，尚无回合时使用 `session_meta.cwd`，OpenCode 使用该会话数据库行的 `directory`。daemon 会修正旧台账中的目录。记录无法唯一定位、读不出工作目录或目录已消失时，日志说明原因并跳过该项。

启动 agent 前还会核对本机的进程、Claude 登记和已打开的对话文件。例如独立启动的 Codex 即使命令行没有对话 ID，也可能持有该对话的 rollout 或写锁。OpenCode 的服务进程可以服务同库的多个会话；只能确认库在使用时，会跳过其中可能已打开的对话，并在日志中标明原因。

升级时在开发机执行 `hare --install-status-hooks`。Claude Code 的 `SessionStart` 在新开和恢复时都带有 `session_id` 和 `cwd`，daemon 无须等到首轮输入就能登记。这个事件只更新绑定。[Claude Code hooks reference](https://code.claude.com/docs/en/hooks#sessionstart)

Codex 0.172 的共享 app-server 为多个终端执行 hook。hook 继承该服务的环境，载荷里的 `session_id` 是线程 ID。Hare 为本地交互式 Codex 加上官方 `--no-daemon`，让 hook 的进程祖先对应实际窗格，同目录的多个会话以及 TUI 内的 `/new` 都可以区分。显式使用共享服务时，Hare 可以用前台 `codex resume <id>` 的完整 ID 匹配窗格。手动启动一个全新对话、使用选择器或自定义启动器时，请用 `codex --no-daemon`；仅凭共享服务的环境无法定位这类对话。自定义恢复模板按配置原样执行。[Codex hook 环境](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/registry.rs) · [TUI 的本地启动选项](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/tui/src/daemon_startup.rs)

机器使用 tmux-resurrect 时，再执行一次 `hare --install-agent-restore`。旧的 tmux 恢复回调和开机脚本中的 Hare 命令随之迁移。下次开机前的安装步骤见[部署文档](install.md#旧版开机恢复迁移)。

**「机器重启丢的」与「用户关掉的」怎么分**（tmux 那套靠「同一个 server pid 里会话没了 = 用户关的，server 换了 = 崩溃」）：

| 情况 | 台账怎么变 | 重启后 |
|---|---|---|
| 从 Dashboard 停掉 | `pty_kill` 当场删条目 | 不回来 |
| agent 被人退出（SessionEnd） | 条目标 `endedAt` | 不回来（与 tmux 同） |
| daemon 运行中，会话没了（用户 `exit` / `hare zmx kill` / 守护进程被杀） | 第一次看到：打标记 `zmxGoneAt` + `zmxGoneBoot`（这次开机的标识）；同一个 daemon 隔 ≥ 10 秒再看仍不在：删条目（有未确认的标记时状态轮询每 2.5 秒对一次账） | 不回来 |
| 上一条里打了标记、还没确认 daemon 就停了，**同一次开机**里再起 daemon | 标记的开机标识 = 现在的 | 不回来（认定是用户关的） |
| 关机途中：zmx 守护进程先于 daemon 退出，daemon 只来得及打标记 | 标记的开机标识 = 上一次开机 | **回来** |
| daemon 没在跑的时候会话没了（关机、断电、daemon 停着时守护进程被杀） | 没有标记 | **回来** |

开机标识：Linux `/proc/sys/kernel/random/boot_id`，macOS `sysctl -n kern.boottime`（`proc.mts` 的 `bootId`）。
「10 秒再看一眼」是为了关机：关机时 launchd / systemd 几乎同时给所有进程发 SIGTERM，zmx 守护进程可能先退出，
daemon 在自己退出前的那一轮扫描里看到它们没了 —— 这一眼只打标记，不删。

恢复前 daemon 核对 tmux 和 zmx 上实际存在的会话，按面板的 sessionId 比较名称。只要一边占用原名就跳过，包括 tmux-resurrect 重建的空 shell 或新对话。此时可用迁移命令检查原会话，或由用户手动处理。两个后端都空出原名、原对话也未在运行时，恢复命令才随新建的 zmx 会话启动。主动退出或已经迁走的对话也会跳过。

## 9. 限制与已知问题

- **升级 zmx 可能杀掉所有会话**（官方已知问题：新版本若改了 IPC 协议，旧守护进程会被结束）。daemon 运行中看着它们没了 →
  按上表算「这次开机里被结束的」，**不会**自动建回。升级前先在 Dashboard 里收尾；版本固定在 1.0.2。
- **daemon 停着的时候用户自己关掉的 zmx 会话**（例如 daemon 更新期间在终端里 `hare zmx kill`），重启 daemon 时会被当成丢了的建回来：
  daemon 没看见，分不出是用户关的还是被系统杀的。tmux 那一侧同样的情况能分（tmux server 还是同一个）。
- **只恢复台账里有 agent 对话的会话**，会话里 agent 之外的状态（shell 历史、前台在跑的其它程序、屏幕内容）不恢复。
- **单个 zmx 守护进程在 daemon 运行中崩溃**（OOM 等）：按「这次开机里被结束的」处理，不建回（tmux 里单个窗格的进程崩溃、
  server 还在时也是删条目）。
- **原来的 zmx 会话名在现在的 socket 目录下放不下**（中途把 `socketDir` 换成了更深的目录）：跳过并在 daemon 日志里写明。
- **抓屏折行不拼回**：`hare msg read` 读 zmx 会话时，超过终端宽度的长行按屏幕折行分成多行返回。
- **尺寸跟 leader 客户端**：自己的终端与 Dashboard 同时附着时，尺寸跟最后敲键盘的那个（第 6 节）。
- **回滚长度**：zmx 存最多 10000 行，浏览器 xterm 只留 2000 行；更早的内容用 `hare zmx history <名>` 看。
- **同名遮蔽**：面板只展示一个会话。daemon 恢复的 zmx agent 优先，其它同名情况优先 tmux（第 3 节）。
- **`attach` 不存在的名字会新建**：用户在自己的终端里打错名字会多出一个会话；Hare 自己新建前都先查过两种后端。
- **活跃度精度**：zmx 没有「最后输出时间」，按屏幕内容采样（运行中的会话每 2.5 秒一次）。只在屏幕外滚动、屏幕内容恰好不变的输出看不出来（实际不会持续 15 秒）。
- **列表开销**：每个 zmx 会话一次 `zmx history --screen`（约 1.5 ms）+ 每轮一次 `ps` / `lsof`（macOS 约 10 ms）。
- **只支持 zmx ≥ 1.0.0**；daemon 启动时检查版本，运行中换了 zmx 版本要重启 daemon。
- **平台**：zmx 相关测试在 macOS arm64 与 Linux x86_64（Ubuntu 22.04、systemd 249、官方 1.0.2 二进制）上都跑过；CI 跑 ubuntu。

## 10. 待实现

见 [roadmap.md](roadmap.md#终端后端zmx--tmux)。
## 逐台迁移现有会话

在每台开发机上，以运行 Hare daemon 的系统账号执行。先安装 zmx、更新 daemon。用 daemon 所用的 Node（≥22.18）运行 `node bin/cli.js --install-status-hooks`，将旧的 `node ".../status.js"` 更新为绝对路径。重启 daemon 后在普通 shell 里运行以下命令。源码安装可把 `hare` 换成 `node bin/cli.js`。

```sh
hare sessions migrate-to-zmx --dry-run
hare sessions migrate-to-zmx --session workbox
hare sessions migrate-to-zmx
hare sessions migrate-to-zmx --dry-run
```

结果按原会话名列出分类、对话 ID 与核实来源。计划和切换前都会检查 agent 的忙闲和源输入框。遇到 `HARE_MIGRATION_BUSY`，等当前回合结束再迁。遇到 `HARE_MIGRATION_DRAFT`，可在原窗格提交草稿或自行清空，再重跑。不能核实空闲或空输入框时也会跳过，分别报 `HARE_MIGRATION_ACTIVITY_UNKNOWN` 和 `HARE_MIGRATION_PROMPT_UNKNOWN`。前台服务、后台任务、多窗口、多窗格和共享窗口保留在 tmux。出现 `failed` 时命令返回 1。

如果在目标恢复期间开始输入，tmux 关闭前还会核对源输入框，发生变化时报 `HARE_MIGRATION_PROMPT_CHANGED` 并保留源窗格。Claude 隐藏空输入提示的布局、OpenCode 恢复后没有占位文字的编辑框等可能报 `HARE_MIGRATION_PROMPT_UNKNOWN`。这些布局里，未发送的空格或零宽字符可以和空框显示得完全一样。

Claude 目标需在 30 秒内通过 `SessionStart` 报告 `source=resume` 和原对话 ID，daemon 还会核对本次创建标识和报告进程所属的前台窗格。遇到 `zmx_resume_unverified`，检查本机状态 hook 的安装和 Node 路径，确认目标能在原目录启动 agent。失败会保留原 tmux 窗格。

daemon 关闭源会话后会重新列举 tmux 会话。`tmux_source_still_present` 表示原 server 和 session ID 仍在，已回滚目标。`tmux_source_replaced` 表示原会话已关闭，同时出现了新的同名 tmux 会话；此时保留已验证的 zmx 目标和新建的 tmux 会话，可检查 tmux 的 `session-closed` 钩子和恢复工具。

daemon 在原工作目录、进程可读取的导出环境中启动 zmx，沿用已有恢复命令，并核实新终端实际载入的对话。切换沿用原面板标识与 relay 归属。Linux 内核提供的是进程启动时的环境，空闲 shell 启动后在内部更改的变量、未执行的命令行与 shell 局部变量不会自动复制。完成后用 `hare zmx list` 查看原生终端名。
