# 终端后端：tmux 与 zmx

> agent 会话（Claude Code / Codex / OpenCode / 普通 shell）托管在「终端后端」里。默认是 **tmux**；
> 开发机可以改用 **zmx**（<https://zmx.sh> ，每个会话一个独立守护进程、终端原生回滚、不做窗口与分屏）。
> 选择只影响**新建**的会话：已有的 tmux 会话照常工作，两种会话在同一个列表里并存。
> 没有选 zmx、也从没用过 zmx 的开发机，行为与引入本层之前逐字节一致。
>
> 适用 zmx 版本：≥ 1.0.0（`history --screen` / `--scrollback` 与冻结的 IPC 布局自 1.0.0 起）；实测版本 1.0.2（macOS arm64）。

## 1. 启用与回退

### 1.1 启用 zmx

1. 在开发机上安装 zmx（<https://zmx.sh/getting-started> ；Linux 有官方 x86_64 / aarch64 二进制），确认 **daemon 的 PATH**
   里找得到它（launchd / systemd 拉起的 daemon 的 PATH 往往比交互 shell 短）。
2. 在 `<HARE_HOME|~/.hare>/config.json` 里加：

   ```json
   {
     "terminal": {
       "backend": "zmx",
       "zmx": { "socketDir": "" }
     }
   }
   ```

   `socketDir` 留空即 `<HARE_HOME|~/.hare>/zmx`；`HARE_HOME` 很深时指到一个短路径（见第 4 节）。
3. 重启 daemon（`hare --daemon stop` 再 `hare --daemon start`；由 launchd / systemd 托管的照它们的方式重启）。后端在 daemon 运行期间不能换：已经开着的
   网页终端、台账都按启动时的选择建的。

daemon 启动时（脱离到后台之前）检查：配置写了不认识的值、选了 zmx 但 PATH 里没有 zmx、zmx 版本低于 1.0.0、
socket 目录太深或不属于当前用户 —— 都**直接报错退出**，不会悄悄退回 tmux。报错形如：

```
启动失败: 配置了 terminal.backend = "zmx"，但 PATH 里找不到可用的 zmx。请先安装 zmx（https://zmx.sh/getting-started）并确认 daemon 的 PATH 里有它，或把 terminal.backend 改回 "tmux"
```

### 1.2 回退到 tmux

把 `terminal.backend` 改回 `"tmux"`（或删掉 `terminal` 段）并重启 daemon。之后新建的会话进 tmux；**还活着的 zmx 会话照常列出、
照常可用**（列表、网页终端、消息、抓屏、改名、关闭都还走 zmx）：只要 socket 目录还在、机器上还装着 zmx，daemon 就继续看它。
zmx 会话都结束后可以删掉 socket 目录，此后这台机器上一次 zmx 都不再调用。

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
| `index.mts` | 注册表与分派：`locate`、合并的会话列表 / 窗格表、按窗格 id 分派的各项操作、`assertUsable` |

`TerminalBackend`（两种后端各实现一份，`index.mts` 里 `const BY_ID: Record<BackendId, TerminalBackend> = { tmux, zmx }` 同时是编译期核对）：

