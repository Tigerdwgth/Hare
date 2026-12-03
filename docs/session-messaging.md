# 会话间消息（窗口互相交流）设计

> 状态：设计稿，未实现。日期 2026-11-19。
> 范围：让一个 tmux 会话里的 agent（Claude Code / Codex / OpenCode，或普通 shell 里的脚本）
> 能**找到**别的会话、**发消息**给它、**看**它在干什么、**拿到**它的回复。
> 这是「个人 superagent + 多工作机 + 多 agent 管理」的第一块地基：后续的任务分派、负载均衡
> 都建立在「会话可寻址、可投递、可观测、有回执」之上。
>
> 终端后端：本文写于只有 tmux 的时候，文中的「tmux 会话 / 窗格」现在同样指 zmx 会话（新建会话的默认后端）。
> zmx 会话的投递（`zmx send`，程序开了括号粘贴时整段一次写入）、抓屏（`zmx history`，折行不拼回）、调用方身份识别见
> [terminal-backends.md](terminal-backends.md) 第 7 节；下文讲的是 tmux 一侧的实现。

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 形态 | **一个核心 + 两个入口**：`lib/messaging/` 核心模块；入口一是命令行 `hare msg …`（任何 shell 都能用），入口二是 stdio MCP 服务（Claude Code / Codex / OpenCode 三家都按官方方式注册）。两者都只是同一个本机客户端的薄壳。 |
| 链路 | agent → 本机 unix socket → **本机 daemon**（已有的 ws-client 长连接）→ relay（鉴权 + 收件箱 + 路由）→ 目标机 daemon → 目标 tmux 窗格。不新开端口、不让 agent 直连 relay。 |
| 投递 | **relay 收件箱是真源**，「何时、怎么送进对方 agent」由目标机 daemon 按对方状态决定。第一期只用一条通道：对方 agent **空闲**时往它所在的窗格做**带门控的括号粘贴**；忙 / 等权限 / 是普通 shell / 有人正在打字 → 不送，排队。第二期再加 hook 注入（Claude `Stop`/`PostToolUse`/`asyncRewake`，Codex `Stop`）以减少粘贴。 |
| 回复 | 显式回复（`msg reply` / `hare_reply`）+ **自动回复**：Claude / Codex 的 `Stop` hook 自带 `last_assistant_message`，消费了这条消息的那一轮结束时，最后一段回答自动作为回复回给发送方。 |
| 身份 | 开发机由机器 token 认证（relay 台账决定 machineId）；调用方会话由本机解析出的 tmux 窗格认定；**代理身份 = 该会话在 relay 归属台账里的主人**，且一律按「隐藏他人会话」（`ownOnly`）语义判权 —— 管理员的 agent 也碰不到别人的会话。 |
| 隐私 | 发 / 读都过 `session-owners.canAccess` 这一个真源；读输出在**源机器上**脱敏后才离开机器；输出不落盘，只记审计（谁读了谁、多少行）。 |
| 第一期 | 7 个工具（whoami / ls / send / read / wait / inbox / reply）、≤10 个目标的小广播、空闲粘贴投递、Stop 自动回复、relay 收件箱 7 天保留、桌面消息面板 + 会话行徽标、手机只读消息页、真 relay + 真 tmux + 真 CLI 的端到端测试。 |

---

## 1. 现状：可以复用什么、约束在哪

### 1.1 链路与协议分层

- 浏览器 ↔ relay ↔ 开发机三层，relay 做协议翻译（`terminal_input` → `pty_input`），见
  `CLAUDE.md`「WebSocket 协议分层」。
- 浏览器入站一律过白名单策略表 `BROWSER_POLICY`（`packages/server/relay.js:22-55`），
  **没登记的消息类型直接丢弃**；鉴权入口 `_authorize`（`relay.js:780-809`）。
- 发往浏览器只有一个出口 `_sendTo`（`relay.js:291-308`），可见性谓词 `VISIBILITY`
  与按身份投影 `PROJECTIONS` 在那里统一施加（`relay.js:94-117`）。
  LESSONS_LEARNED「2026-08-02 隔离改造的收尾复审」把这两条定成了硬规矩，本设计的新消息类型必须登记进这两张表。
- 开发机消息处理 `handleMachineMessage`（`relay.js:662-754`）：不认识的类型只打一行日志、**不回任何东西**。
- 开发机侧 `WsClient._handleMessage` 先按 `MESSAGE_FIELDS` 校验字段类型（`lib/ws-client.js:38-55`、`:637-656`），
  `_dispatch`（`:658-769`）里没有分支的类型**静默忽略**。两端「旧版不认识新消息」的表现都是静默丢弃 —— 第 5 节的版本协商就是为了把它变成显式错误。
- 「请求 → 定向回执」已有现成模式：`REPLY_MATCH` + `_pendingReplies`（`relay.js:75-80`、`:203-223`），机器断线 / 浏览器断线时清理（`:482-492`、`:589-606`）。

### 1.2 会话身份：三套 id

| 来源 | 形态 | 说明 |
|---|---|---|
| tmux 会话名 | `cc-<id>` 或手动名（`main`、`Hare`） | `pty-manager.tmuxName`（`lib/pty-manager.js:46-57`）；`-t` 必须用 `=名字` 精确匹配（`:36-42`） |
| dashboard 的 sessionId | 去掉 `cc-` 前缀的 tmux 名；恢复的 Claude 会话是 UUID | `getTmuxSessions` / `mergeActiveSessionMetadata`（`lib/ws-client.js:155-199`）；relay 归属台账、置顶、共享都以它为键 |
| agent 自己的 session_id | Claude / Codex 的 UUID、OpenCode 的 sessionID | hook stdin 里的 `session_id`；与 dashboard id 不同域（LESSONS_LEARNED「2026-06-04 hook 红绿灯的 sessionId 匹配 bug」） |

桥梁只有一条：**进程所在的 tmux 窗格**。`hooks/status.js:30-37` 用 `$TMUX_PANE` + `tmux display-message -p '#S'` 拿会话名；
`updateHookState` 把 UUID、tmux 名、去前缀名三个 key 都登记（`lib/ws-client.js:555-572`）。
本设计沿用：**对外寻址只用 `machineId + dashboard sessionId`**，agent 侧 UUID 只在 hook 关联时出现。
sessionId 会因改名而变（`docs/session-folders.md`「重命名 = 真改 tmux 会话名」），任何以它为键的新表都要接
「改名迁移 / 停止 / 删除」三处（LESSONS_LEARNED「2026-11-16 会话置顶」）。

### 1.3 状态灯的来源

- `hooks/status.js:12-27`：`UserPromptSubmit` / 工具调用心跳 → `running`；`Stop`/`StopFailure`/`Interrupt`/`SessionEnd`/`PermissionRequest`
  以及 `Notification` 的 `permission_prompt`/`idle_prompt`/`elicitation_dialog` → `done`。
  worker 把事件写成 `evt-*.json` 放进 IPC 目录（`:40-70`；目录 0700，`lib/ipc.js:32-41`）。
- daemon 每 500ms 收一次（`lib/daemon.js:183-187`、`:215-232`），`updateHookState` 更新内存，
  心跳之外的事件以 `hook_event` 转给 relay。
- 灯只有两态：`isRunning = hookState === 'running'`（`lib/ws-client.js:464-466`）；
  窗格静默 15s 自动熄灭（`:598-606`）。**「绿灯」同时包含「干完了等输入」和「等权限确认」**，
  只有 `hook_event.notificationType` 能区分（`status.js:64-65`）—— 投递门控必须用到这个区分（第 3 节）。
- 三家 agent 的安装：Claude `~/.claude/settings.json`；Codex `~/.codex/hooks.json` + 通过官方 `codex app-server`
  的 `hooks/list` + `config/batchWrite` 写信任（`lib/agent-hooks.js:99-159`）；OpenCode 插件（`:161-169`、`hooks/opencode-status.mjs`）。
- 只在 tmux 里的 agent 才上报（`status.js:46-47`），不在 tmux 里的 `codex exec` 之类不参与 —— 本设计同样只面向 tmux 会话。

### 1.4 往 tmux 里送字的已知坑

- 窗格停在 copy-mode 时写进去的字会被吃掉，要先 `copy-mode -q`（LESSONS_LEARNED「2026-11-04 输入框发送后文字到不了程序」；
  `pty-manager.buildScrollToBottomArgs` `:183-185`）。
- 多行文字要用括号粘贴，否则每个换行都是一次回车；回车紧跟结束标记，zsh / Claude Code / Codex / OpenCode 实测都只提交一次
  （LESSONS_LEARNED「2026-11-05 输入框太长没法编辑」）。
- 按键要直接 `send-keys -t <pane_id>` 给目标窗格，不能写进 attach 的 PTY（那会落在当前活动窗格）——
  抽鞭子已经这样做（`lib/pty-manager.js:250-261`）。
- 驱动真实 TUI 不能盲发按键（LESSONS_LEARNED「2026-11-04 真实 CLI 的 E2E 驱动脚本按回车触发了升级」）。

### 1.5 归属、共享、管理员

- `canAccess`（`packages/server/session-owners.js:123-132`、`:230-232`）：管理员见全部；开 `ownOnly` 后退化为「自己的 + 无主的」；
  普通用户只见自己的；被共享的人（`session_shares`）同样可访问。
- 管理共享只有主人或管理员（`:175-177`；HTTP 接口 `packages/server/index.js:230-274`）。
- 共享是「一起看、一起敲」：停掉进程（`stop_terminal`）只有主人或管理员能做（`canControl`，
  管理员开着 `ownOnly` 时同样不能停别人的），被共享的人发了也被 relay 拒绝（`relay.js` 的 `ownerOnly`）。
- 会话改名时归属与共享名单以旧名的完整状态**替换**新名：一个共享过的会话退出后，另一个会话改成它的名字，
  旧收件人不会因此看见新会话（`renameSession`）。
- 无主会话（手动建的 tmux 从没经 dashboard 打开过）只对管理员可见；批量认领接口 `POST /api/session-owners/claim-all`（`index.js:206-228`）。
- 开发机身份：台账 token 绑定 machineId，客户端自报的 `x-machine-id` 不作数（`relay.js:162-179`）。

