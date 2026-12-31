# 会话间消息

> 一个 zmx 会话里的 agent（Claude Code / Codex / OpenCode，或普通 shell 里的脚本）能找到别的会话、看它在干什么、
> 给它发一句话、收到它的回复，也能新开一个会话把一件事交给它。
> 每个 zmx 会话对应一个终端，投递和抓屏直接走会话的 unix socket（`lib/terminal/zmx-line.mts`）。名称、socket 目录和会话恢复见[终端与恢复](terminal-backends.md)。

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 形态 | **一个核心 + 两个入口**：`lib/messaging/` 核心模块；入口一是命令行 `hare msg …`（任何 shell 都能用），入口二是 stdio MCP 服务（Claude Code / Codex / OpenCode 三家都按官方方式注册）。两者都只是同一个本机客户端的薄壳。 |
| 链路 | agent → 本机 unix socket → **本机 daemon**（已有的 ws-client 长连接）→ relay（鉴权 + 排队 + 路由）→ 目标机 daemon → 目标 zmx 会话。不新开端口、不让 agent 直连 relay。 |
| 投递 | 消息先在 relay 里排队，「何时送进对方 agent」由目标机 daemon 按对方状态决定：对方 agent **空闲**时往它所在的窗格做**带门控的括号粘贴**；忙、等权限、是普通 shell、有人正在打字时不送，继续排队。 |
| 回复 | 显式回复（`msg reply` / `hare_reply`）+ **自动回复**：Claude / Codex 的 `Stop` hook 自带 `last_assistant_message`，消费了这条消息的那一轮结束时，最后一段回答自动作为回复粘回发送方。发送方不用等，也没有收件箱要查。 |
| 身份 | 开发机由机器 token 认证（relay 台账决定 machineId）；调用方会话由本机解析出的 zmx 会话认定；**代理身份 = 该会话在 relay 归属台账里的主人**，且一律按「隐藏他人会话」（`ownOnly`）语义判权 —— 管理员的 agent 也碰不到别人的会话。 |
| 隐私 | 发 / 读都过 `session-owners.canAccess` 这一个真源；读输出在**源机器上**脱敏后才离开机器。消息和输出都不落盘。 |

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
| Hare 会话名 | `cc-<id>` 或手动名 | zmx 的 `hare.name` 标签存储面板名称，原生 socket 名在改名后保持不变 |
| Dashboard 的 sessionId | 去掉 `cc-` 前缀的 Hare 会话名 | `lib/terminal/zmx-backend.mts` 的 `listSessions` 生成条目，relay 按该 ID 存储归属、置顶和共享 |
| agent 自己的 session_id | Claude / Codex 的 UUID、OpenCode 的 sessionID | hook stdin 里的 `session_id`；与 dashboard id 不同域（LESSONS_LEARNED「2026-06-04 hook 红绿灯的 sessionId 匹配 bug」） |

`hooks/status.js` 按调用进程的祖先与 zmx 会话首进程匹配，并识别 Hare 目录内的 `ZMX_SESSION`。`updateHookState` 将对话 ID、面板名称与去前缀的名称关联。
本设计沿用：**对外寻址只用 `machineId + dashboard sessionId`**，agent 侧 UUID 只在 hook 关联时出现。
改名会改变 Dashboard sessionId。任何以它为键的新表都要处理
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
- 状态 hook 只为能定位到 Hare zmx 会话的 agent 上报。

### 1.4 往终端送入多行正文

`lib/terminal/zmx-backend.mts` 的 `paste` 读取目标终端模式，将正文的换行转换为回车。应用启用括号粘贴时，正文包在粘贴起止标记内，提交回车紧跟结束标记。所有字节一次写进会话的 socket。写入前一刻再过一遍门控：查会话的时候 agent 忙起来了、有人开始打字，就不投。

- 驱动真实 TUI 不能盲发按键（LESSONS_LEARNED「2026-11-04 真实 CLI 的 E2E 驱动脚本按回车触发了升级」）。

### 1.5 归属、共享、管理员

- `canAccess`（`packages/server/session-owners.js:123-132`、`:230-232`）：管理员见全部；开 `ownOnly` 后退化为「自己的 + 无主的」；
  普通用户只见自己的；被共享的人（`session_shares`）同样可访问。
- 管理共享只有主人或管理员（`:175-177`；HTTP 接口 `packages/server/index.js:230-274`）。
- 共享是「一起看、一起敲」：停掉进程（`stop_terminal`）只有主人或管理员能做（`canControl`，
  管理员开着 `ownOnly` 时同样不能停别人的），被共享的人发了也被 relay 拒绝（`relay.js` 的 `ownerOnly`）。
- 会话改名时归属与共享名单以旧名的完整状态**替换**新名：一个共享过的会话退出后，另一个会话改成它的名字，
  旧收件人不会因此看见新会话（`renameSession`）。
- 无主会话（手动建的 zmx 会话从没经 dashboard 打开过）只对管理员可见；批量认领接口 `POST /api/session-owners/claim-all`（`index.js:206-228`）。
- 开发机身份：台账 token 绑定 machineId，客户端自报的 `x-machine-id` 不作数（`relay.js:162-179`）。

---

## 2. 形态：命令行与 MCP 共用一个核心

### 2.1 三种形态对比

| | 只做 MCP | 只做命令行 | **核心 + 两个入口（推荐）** |
|---|---|---|---|
| 谁能用 | 注册了 MCP 的 agent | 任何能跑 shell 的东西（agent 的 Bash 工具、脚本、人） | 两者 |
| 发现性 | 好：工具名 + JSON Schema 自带说明，agent 不必读文档 | 差：agent 得知道有这个命令（靠 `--help` 或注入一段说明） | 好 |
| 结构化 | 参数 / 返回都是 JSON | 要约定 `--json` 输出 | 同一份 JSON |
| 普通 shell 会话 | 用不了 | 能用 | 能用 |
| 维护 | 一份 | 一份 | 一份核心，两个入口各 < 150 行 |

推荐理由：用户的方向是「多 agent、跨平台」，今天三家 agent 都支持 MCP，但明天接进来的可能是一个没有 MCP 的脚本或新 agent；
命令行是最低公分母，MCP 是体验更好的上层。两个入口都只做「解析参数 → 调核心 → 打印 JSON」，
鉴权、限流、投递全在 daemon 和 relay，入口里**没有任何判定逻辑**，所以不会两套各写各的。

### 2.2 各家 MCP 的官方注册方式（已查文档）