```ts
interface TerminalBackend {
  readonly id: 'tmux' | 'zmx';
  // 会话
  hasSession(name): boolean;
  listSessions(): ListedSession[];            // 形状同原来的 getTmuxSessions，zmx 的多一个 backend: 'zmx'
  listNames(): string[];
  createShellSession(name, { cwd, env }): Outcome;   // 只有登录 shell 的会话（迁移目标机）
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
  已有 `cc-<id>` → 就是它；都没有 → 将要用**配置的后端**新建的 `cc-<id>`。每一步都**先问 tmux 再问 zmx**。
  zmx 不在用（见下）时 `locate` 就是原来的 `tmuxName()`，一次 zmx 都不调。
- **按窗格 id 分派**：窗格 id 自己带着后端 —— tmux 的是 `%12`，zmx 的是 `zmx:<zmx 会话名>`。hook 事件的 `tmuxPane`、
  对话绑定台账的 `tmuxPane`、投递 / 抓屏 / 恢复 / 迁移拿到的窗格 id 都是这个形式，`index.mts` 按前缀分派。
- **列表**：`active_sessions` 里**只有 zmx 会话带 `backend: "zmx"`**；tmux 会话的列表项与从前一个字段都不差（旧前端、
  旧 relay 不受影响；relay 对会话对象原样透传，不用改）。
- **同名**：tmux 与 zmx 各有一个同名（或同 sessionId）的会话时，tmux 的算数，zmx 那个不进列表（用户自己在终端里
  `hare zmx attach` 起了个与 tmux 会话同名的 zmx 会话才会这样）。新建、改名都查两边，Hare 自己不会造出同名。
- **zmx 什么时候算「在用」**（`zmxActive()`）：配置选了 zmx；或者没选、但 Hare 的 zmx socket 目录存在且机器上装着 zmx
  （回退之后还活着的 zmx 会话）。从没用过 zmx 的机器上这个目录不存在，所有入口直接走 tmux 分支。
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
| 新建会话（命令 / 目录 / 环境变量） | `new-session -d … bash -l -c <脚本>`，再 node-pty `attach-session` | node-pty 直接起 `zmx attach [--labels …] <名> bash -l -c <同一份脚本>`（zmx 直接 exec 参数，不过 shell，所以用参数数组 `buildLoginShellScript`，tmux 的字符串形式不变）；会话继承 attach 客户端的环境（`getCleanEnv()` 的同一份，`HARE_*` 都在）与 cwd；去掉 `TMUX` / `TMUX_PANE`（daemon 自己在 tmux 窗格里启动时会漏进去）、`ZMX_SESSION`；`create()` 等会话出现在列表且标签写好后才返回 | `terminal-zmx-backend`「新建」、`terminal-backends`「网页终端」「新建带命令的会话」 |
| 会话里认自己 | `$TMUX_PANE` → `display-message '#S'` | `ZMX_SESSION`（zmx 会话名）+ 继承的 `ZMX_DIR` | 同上 |
| 会话列表：名字 / pid / 创建时间 | `list-panes -a -F …` | `zmx list`（制表符分隔，字段顺序固定，名字可含空格 / `=` / 制表符） | `terminal-zmx-backend`「list 行解析」 |
| 当前目录（git 标记用） | `pane_current_path`（前台进程组的目录） | 对齐同一语义：`ps -o tpgid=` 取前台进程组组长，macOS `lsof -a -p … -d cwd`、Linux `/proc/<pid>/cwd`。**不用** `zmx list` 的 `cwd`（那是 OSC 7 上报值，shell 不发就停在创建时的目录） | `terminal-backends`「新建带命令的会话」、`zmx-e2e`「会话列表」 |
| 当前命令 / agent 类型 | `pane_current_command` / `pane_start_command` | 前台进程组组长的命令名；启动命令取标签 `hare.tool`，没有时取 `zmx list` 的 `cmd` | 同上 |
| 最后活动时间（状态灯熄灭判据） | `window_activity` | zmx 不记。按屏幕内容判：对 `zmx history --screen` 做哈希，记「上一次看到变化的时刻」（首次见到记创建时间）；运行中的灯每 2.5 秒采样一次，全量扫描时也采一次。15 秒没变 → 转绿 | `zmx-e2e`「状态灯熄灭」 |
| 网页终端：附着 / 输入 / 输出 | node-pty `attach-session` | node-pty `zmx attach <名>`，`ZMX_NO_DETACH_KEY=1`（`ctrl+\` 原样送进程序） | `terminal-backends`「网页终端」、`zmx-e2e`「网页终端经 relay」 |
| 补屏（新观众） | 换 attach 客户端，tmux 重绘整屏 | 同样换客户端；zmx 的回放是**整份回滚历史（最多 10000 行）+ 当前屏 + 终端模式**，浏览器 xterm 直接滚得到历史。换客户端前先给已经在看的观众发 RIS（`\ec`），否则历史在他们那里叠成两份 | `terminal-backends`「网页终端」 |
| 调尺寸 | `resize-window` | 客户端 PTY `resize` + 给客户端发 `SIGWINCH` 让它把尺寸报给会话。会话尺寸只听 leader 客户端（第 6 节）：Hare 换客户端时旧客户端被杀、leader 空出来，新客户端首包数据后发 `SIGWINCH` 认领（实测 5/5） | `terminal-backends`「网页终端」 |
| 回到底部（`pty_scroll_bottom`） | 退出 copy-mode | 成功的空操作（没有 copy-mode；前端每次发送整段文字前都会调，不能报错） | 同上 |
| 分屏 / 切换分屏 / 删除分屏 | `split-window` / `select-pane` / `kill-pane` | **不支持**：daemon 回 `pty_error`「zmx 会话不支持分屏（zmx 不做窗口与分屏，需要分屏请另开一个会话）」；前端对 zmx 会话整条分屏工具条置灰并给同样的提示 | `terminal-zmx-backend`「不支持」、`zmx-e2e`「网页终端经 relay」、前端 `terminal-backend.test.tsx` |
| hook 状态灯 | `hooks/status.js`：`$TMUX_PANE` → 会话名 | 环境里有 `ZMX_SESSION` 时先认 zmx：按进程祖先找 `zmx list` 给的会话首进程，脱离进程树时按 `ZMX_SESSION` + `ZMX_DIR` 与 Hare 的目录一致；事件里 `tmuxSession` = Hare 会话名、`tmuxPane` = `zmx:<zmx 会话名>`。没有 `ZMX_SESSION` 时 tmux 判定一字不变 | `zmx-e2e`「会话列表」「改名与停止」、`terminal-backends`「会话身份」 |
| 嵌套（zmx 里起 tmux / tmux 里起 zmx） | — | 环境变量一路继承，光看它分不清里外：两个都有时按**进程祖先**谁近算谁。hook 的 worker 是脱离的，祖先链由 hook 主进程退出前取好经 `HARE_HOOK_ANCESTORS` 传过去（只在两个变量同时存在时才付这次 `ps`） | `terminal-backends`「会话身份」 |
| 命令行 / MCP 身份（`hare msg whoami` 等） | `$TMUX_PANE`，或沿父进程链找 `pane_pid` | zmx 在用时先按祖先链 / 环境认 zmx 会话，再走原来的 tmux 判定。Codex 的 MCP 白名单环境里没有 `ZMX_SESSION`，靠祖先链认 | `zmx-e2e`「whoami」 |
| 会话间消息投递 | `copy-mode -q` + `load-buffer` + `paste-buffer -p -d` + `send-keys Enter`；回执 `via: "tmux"` | `zmx send`（经 stdin 送原始字节，不受 argv 长度与选项解析影响）。先看 `zmx history --vt --screen` 里有没有 `\e[?2004h`：程序开了括号粘贴 → `\e[200~<正文，\n 写成 \r>\e[201~\r` **一次写入**；没开 → 原文 + `\r`（与 tmux `paste-buffer -p` 看窗格模式同理）。回执 `via: "zmx"`。200KB 正文实测完整到达 | `terminal-zmx-backend`「paste」、`zmx-e2e` 三条投递用例 |
| 门控（普通 shell 永不粘贴） | 窗格当前命令是 shell → `not_agent` | 同一判据（当前命令取前台进程组组长） | `zmx-e2e`「普通 shell」 |
| 抓屏（`hare msg read`） | `capture-pane -p -J -S -N` | `zmx history --scrollback N`，取最后 N 行。**差异**：折行不会拼回逻辑行（tmux 的 `-J` 会） | `terminal-zmx-backend`「抓屏」、`zmx-e2e`「read」 |
| 关闭会话 | `kill-session` | `zmx kill`，并等 socket 真的消失再返回（`zmx kill` 发完请求就返回，几十毫秒内还列得出来） | `zmx-e2e`「改名与停止」 |
| 改名 | `rename-session` | 改标签 `hare.name`（第 5 节） | `terminal-zmx-backend`「改名」、`terminal-backends`「改名」、`zmx-e2e`「改名与停止」 |
| 对话绑定台账 | 条目带 tmux server pid；同一 server 里会话没了才摘（server 换了 = 崩溃，留着给恢复） | 条目的 `tmuxPane` 是 `zmx:<zmx 会话名>`、`serverPid` 为 0；zmx 每个会话一个守护进程，没有「server 崩溃」这回事 —— 会话不在 `zmx list` 里了就摘（`zmx list` 本身失败时不动；探测超时的会话算活着） | `zmx-e2e`「会话在别处被结束」 |
| `hare agents restore` | 往空闲 shell 窗格送官方恢复命令 | 同一流程：窗格表合并两种后端，光标行用 `--vt` 快照结尾的光标位置对 `--screen` 纯文本取行，送命令用 `zmx send`。只对**还活着**的 zmx 会话（agent 退了、shell 还在）有效 | `zmx-e2e`「agents restore」 |
| 崩溃 / 开机后重建会话（`--install-agent-restore`） | tmux-resurrect 钩子重建会话再 restore | **不支持**（见第 9 节）：zmx 没有 resurrect 这类机制，会话随重启结束。在选了 zmx 的机器上执行 `--install-agent-restore` 会多打印一行说明 | — |
| 跨机迁移：源机冻结 / 打包 / 关会话 | `paneInfo`、结束 agent 进程组、写 tty 提示、`send-keys Enter` | 进程信息按 pid 查；提示用 `zmx print`（只进显示，程序收不到）；回车用 `zmx send`。**会话首进程就是 agent**（`zmx attach x claude` 这样起的）在规划阶段明确拒绝：agent 一退会话即消失，没有 tmux 的 `remain-on-exit` / `respawn-pane`，冻结后无法回滚。Dashboard 新建的会话（命令外面包着登录 shell）不受影响 | `zmx-migration-e2e` 三条 |
| 跨机迁移：目标机建会话 / 回滚 | `new-session -d` / `kill-session` | 目标机按**它自己配置的后端**建：zmx 下用 node-pty 起一个 attach 客户端建出登录 shell 会话、会话出现后断开；journal 记后端，回滚按它删 | 同上 |
| codex 容量 / 限流自动续跑（抽鞭子） | 每个窗格「最近一处错误」的行号（`history_size` + 屏内行号）判重，`send-keys continue Enter` | 整份 `zmx history` 里最后一处错误的行号判重（重新 attach 回放多少遍都是同一个值，新错误才更大），`zmx send "continue\r"`。挂上时屏幕上已有的错误算见过 | `terminal-zmx-backend`「codex 续跑」、`terminal-backends`「codex 抽鞭子」 |
| 在自己终端里附着 | `tmux attach -t …` | `hare zmx attach <zmx 会话名>`，或 `export ZMX_DIR=…`（第 6 节） | `terminal-backends`「hare zmx」 |

`lib/tmux-codex-whip.js` 在生产代码里没有被引用（只有它自己的测试），没有动。

## 8. 限制与已知问题

- **升级 zmx 可能杀掉所有会话**（官方已知问题：新版本若改了 IPC 协议，旧守护进程会被结束）。升级前先在 Dashboard 里收尾。
- **重启 / 关机后 zmx 会话不在了**，Hare 不会把它们重建回来（tmux 侧有 resurrect + `agents restore`）。台账条目随下一轮扫描摘掉。
- **抓屏折行不拼回**：`hare msg read` 读 zmx 会话时，超过终端宽度的长行按屏幕折行分成多行返回。
- **尺寸跟 leader 客户端**：自己的终端与 Dashboard 同时附着时，尺寸跟最后敲键盘的那个（第 6 节）。
- **回滚长度**：zmx 存最多 10000 行，浏览器 xterm 只留 2000 行；更早的内容用 `hare zmx history <名>` 看。
- **同名遮蔽**：与 tmux 会话同名的 zmx 会话不进列表（第 3 节）。
- **`attach` 不存在的名字会新建**：用户在自己的终端里打错名字会多出一个会话；Hare 自己新建前都先查过两种后端。
- **活跃度精度**：zmx 没有「最后输出时间」，按屏幕内容采样（运行中的会话每 2.5 秒一次）。只在屏幕外滚动、屏幕内容恰好不变的输出看不出来（实际不会持续 15 秒）。
- **列表开销**：每个 zmx 会话一次 `zmx history --screen`（约 1.5 ms）+ 每轮一次 `ps` / `lsof`（macOS 约 10 ms）。
- **只支持 zmx ≥ 1.0.0**；daemon 启动时检查版本，运行中换了 zmx 版本要重启 daemon。

## 9. 待实现

- zmx 会话的崩溃 / 开机重建：重启后按对话绑定台账重新建 zmx 会话并接回 agent 对话（对应 tmux 侧的 `--install-agent-restore`）。
  现在 zmx 会话随重启结束，只能手动在新会话里恢复对话。
- 会话首进程就是 agent 的 zmx 会话的跨机迁移（现在规划阶段明确拒绝）。需要在冻结前先让会话里有一个能接住的 shell。
- `hare msg read` 读 zmx 会话时把折行拼回逻辑行（zmx 的 `history` 不提供 tmux `capture-pane -J` 的等价选项）。
- Codex 的 MCP 白名单环境（`env_vars`）里加上 `ZMX_SESSION` / `ZMX_DIR`：现在 zmx 会话里的 Codex MCP 调用只能靠进程祖先链认会话
  （「只有祖先链、没有环境变量」这条判定路径有测试，但没有用真 Codex 的 MCP 白名单环境端到端测过）；为了不改变 tmux 机器上的
  Codex 配置，这一期没有动白名单。
- 前端在 zmx 会话里提供「看更早的历史」入口（浏览器只留 2000 行，zmx 存 10000 行）。
- 手机版会话列表的 zmx 标记（手机版本来就不显示分屏工具条，这一期只改了桌面侧栏）。