---

## 2. 形态：命令行与 MCP 共用一个核心

### 2.1 三种形态对比

| | 只做 MCP | 只做命令行 | **核心 + 两个入口（推荐）** |
|---|---|---|---|
| 谁能用 | 注册了 MCP 的 agent | 任何能跑 shell 的东西（agent 的 Bash 工具、脚本、人） | 两者 |
| 发现性 | 好：工具名 + JSON Schema 自带说明，agent 不必读文档 | 差：agent 得知道有这个命令（靠 `--help` 或注入一段说明） | 好 |
| 结构化 | 参数 / 返回都是 JSON | 要约定 `--json` 输出 | 同一份 JSON |
| 长等待 | 受工具超时约束：Codex 默认 `tool_timeout_sec = 60`；Claude Code 默认约 28 小时（`MCP_TOOL_TIMEOUT`）；OpenCode `execution` 默认 12 小时 | 受 agent Bash 工具超时约束 | `wait` 每次最多等 50s，返回 `pending` 让 agent 再调（第 2.3 节） |
| 普通 shell 会话 | 用不了 | 能用 | 能用 |
| 维护 | 一份 | 一份 | 一份核心，两个入口各 < 150 行 |

推荐理由：用户的方向是「多 agent、跨平台」，今天三家 agent 都支持 MCP，但明天接进来的可能是一个没有 MCP 的脚本或新 agent；
命令行是最低公分母，MCP 是体验更好的上层。两个入口都只做「解析参数 → 调核心 → 打印 JSON」，
鉴权、限流、投递全在 daemon 和 relay，入口里**没有任何判定逻辑**，所以不会两套各写各的。

### 2.2 各家 MCP 的官方注册方式（已查文档）