| agent | 官方注册方式 | 要点 |
|---|---|---|
| Claude Code | `claude mcp add --transport stdio --scope user hare -- node <repo>/bin/hare-mcp.js`，写入 `~/.claude.json`（[MCP 文档](https://code.claude.com/docs/en/mcp)） | `--` 之后原样传给服务；`--env` 要放在服务名之前且中间隔一个别的选项。工具超时由 `MCP_TOOL_TIMEOUT` 或服务级 `timeout` 控制 |
| Codex | `~/.codex/config.toml` 的 `[mcp_servers.hare]`：`command`、`args`、`env_vars`、`tool_timeout_sec`（默认 60）、`startup_timeout_sec`（默认 10）；CLI 为 `codex mcp add <name> -- <command>`（[Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)） | `env_vars` 是「允许并转发」的环境变量名单 —— 说明 Codex 不会把父进程环境整个透传，**`ZMX_DIR`、`ZMX_SESSION` 要显式列进去**。写配置走已在用的 `codex app-server` `config/batchWrite`（`lib/agent-hooks.js:140-147`），不手改 TOML |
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
页面上显示着 agent 里的名字时多带 `"title"`（[会话标题](session-folders.md#会话标题session-titles)），只给人看，寻址仍用 `ref`。只有声明了 `titles/1` 的 daemon 收得到。
找不到身份（不在 Hare 的 zmx 会话里、会话无主且没配默认主人）时返回 `{ "error": "not_in_session" | "no_principal", "hint": "…" }`。
调用方所在机器被限制为只能触达本机时（共用账号且管理员没有信任它，第 4.2 节）多带 `"sharedAccount": true` 与 `"sharedAccountHint": "…"`（出路提示），`ls` 的返回同样带这两个字段；不受限时 `whoami` 回 `"sharedAccount": false`，`ls` 不带。

#### ② `hare_list_sessions` / `msg ls`
| 参数 | 类型 | 说明 |
|---|---|---|
| `machine` | string? | 只看某台机器 |
| `agent` | `claude\|codex\|opencode\|shell`? | 按 agent 过滤 |
| `phase` | `running\|idle\|waiting\|unknown`? | 按状态过滤 |
| `query` | string? | 会话名 / 标题 / 目录子串 |
| `limit` | int? | 默认 50，上限 200 |

返回（只含调用方代理身份 `canAccess` 的会话，第 4 节）：
```json
{ "sessions": [{
    "ref": "gpubox1/train-rover", "machineId": "gpubox1", "sessionId": "train-rover",
    "agent": "codex", "phase": "running", "isRunning": true,
    "cwd": "/home/sam/data/rover", "lastActivityAt": 1763520000000,
    "self": false, "machineOnline": true }],
  "machines": [{ "machineId": "gpubox1", "online": true, "messaging": true }] }
```
会话在页面上显示着标题时，这一项多带 `title`，规则同 `whoami`。
`phase` 是新字段（第 3.2 节），`agent` 复用 `inferActiveSessionTool`（`lib/ws-client.js:138-153`）+ hook 证据。
「当前在调用哪个工具」（`PreToolUse` 的 `tool_name`）不给：把它塞进 `active_sessions` 会让整机列表每次工具调用都重推一次。

#### ③ `hare_send` / `msg send <ref…> -m <text>`（或从 stdin 读正文）
| 参数 | 类型 | 说明 |
|---|---|---|
| `to` | string[] | 1–10 个会话地址。逐个判权、去重。 |
| `text` | string | ≤ 8000 字（Claude hook 注入单段上限 10000 字，留余量，见 [hooks 文档](https://code.claude.com/docs/en/hooks)） |
| `expectReply` | bool? | 默认 true；false 时不做自动回复关联 |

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
`text` 取自会话的回滚历史，按终端记录的行返回，保留屏幕折行。目标机在发送前脱敏（第 4.4 节）。

#### ⑤ `hare_reply` / `msg reply <id> -m <text>`
回复一条**发给自己的**消息，粘回原发送方，并把原消息置为 `replied`。原发送方已经不在、或者收不了消息时立即报错。

#### ⑥ `hare_spawn` / `msg spawn <会话名> -m <要做的事>`
新开一个会话，把一件事交给它。参数：

| 参数 | 说明 |
|---|---|
| `name` | 会话名，写它做什么，例如「登录页修复」；重名时自动加后缀，返回里是最后用上的地址 |
| `text` | 要做的事。作为调用方发的消息，随启动命令交给 agent（`claude <正文>`、`codex <正文>`、`opencode --prompt <正文>`），一启动就开始做；它的回答粘回调用方 |
| `machine`、`cwd` | 默认和调用方同一台机器、同一个目录；别的机器只能是主人自己的 |
| `agent` | `claude` / `codex` / `opencode`，默认用主人在设置里选的那家 |

新会话归调用方的主人，放进调用方所在的项目文件夹，列表里标着「会话开的」。同时最多几个由主人在「设置」里定，0 表示不许开。
正文因此是那个进程的启动参数，同一台机器的其他用户用 `ps` 看得到，不要把密码写进去。
开发机的 daemon 要声明 `spawn/3`；更旧的不能新开会话，更新 hare 后就可以。

其余工具另有文档：`hare_project`（[项目页](project-page.md)）、`hare_show` 和 `hare_docs`（[项目文档](project-docs.md)）、`hare_annotation`（见下）、`hare_migrate`（[跨机迁移](machine-load-and-migration.md)）。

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
- `hop`：回复的 hop = 原消息 hop + 1，上限 6，超过拒发（防两个 agent 互相客气地无限来回）；由 `hare_spawn` 交代的话也接着数。
- 限流：每个发送会话 20 条/分钟；每个目标会话排队上限 20 条。
- 从页面发的消息（项目页的「交给会话」「按这份做」「让会话更新现状」、文档批注）没有发送会话，`from` 为 null，`fromUser` 是用户名，不等回复。页面给每次发送带一个 `id`：答复没送到时浏览器会自己把请求再发一遍，relay 认得最近 200 个 `id`，只发一次。

---

## 3. 投递机制

### 3.1 两条路的比较

| | A. 直接往 zmx 会话输入（现在用的） | B. 用 hook 在合适时机注入 |
|---|---|---|
| 覆盖面 | 三家 agent 都能用，idle 时立刻生效 | 依赖各家 hook 能力，参差不齐（下表） |
| 对方忙 | 文字会进输入框或被当成排队消息，行为因 agent 而异，**不可靠** | 正合适：Claude `PostToolUse` 的 `additionalContext` 放在工具结果旁；Claude / Codex 的 `Stop` 用 `decision:"block"` 让它接着干 |
| 对方在等权限确认 | **危险**：字符会被当成对确认框的回答 | 不会误答 |
| 普通 shell | **危险**：文字成了命令被执行 | 无 hook，送不进去（这是对的） |
| 人在打字 | 可能与草稿拼在一起，按最近人工输入时间延后 | 不受影响 |
| 对方 idle 时能否唤醒 | 能 | Claude 只有 `asyncRewake`（exit 2 立即唤醒，见下）；Codex 明确「后台 hook 结束不会开新一轮」；OpenCode 走插件 API |
| 可见性 | 用户在终端里能看到这条 prompt，像人发的一样 | 注入的上下文在 Claude 里不作为聊天消息显示，用户不易察觉 |

各家 hook 的能力（均查自官方文档）：

| | Claude Code（[hooks](https://code.claude.com/docs/en/hooks)） | Codex（[hooks](https://learn.chatgpt.com/docs/hooks)） | OpenCode（[插件服务端 API](https://opencode.ai/docs/build/plugins/server/)） |
|---|---|---|---|
| 下一次用户提问时带上 | `UserPromptSubmit` 输出 `hookSpecificOutput.additionalContext`（或纯文本 stdout），作为 system reminder 放在提问旁 | `UserPromptSubmit` 的 `additionalContext` 作为额外 developer context | `context` 钩子可在请求发出前改系统指令 / 消息 |
| 忙的时候插进去 | `PostToolUse` 的 `additionalContext` 放在工具结果旁；同步 hook 有 10 秒上限 | 本次查阅的 hooks 文档里没看到 `PostToolUse` 注入上下文的说明，**不依赖** | `session.prompt` 的 `delivery` 默认 `"steer"`，另有 `"queue"` |
| 本轮结束时接着干 | `Stop` 返回 `decision:"block"` + `reason`（告诉 Claude 为何继续），或 `additionalContext`；输入带 `stop_hook_active`，连续续跑上限 8 次 | `Stop` 返回 `decision:"block"` + `reason`，「自动创建一条以 reason 为内容的续跑 prompt」；输入带 `stop_hook_active` | — |
| 空闲时唤醒 | `asyncRewake: true` 的 hook 以 exit 2 退出时「立即唤醒 Claude，即使会话空闲」；stderr（或 stdout）作为 system reminder；**仍受 `timeout` 约束** | 无：「Finishing a background hook doesn't start a new turn」 | `ctx.session.prompt({ sessionID, text })` 往已有会话送一条，文档未说明空闲时的行为，需实测 |
| 拿到本轮回答 | `Stop` 输入 `last_assistant_message` | `Stop` 输入 `last_assistant_message`（`string | null`；codex-cli 0.167.0 内嵌的 hook 输入 schema `stop.command.input` 里有，2026-11-20 真机实测自动回复可用，见 7.3 实测记录） | 未查到等价字段，不做自动回复 |

另有 Claude Code 的 [channels](https://code.claude.com/docs/en/channels-reference)：MCP 服务声明
`experimental['claude/channel']` 后用 `notifications/claude/channel` 往**正在跑的会话**推消息，是最贴切的官方机制。
但它目前是研究预览：自定义 channel 不在白名单里，必须用 `--dangerously-load-development-channels server:<name>` 启动，
并且启动时会弹**全屏确认框**（无人值守的会话没法点），`.mcp.json` 里有也不够、必须在命令行点名。所以没有用它。

### 3.2 投递器按对方状态决定

**消息先在 relay 里排队，再由目标机 daemon 的投递器决定何时送达。** 发送方永远立即拿到 `id` 和当前状态，不被对方的忙闲阻塞。

投递器需要比「红/绿灯」更细的状态，新增 `phase`（daemon 内存，随 `active_sessions` 下发）：

| phase | 判据（已有 hook 事件，`status.js` 补传几个字段） |
|---|---|
| `running` | 最近事件是 `UserPromptSubmit` 或工具心跳 |
| `idle` | 最近事件是 `Stop` / `StopFailure` / `Interrupt`，或 `Notification` 的 `idle_prompt`。Claude Code 被 Esc 打断时不触发 hook，daemon 每 2.5 秒看一次还没空闲的 Claude 会话：对话记录的末尾是它写的「Request interrupted by user」时，补一个 `Interrupt`（`lib/claude-interrupt.mts`）。在权限确认框上按 Esc 同理 |
| `waiting` | 最近事件是 `PermissionRequest`，或 `Notification` 的 `permission_prompt` / `elicitation_dialog` |
| `unknown` | 从没收到过该会话的 hook 事件（普通 shell、没装 hook 的 agent），或 `running` 被「窗格静默 15s」熄灭：进程崩溃、卡在某个界面，或刚发出就按了 Esc（Claude 把原话退回输入框，不写打断记录，投递会和那句话拼在一起）。**不当成 idle** |

`hooks/status.js` 的改动（都在 worker 里，不影响「绝不阻塞 agent」）：
- 字段 `tmuxPane` 的值为 `zmx:<socket-name>`，改名后也能定位原终端。
- `UserPromptSubmit` 时若 `prompt` 里有投递标记 `<hare-message id="m_…">`，带上 `inboundMessageId`：精确知道「哪一轮在处理哪条消息」。
- `Stop` 时带上 `last_assistant_message` 的前 8000 字（只写进 0700 的 IPC 目录，daemon 决定要不要用）。

### 3.3 带门控的空闲粘贴（三家通用）

目标机 daemon 收到 `msg_deliver` 后，**同时满足**以下条件才投递，否则保持 `queued`，在下一次状态变化时重试：

1. 目标会话 `phase === 'idle'`，且该会话有 hook 记录（证明窗格里是 agent）。`unknown` / `waiting` / `running` 一律不投。
2. 目标终端存在，前台正在运行 agent。daemon 查询前台进程组，检查登录 shell 包装器里面实际运行的程序。
3. 最近 10 秒内没有人从 dashboard 往这个会话打字（ws-client 在 `pty_input` 分支记录时间戳，`lib/ws-client.js:680-682`）—— 避免和人的草稿拼成一条。
4. 同一会话一次只投一条，投完等它进入 `running` 再考虑下一条；多条积压时合并成一次投递（正文里逐条列出）。

目标机确认门控条件后把正文粘贴到目标 zmx 会话。成功时回 `msg_delivered{via:'zmx'}`。终端读取或投递失败时回 `msg_deferred{reason}`，消息继续排队。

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
  同一会话随后的 `Stop` 带着 `last_assistant_message` → 脱敏后以 `msg_auto_reply{messageId, text}` 发给 relay，relay 生成一条 `auto: true` 的回复消息。
- 只有「一轮里处理了投递消息」时才采集 `last_assistant_message`，平时的回答不离开机器。
- 显式回复优先：同一条消息若已显式回复，自动回复丢弃。
- OpenCode 没有 `Stop`/`last_assistant_message`，只能显式回复或由发送方 `read_output` 查看。

### 3.6 回信推送

回信也走 3.3 的门控粘贴，送回**发送会话**：

- 能力 `msg-push/1`：daemon 在 `register` 里声明（认得投递里的 `replyTo` / `auto` / `replyToText`），relay 在 `relay_hello` 里声明。
- 粘进去的外壳多 `reply-to="<原消息 id>"`（自动回复再加 `auto="true"`），正文前引原消息开头 300 字，说明「不用再回复」。
  回信 `expectReply=false`：发送方处理它那一轮的 Stop 自动回复被 relay 丢弃，不会来回弹。
- 发送会话的机器只是暂时不在（断线，或刚重连还没报会话列表）、归属台账里又有这个会话的主人：回信先排队（`queued`，`reason: target_offline`），
  机器回来再下发。文档批注和普通发送同样处理，刚重连的那一小段时间不会回 `denied`。
- 发送会话收不了回信（普通 shell、机器上是旧 daemon）：发的时候就在返回里用 `note` 说明，对方的回复不会送来。

---

## 4. 身份与隐私

### 4.1 调用方是谁：三段认定

```
agent 进程 ──① 本机解析所在窗格──▶ 本机 daemon ──② 机器 token 连接──▶ relay ──③ 查归属台账──▶ 代理身份
```

1. **会话**。命令行或 MCP 服务按祖先链匹配 `zmx list` 报告的会话首进程。若进程已脱离祖先链，则核对 `ZMX_DIR` 与 `ZMX_SESSION`。Hare 会话名按同一规则去掉 `cc-` 前缀得到 Dashboard sessionId。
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

**无主的发送会话**（手动建的 zmx 会话从没经 dashboard 打开过）：没有主人就没有代理身份，直接拒绝并提示
「请在 Dashboard 认领该会话，或给这台机器配置默认主人」。用户现在大量会话是手动终端，所以给机器台账加一个可选字段
`defaultOwner`（`packages/server/machine-tokens.js`，管理员设置）：无主会话发起请求时按它认定身份。是否这样做见第 11 节待拍板。

**信任边界要说清楚**：同一台机器上同一个 Unix 账号下的进程本来就能 `zmx send` 到该账号的任何会话，
本机内不存在会话之间的隔离，入口也没法证明「调用者真在它声称的那个窗格里」（Node 拿不到 unix socket 对端 PID）。
所以**真正的边界是「机器 + Unix 账号」**。风险在于：若两个 dashboard 用户的会话跑在同一台机器的同一个 Unix 账号下，
B 的 agent 可以冒充 A 的会话身份，进而读 A 在**其他机器**上的会话。缓解：
- relay 统计每台机器上会话主人的集合（有效主人：归属台账，无主按 `defaultOwner`），多于一人时把这台机器判为「共用账号」（`agent-identity.js` 的 `isSharedAccount`，每次请求现算）。
  默认这台机器上发起的请求只允许触达**同一台机器**上的会话（本机内本来就无隔离，不扩大攻击面），跨机请求拒绝并给出出路：
  `send` 的逐目标结果标 `"status": "denied", "reason": "shared_account", "hint": "…"`；`read` 等整条拒绝的 `denied` 错误带 `hint`；
  `whoami` / `ls` 带 `sharedAccount: true` 与 `sharedAccountHint`。
  hint 说两条出路：管理员在开发机面板为这台机器打开「信任共用账号」，或给每个用户用独立的 Unix 账号与 daemon。
  hint 只看调用方所在的机器，不看目标会话，因此不透露目标是否存在；本机的、按主人判权被拒的目标照旧只回 `denied`。
  同样的提示在 relay（`SHARED_ACCOUNT_HINT`）和命令行（`lib/messaging/cli.js`）各有一份：只升级 relay 时 `--json` / MCP 已能看到，命令行的人读输出要随 daemon 部署。
- **信任共用账号**（管理员开关，默认关）：有的部署里，共用一个 Unix 账号的几个 dashboard 账号本来就互相信任，上一条限制会把跨机消息整个挡死。
  机器台账加字段 `trustSharedAccount`（`machine_tokens.trust_shared_account`，存量库启动时 `ALTER TABLE` 补列、默认 0；换 token 保留，撤销后重装恢复默认关；
  旧全局 token 的机器没有台账行，不能信任）。
  - 判权：`resolveCaller` 里的 `caller.shared` = 判为共用账号 **且** 没被信任（`isRestrictedToLocal`）。信任只去掉「只能触达本机」这一条，
    其余判权一条不放松：仍按调用方会话主人的身份走 `canAccess(..., { ownOnly: true })`，每个主人的 agent 只能触达主人自己的、或共享给主人的会话。
    迁移目标的硬条件「共用账号机器不能当迁移目标」用的是纯检测 `isSharedAccount`，不受这个开关影响。
  - 接口：`PUT /api/machines/<机器>/trust-shared-account`，请求体 `{ "trusted": true | false }`，返回 `{ "ok": true, "machineId", "trustSharedAccount", "sharedAccount" }`
    （`sharedAccount` = 此刻是否判为共用账号）；非管理员 403、`trusted` 不是布尔 400、机器未登记 404。`GET /api/machines` 每台机器带 `trustSharedAccount` 与 `sharedAccount`。
  - 界面：「设置 → 管理 → 管理开发机」（只有管理员看得到）里每台机器一个「信任共用账号」开关，旁边写明含义与风险；打开前要确认，关闭直接生效；
    机器此刻被判为共用账号时给一行状态提示（没信任：只能触达本机；已信任：可以触达其他机器）。
  - 生效：判权每次请求现算、直接读台账的内存缓存，没有别的缓存要失效；改完对已连接机器的下一条请求立即生效，不用重连或重启 daemon。
  - 风险：打开后，这台机器上任何一个用户的 agent（包括被提示注入的 agent）都能冒充同机其他用户的会话身份，
    触达那些用户在**其他机器**上的会话（读输出、发指令）。只在这些用户互相信任时打开；不互相信任就仍然一人一个 Unix 账号、一个 daemon。
- 本机 socket 建在 0700 目录里、文件 0600，同机其他 Unix 账号连不上。

### 4.3 本机 socket

- 路径：`<HARE_HOME>/msg.sock`；超过 unix socket 路径长度上限（macOS 104 字节、Linux 108 字节）时退到
  `$TMPDIR/hare-<uid>/<home 路径哈希前 12 位>.sock`（目录 0700）。与 IPC 目录同一个规则函数算路径（`lib/ipc.js` 的做法），入口和 daemon 不各算各的。
- 协议：一行一个 JSON（`{id, method, params}` → `{id, result|error}`）。
- daemon 没在跑：入口立即报错 `daemon_unavailable` 并提示 `hare --daemon status`，不自己去连 relay。

### 4.4 读输出时不把密钥带出去

脱敏在**目标机 daemon** 上做，原文不出机器；relay 不再做第二遍（单一位置，规则只有一份），但 relay 对返回体做长度上限。

- 规则文件 `lib/messaging/redact.js`，按「有识别前缀的凭据」匹配，替换成 `[REDACTED:<类型>]`：
  本项目自己的机器 token / 邀请码（`vamt_`、`vai_` 前缀，`machine-tokens.js`）、配对 Key 与文件接收码（`hare_`、`harefile_` 加 22 位）、`sk-`/`sk-ant-` 类 API key、
  GitHub `ghp_`/`github_pat_`、AWS `AKIA…`、Slack `xox?-`、JWT 三段式、`-----BEGIN … PRIVATE KEY-----` 整块、
  `Authorization: Bearer …` / `Basic …`（含 JSON 里带引号的写法）、URL 里的 `user:password@`、
  `*_TOKEN=` / `*_SECRET=` / `*_KEY=` / `PASSWORD=` 形式的赋值右值（带引号时换掉整个引号里的内容）。
- 无前缀的随机串识别不了 —— 这一点要写进工具描述，让调用方知道「脱敏是尽力而为」。
- 自动回复（`last_assistant_message`）走同一套规则。
- 配置 `messaging.readOutput`：`"allow"`（默认）/ `"deny"`（这台机器的会话一律不让 agent 读输出）。
  另外复用 `fileAccess.blockedDirs` 的精神：会话 cwd 落在黑名单目录下时拒读（`lib/messaging/capture.js`）；机器太忙、查不出 cwd 时也不给，报错让对方稍后再读。

### 4.5 留不留记录、留多久

- 消息只在 relay **内存**里，不写任何文件，不留审计。到终态就删：已回复、送不到、过期、不知道有没有送到，以及送到了的回信和人发的消息。
- 送到了、对方还可能回复的留着；每条最多 24 小时，每个会话最多 200 条，超出丢最旧的。
- relay 重启后，未送达的消息丢失。
- 读到的输出只透传，不存。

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
| `agent_spawn` | requestId, fromSessionId, name, text, machine?, agent?, cwd? | 会话出现在列表里之后 `agent_result{ref, …}` |
| `agent_read_output` | requestId, fromSessionId, target, lines, pane | 转发给目标机 `pty_capture`，回来后 `agent_result` |
| `agent_cancel` | requestId | 无（取消挂起的 read） |

旧 daemon 还会发 `agent_ask`、`agent_wait`、`agent_inbox`、`agent_suggest_target`、`agent_task_*`：relay 立即回 `unsupported`，说明在那台机器上更新 hare。

错误统一 `agent_result{requestId, error:{code, message}}`，code ∈ `denied | no_principal | not_in_session | rate_limited | hop_limit | target_offline | unsupported | timeout | bad_request`。

### 5.2 relay → 开发机（执行）与开发机 → relay（结果）

| 方向 | type | 字段 | 说明 |
|---|---|---|---|
| relay → 目标机 | `msg_deliver` | messageId, sessionId, text, from | 进投递器队列（第 3.3 节） |
| 目标机 → relay | `msg_delivered` | messageId, sessionId, via, at | `via` 是 `zmx` |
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

页面不显示会话之间的消息。从页面发一句话用 HTTP `POST /api/messages/send`：`id?`、`to[]`、`text`，principal 为登录用户，返回同 `hare_send`。

页面用 `ping` 问连接还通不通，relay 回 `pong`（`whoami.features` 里有 `ping/1` 时才用）。

### 5.4 版本不一致时的表现

| 组合 | 不处理时 | 设计后的表现 |
|---|---|---|
| 新 relay + 旧 daemon（目标机） | `msg_deliver` 被 `_dispatch` 静默忽略，消息永远 `queued` | relay 看 `register.capabilities`，目标机没有 `messaging/1` 时 `agent_send` 直接回 `undeliverable(unsupported_daemon)`；`ls` 里该机器 `messaging: false`；`read_output` 回 `unsupported` |
| 旧 relay + 新 daemon | `agent_*` 被 `handleMachineMessage` 只打日志，请求方永远等 | daemon 没收到 `relay_hello` 就认为 relay 不支持，本机 socket 立即回 `unsupported`（不等超时）；兜底再加 10 秒请求超时 |
| 新 relay + 旧前端 | 已经打开的旧页面用 `list_session_questions` 探连接 | relay 照样回一份空的 `session_questions`，旧页面不会每次回到前台都重连；其余旧请求没有登记，直接丢弃 |
| gpubox1 的旧检出 | 落后很多、缺文件（`CLAUDE.md`「各开发机的仓库位置」） | 它的 daemon 不报 capability，按「旧 daemon」处理，不影响其他机器 |

部署顺序：relay → 各开发机 daemon → 前端。daemon 重连后 relay 把发往它的 `queued` 消息重新下发一次（`delivering` 的不重发，至多一次）。

### 5.5 relay 内部状态

- `packages/server/session-messages.js`：内存里的消息，按 `machineId\0sessionId` 分桶。
- 挂起的 `read_output`：发起机断线时清掉它的全部条目，目标机断线时以 `target_offline` 结束。
- 限流、hop 上限、目标排队上限都在 relay 判（第 2.4 节），daemon 不重复判。
- `packages/server/worker-spawns.mts`：会话开的会话。记在 relay 数据目录的文件里的只有是哪几个。

---

## 7. 测试方案

全部用真实组件：真 relay 进程、真 daemon 进程、真 zmx、真 agent CLI；不用 mock / 假 ws。
现有 `tests/relay-machine.test.js` 那种「假 ws 对象」单测保留，但不计入本功能的验收。

### 7.1 环境隔离

- 每台模拟开发机使用独立临时 `HOME`、`HARE_HOME`、daemon 进程和 zmx socket 目录。Hare 读取 `HARE_ZMX_DIR`，测试里的原生 zmx 命令使用同一目录作为 `ZMX_DIR`。
- relay：`DB_PATH=<临时目录>/users.db node packages/server/index.js --port <随机端口>`，用 HTTP 接口建用户 alice / bob（虚构名，LESSONS_LEARNED「2026-10-23」）、发邀请码让两台机器 `join`。
- 按 PID 关闭测试 daemon，在本次测试私有目录内逐个关闭 zmx 会话并清理临时文件。

### 7.2 第一层：协议与权限（确定性，不需要大模型）

| 用例 | 断言 |
|---|---|
| `msg whoami` 在 zmx 会话里 / 不在 Hare 的 zmx 会话里 / 会话无主 | 返回正确 ref / `not_in_session` / `no_principal` |
| alice 的会话 `ls` | 只看到 alice 的；bob 共享给 alice 的出现；管理员主人的 agent 看不到 bob 的（`ownOnly`） |
| alice 的会话 `send` / `read` bob 的会话 | `denied`，且与「会话不存在」返回完全一致 |
| `send` 到 zsh 会话 | `undeliverable(not_agent)`，zsh 窗格里**没有**出现任何字符（`capture-pane` 前后对比） |
| `read` 一个打印了 `vamt_…`、`sk-ant-…`、私钥块、`AWS_SECRET_ACCESS_KEY=…` 的 shell 会话 | 返回体与 relay 日志里都只有 `[REDACTED:…]` |
| 两个会话在同一机器、主人不同 | 机器被标为共用账号，跨机 `ls` / `send` 被拒（带 `shared_account` 出路提示），本机允许；管理员打开「信任共用账号」后不重连即可跨机触达主人自己的 / 共享给主人的会话，别人的仍被拒；关回去立即恢复限制 |
| 目标会话改名 | 排队的消息跟到新 sessionId |
| 停止目标会话 | 排队消息变 `undeliverable(session_gone)` |
| 目标机的 daemon 重连 | 排队的消息重新下发，已经在投递的不重发 |
| 旧 daemon（检出上一版本到临时目录跑）作为目标 | `send` 立即 `unsupported_daemon` |
| 旧 relay | 新 daemon 的本机 socket 立即回 `unsupported` |
| 限流 / hop 上限 / 排队上限 | 第 21 条、第 7 跳、第 21 条排队分别被拒 |
| 源码断言 | `relay.js` 里 `browser.ws.send(` 仍只在 `_sendTo` 里出现；每个 `agent_*` 类型都在 `AGENT_POLICY` 里登记 |

### 7.3 第二层：三家真实 agent

在私有 zmx 目录里起真实的 `claude`、`codex`、`opencode`，hooks 用 `--install-status-hooks` 装进临时 HOME / `CODEX_HOME`，
MCP 用 `--install-messaging` 注册。驱动规则：关掉更新检查（Codex `-c check_for_update_on_startup=false`、OpenCode `OPENCODE_DISABLE_AUTOUPDATE=1`），
**每次发键前先 `capture-pane` 确认界面**，不是预期界面就中止（LESSONS_LEARNED「2026-11-04 真实 CLI 的 E2E 驱动脚本…」）。

| 用例 | 断言 |
|---|---|
| A（claude）`hare_send` 给 B（codex）「回复 pong」 | B 的窗格出现 `<hare-message`；含 `pong` 的回复粘回 A 的窗格 |
| 同上，B 不显式回复 | 收到 `auto: true` 的回复，内容即 B 本轮最后一段回答 |
| B 正在跑长任务时发消息 | 状态停在 `queued(target_running)`；B 的 `Stop` 之后才送达，且只送一次 |
| B 停在权限确认框（不带 `--dangerously-skip-permissions` 起一个 claude，让它跑需要确认的命令） | 不投递；确认框没有被答复 |
| dashboard 有人刚在 B 里打字 | 延后 10 秒投递 |
| 多行正文、含中文与引号 | 只提交一次，内容逐字一致 |
| 三家各当一次发送方、一次接收方 | 全部通过；OpenCode 作接收方时只验显式回复 |

#### 7.3 实测记录（2026-11-20，workbox）

以下数据记录 2026-11-20 使用旧终端后端的实测结果。参与的客户端为 Claude Code 2.1.329、Codex CLI 0.167.0 和 OpenCode 1.19.5。当前 zmx 路径使用独立的端到端测试。

**自动化**：`tests/messaging-real-agents.test.js`（环境搭建在 `tests/helpers/real-agents.js`），默认跳过，
`HARE_REAL_AGENT_E2E=1 node --test tests/messaging-real-agents.test.js` 才跑；`HARE_REAL_AGENTS=claude,opencode` 只测几家，
`HARE_REAL_AGENT_KEEP=1` 留下临时目录排查（里面有凭据拷贝，看完手动删）。13 个用例，三家全开约 5 分钟；每家只做「只回复 pongN」这种极小任务。
只在认出界面时发键（Claude 的「信任此文件夹」框、权限确认框、`/mcp` 面板），认不出就带着抓屏失败。

| 验证项 | Claude Code | Codex | OpenCode |
|---|---|---|---|
| ① 括号粘贴 + 单独一次 Enter：只提交一次，多行中文 / 引号 / 反引号 / `$HOME` 逐字到达，输入框无残留 | ✅ 会话记录里该 id 只有 1 条用户消息，正文逐字包含（Claude 把粘贴包成 `<pasted_content>` 交给模型，原文不变）；80 行 / 1.1 万字节长文同样 1 次 | ✅ rollout 里 1 条 `response_item(role=user)`，逐字 | ✅ opencode.db 里 1 条用户消息，逐字；80 行长文 1 次 |
| ② 门控 running：对方在跑时排队，Stop 后才投 | ✅ B 停在 `queued(target_running)` 16 秒，A 的 Stop 后 0.0 秒投出；后台任务完成的通知轮也有 `UserPromptSubmit`（prompt 是 `<task-notification>`），同样算 running | ✅ 停 20 秒，Stop 后投出，只投一次 | ✅ 停 18 秒，Stop 后投出 |
| ② 门控 waiting：停在权限确认框时不投 | ✅ `--permission-mode default` 起的 claude 弹「Do you want to proceed?」时 phase=waiting，B 停在 `queued(target_waiting)`，5 秒后抓屏与之前逐字一致、文件没被建；人放行后 A 结束、B 才投 | 不适用（按约定 Codex 全权限运行，不弹审批） | 未测（同上，全放行配置） |
| ③ hook 字段 | ✅ `Stop` 带 `last_assistant_message`（另挂一个记录 hook 抓到原始输入）；`UserPromptSubmit` 的 `prompt` 里带投递标记 | ✅ `Stop` 有 `last_assistant_message`：0.167.0 二进制内嵌的 `stop.command.input` schema 里是 `NullableString`，实测自动回复拿到 `pong-x1` | ❌ 插件只报 `session.status`，没有 prompt 与本轮回答 → 只能显式回复（见下方修复 1） |
| ③ 回复回到发送方 | ✅ 自动回复（`auto: true`）；显式 `hare_reply` 与 Bash 里 `hare msg reply` 都通，显式优先、随后的 Stop 不再多出自动回复 | ✅ 自动回复；显式 `hare_reply` | ✅ 显式 `hare_reply` |
| ④ MCP 注册与调用 | ✅ `claude mcp list`：`✔ Connected`；`/mcp` 面板列出全部工具 | ✅ `codex mcp list`：enabled；`/mcp`：`hare: connected` | ✅ `opencode mcp list`：connected；侧栏 `hare Connected` |
| ④ 作发送方 | ✅ claude → codex、claude → opencode | ✅ codex → claude（探索阶段通过；自动化那次撞上 Codex 后端 429，见下） | ✅ opencode → claude |

自动化跑的结果：三家全开 13 个用例 11 过、2 败 —— 一个是用例自己的提示词有歧义（「只回复 pong-copy（中文“引号”）」，模型连括号一起回了，已改断言重跑通过），
一个是 codex → claude 时 **Codex 后端返回 429 Too Many Requests**（Codex 日志 `stream disconnected - retrying sampling request (1/5 in 481s)`，
TUI 只显示 `Working (2m…)`；账号当时周额度只剩 12%），不是投递问题。用例超时时现在会附上「Codex 后端限流」这一条（读临时 `CODEX_HOME` 里 Codex 自己的日志库）。
限流解除前又重跑了一次 codex → claude，Codex 首轮就被 429 卡住，报错里如实带出了限流原因；为了不再消耗额度，没有继续重试。

**发现并修复**：

1. **对 OpenCode 承诺了不存在的自动回复**：投递正文固定写「不显式回复的话，本轮最后一段回答会自动回给对方」，但 OpenCode 的插件没有本轮回答，
   对方 agent 信了这句话就不回，发送方一直等不到。修法：`protocol.supportsAutoReply(agent)`（OpenCode 为否），
   `delivery.js` 按 hook 报的 agent 选措辞，OpenCode 收到的是「这个会话的回答不会自动回给对方，对方在等回复，请显式回复」。
   测试：`tests/messaging-units.test.js`（措辞）、`tests/messaging-delivery.test.js`（真 zmx + line-agent，hook 报 opencode / claude 各投一次），
   真 OpenCode 用例里也断言了收到的正文。

**实测确认、没改代码的结论**：

- 当前 zmx 投递将粘贴结束标记与回车一次送入目标 PTY。
- 一个**刚启动、还没做过一轮**的 agent 没有任何 hook 记录（phase `unknown`），消息排队（`no_hook`）到它第一次 Stop 才投。
- hook 状态会落盘（`<HARE_HOME>/hook-states.json`，`lib/hook-state-store.mts`）：daemon 重启后，之前报过 idle 的会话仍然是 idle，
  发给它的消息 / 派活照常能投。从前这份状态只在内存里，daemon 一重启，所有空闲着的 agent 会话都退回 `no_hook`，
  消息一直排队到有人去那个会话里说话为止（空闲的 agent 不会自己再发 hook 事件）。
- 判断前台程序时需要查看 shell 包装器所在进程组的实际子进程。
  Claude 启动时有 `SessionStart`（实测 `source: "startup"`），但它和「信任此文件夹」框、输入框就绪的先后没测清，
  拿它当 idle 有往对话框里粘贴的风险，所以没有用它；
  自动化用例用命令行参数给首轮 prompt（不往 TUI 里打字）让 agent 先报一次 idle。
- Claude Code 2.1.329 不带参数启动时是 **auto mode**（分类器自动放行），不会弹权限框；要测 waiting 得 `--permission-mode default`。
  它还会拦下单独的 `sleep N`（提示改用后台或循环），长任务用例用 `for i in $(seq 1 15); do …; sleep 1; done`。
- workbox 是从仓库直接跑 `node bin/cli.js`，**PATH 上没有 `hare` 命令**，投递正文里的 `hare msg reply` 在这台机器上跑不了；
  三家都装了 MCP，实测 agent 都改用 `hare_reply`。npm 全局安装的机器上命令行这条路也通（自动化用例在临时 PATH 里放了同名 shim 验证）。
- Codex 的 hook 信任键是规范路径：HOME 里带 `//` 或经过 `/var → /private/var` 软链时，app-server 写的信任与 TUI 算的对不上，
  启动弹「Hooks need review」。真实 HOME 是规范路径不受影响；测试的临时根目录取 realpath。

**当时未验证的项目**包括三家真实 TUI 上的人工输入 10 秒窗口与多条合并投递（由 `messaging-delivery.test.js` 覆盖 daemon 逻辑）；
Codex / OpenCode 的 waiting（按约定全权限 / 全放行运行，不弹审批）；Codex 长文粘贴与自动化里的 codex → claude（后端 429，探索阶段 codex → claude 已手工跑通）。

### 7.4 单元测试（真模块）

`redact.js` 规则表、ref 解析、`phase` 计算、Hare 会话名 ↔ sessionId 换算、`session-messages.js`（到终态即删、24 小时与 200 条上限、改名）。

---

## 9. 风险

| 风险 | 说明 | 应对 |
|---|---|---|
| 提示注入顺着消息扩散 | 一个读了恶意网页的 agent 可以给同主人的其他会话发指令，对方当成用户 prompt 执行 | 正文包在 `<hare-message>` 里、注明来源是另一个 agent；agent 按 `ownOnly` 判权，触达面不超过主人自己的会话；hop 上限 6、限流；送进去的话在对方终端里看得见 |
| 粘贴撞上人的草稿 / 非预期界面 | 门控靠 hook 状态，Claude 按 Esc 不发任何事件，靠对话记录里的打断记录补上（3.2 节），`phase` 最多滞后一轮状态轮询 | 只在明确的 `idle` 事件后投递；静默熄灭的算 `unknown` 不投；人工输入 10 秒窗口 |
| TUI 对多行输入的提交次数有差异 | 客户端可能有不同的粘贴处理 | 用第 7 节的消息标记核对 agent 会话记录中的提交次数与正文 |
| 共用 Unix 账号可冒充 | 第 4.2 节 | 默认共用账号机器限制为只能触达本机，被拒时提示出路；文档建议一人一账号一 daemon。管理员可对互相信任的机器打开「信任共用账号」去掉这条限制（仍按主人 `ownOnly` 判权），代价是同机用户的 agent 能冒充彼此、触达对方在其他机器上的会话 —— 面板上写明风险、打开前确认，默认关 |
| 两个 agent 互相回复死循环 | 礼貌性来回 | hop 上限；自动回复不会再触发自动回复（`auto` 回复的 `expectReply` 恒为 false） |
| OpenCode 配置 / 插件 API 变动快 | 文档结构与本机已装版本可能不同 | 注册一律走 `opencode mcp add` |
| sessionId 变化 | 改名、恢复会话后 id 变 | 排队的消息跟着改名 |
| relay 单点 | relay 挂了消息不可用 | 未送达的消息丢失；本机 socket 立即报 `relay_unavailable`，不静默挂起 |
| daemon 事件循环被拖住 | 机器忙时平时 20 毫秒的 `ps`、`zmx list` 要好几秒 | daemon 只异步等它们，投递一轮共用一次 `zmx list` 和一次 `ps`；抓屏不起子进程；`read_output` 行数上限 400 |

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
2. **空闲投递接受往 zmx 粘贴**：按第 3.3 节带门控的括号粘贴实现。
3. **保留期：不落盘、不留审计**（用户原话「不用保留，让 agent 自己看就行」），见第 4.5 节。
4. **2026-12-29：去掉任务看板、消息页、按置顶和文件夹群发和 `hare_ask` / `hare_wait` / `hare_inbox`**，很少有人用。会话问主人问题用 agent 自己的提问框，状态灯照样变红。

## 在会话里处理本地文档批注

### 给当前会话展示看板或文档

用户让 agent 打开看板、报告或文档，或者 agent 刚生成要给用户看的文件时，调用 `hare_show({ target, title? })`。会话里的 shell 工具也能执行同样的操作。

```sh
hare show reports/ --title '每周报告'
hare show ./notes.md --json
```

两种入口均经本机消息 socket，由 daemon 按会话工具相同的规则确认调用方。文件相对于调用进程的当前目录解析；daemon 先核对文件、类型和访问权限。CLI 和 MCP 结果中的 `displayed` 表示有前台浏览器确认展示，未收到展示确认时结果表示已记下。同时在前台看这个会话的浏览器都会收到展示。用户打开内容或关闭手机提示后，relay 会为这个账号记下已读状态，其他设备再进入时可从「最近展示」找回。共享用户的已读状态彼此独立。已有看板随文件变化刷新，无需再次调用。支持的文件和网页见[项目文档面板](project-docs.md#12-从会话直接展示)。

要长期挂在会话上、不必马上弹出的文档，用 `hare_docs({ action: 'attach', target, title? })` 或 `hare docs attach <目标>`；
`list` 列出、`detach` 取下。见[项目文档面板](project-docs.md) 12.1 节。

### 回复批注

「交给 agent」通过现有消息队列投递。消息中的命令可直接在该会话的 shell 工具中运行。可以只回复，也可以修改文件后回复变更说明。用 `hare annotations` 处理线程，`--machine` 指文档所在的开发机。调用方身份由本机 daemon 的消息 socket 和当前 zmx 会话确定，沿用会话归属和共用账号的跨机限制。

```sh
hare annotations list --machine workbox --path /home/alice/project/README.md
hare annotations read --machine workbox --path /home/alice/project/README.md --thread "$thread"
hare annotations reply --machine workbox --path /home/alice/project/README.md --thread "$thread" -m '已补充验收日期。'
hare annotations resolve --machine workbox --path /home/alice/project/README.md --thread "$thread"
```

`list` 只列未解决的线程。将返回的线程 id 或投递消息里的 id 赋给 `thread`。回复也可从标准输入读取；加 `--json` 可取得结构化结果。正在查看同一文件的页面会立即收到更新。会话改名后，它写过的回复仍算它的。

## 输入框技能菜单

桌面和手机的终端输入框中，在行首或空白后输入 `/` 可打开菜单。继续输入可按名称、说明或 Hare 工具名过滤，中英文均可查找 Hare 操作。用上下方向键移动，Tab 或点按选择；回车不选菜单项，按输入框里的原样发送（例如 `/model`）。Esc 关闭菜单并保留草稿。

- **Hare 的动作**包括看所在的项目、会话间消息、新开会话、迁移和文档批注。选择后会在光标处插入含 MCP 工具和等价 CLI 的指令。选好目标并填写方括号里的参数，按回车交给当前 agent 执行。
- **选择目标**时，`@` 列出当前账号可见且发起方 agent 能触达的在线会话，按开发机和会话共同寻址。机器占位 `#` 列出可选开发机。共用账号机器的跨机范围沿用 agent 协议规则。
- **当前 agent** 的命令来自该会话的 harness，开发机在菜单打开时读取用户目录和会话项目目录，再合并对应的内置命令。原生斜杠命令按 `/名字 ` 插入，Codex 文件技能按 `$名字 ` 插入，agy（Antigravity CLI）的技能也按 `/名字 ` 插入。可继续补参数，回车原样发送。工具条的 `/clear` 和 `/compact` 保留先打断再发送的行为。

### 模型和思考强度

工具条的「模型」键（手机在「更多」里）打开可选的模型和一条强度条。发出去的是各家自己的命令，不先打断，Claude Code 和 Codex 在一轮进行中也立刻执行：

| agent | 换模型 | 换强度 | 影响范围 |
|---|---|---|---|
| Claude Code | `/model <别名>`（fable、opus、sonnet、haiku，总是各系列最新的） | `/effort <档位>` | 这个会话，并存成新会话的默认；`max` 只管这个会话。对话还在缓存里时，Claude 会在终端里要求确认 |
| Codex | `/model <模型> --reasoning=<档位>`，新模型没有现在这一档就不带 | `/model --reasoning=<档位>` | 只有这个会话 |
| OpenCode | `Ctrl+X` `M`，打开它的列表 | `Ctrl+T`，换下一档 | 由 OpenCode 决定 |
| agy | `/model`，打开它的列表 | `/effort`，打开它的强度条 | 由 agy 决定 |

- 命令前连发 30 个 `Ctrl+U`，清掉 agent 自己输入框里没发的字（一次只清一行，草稿可能有好几行），否则会和命令连成一句话发出去。整串不能超过 64 个字符，再长 Claude Code 就当成粘贴。
- 标出来的当前值由开发机从对话记录里读（`lib/agent-model.mts`，请求 `read_agent_model`，能力 `agent-model/1`），每次打开都重新读，不拿刚点过的当作已经生效。Claude 还没回答过的新对话读不到，就不标。
- Codex 的列表来自官方 `codex app-server` 的 `model/list`，每个模型有哪些档位也以它为准。
- Claude 的 `settings.json` 里设了 `CLAUDE_CODE_EFFORT_LEVEL` 时，`/effort` 不起作用。强度条照样显示，点不动，并写明是哪个变量。删掉它要重开会话才生效。
- 会话在等权限确认、等人回答，或者终端里开着选择框时（包括 Claude 问要不要换模型的那个，它不触发 hook，从屏幕上认）不能切换：这时打进去的字和回车会被当成回答。
- **Shell 会话**中的 Hare 操作显示为禁用，并隐藏 agent 命令组。旧 daemon 缺少 `agent-skills/1` 时，在 agent 命令组显示升级提示，Hare 的动作仍可使用。