| agent | 官方注册方式 | 要点 |
|---|---|---|
| Claude Code | `claude mcp add --transport stdio --scope user hare -- node <repo>/bin/hare-mcp.js`，写入 `~/.claude.json`（[MCP 文档](https://code.claude.com/docs/en/mcp)） | `--` 之后原样传给服务；`--env` 要放在服务名之前且中间隔一个别的选项。工具超时由 `MCP_TOOL_TIMEOUT` 或服务级 `timeout` 控制 |
| Codex | `~/.codex/config.toml` 的 `[mcp_servers.hare]`：`command`、`args`、`env_vars`、`tool_timeout_sec`（默认 60）、`startup_timeout_sec`（默认 10）；CLI 为 `codex mcp add <name> -- <command>`（[Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)） | `env_vars` 是「允许并转发」的环境变量名单 —— 说明 Codex 不会把父进程环境整个透传，**`TMUX`、`TMUX_PANE` 要显式列进去**。写配置走已在用的 `codex app-server` `config/batchWrite`（`lib/agent-hooks.js:140-147`），不手改 TOML |
| OpenCode | 配置里的本地服务：`type: "local"`、`command` 为数组、`environment`、`disabled`、`timeout.{startup,catalog,execution}`；`opencode mcp add`（加 `--global` 为全局）（[OpenCode MCP 文档](https://opencode.ai/docs/mcp-servers/)） | 当前文档的结构是 `mcp.servers.<name>`，而 OpenCode 版本迭代很快（本机曾从 1.18 升到 1.19），**实现时以本机版本的 `opencode mcp add --global` 为准，不手写 JSON** |

安装入口仿照 `--install-status-hooks`（`lib/agent-hooks.js:176-190`）新增 `hare --install-messaging`：
本机装了哪家就注册哪家，幂等，可卸载。MCP 服务用官方 [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk)（新依赖），不手搓 JSON-RPC。

### 2.3 能力清单

寻址格式：人和命令行用字符串 `machineId/sessionId`（按**第一个** `/` 切；machineId 来自台账，校验不含 `/`）；
线上协议一律用结构化的 `{ machineId, sessionId }`，不拼串（LESSONS_LEARNED「2026-11-16」：拼接键会撞车）。

工具名前缀 `hare_`；命令行子命令 `hare msg <子命令>`，默认输出人读格式，`--json` 输出与 MCP 相同的 JSON。

#### ① `hare_whoami` / `msg whoami`
返回调用方自己的身份，用于排障和让 agent 知道自己的地址。
```json
{ "ref": "workbox/api-server", "machineId": "workbox", "sessionId": "api-server",
  "principal": "alice", "agent": "claude", "pane": "%12" }
```
找不到身份（不在 tmux 里、会话无主且没配默认主人）时返回 `{ "error": "not_in_session" | "no_principal", "hint": "…" }`。
调用方所在机器被限制为只能触达本机时（共用账号且管理员没有信任它，第 4.2 节）多带 `"sharedAccount": true` 与 `"sharedAccountHint": "…"`（出路提示），`ls` 的返回同样带这两个字段；不受限时 `whoami` 回 `"sharedAccount": false`，`ls` 不带。

#### ② `hare_list_sessions` / `msg ls`
| 参数 | 类型 | 说明 |
|---|---|---|
| `machine` | string? | 只看某台机器 |
| `agent` | `claude\|codex\|opencode\|shell`? | 按 agent 过滤 |
| `phase` | `running\|idle\|waiting\|unknown`? | 按状态过滤 |
| `query` | string? | 会话名 / 目录子串 |
| `limit` | int? | 默认 50，上限 200 |

返回（只含调用方代理身份 `canAccess` 的会话，第 4 节）：
```json
{ "sessions": [{
    "ref": "gpubox1/train-rover", "machineId": "gpubox1", "sessionId": "train-rover",
    "agent": "codex", "phase": "running", "isRunning": true,
    "cwd": "/home/sam/data/rover", "lastActivityAt": 1763520000000,
    "self": false, "pendingFromMe": 1, "machineOnline": true }],
  "machines": [{ "machineId": "gpubox1", "online": true, "messaging": true }] }
```
`phase` 是新字段（第 3.2 节），`agent` 复用 `inferActiveSessionTool`（`lib/ws-client.js:138-153`）+ hook 证据。
「当前在调用哪个工具」（`PreToolUse` 的 `tool_name`）放第二期：把它塞进 `active_sessions` 会让整机列表每次工具调用都重推一次。

#### ③ `hare_send` / `msg send <ref…> -m <text>`（或从 stdin 读正文）
| 参数 | 类型 | 说明 |
|---|---|---|
| `to` | string[] | 1–10 个地址，支持会话、`@pinned`（调用方主人的置顶会话）及 `@folder:<machineId>/<folderId>`（该机器上直接属于此文件夹的会话）。按主人展开群组，逐会话判权、去重后使用相同队列与限流。浏览器可通过消息面板发送，发送者记为登录用户。 |
| `text` | string | ≤ 8000 字（Claude hook 注入单段上限 10000 字，留余量，见 [hooks 文档](https://code.claude.com/docs/en/hooks)） |
| `replyTo` | string? | 回复某条消息时填它的 id（`hare_reply` 的底层） |
| `expectReply` | bool? | 默认 true；false 时不做自动回复关联 |
| `wait` | int? | 秒，>0 时发完直接进入 `wait`（单目标时有用），上限同 `wait` |

返回：
```json
{ "messages": [
  { "id": "m_k3x9q2", "to": "gpubox1/train-rover", "status": "queued", "reason": "target_running" },
  { "id": "m_k3x9q3", "to": "workbox/zsh-1", "status": "undeliverable", "reason": "not_agent" },
  { "id": null, "to": "workbox/bob-proj", "status": "denied" }] }
```
`denied` 与「会话不存在」**不区分**，沿用 `_denyAccess` 不透露存在性的做法（`relay.js:375-380`）。

#### ④ `hare_read_output` / `msg read <ref> [--lines N]`
| 参数 | 类型 | 说明 |
|---|---|---|
| `target` | string | 会话 ref |
| `lines` | int? | 默认 80，上限 400 |
| `pane` | `agent\|active\|all`? | 默认 `agent`：hook 上报过的 agent 所在窗格；没有则当前活动窗格；`all` 把各窗格依次拼上（带窗格标题行） |

返回：`{ "ref", "pane", "text", "lines", "truncated", "redactions": 3, "phase", "capturedAt" }`。
`text` 是 `tmux capture-pane -p -J`（纯文本、拼回折行，不带转义序列），在**目标机上**脱敏后返回（第 4.4 节）。

#### ⑤ `hare_wait` / `msg wait`
等待回复或状态变化，二者可同时给：
| 参数 | 类型 | 说明 |
|---|---|---|
| `messages` | string[]? | 等这些消息中任一条有回复 / 失败 |
| `session` | string? | 等某会话状态变化 |
| `until` | `reply\|idle\|running\|any`? | 默认：给了 `messages` 就是 `reply`，只给 `session` 就是 `idle` |
| `timeout` | int? | 秒。MCP 入口默认 45、上限 50（压在 Codex 默认 60s 工具超时之下）；命令行默认 300、上限 3600 |

返回：
```json
{ "status": "replied", "message": { "id": "m_k3x9q2", "status": "replied" },
  "reply": { "id": "m_k3xa01", "from": "gpubox1/train-rover", "text": "…", "auto": true } }
```
`status` ∈ `replied | state_changed | timeout | failed`；超时不是错误，agent 可以继续调。

#### ⑥ `hare_inbox` / `msg inbox`
列出发给调用方会话的消息、以及它发出去的消息收到的回复。参数 `unread`（默认 true）、`limit`（默认 20）。
读取即标记已读。

#### ⑦ `hare_reply` / `msg reply <id> -m <text>`
等价于 `send(to = 原发送方, replyTo = id)`，并把原消息置为 `replied`。只能回复**发给自己的**消息。

### 2.4 消息对象与状态机

```text
{ id, threadId, from:{machineId,sessionId}, to:{machineId,sessionId}, principal,
  text, replyTo, hop, createdAt, status, statusAt, via, reason, auto }
```

```
queued ──(目标空闲，daemon 开始投递)──▶ delivering ──(daemon 回执)──▶ delivered ──(显式/自动回复)──▶ replied
  │                                        │
  ├─(目标是 shell / 会话没了 / 旧 daemon)─▶ undeliverable        └─(2 分钟无回执)─▶ unknown（不重投）
  └─(排队超过 24h)─────────────────────▶ expired
```

- **投递是「至多一次」**：粘贴进去的是一条 prompt，重复投递等于让对方把同一件事做两遍。`delivering` 超时一律记 `unknown`，不重试，发送方据此自己决定。
- `hop`：回复的 hop = 原消息 hop + 1，上限 6，超过拒发（防两个 agent 互相客气地无限来回）。
- 限流：每个发送会话 20 条/分钟；每个目标会话排队上限 20 条。

---

## 3. 投递机制

### 3.1 两条路的比较

| | A. 直接往 tmux 窗格输入 | B. 收件箱 + hook 在合适时机注入 |
|---|---|---|
| 覆盖面 | 三家 agent 都能用，idle 时立刻生效 | 依赖各家 hook 能力，参差不齐（下表） |
| 对方忙 | 文字会进输入框或被当成排队消息，行为因 agent 而异，**不可靠** | 正合适：Claude `PostToolUse` 的 `additionalContext` 放在工具结果旁；Claude / Codex 的 `Stop` 用 `decision:"block"` 让它接着干 |
| 对方在等权限确认 | **危险**：字符会被当成对确认框的回答 | 不会误答 |
| 普通 shell | **危险**：文字成了命令被执行 | 无 hook，送不进去（这是对的） |
| copy-mode / 人在打字 | 会被吃掉或和人的草稿拼在一起 | 不受影响 |
| 对方 idle 时能否唤醒 | 能 | Claude 只有 `asyncRewake`（exit 2 立即唤醒，见下）；Codex 明确「后台 hook 结束不会开新一轮」；OpenCode 走插件 API |
| 可见性 | 用户在终端里能看到这条 prompt，像人发的一样 | 注入的上下文在 Claude 里不作为聊天消息显示，用户不易察觉 |

各家 hook 的能力（均查自官方文档）：

| | Claude Code（[hooks](https://code.claude.com/docs/en/hooks)） | Codex（[hooks](https://learn.chatgpt.com/docs/hooks)） | OpenCode（[插件服务端 API](https://opencode.ai/docs/build/plugins/server/)） |
|---|---|---|---|
| 下一次用户提问时带上 | `UserPromptSubmit` 输出 `hookSpecificOutput.additionalContext`（或纯文本 stdout），作为 system reminder 放在提问旁 | `UserPromptSubmit` 的 `additionalContext` 作为额外 developer context | `context` 钩子可在请求发出前改系统指令 / 消息 |
| 忙的时候插进去 | `PostToolUse` 的 `additionalContext` 放在工具结果旁；同步 hook 有 10 秒上限 | 本次查阅的 hooks 文档里没看到 `PostToolUse` 注入上下文的说明，**不依赖** | `session.prompt` 的 `delivery` 默认 `"steer"`，另有 `"queue"` |
| 本轮结束时接着干 | `Stop` 返回 `decision:"block"` + `reason`（告诉 Claude 为何继续），或 `additionalContext`；输入带 `stop_hook_active`，连续续跑上限 8 次 | `Stop` 返回 `decision:"block"` + `reason`，「自动创建一条以 reason 为内容的续跑 prompt」；输入带 `stop_hook_active` | — |
| 空闲时唤醒 | `asyncRewake: true` 的 hook 以 exit 2 退出时「立即唤醒 Claude，即使会话空闲」；stderr（或 stdout）作为 system reminder；**仍受 `timeout` 约束** | 无：「Finishing a background hook doesn't start a new turn」 | `ctx.session.prompt({ sessionID, text })` 往已有会话送一条，文档未说明空闲时的行为，需实测 |
| 拿到本轮回答 | `Stop` 输入 `last_assistant_message` | `Stop` 输入 `last_assistant_message`（`string | null`；codex-cli 0.167.0 内嵌的 hook 输入 schema `stop.command.input` 里有，2026-11-20 真机实测自动回复可用，见 7.3 实测记录） | 未查到等价字段，第一期不做自动回复 |

另有 Claude Code 的 [channels](https://code.claude.com/docs/en/channels-reference)：MCP 服务声明
`experimental['claude/channel']` 后用 `notifications/claude/channel` 往**正在跑的会话**推消息，是最贴切的官方机制。
但它目前是研究预览：自定义 channel 不在白名单里，必须用 `--dangerously-load-development-channels server:<name>` 启动，
并且启动时会弹**全屏确认框**（无人值守的会话没法点），`.mcp.json` 里有也不够、必须在命令行点名。所以**不进第一、二期**，
等它出预览、支持配置文件开启后再接（第三期）。

### 3.2 推荐：收件箱为真源，投递器按对方状态选通道

**消息先落 relay 收件箱，再由目标机 daemon 的投递器决定何时、用哪条通道送达。** 发送方永远立即拿到 `id` 和当前状态，不被对方的忙闲阻塞。

投递器需要比「红/绿灯」更细的状态，新增 `phase`（daemon 内存，随 `active_sessions` 下发）：

| phase | 判据（已有 hook 事件，`status.js` 补传几个字段） |
|---|---|
| `running` | 最近事件是 `UserPromptSubmit` 或工具心跳 |
| `idle` | 最近事件是 `Stop` / `StopFailure` / `Interrupt`，或 `Notification` 的 `idle_prompt` |
| `waiting` | 最近事件是 `PermissionRequest`，或 `Notification` 的 `permission_prompt` / `elicitation_dialog` |
| `unknown` | 从没收到过该会话的 hook 事件（普通 shell、没装 hook 的 agent），或 `running` 被「窗格静默 15s」熄灭（`ws-client.js:598-606`）—— 这种熄灭可能是 Esc 打断，也可能是卡在某个界面，**不当成 idle** |

`hooks/status.js` 的改动（都在 worker 里，不影响「绝不阻塞 agent」）：
- 带上 `tmuxPane`（`$TMUX_PANE`，如 `%12`）：投递直接打到 agent 所在窗格，分屏后也不会打错。
- `UserPromptSubmit` 时若 `prompt` 里有投递标记 `<hare-message id="m_…">`，带上 `inboundMessageId`：精确知道「哪一轮在处理哪条消息」。
- `Stop` 时带上 `last_assistant_message` 的前 8000 字（只写进 0700 的 IPC 目录，daemon 决定要不要用）。

### 3.3 第一期：带门控的空闲粘贴（三家通用）

目标机 daemon 收到 `msg_deliver` 后，**同时满足**以下条件才投递，否则保持 `queued`，在下一次状态变化时重试：

1. 目标会话 `phase === 'idle'`，且该会话有 hook 记录（证明窗格里是 agent）。`unknown` / `waiting` / `running` 一律不投。
2. 窗格存在，且 `#{pane_current_command}` 不是 shell（双保险：防 agent 退出后落回 zsh，`buildLoginShellCommand` 会让窗格落回登录 shell，`lib/pty-manager.js:119-142`）。
3. 最近 10 秒内没有人从 dashboard 往这个会话打字（ws-client 在 `pty_input` 分支记录时间戳，`lib/ws-client.js:680-682`）—— 避免和人的草稿拼成一条。
4. 同一会话一次只投一条，投完等它进入 `running` 再考虑下一条；多条积压时合并成一次投递（正文里逐条列出）。

投递动作（复用 `pty-manager` 现有的 tmux 封装，`runTmux` / `paneTarget` 需要导出）：
```
tmux copy-mode -q -t <pane>                 # 退出 copy-mode（无害空操作，见 pty-manager.js:175-185）
tmux load-buffer -b hare-<id> -             # 正文经 stdin 进缓冲区，不经 shell 转义
tmux paste-buffer -p -d -b hare-<id> -t <pane>   # -p：应用开启了括号粘贴时用括号粘贴；-d：粘完删缓冲区
tmux send-keys -t <pane> Enter
```
投递成功后回 `msg_delivered{via:'tmux'}`；任何一步失败回 `msg_deferred{reason}`，消息回到 `queued`。
`paste-buffer -p` + 单独一次 `send-keys Enter` 在三家 TUI 上是否都只提交一次，**要在第 7 节的真 CLI 测试里逐一实测**（11-05 实测的是「结束标记与回车同一次 write」，形式不同）。

送进去的正文格式（Claude 文档建议注入内容写成陈述句、不要写成系统命令，否则可能触发提示注入防御）：
```text
<hare-message id="m_k3x9q2" from="workbox/api-server" thread="t_9fz1">
帮我看下 train-rover 的 loss 是不是又 NaN 了，最近 200 步的日志。
</hare-message>
这是另一个 Hare 会话里的 agent 发来的消息。要回复时运行 `hare msg reply m_k3x9q2 "<内容>"`（或调用 hare_reply）；
不显式回复的话，本轮最后一段回答会自动回给对方。
```

普通 shell 会话：**永不粘贴**，消息直接 `undeliverable(not_agent)`，发送方仍可用 `read_output` 看它。

### 3.4 自动回复

- daemon 记下每条 `delivered` 消息与会话的对应；收到该会话带 `inboundMessageId` 的 `UserPromptSubmit` → 这一轮在处理它；
  同一会话随后的 `Stop` 带着 `last_assistant_message` → 脱敏后以 `msg_auto_reply{messageId, text}` 发给 relay，relay 生成一条 `auto: true` 的回复消息并唤醒发送方的 `wait`。
- 只有「一轮里处理了投递消息」时才采集 `last_assistant_message`，平时的回答不离开机器。
- 显式回复优先：同一条消息若已显式回复，自动回复丢弃。
- OpenCode 没有 `Stop`/`last_assistant_message`，第一期只能显式回复或由发送方 `read_output` 查看。

### 3.5 第二期：hook 注入，减少粘贴

| agent | 忙的时候 | 本轮结束时 | 空闲时 |
|---|---|---|---|
| Claude Code | 新增同步 `PostToolUse` hook `hooks/inbox.js`：问本机 daemon 有无待投消息（unix socket 往返，毫秒级；无消息立即退出），有则以 `additionalContext` 注入 | 同一脚本挂 `Stop`：有待投消息且 `stop_hook_active` 为 false 时返回 `decision:"block"`，`reason` 为消息正文 | `Stop` 时再起一个 `asyncRewake` 的等待进程：阻塞在 daemon socket 上，消息到达即把正文写 stderr 并 exit 2 唤醒 Claude；`timeout` 设为配置值（如 3600s），超时正常退出，下一次 `Stop` 再起 |
| Codex | 不注入（文档没有承诺） | `Stop` 返回 `decision:"block"` + `reason` | 仍走第一期的门控粘贴 |
| OpenCode | 在现有插件（`hooks/opencode-status.mjs`）里用 `ctx.session.prompt({ sessionID, text, delivery: "queue" })` | 同左 | 同左；实现前先确认本机 OpenCode 版本的插件 API（现有插件还是旧的函数式写法 `async ({ directory }) => ({ event })`） |

三家的 hook 都改成同一个脚本、同一个 socket 协议，daemon 对每条消息只认第一次领取（至多一次）。
第二期上线后，粘贴只剩「Codex / 旧版 OpenCode 的空闲投递」这一种用途。

---

### 3.6 回信推送：发送方不用挂着 wait（2026-11-27，借鉴 T3 Code「完成就唤醒」、Orca 收件箱唤醒协调者）

第一期的回信只进收件箱，发送方得自己调 `hare_wait` 取；而 MCP 入口每次最多等 50 秒，agent 要么反复轮询，要么结束本轮后再也看不到回信。
现在回信也走 3.3 的门控粘贴，送回**发送会话**：

- 新能力 `msg-push/1`：daemon 在 `register` 里声明（认得投递里的 `replyTo` / `auto` / `replyToText` / `questionId` 与任务的 `status` 消息），
  relay 在 `relay_hello` 里声明（会推送、认 `agent_ask`）。发送机没声明时维持老行为：回信只进收件箱。
- 回信生成时（显式回复或 Stop 自动回复）：发送会话接得住推送（机器声明了 `msg-push/1`、会话在、不是 shell）就记 `queued` 并下发；
  **发送方此刻正挂着 wait 的，wait 先拿走**（记 `via: wait`，不下发）；排队中被它 `inbox` 读走的撤回目标机队列（`msg_cancel`）。
- 粘进去的外壳多 `reply-to="<原消息 id>"`（自动回复再加 `auto="true"`），正文前引原消息开头 300 字，说明「不用再回复」。
  回信 `expectReply=false`：发送方处理它那一轮的 Stop 自动回复被 relay 丢弃，不会来回弹。
- 粘不进去（`undeliverable`，如会话变成了 shell）或机器换回旧 daemon：回信退回收件箱（未读），之后 wait / inbox 照样拿得到。
- 回信粘进发送会话即算原消息的结果已取走，两条一起回收。

### 3.7 向人提带选项的问题：`hare_ask` / `msg ask`（2026-11-27，借鉴 Orca 的 `orchestration ask --options`）

agent 调 `hare_ask { question, options?, timeout? }` 或 `hare msg ask -m "<问题>" --options "A|B" [--timeout 秒]`：

- relay（`packages/server/agent-questions.js`，只存内存）记下问题，推 `session_question` 给看得见提问会话的浏览器，并给该会话带 `askOpen: true`
  （`_filterSessions`，重推这台机器的会话列表）—— Dashboard / 手机的状态灯变红「等你回答」，菜单栏灯变「等你确认」。
- 桌面版右上角浮层、手机版内容区顶上显示卡片：选项是按钮，也可以不选、自己写一句（`answer_session_question { questionId, choice | text }`，
  按提问会话的归属判权）。
- 人答了之后，回答作为一条人发来的消息（`from = null`、`fromUser = 回答的人`、带 `questionId`）走 3.3 的门控粘贴送回提问会话：
  `<hare-message id="m_…" from="alice" question="q_…">问题：…\n回答：…</hare-message>`，说明「不用回复，按回答继续」。
  提问时给了 `timeout` 且期间答了：ask 直接返回 `{ status: 'answered', question: { answer, answeredBy, choice } }`，不再粘。
- 默认不等（`timeout` 默认 0）：等人往往要几分钟，而 agent 的 Bash 工具默认 2 分钟超时；问完就可以结束这一轮。
- 限制：问题 ≤ 2000 字，选项 0 或 2–6 个、每个 ≤ 100 字、不重复；每会话最多 3 个没人答的问题；24 小时没人答过期；
  会话停止 / 删除撤掉它的问题，改名 / 迁移跟着走。提问机器是旧 daemon（没声明 `msg-push/1`）时回答进收件箱，agent 用 `inbox` 读。

## 4. 身份与隐私

### 4.1 调用方是谁：三段认定

```
agent 进程 ──① 本机解析所在窗格──▶ 本机 daemon ──② 机器 token 连接──▶ relay ──③ 查归属台账──▶ 代理身份
```

1. **会话**：入口（命令行或 MCP 服务）解析自己所在的窗格：优先 `$TMUX_PANE`；没有时（某些 agent 不透传环境变量）
   沿父进程链向上找，直到命中 `tmux list-panes -a -F '#{pane_pid} #{pane_id} #{session_name}'` 里的某个 `pane_pid`。
   tmux 名 → dashboard sessionId 的换算用与 `getTmuxSessions` 完全相同的规则（去 `cc-` 前缀，`lib/ws-client.js:172-174`），抽成共用函数，不另写一份。
2. **机器**：daemon 经已建立的机器连接转发请求，relay 只认连接上的 machineId（台账决定，`relay.js:162-179`），请求体里自报的机器名一律忽略。
   relay 再核对 `fromSessionId` 确实在这台机器最近一次 `active_sessions` 里（`m.sessionsKnown` 为真），否则拒绝。
3. **代理身份（principal）**：`owners.getOwner(machineId, fromSessionId)`。消息与审计都记这个用户名。

### 4.2 谁能给谁发、读谁

判权一律走 `session-owners.canAccess`（隔离的单一真源，`session-owners.js:123-132`、`:230-232`），不新增第二套规则：

| 动作 | 条件 |
|---|---|
| 列出会话 | 结果按 `canAccess(principal, …, { ownOnly: true })` 过滤，与浏览器 `_filterSessions`（`relay.js:340-361`）同一函数 |
| 发消息 | 对**每个**目标 `canAccess(principal, target, { ownOnly: true })` |
| 读输出 | 同上 |
| 等待 | 只能等自己发出的消息、或自己能 `canAccess` 的会话 |
| 回复 | 只能回复发给自己会话的消息（回复目标是原发送会话，天然可达） |

**agent 一律按 `ownOnly` 判权**，即使主人是管理员：管理员在页面上能看别人的终端是人的决定，
而 agent 可能读了一段被投毒的网页就去调工具，不该凭管理员身份够到别人的会话。
效果：agent 能触达「主人自己的会话 + 共享给主人的会话 +（主人是管理员时）无主会话」。
这需要 relay 能同步查到 principal 的角色 —— auth 目前只在 JWT 里带 role（`relay.js:979-982`），
要在 `auth.js` 加一份与 `session-owners` 同形态的「用户名 → 角色」同步缓存（init 载入、建号/改角色时更新）。

**无主的发送会话**（手动建的 tmux 从没经 dashboard 打开过）：没有主人就没有代理身份，第一期直接拒绝并提示
「请在 Dashboard 认领该会话，或给这台机器配置默认主人」。用户现在大量会话是手动 tmux，所以给机器台账加一个可选字段
`defaultOwner`（`packages/server/machine-tokens.js`，管理员设置）：无主会话发起请求时按它认定身份。是否这样做见第 11 节待拍板。

**信任边界要说清楚**：同一台机器上同一个 Unix 账号下的进程本来就能 `tmux send-keys` 到该账号的任何会话，
本机内不存在会话之间的隔离，入口也没法证明「调用者真在它声称的那个窗格里」（Node 拿不到 unix socket 对端 PID）。
所以**真正的边界是「机器 + Unix 账号」**。风险在于：若两个 dashboard 用户的会话跑在同一台机器的同一个 Unix 账号下，
B 的 agent 可以冒充 A 的会话身份，进而读 A 在**其他机器**上的会话。缓解：
- relay 统计每台机器上会话主人的集合（有效主人：归属台账，无主按 `defaultOwner`），多于一人时把这台机器判为「共用账号」（`agent-identity.js` 的 `isSharedAccount`，每次请求现算）。
  默认这台机器上发起的请求只允许触达**同一台机器**上的会话（本机内本来就无隔离，不扩大攻击面），跨机请求拒绝并给出出路：
  `send` 的逐目标结果标 `"status": "denied", "reason": "shared_account", "hint": "…"`；`read` / `wait` 等整条拒绝的 `denied` 错误带 `hint`；
  任务指派对象够不着时的 `not_found` 带 `hint`；`whoami` / `ls` 带 `sharedAccount: true` 与 `sharedAccountHint`。
  hint 说两条出路：管理员在开发机面板为这台机器打开「信任共用账号」，或给每个用户用独立的 Unix 账号与 daemon。
  hint 只看调用方所在的机器，不看目标会话，因此不透露目标是否存在；本机的、按主人判权被拒的目标照旧只回 `denied`。
  同样的提示在 relay（`SHARED_ACCOUNT_HINT`）和命令行（`lib/messaging/cli.js`）各有一份：只升级 relay 时 `--json` / MCP 已能看到，命令行的人读输出要随 daemon 部署。
- **信任共用账号**（管理员开关，默认关）：有的部署里，共用一个 Unix 账号的几个 dashboard 账号本来就互相信任，上一条限制会把跨机消息整个挡死。
  机器台账加字段 `trustSharedAccount`（`machine_tokens.trust_shared_account`，存量库启动时 `ALTER TABLE` 补列、默认 0；换 token 保留，撤销后重装恢复默认关；
  旧全局 token 的机器没有台账行，不能信任）。
  - 判权：`resolveCaller` 里的 `caller.shared` = 判为共用账号 **且** 没被信任（`isRestrictedToLocal`）。信任只去掉「只能触达本机」这一条，
    其余判权一条不放松：仍按调用方会话主人的身份走 `canAccess(..., { ownOnly: true })`，每个主人的 agent 只能触达主人自己的、或共享给主人的会话。
    消息与任务看板共用这一份；迁移目标的硬条件「共用账号机器不能当迁移目标」用的是纯检测 `isSharedAccount`，不受这个开关影响。
  - 接口：`PUT /api/machines/<机器>/trust-shared-account`，请求体 `{ "trusted": true | false }`，返回 `{ "ok": true, "machineId", "trustSharedAccount", "sharedAccount" }`
    （`sharedAccount` = 此刻是否判为共用账号）；非管理员 403、`trusted` 不是布尔 400、机器未登记 404。`GET /api/machines` 每台机器带 `trustSharedAccount` 与 `sharedAccount`。
  - 界面：开发机面板（侧栏的显示器图标，只有管理员能打开）每台机器一个「信任共用账号」开关，旁边写明含义与风险；打开前要确认，关闭直接生效；
    机器此刻被判为共用账号时给一行状态提示（没信任：只能触达本机；已信任：可以触达其他机器）。
  - 生效：判权每次请求现算、直接读台账的内存缓存，没有别的缓存要失效；改完对已连接机器的下一条请求立即生效，不用重连或重启 daemon。
  - 风险：打开后，这台机器上任何一个用户的 agent（包括被提示注入的 agent）都能冒充同机其他用户的会话身份，
    触达那些用户在**其他机器**上的会话（读输出、发指令、派任务）。只在这些用户互相信任时打开；不互相信任就仍然一人一个 Unix 账号、一个 daemon。
- 本机 socket 建在 0700 目录里、文件 0600，同机其他 Unix 账号连不上。

### 4.3 本机 socket

- 路径：`<HARE_HOME>/msg.sock`；超过 unix socket 路径长度上限（macOS 104 字节、Linux 108 字节）时退到
  `$TMPDIR/hare-<uid>/<home 路径哈希前 12 位>.sock`（目录 0700）。与 IPC 目录同一个规则函数算路径（`lib/ipc.js` 的做法），入口和 daemon 不各算各的。
- 协议：一行一个 JSON（`{id, method, params}` → `{id, result|error}`），`wait` 是长请求，socket 断开即取消。
- daemon 没在跑：入口立即报错 `daemon_unavailable` 并提示 `hare --daemon status`，不自己去连 relay。

### 4.4 读输出时不把密钥带出去

脱敏在**目标机 daemon** 上做，原文不出机器；relay 不再做第二遍（单一位置，规则只有一份），但 relay 对返回体做长度上限。

- 规则文件 `lib/messaging/redact.js`，按「有识别前缀的凭据」匹配，替换成 `[REDACTED:<类型>]`：
  本项目自己的机器 token / 邀请码（`vamt_`、`vai_` 前缀，`machine-tokens.js`）、`sk-`/`sk-ant-` 类 API key、
  GitHub `ghp_`/`github_pat_`、AWS `AKIA…`、Slack `xox?-`、JWT 三段式、`-----BEGIN … PRIVATE KEY-----` 整块、
  `Authorization: Bearer …`、URL 里的 `user:password@`、`*_TOKEN=` / `*_SECRET=` / `*_KEY=` / `PASSWORD=` 形式的赋值右值。
- 无前缀的随机串识别不了 —— 这一点要写进工具描述，让调用方知道「脱敏是尽力而为」。
- 自动回复（`last_assistant_message`）走同一套规则。
- 配置 `messaging.readOutput`：`"allow"`（默认）/ `"deny"`（这台机器的会话一律不让 agent 读输出）。
  另外复用 `fileAccess.blockedDirs` 的精神：会话 cwd 落在黑名单目录下时拒读（`lib/ws-client.js:786-797`）。

### 4.5 留不留记录、留多久

| 内容 | 存哪 | 保留 |
|---|---|---|
| 消息正文、回复、状态 | relay `users.db` 新表 `session_messages` | 7 天，或每会话最近 200 条，先到为准；会话停止 / 删除时排队中的消息置 `undeliverable(session_gone)`，已送达的记录保留到期 |
| 读输出的内容 | **不存**，只透传 | — |
| 审计（谁在何时读了谁多少行、发了几条） | `session_message_audit` 表 | 30 天 |

清理放在 relay 已有的定时器之外单开一个每小时一次的任务，批量删除只落一次盘（`session-owners` 的教训：sql.js 每次写入是全库导出）。
会话改名时消息表跟着迁移（接在 `session_renamed` 分支，`relay.js:702-708`），与归属、置顶同一处。

---

## 5. 协议

命名沿用现有风格：浏览器层用业务名（`session_*`），开发机层分两类 —— agent 发起的请求用 `agent_*` 前缀（新），
relay 下发给开发机执行的动作沿用 `pty_*` / `msg_*` 动作名。所有请求带 `requestId`（开发机生成的 UUID），回执原样带回，
配对方式与 `REPLY_MATCH` 一致（`relay.js:75-80`）但按 `requestId` 精确配对。

### 5.1 开发机 → relay（agent 发起）

全部登记进新的策略表 `AGENT_POLICY`（与 `BROWSER_POLICY` 同一思路：**没登记的 `agent_*` 一律丢弃**），表项声明「要校验哪些目标会话」。

| type | 字段 | relay 回执 |
|---|---|---|
| `agent_whoami` | requestId, fromSessionId | `agent_result{requestId, result}` |
| `agent_list_sessions` | requestId, fromSessionId, filter | `agent_result` |
| `agent_send` | requestId, fromSessionId, to[], text, replyTo?, expectReply | `agent_result{messages[]}` |
| `agent_read_output` | requestId, fromSessionId, target, lines, pane | 转发给目标机 `pty_capture`，回来后 `agent_result` |
| `agent_wait` | requestId, fromSessionId, messages?, session?, until, timeoutMs | 条件满足或超时时 `agent_result` |
| `agent_inbox` | requestId, fromSessionId, unread, limit | `agent_result` |
| `agent_cancel` | requestId | 无（取消挂起的 wait / read） |

错误统一 `agent_result{requestId, error:{code, message}}`，code ∈ `denied | no_principal | not_in_session | rate_limited | hop_limit | target_offline | unsupported | timeout | bad_request`。

### 5.2 relay → 开发机（执行）与开发机 → relay（结果）

| 方向 | type | 字段 | 说明 |
|---|---|---|---|
| relay → 目标机 | `msg_deliver` | messageId, sessionId, text, from | 进投递器队列（第 3.3 节） |
| 目标机 → relay | `msg_delivered` | messageId, sessionId, via, at | `via` ∈ `tmux`（第一期）/ `hook_stop` / `hook_tool` / `hook_rewake` / `plugin`（第二期） |
| 目标机 → relay | `msg_deferred` | messageId, sessionId, reason | 仍在排队，reason 给 UI 显示（如 `target_running`、`human_typing`） |
| 目标机 → relay | `msg_undeliverable` | messageId, sessionId, reason | `not_agent` / `session_gone` |
| 目标机 → relay | `msg_auto_reply` | messageId, sessionId, text | 第 3.4 节 |
| relay → 目标机 | `pty_capture` | requestId, sessionId, lines, pane | 目标机 capture + 脱敏 |
| 目标机 → relay | `pty_capture_result` | requestId, text, pane, truncated, redactions, error? | relay 转成 `agent_result` 回给请求方机器 |
| relay → 发起机 | `agent_result` | requestId, result \| error | daemon 按 requestId 交给本机 socket 上等着的那个请求 |
| relay → 开发机 | `relay_hello` | capabilities | 机器注册后立即发（第 5.4 节） |

开发机侧这些新类型都要登记进 `MESSAGE_FIELDS` 做字段类型校验（`lib/ws-client.js:38-55`），`msg_deliver` 的 `text` 限长 16KB。
`active_sessions` 的会话对象新增 `phase` 字段（第 3.2 节）。`register` 消息新增 `capabilities: ["messaging/1"]`（`ws-client.js:514`）。

### 5.3 浏览器层

| 方向 | type | 字段 | 鉴权 / 可见性 |
|---|---|---|---|
| 浏览器 → relay | `list_session_messages` | machineId, sessionId?, before?, limit | `BROWSER_POLICY`：给了 sessionId 就校验 `session`；不给则列出该用户可见的全部 |
| 浏览器 → relay | `mark_messages_seen` | machineId, sessionId, messageIds（该会话实际展示的未读消息 ID 列表） | `session` |
| 浏览器 → relay | HTTP `POST /api/messages/send` | to, text | principal 为登录用户，支持会话地址、置顶组和文件夹组 |
| relay → 浏览器 | `session_messages` | messages[], unread{} | `PROJECTIONS`：逐条过滤，只留 `canAccess(from) \|\| canAccess(to)` 的 |
| relay → 浏览器 | `session_message` | message | `VISIBILITY`：同上；新消息、状态变化都推这一种 |

`session_messages` / `session_message` 的投影与可见性都写进 `relay.js` 的 `PROJECTIONS` / `VISIBILITY` 表，走 `_sendTo`，不另开出口。
`STRING_FIELDS`（`relay.js:60`）补上 `text`。

### 5.4 版本不一致时的表现

| 组合 | 不处理时 | 设计后的表现 |
|---|---|---|
| 新 relay + 旧 daemon（目标机） | `msg_deliver` 被 `_dispatch` 静默忽略，消息永远 `queued` | relay 看 `register.capabilities`，目标机没有 `messaging/1` 时 `agent_send` 直接回 `undeliverable(unsupported_daemon)`；`ls` 里该机器 `messaging: false`；`read_output` 回 `unsupported` |
| 旧 relay + 新 daemon | `agent_*` 被 `handleMachineMessage` 只打日志，请求方永远等 | daemon 没收到 `relay_hello` 就认为 relay 不支持，本机 socket 立即回 `unsupported`（不等超时）；兜底再加 10 秒请求超时 |
| 新 relay + 旧前端 | 不认识 `session_message`，忽略 | 无副作用（`Dashboard.jsx` 只处理认识的类型） |
| 新前端 + 旧 relay | `list_session_messages` 不在旧 `BROWSER_POLICY` 里，被丢弃 | 前端在没收到 `session_messages` 时不显示消息入口（LESSONS_LEARNED「2026-11-16」：新前端配旧后端点了没反应） |
| gpubox1 的旧检出 | 落后很多、缺文件（`CLAUDE.md`「各开发机的仓库位置」） | 它的 daemon 不报 capability，按「旧 daemon」处理，不影响其他机器 |

部署顺序：relay → 各开发机 daemon → 前端。daemon 重连后 relay 把发往它的 `queued` 消息重新下发一次（`delivering` 的不重发，至多一次）。

### 5.5 relay 内部状态

- `session_messages` 表 + 同步内存索引（按 `machineId\0sessionId` 分桶，键用 `\0` 分隔，见 LESSONS_LEARNED「2026-11-16」），形态照 `session-owners.createLedger`：
  同步读、写时同步更新缓存并落盘，`init()` 在 listen 之前 await。新文件 `packages/server/session-messages.js`，记得进 `CLAUDE.md` 的部署同步清单和 `package.json` 的 `files`。
- 挂起的 `wait` / `read_output`：`Map<requestId, {machineId, …, timer}>`；发起机断线时清掉它的全部条目（接在 `_handleMachineClose`，`relay.js:482-492`），目标机断线时把等它的 `read_output` 以 `target_offline` 结束。
- 限流、hop 上限、目标排队上限都在 relay 判（第 2.4 节），daemon 不重复判。

---

## 6. 界面

前端**不保存消息状态的真值**：列表、未读数都由 relay 按用户投影下发（与置顶同一思路，LESSONS_LEARNED「2026-11-16」），
桌面、手机、多个标签页天然一致。纯逻辑放 `frontend/src/session-messages.js`（归并 `session_messages` / `session_message`、按会话分线程、算未读），可单测。

### 6.1 桌面

- **会话行徽标**（`SessionTabs.jsx` 的 `SessionItem`，`:83`，状态灯在 `:117`）：灯的右侧加一个小徽标
  - 数字：发给该会话、主人还没在页面上看过的消息数（`mark_messages_seen` 清零）；
  - `⇄`：该会话有「已送达、等回复」的对话；
  - 灰色 `⏸`：有排队中的消息（悬停显示原因：对方在忙 / 等权限 / 有人在打字）。
- **消息面板**：侧栏 SESSIONS 工具栏的信封图标（带总未读数，折叠侧栏时也保留消息入口），点开是右侧抽屉，不挤压终端区域（终端区变窄会触发 resize、连累其他观众，LESSONS_LEARNED「2026-11-05」）：
  - 默认按线程（`threadId`）列出：`workbox/api-server → gpubox1/train-rover`、首句、时间、状态标签（排队 / 已送达 / 已回复 / 投递失败 / 已过期）；
  - 展开线程是对话气泡，自动回复标「自动」；
  - 点会话名直接打开那个会话的终端；
  - 顶部筛选：只看某会话 / 只看等回复的 / 只看失败的。
- 点会话行的消息徽标或右键菜单「查看消息」，打开抽屉并筛到该会话。没有未读消息时仍可从菜单进入。
- 正常连接时侧栏不显示机器胶囊或连接提示；relay 断线时显示重连警示，恢复连接后消失。
- 投递失败、hop 超限不弹 `NoticeStack` 打扰人，只在面板里标红（agent 自己会从工具返回值里知道）。

### 6.2 手机

- `MobileSessionList.jsx` 的 `SessionRow`（`:233`）同样加未读数徽标。
- 会话 `⋯` 菜单加「消息」，用现有 `MobileSheet` 弹出底部抽屉，内容同桌面线程视图，第一期只读。
- 会话列表标题行的信封图标 + 总未读数进入全部线程列表；终端页先打开会话列表。顶部不显示消息按钮或连接状态点，断线时沿用底部重连提示。
- 点会话消息徽标也会打开该会话的消息记录，不打开终端。

### 6.3 群组发送

桌面消息抽屉与手机消息页共用收件人选择器，可选择一个会话、自己的置顶组或某台机器上的项目文件夹。relay 展开组成员后按主人身份判权。队列接收情况返回给发送人，线程中以用户名显示发送方。

---

## 7. 测试方案

全部用真实组件：真 relay 进程、真 daemon 进程、真 tmux、真 agent CLI；不用 mock / 假 ws。
现有 `tests/relay-machine.test.js` 那种「假 ws 对象」单测保留，但不计入本功能的验收。

### 7.1 环境隔离（照 LESSONS_LEARNED「2026-11-04 跑真 tmux 测试…」）

- 每台「模拟开发机」= 一个独立 `HARE_HOME` + 一个 daemon 进程 + 一个私有 tmux server：
  daemon 的 `PATH` 前面放 shim `exec <真 tmux> -L hare-e2e-<机器名> -f /dev/null "$@"`，私有 `-L` 不设 `TMUX_TMPDIR`。
  这样两台「机器」各自只扫到自己的会话，也不会加载 `~/.tmux.conf` 把用户的会话恢复一份。
- relay：`DB_PATH=<临时目录>/users.db node packages/server/index.js --port <随机端口>`，用 HTTP 接口建用户 alice / bob（虚构名，LESSONS_LEARNED「2026-10-23」）、发邀请码让两台机器 `join`。
- 测试结束按 PID 关 daemon、`tmux -L … kill-server`，不按名字杀进程。

### 7.2 第一层：协议与权限（确定性，不需要大模型）

| 用例 | 断言 |
|---|---|
| `msg whoami` 在 tmux 窗格里 / 不在 tmux 里 / 会话无主 | 返回正确 ref / `not_in_session` / `no_principal` |
| alice 的会话 `ls` | 只看到 alice 的；bob 共享给 alice 的出现；管理员主人的 agent 看不到 bob 的（`ownOnly`） |
| alice 的会话 `send` / `read` bob 的会话 | `denied`，且与「会话不存在」返回完全一致 |
| `send` 到 zsh 会话 | `undeliverable(not_agent)`，zsh 窗格里**没有**出现任何字符（`capture-pane` 前后对比） |
| `read` 一个打印了 `vamt_…`、`sk-ant-…`、私钥块、`AWS_SECRET_ACCESS_KEY=…` 的 shell 会话 | 返回体与 relay 日志里都只有 `[REDACTED:…]` |
| 两个会话在同一机器、主人不同 | 机器被标为共用账号，跨机 `ls` / `send` 被拒（带 `shared_account` 出路提示），本机允许；管理员打开「信任共用账号」后不重连即可跨机触达主人自己的 / 共享给主人的会话，别人的仍被拒；关回去立即恢复限制 |
| 目标会话改名后 `inbox` / 面板 | 消息跟到新 sessionId |
| 停止目标会话 | 排队消息变 `undeliverable(session_gone)` |
| relay 重启 | 收件箱从库里恢复；daemon 重连后排队消息重新下发 |
| 旧 daemon（检出上一版本到临时目录跑）作为目标 | `send` 立即 `unsupported_daemon` |
| 旧 relay | 新 daemon 的本机 socket 立即回 `unsupported` |
| 限流 / hop 上限 / 排队上限 | 第 21 条、第 7 跳、第 21 条排队分别被拒 |
| `wait` 超时、`wait` 中途发起机断线 | 返回 `timeout`；relay 挂起表被清空 |
| 源码断言 | `relay.js` 里 `browser.ws.send(` 仍只在 `_sendTo` 里出现；每个 `agent_*` 类型都在 `AGENT_POLICY` 里登记 |

### 7.3 第二层：三家真实 agent

在私有 tmux server 里起真实的 `claude`、`codex`、`opencode`，hooks 用 `--install-status-hooks` 装进临时 HOME / `CODEX_HOME`，
MCP 用 `--install-messaging` 注册。驱动规则：关掉更新检查（Codex `-c check_for_update_on_startup=false`、OpenCode `OPENCODE_DISABLE_AUTOUPDATE=1`），
**每次发键前先 `capture-pane` 确认界面**，不是预期界面就中止（LESSONS_LEARNED「2026-11-04 真实 CLI 的 E2E 驱动脚本…」）。

| 用例 | 断言 |
|---|---|
| A（claude）`hare_send` 给 B（codex）「回复 pong」，A `hare_wait` | B 的窗格出现 `<hare-message`；状态 `queued → delivered → replied`；A 拿到含 `pong` 的回复 |
| 同上，B 不显式回复 | 收到 `auto: true` 的回复，内容即 B 本轮最后一段回答 |
| B 正在跑长任务时发消息 | 状态停在 `queued(target_running)`；B 的 `Stop` 之后才送达，且只送一次 |
| B 停在权限确认框（不带 `--dangerously-skip-permissions` 起一个 claude，让它跑需要确认的命令） | 不投递；确认框没有被答复 |
| B 窗格在 copy-mode | 投递前被退出，文字完整到达 |
| dashboard 有人刚在 B 里打字 | 延后 10 秒投递 |
| 多行正文、含中文与引号 | 只提交一次，内容逐字一致 |
| 三家各当一次发送方、一次接收方 | 全部通过；OpenCode 作接收方时只验显式回复 |
| 前端 | 桌面与手机尺寸的两个真 Chrome（同一账号）：消息出现、未读数同步、点线程跳到终端 |

#### 7.3 实测记录（2026-11-20，workbox）

**环境**：Claude Code 2.1.329（Sonnet 5.5）、codex-cli 0.167.0（gpt-6-astra，reasoning low，`-s danger-full-access -a never`）、
OpenCode 1.19.5（DeepSeek V4）、tmux 3.7c、node 25.6。进程内真 relay + 真 daemon 子进程 + 私有 tmux（`-S` 独立 socket），
临时 HOME 里跑真 `--install-status-hooks` / `--install-messaging`，用户真实的 `~/.claude`、`~/.codex`、`~/.config/opencode` 一律没碰
（跑前后核对了 mtime 与 auth.json 的 sha256）。凭据只读：Claude 从钥匙串读 access token 经 `CLAUDE_CODE_OAUTH_TOKEN` 给临时进程
（不拷 refresh token，临时进程不可能轮换掉用户的登录态）；Codex / OpenCode 拷一份 auth.json。

**自动化**：`tests/messaging-real-agents.test.js`（环境搭建在 `tests/helpers/real-agents.js`），默认跳过，
`HARE_REAL_AGENT_E2E=1 env -u TMUX node --test tests/messaging-real-agents.test.js` 才跑；`HARE_REAL_AGENTS=claude,opencode` 只测几家，
`HARE_REAL_AGENT_KEEP=1` 留下临时目录排查（里面有凭据拷贝，看完手动删）。13 个用例，三家全开约 5 分钟；每家只做「只回复 pongN」这种极小任务。
只在认出界面时发键（Claude 的「信任此文件夹」框、权限确认框、`/mcp` 面板），认不出就带着抓屏失败。

| 验证项 | Claude Code | Codex | OpenCode |
|---|---|---|---|
| ① 括号粘贴 + 单独一次 Enter：只提交一次，多行中文 / 引号 / 反引号 / `$HOME` 逐字到达，输入框无残留 | ✅ 会话记录里该 id 只有 1 条用户消息，正文逐字包含（Claude 把粘贴包成 `<pasted_content>` 交给模型，原文不变）；80 行 / 1.1 万字节长文同样 1 次 | ✅ rollout 里 1 条 `response_item(role=user)`，逐字 | ✅ opencode.db 里 1 条用户消息，逐字；80 行长文 1 次 |
| ② 门控 running：对方在跑时排队，Stop 后才投 | ✅ B 停在 `queued(target_running)` 16 秒，A 的 Stop 后 0.0 秒投出；后台任务完成的通知轮也有 `UserPromptSubmit`（prompt 是 `<task-notification>`），同样算 running | ✅ 停 20 秒，Stop 后投出，只投一次 | ✅ 停 18 秒，Stop 后投出 |
| ② 门控 waiting：停在权限确认框时不投 | ✅ `--permission-mode default` 起的 claude 弹「Do you want to proceed?」时 phase=waiting，B 停在 `queued(target_waiting)`，5 秒后抓屏与之前逐字一致、文件没被建；人放行后 A 结束、B 才投 | 不适用（按约定 Codex 全权限运行，不弹审批） | 未测（同上，全放行配置） |
| ② copy-mode | ✅ 窗格在 copy-mode 顶部时投递，先退出 copy-mode，文字完整到达 | — | — |
| ③ hook 字段 | ✅ `Stop` 带 `last_assistant_message`（另挂一个记录 hook 抓到原始输入）；`UserPromptSubmit` 的 `prompt` 里带投递标记 | ✅ `Stop` 有 `last_assistant_message`：0.167.0 二进制内嵌的 `stop.command.input` schema 里是 `NullableString`，实测自动回复拿到 `pong-x1` | ❌ 插件只报 `session.status`，没有 prompt 与本轮回答 → 第一期只能显式回复（设计如此，见下方修复 1） |
| ③ 回复回到发送方 | ✅ 自动回复（`auto: true`）；显式 `hare_reply` 与 Bash 里 `hare msg reply` 都通，显式优先、随后的 Stop 不再多出自动回复 | ✅ 自动回复；显式 `hare_reply` | ✅ 显式 `hare_reply` |
| ④ MCP 注册与调用 | ✅ `claude mcp list`：`✔ Connected`；`/mcp` 面板 `hare  7 tools` | ✅ `codex mcp list`：enabled；`/mcp`：`hare: connected (7 tools)` | ✅ `opencode mcp list`：connected；侧栏 `hare Connected` |
| ④ 作发送方（`hare_send` + `hare_wait`） | ✅ claude → codex、claude → opencode | ✅ codex → claude（探索阶段通过；自动化那次撞上 Codex 后端 429，见下） | ✅ opencode → claude |

自动化跑的结果：三家全开 13 个用例 11 过、2 败 —— 一个是用例自己的提示词有歧义（「只回复 pong-copy（中文“引号”）」，模型连括号一起回了，已改断言重跑通过），
一个是 codex → claude 时 **Codex 后端返回 429 Too Many Requests**（Codex 日志 `stream disconnected - retrying sampling request (1/5 in 481s)`，
TUI 只显示 `Working (2m…)`；账号当时周额度只剩 12%），不是投递问题。用例超时时现在会附上「Codex 后端限流」这一条（读临时 `CODEX_HOME` 里 Codex 自己的日志库）。
限流解除前又重跑了一次 codex → claude，Codex 首轮就被 429 卡住，报错里如实带出了限流原因；为了不再消耗额度，没有继续重试。

**发现并修复**：

1. **对 OpenCode 承诺了不存在的自动回复**：投递正文固定写「不显式回复的话，本轮最后一段回答会自动回给对方」，但 OpenCode 的插件没有本轮回答，
   对方 agent 信了这句话就不回，发送方的 `wait` 只能等到超时。修法：`protocol.supportsAutoReply(agent)`（OpenCode 为否），
   `delivery.js` 按 hook 报的 agent 选措辞，OpenCode 收到的是「这个会话的回答不会自动回给对方，对方在等回复，请显式回复」。
   测试：`tests/messaging-units.test.js`（措辞）、`tests/messaging-delivery.test.js`（真 tmux + line-agent，hook 报 opencode / claude 各投一次），
   真 OpenCode 用例里也断言了收到的正文。

**实测确认、没改代码的结论**：

- `paste-buffer -p` + 单独一次 `send-keys Enter` 在三家都只提交一次，第 9 节「不通过就改成结束标记与回车同一次写入」的退路用不上。
- 一个**刚启动、还没做过一轮**的 agent 没有任何 hook 记录（phase `unknown`），消息排队（`no_hook`）到它第一次 Stop 才投。
- hook 状态会落盘（`<HARE_HOME>/hook-states.json`，`lib/hook-state-store.mts`）：daemon 重启后，之前报过 idle 的会话仍然是 idle，
  发给它的消息 / 派活照常能投。从前这份状态只在内存里，daemon 一重启，所有空闲着的 agent 会话都退回 `no_hook`，
  消息一直排队到有人去那个会话里说话为止（空闲的 agent 不会自己再发 hook 事件）。
- 「窗格里是不是 shell」不能只看 tmux 的 `pane_current_command`：Hare 用 `bash -l -c '…; claude …'` 起 agent，Linux 上 tmux 报的是
  前台进程组的组长，也就是外面那层 bash（macOS 的 tmux 报的是 claude）。报的是 shell 时要按进程组再看里面实际在跑什么
  （`lib/terminal/proc.mts` 的 `foregroundCommands`），否则 Linux 开发机上 Hare 起的每个 agent 会话都会被判成 `not_agent`。
  Claude 启动时有 `SessionStart`（实测 `source: "startup"`），但它和「信任此文件夹」框、输入框就绪的先后没测清，
  拿它当 idle 有往对话框里粘贴的风险，第一期不改（如要改，先实测这个时序）；
  自动化用例用命令行参数给首轮 prompt（不往 TUI 里打字）让 agent 先报一次 idle。
- Claude Code 2.1.329 不带参数启动时是 **auto mode**（分类器自动放行），不会弹权限框；要测 waiting 得 `--permission-mode default`。
  它还会拦下单独的 `sleep N`（提示改用后台或循环），长任务用例用 `for i in $(seq 1 15); do …; sleep 1; done`。
- workbox 是从仓库直接跑 `node bin/cli.js`，**PATH 上没有 `hare` 命令**，投递正文里的 `hare msg reply` 在这台机器上跑不了；
  三家都装了 MCP，实测 agent 都改用 `hare_reply`。npm 全局安装的机器上命令行这条路也通（自动化用例在临时 PATH 里放了同名 shim 验证）。
- Codex 的 hook 信任键是规范路径：HOME 里带 `//` 或经过 `/var → /private/var` 软链时，app-server 写的信任与 TUI 算的对不上，
  启动弹「Hooks need review」。真实 HOME 是规范路径不受影响；测试的临时根目录取 realpath。

**未验证**：dashboard 人工输入 10 秒窗口与多条合并投递（daemon 逻辑，与 TUI 无关，已由 `messaging-delivery.test.js` 在真 tmux 上覆盖）；
Codex / OpenCode 的 waiting（按约定全权限 / 全放行运行，不弹审批）；Codex 长文粘贴与自动化里的 codex → claude（后端 429，探索阶段 codex → claude 已手工跑通）；
前端两个真 Chrome（不在本次范围，另一个代理在改前端）。

### 7.4 单元测试（真模块）

`redact.js` 规则表、ref 解析、`phase` 计算、tmux 名 ↔ sessionId 换算、`session-messages.js`（真 sql.js 临时库：保留期清理、改名迁移、批量删除只落一次盘）、
`session-messages.js` 前端归并与未读计算（vitest）。

---

## 8. 分期

### 第一期：最小但完整可用

目标：在用户自己的机器群上，任意两个 agent 会话之间能「找到 → 发 → 看 → 拿回复」，且不会打错字、不会越权。

| 模块 | 内容 |
|---|---|
| `lib/messaging/protocol.js` | 消息类型名、限长、ref 解析与格式化、错误码 |
| `lib/messaging/identity.js` | 解析调用方窗格 / 会话（`$TMUX_PANE` → 父进程链兜底），与 `getTmuxSessions` 共用换算函数 |
| `lib/messaging/socket-path.js` | 本机 socket 路径（含超长退路） |
| `lib/messaging/client.js` | 本机 socket 客户端 |
| `lib/messaging/cli.js` + `bin/cli.js` 的 `msg` 分支 | 7 个子命令（照 `args[0] === 'join'` 的写法，`bin/cli.js:280`） |
| `lib/messaging/mcp-server.js` + `bin/hare-mcp.js` | 7 个工具，官方 MCP SDK |
| `lib/messaging/daemon-endpoint.js` | daemon 里的 socket 服务、requestId 配对、`relay_hello` 能力判定 |
| `lib/messaging/delivery.js` | 门控 + 括号粘贴；排队；`msg_*` 回执 |
| `lib/messaging/capture.js`、`redact.js` | 读输出与脱敏 |
| `lib/ws-client.js` | `phase`、`tmuxPane`、人工输入时间戳、新消息类型的字段校验与分发 |
| `hooks/status.js`、`lib/daemon.js` | 补传 `tmuxPane` / `inboundMessageId` / `last_assistant_message`；自动回复 |
| `lib/agent-hooks.js` 旁新增 `lib/messaging/install.js` | `--install-messaging`：三家 MCP 注册与卸载 |
| `packages/server/session-messages.js` | 收件箱台账、审计、保留期清理 |
| `packages/server/relay.js` | `AGENT_POLICY`、代理身份、挂起请求表、`PROJECTIONS` / `VISIBILITY` 新条目、改名 / 停止 / 删除三处接线、共用账号机器判定 |
| `packages/server/auth.js` | 用户名 → 角色的同步缓存 |
| `packages/server/machine-tokens.js` | 可选 `defaultOwner`（若第 11 节拍板采用） |
| 前端 | `session-messages.js`、消息抽屉、会话行徽标（桌面 + 手机）、手机只读线程页 |
| 文档 | 待实现清单新增「会话间消息」一节（只写第二、三期，现在在 [roadmap.md](roadmap.md)）；`CLAUDE.md` 部署清单补 `session-messages.js` |

第一期**不做**：hook 注入、`asyncRewake`、OpenCode 插件注入、群组别名、人从页面发消息、当前工具显示。

### 第二期：减少粘贴 + 群组

- Claude：`PostToolUse` 注入、`Stop` 续跑、`asyncRewake` 空闲唤醒；Codex：`Stop` 续跑；OpenCode：插件 `session.prompt`（第 3.5 节）。
- 用户自定义命名组与当前工具显示。

### 第三期：迈向 superagent

- Claude Code channels 出预览后作为 Claude 的首选投递通道（MCP 服务加 `claude/channel` 能力即可，核心不变）。
- 负载感知：`ls` 增加机器负载与各会话忙闲统计，供上层编排挑「最闲的会话 / 机器」。

---

## 9. 风险

| 风险 | 说明 | 应对 |
|---|---|---|
| 提示注入顺着消息扩散 | 一个读了恶意网页的 agent 可以给同主人的其他会话发指令，对方当成用户 prompt 执行 | 正文包在 `<hare-message>` 里、注明来源是另一个 agent；agent 按 `ownOnly` 判权，触达面不超过主人自己的会话；hop 上限 6、限流；面板里所有往来对主人可见可查 |
| 粘贴撞上人的草稿 / 非预期界面 | 门控靠 hook 状态，Claude 按 Esc 不发任何事件（LESSONS_LEARNED「2026-11-04 状态灯不准」），`phase` 可能滞后 | 只在明确的 `idle` 事件后投递；静默熄灭的算 `unknown` 不投；人工输入 10 秒窗口；第二期用 hook 注入取代大部分粘贴 |
| `paste-buffer -p` + 回车在某家 TUI 上提交两次或不提交 | 与 11-05 实测的写法形式不同 | 第 7.3 节逐家实测，不通过的那家改用「结束标记与回车同一次写入」 |
| 共用 Unix 账号可冒充 | 第 4.2 节 | 默认共用账号机器限制为只能触达本机，被拒时提示出路；文档建议一人一账号一 daemon。管理员可对互相信任的机器打开「信任共用账号」去掉这条限制（仍按主人 `ownOnly` 判权），代价是同机用户的 agent 能冒充彼此、触达对方在其他机器上的会话 —— 面板上写明风险、打开前确认，默认关 |
| 两个 agent 互等 / 互相回复死循环 | A wait B、B wait A；或礼貌性来回 | hop 上限；`wait` 有超时；自动回复不会再触发自动回复（`auto` 回复的 `expectReply` 恒为 false） |
| Codex 60 秒工具超时 | 长 `wait` 被 Codex 杀掉 | MCP 入口 `wait` 上限 50s，返回 `timeout` 让 agent 再调；安装时可在 `tool_timeout_sec` 调大 |
| OpenCode 配置 / 插件 API 变动快 | 文档结构与本机已装版本可能不同 | 注册一律走 `opencode mcp add`；插件注入放第二期，先核对本机版本 |
| sessionId 变化 | 改名、恢复会话后 id 变 | 消息表接改名迁移；线程按 `threadId` 而不是 sessionId 串 |
| relay 单点 | relay 挂了消息不可用 | 收件箱落库，重启后恢复；本机 socket 立即报 `relay_unavailable`，不静默挂起 |
| daemon 事件循环被拖住 | capture / tmux 调用是 `spawnSync` | 复用 `runTmux` 的 5 秒超时（`lib/pty-manager.js:24-30`）；`read_output` 行数上限 400 |

---

## 10. 参考

- Claude Code hooks（`UserPromptSubmit` / `Stop` 决策控制、`additionalContext`、`async` / `asyncRewake`）：https://code.claude.com/docs/en/hooks
- Claude Code MCP（`claude mcp add`、作用域、`MCP_TOOL_TIMEOUT`、`list_changed`）：https://code.claude.com/docs/en/mcp
- Claude Code channels（研究预览）：https://code.claude.com/docs/en/channels 、https://code.claude.com/docs/en/channels-reference
- Codex MCP（`[mcp_servers.<name>]`、`env_vars`、`tool_timeout_sec`）：https://learn.chatgpt.com/docs/extend/mcp?surface=cli
- Codex hooks（事件表、`Stop` 的 `decision:"block"` 续跑、后台 hook 不开新一轮、信任）：https://learn.chatgpt.com/docs/hooks
- OpenCode MCP 服务配置：https://opencode.ai/docs/mcp-servers/
- OpenCode 插件服务端 API（`ctx.session.prompt`、`context` 钩子）：https://opencode.ai/docs/build/plugins/server/
- MCP 官方 TypeScript SDK：https://www.npmjs.com/package/@modelcontextprotocol/sdk


---

## 11. 已拍板（2026-11-20 用户确认）

1. **无主会话发起请求算谁**：采用方案 a —— 每台机器配 `defaultOwner`（`machine-tokens.js` 台账字段），无主会话按它认定身份；未配置 `defaultOwner` 的机器上，无主会话的请求拒绝（`no_owner`），提示去配置或认领。
2. **第一期空闲投递接受往 tmux 粘贴**：按第 3.3 节带门控的括号粘贴实现。
3. **保留期：不落盘、不留审计**（用户原话「不用保留，让 agent 自己看就行」）。覆盖第 4.5 节：
   - 消息只存在 relay **内存**里，不建 `session_messages` / `session_message_audit` 表，不写 `users.db`。
   - 消息到终态（已回复 / 已被收件方读过且无需回复 / 投递失败）并被发送方取走结果后即删除；兜底上限：每条在内存里最多留 24 小时、每会话最多 200 条（超出丢最旧的），防止内存涨。
   - relay 重启后未送达的消息丢失，发送方 `wait` 拿到 `unknown` —— 可接受。
   - 读到的输出照旧只透传不存。

## 在会话里处理本地文档批注

### 给当前会话展示看板或文档

用户让 agent 打开看板、报告或文档，或者 agent 刚生成要给用户看的文件时，调用 `hare_show({ target, title? })`。会话里的 shell 工具也能执行同样的操作。

```sh
hare show reports/ --title '每周报告'
hare show ./notes.md --json
```

两种入口均经本机消息 socket，由 daemon 按会话工具相同的规则确认调用方。文件相对于调用进程的当前目录解析；daemon 先核对文件、类型和访问权限。CLI 和 MCP 结果中的 `displayed` 表示有前台浏览器确认展示，未收到展示确认时结果表示已记下。同时在前台看这个会话的浏览器都会收到展示。用户打开内容或关闭手机提示后，relay 会为这个账号记下已读状态，其他设备再进入时可从「最近展示」找回。共享用户的已读状态彼此独立。已有看板随文件变化刷新，无需再次调用。支持的文件和网页见[项目文档面板](project-docs.md#12-从会话直接展示)。

### 回复批注

「交给 agent」通过现有消息队列投递。消息中的命令可直接在该会话的 shell 工具中运行。可以只回复，也可以修改文件后回复变更说明。用 `hare annotations` 处理线程，`--machine` 指文档所在的开发机。调用方身份由本机 daemon 的消息 socket 和当前 tmux / zmx 会话确定，沿用会话归属和共用账号的跨机限制。

```sh
hare annotations list --machine workbox --path /home/alice/project/README.md
hare annotations read --machine workbox --path /home/alice/project/README.md --thread "$thread"
hare annotations reply --machine workbox --path /home/alice/project/README.md --thread "$thread" -m '已补充验收日期。'
hare annotations resolve --machine workbox --path /home/alice/project/README.md --thread "$thread"
```

`list` 只列未解决的线程。将返回的线程 id 或投递消息里的 id 赋给 `thread`。回复也可从标准输入读取；加 `--json` 可取得结构化结果。正在查看同一文件的页面会立即收到更新。

## 输入框技能菜单

桌面和手机的终端输入框中，在行首或空白后输入 `/` 可打开菜单。继续输入可按名称、说明或 Hare 工具名过滤，中英文均可查找 Hare 操作。用上下方向键移动，回车、Tab 或点按选择。Esc 关闭菜单并保留草稿。

- **Hare 互通与编排**包括会话间消息、提问、任务、调度、迁移和文档批注。选择后会在光标处插入含 MCP 工具和等价 CLI 的指令。选好目标并填写方括号里的参数，按回车交给当前 agent 执行。
- **选择目标**时，`@` 列出当前账号可见且发起方 agent 能触达的在线会话，按开发机和会话共同寻址。机器占位 `#` 列出可选开发机。共用账号机器的跨机范围沿用 agent 协议规则。
- **当前 agent** 的命令来自该会话的 harness，开发机在菜单打开时读取用户目录和会话项目目录，再合并对应的内置命令。原生斜杠命令按 `/名字 ` 插入，Codex 文件技能按 `$名字 ` 插入，Gemini 文件技能插入调用 `activate_skill` 的指令。可继续补参数，回车原样发送。工具条的 `/clear` 和 `/compact` 保留先打断再发送的行为。
- **Shell 会话**中的 Hare 操作显示为禁用，并隐藏 agent 命令组。旧 daemon 缺少 `agent-skills/1` 时，在 agent 命令组显示升级提示，Hare 互通和编排仍可使用。
