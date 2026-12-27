# 任务看板 + agent 跨机迁移与负载感知 设计

> 任务看板、Agent 编排、负载感知与迁移的协议和规则。
> 范围：两个功能。
> - **③ 任务看板 + 认领**：人或 agent 建任务，agent 认领、更新状态、交接、请求 review；桌面看板、手机可看。
> - **⑤ 跨机迁移 + 负载感知**：daemon 上报机器负载，`ls` / Dashboard 显示，并为「新建会话 / 迁移 / 认领任务」推荐目标机；
>   把一个 agent 对话从机器 A 搬到机器 B 接着跑。
>
> 前置：会话间消息第一期（`docs/session-messaging.md`，第 11 节为已拍板项）已实现；
> 开发机 daemon 管理 zmx 会话和 agent 对话 ID 的绑定。开机恢复与跨机迁移都使用这份台账。源端冻结时需要保留 shell 供回滚，首进程本身就是 agent 的会话会在规划阶段给出原因。[终端与恢复](terminal-backends.md)
>
> 文中 `文件:行号` 取自 2026-11-25 的工作区。`lib/`、`hooks/`、`bin/cli.js` 与前端正被另一个代理修改，这些文件的行号会漂移，以同时给出的函数名为准。

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 与 Claude Code 自带能力的边界 | Claude 已有跨会话消息（含搁置等批准）、空闲通知、单 agent 任务清单（`CLAUDE_CODE_TASK_LIST_ID`）、`/loop`、`--resume`。本设计**不做**拉取式收件箱、订阅推送、定时唤醒，也不同步 Claude 的任务清单；看板管的是**跨机器、跨 agent、人能在手机上看的工作项**，迁移的落点是各家官方的恢复命令（第 1.4 节） |
| ③ 任务存哪 | **relay 落盘**（追加式日志 `tasks.jsonl`，不进 `users.db`），done / canceled 30 天后清理。消息是传输、可以丢；任务是「谁在做什么」的唯一真源，relay 每次部署都重启，只存内存等于每次部署清空看板 —— **待拍板 1** |
| ③ 权限 | 看板按人分；agent 的代理身份、判权全部复用消息的 `_caller` / `_canReach`，一律 `ownOnly`；只能把任务派给**有效主人就是任务主人**的会话（共享来的会话不行） |
| ③ 与消息的关系 | **派活 = 一条带 `taskId` 的消息**：指派、交接、请求 review、打回四个动作都由 relay 生成消息，走现成的门控粘贴与至多一次投递；送达即自动转「进行中」，对派活消息的（自动）回复记成任务的汇报事件。relay 重启后用同一 messageId 重发，daemon 去重，仍是至多一次 |
| ③ 并发认领 | relay 单线程同步段里「校验 → 写 → `version++`」，两条认领天然串行，输的一方拿到 `conflict` + 赢家；浏览器编辑带 `ifVersion`，不静默覆盖 |
| ③ 负载均衡 | agent 可用 `hare_task_claim { next: true }` 领取就绪任务。relay 优先将自动任务派给已标记接活的 idle 会话，综合目录、机器余量和空闲时长排序，无合适会话时按配额启动 worker。agent 派的活只留在发起会话所在的项目文件夹里（第 2.7 节）。 |
| ③ 跟随对话 | 任务记 `conversationId`；崩溃恢复或迁移后同一对话出现在新会话，任务自动跟过去；会话消失 30 分钟（机器在线时）自动释放 |
| ⑤ 负载上报 | 现在**一项都没有**（第 1.2 节）。新增 `machine_stats`：CPU、内存（macOS 按可回收页修正）、GPU（nvidia-smi 编号 + busId，驱动坏了报 `gpuError`）、磁盘、已装 agent CLI 版本；15 秒采、变化才发、60 秒保底；忙闲会话数由 relay 按看的人现算 |
| ⑤ 推荐 | 一个纯函数 `placement.js`：硬条件进 blockers（灰显不删），软分按 CPU / 内存 / GPU 余量与在跑会话数，每项加分写进 reasons；新建会话、认领任务、迁移三处共用 |
| ⑤ 三家对话怎么搬（已查官方文档 / 源码） | Claude：拷 `projects/<编码 cwd>/<id>.jsonl` + 同名附属目录 + `file-history/<id>/`，`claude --resume <id>`；Codex：拷 rollout 文件（索引库可自愈，不搬），`codex resume <id> -C <目录>`；OpenCode：官方 `export` / `import`，在目标 cwd 里导入即改挂到该目录。三条未查实的行为列为第一个真机用例 |
| ⑤ cwd 与代码 | 只支持 git 仓库：目标机按「同路径 → 工作区根下同 origin 的仓库 → clone」找仓库；源机的未推送提交 / 未提交改动 / 未跟踪文件打包带上，在目标机**新开 worktree** 还原，不碰目标机已有工作区（**待拍板 3**）；被忽略的文件与所有凭据一律不搬；对话内容不改写，用迁移后第一轮 prompt 说明路径映射 |
| ⑤ 不两边同时跑 | 先冻结源 agent 再拷贝；relay 对话租约；源机绑定台账标 `migratedTo` 让 `agents restore` 跳过；源对话文件移入 `migrated/` 归档（**待拍板 4**）。任何回滚失败都停在「两边都不跑」 |
| ⑤ 谁能迁 | 主人可以在 Dashboard 发起。开启 `migration.allowAgents` 后，其 agent 可迁移主人的其他空闲会话。目标限「我的机器」。 |
| 第一期 | 1a 看板 + 负载（6 个任务工具 + `hare_suggest_target`、`hare task` / `machines`、桌面看板、手机看板可审）；1b 迁移（三家 agent、git 目录、人发起），依赖绑定台账上线。真 relay + 真 daemon + 私有 zmx + 真 CLI + 真 git；可选的三家真 agent「暗号」用例验证迁移确实接回了同一段对话 |

---

## 1. 现状：能复用什么、缺什么

### 1.1 会话间消息已经铺好的地基

| 能力 | 位置 | 本设计怎么用 |
|---|---|---|
| 调用方身份：窗格 → 会话 → relay 归属台账主人（无主按机器 `defaultOwner`） | `packages/server/agent-identity.js`（`resolveCaller`、`effectiveOwner`） | 任务的代理身份、看板归属直接用它，不另写一套 |
| 判权：`canAccess(..., { ownOnly: true })` + 共用账号机器（管理员没有信任它时）只能触达本机 | `agent-identity.js`（`canReach`、`isRestrictedToLocal`；规则与「信任共用账号」开关见 session-messaging.md 4.2 节） | 任务指派对象、认领者的可达性检查 |
| agent 请求白名单表 `AGENT_POLICY`，没登记的 `agent_*` 丢弃 | `agent-messaging.js:44-52`、`:172-187` | 新增 `agent_task_*` 登记进同一张表 |
| 收件箱 + 门控粘贴 + 至多一次投递；daemon 记住粘过的 id，relay 重发同一 id 只补回执 | `agent-messaging.js:304-328`、`:377-384`；`lib/messaging/delivery.js:1-11`、`:144`、`:216-218` | **派活 = 一条带任务引用的消息**，投递全复用（第 2.5 节） |
| Stop hook 的 `last_assistant_message` 自动回复 | `delivery.js` `onHookEvent`；`agent-messaging.js:555-579` | 对派活消息的自动回复记成任务的「汇报」事件 |
| `phase`（running / idle / waiting / unknown）随 `active_sessions` 下发 | `lib/ws-client.js` `_messagingFields`（`:699`） | 「谁空闲谁接活」的判据 |
| `wait`（等回复 / 等状态变化） | `agent-messaging.js:436-516` | 扩一个 `tasks` 参数：等任务状态变化 |
| 本机 socket + 命令行 + MCP 三个入口共用一个核心 | `lib/messaging/{client,cli,mcp-server,daemon-endpoint}.js` | 新工具照同样的「入口无判定」写法加进去 |
| 浏览器下行统一出口 `_sendTo` + `PROJECTIONS` / `VISIBILITY` | `packages/server/relay.js:111-139` | 看板下行登记进两张表 |

### 1.2 机器信息现在上报了什么

逐处查了开发机 → relay 的消息与 relay 的机器表，结论是**没有任何负载数据**：

| 来源 | 字段 | 位置 |
|---|---|---|
| `register` | `machineId`、`defaultWorkDir`、`capabilities`（`messaging/1`） | `lib/ws-client.js` 连接 `open` 回调（`:540`） |
| `active_sessions` 每个会话 | `sessionId`、`cwd`、`mtime`、`tool`、`folderId`、`isRunning`、`phase`、`agent` | `ws-client.js` `mergeActiveSessionMetadata`（`:181`）、`_messagingFields`（`:699`）、`_sendActiveSessions`（`:716`） |
| relay 机器表 `machines.get(id)` | `ws, sessions, sessionsKnown, defaultWorkDir, foldersMigrated, lastLogged, capabilities` | `packages/server/relay.js:501-522` |
| 下发给浏览器的 `machine_list` | 只有 `machineId`、`defaultWorkDir` | `relay.js:575-583` |
| 机器台账（落库） | `tokenHash, label, createdBy, createdAt, lastSeen, defaultOwner` | `packages/server/machine-tokens.js:26`、`:244-250` |
| 用量上报 | ccusage 的 token / 成本（按天），与实时负载无关 | `lib/usage-collector.js` |

全仓库 `lib/` 与 `packages/server/*.js` 里没有 `os.loadavg` / `os.freemem` / `nvidia-smi` 的调用；
没有记录本机装了哪些 agent CLI、什么版本；也没有磁盘余量。第 4 节补齐。

### 1.3 依赖：会话与对话绑定

状态 hook 报告 agent 的对话 ID 与 zmx 会话名。本机 daemon 将绑定持久化到 `agent-bindings.json`，并在 `active_sessions` 中报告。手动命名的会话也可通过 hook 绑定原对话。

任务与迁移依赖下列能力。

| 需要的能力 | 用途 |
|---|---|
| `active_sessions` 里每个会话带 `conversationId` 与 `agent`（claude / codex / opencode） | 任务记录「哪个对话在做」；迁移时知道要搬哪个对话 |
| 本机能按 `conversationId` 查到：agent 种类、cwd、启动命令行（含 `--model` 等参数）、对话文件位置 | 迁移的源端准备（第 5.3 节） |
| 台账条目可标记 `migratedTo: <machineId>`（或删除），`agents restore` 跳过这类条目 | 防止迁走之后源机崩溃恢复又把同一个对话拉起来（第 5.6 节） |
| 目标机写入一条新绑定（会话名 → 对话 ID） | 迁过去之后目标机的 `agents restore` 也能接回它 |

绑定台账没上线之前：任务功能照常可用（只是不记 `conversationId`）；迁移功能整体不可用（`unsupported: no_binding`）。

### 1.4 Claude Code 自带的能力 —— 边界在哪，不重复造

用户明确要求「Claude Code 已有的能力不要重复造」。逐项查了官方文档：

| Claude Code 已有 | 官方说明 | 本设计的做法 |
|---|---|---|
| **跨会话消息**（`ListAgents` / `SendMessage`，本机走每会话 socket；别的机器走 Anthropic 服务器 + Remote Control；`crossSessionInbound` 的 accept / hold / refuse，hold 即「搁置等你批准」） | [cross-session-messaging](https://code.claude.com/docs/en/cross-session-messaging) | 不再做第二套拉取式收件箱 / 搁置草稿。Hare 的消息只覆盖 Claude 覆盖不到的：Codex / OpenCode、普通 shell、跨机且不用 Remote Control、手机上看往来。任务看板**不新增**任何「agent 主动拉消息」的机制 —— 派活走已有的门控粘贴 |
| **空闲 / 退出时回一条通知**（`SendMessage` 的 `notify_when_idle`，仅本机） | 同上「Get a notice when another session goes idle」 | 等任务完成用已有的 `hare_wait`（扩 `tasks` 参数），不做订阅推送 |
| **任务清单**（`TaskCreate/TaskUpdate/TaskGet/TaskList`，`CLAUDE_CODE_TASK_LIST_ID` 让同机多个会话共享 `~/.claude/tasks/<id>/`） | [interactive-mode#task-list](https://code.claude.com/docs/en/interactive-mode)、[env-vars](https://code.claude.com/docs/en/env-vars) | 那是**单个 agent 拆步骤的清单**，粒度是「第 3 步改测试」，只在一台机器、只给 Claude。看板是**人与多台机器上多家 agent 之间的工作项**，粒度是「把 rover 的 GRPO 训练跑通」。两者不同步：agent 认领看板任务后，自己怎么拆步骤仍用它自己的 Task 工具 |
| **定时唤醒 / 循环**（`/loop`、usage limit 重置后自动继续） | interactive-mode「Wait for a usage limit to reset」 | 看板不做定时器。agent 想「空了就去领下一个」时，自己用 `/loop` 之类调 `hare_task_claim { next: true }` 即可 |
| **对话恢复**（`--resume` / `--continue`）；官方明确「要搬整段对话或上下文，用 resume，不要用消息」 | cross-session-messaging 开头 | 迁移的落点就是在目标机上用官方 resume，不自己重放对话（第 5 节） |

### 1.5 参照：Raft（raft.build）

Raft 的看板四列 Todo / In progress / In review / Done，agent 认领、交接、互审；Pro 版有「agent 在电脑间迁移」。
本设计取它的列与「认领 / 交接 / 互审」三个动作，不取它的「人和 agent 同在一个协作空间聊天」—— 那部分已经由会话间消息承担。

---

## 2. 任务看板：模型

### 2.1 任务对象

```text
{ id: "T-42",                       // relay 内单调递增，人和 agent 都好打
  owner: "alice",                   // 看板归属 = dashboard 用户名（agent 建的任务 = 调用方的代理身份）
  title, body,                      // ≤200 字 / ≤8000 字（与消息正文上限一致，派活消息要装得下）
  status: "todo" | "in_progress" | "in_review" | "done" | "canceled",
  priority: "P0" | "P1" | "P2" | "P3",          // 默认 P2
  parentId: string | null, blockedBy: string[], // 同一主人名下的任务号
  progress: { done: number, total: number },   // 直接子任务完成数与总数
  latestReport: string | null,
  createdBy: { user: "alice", ref?: { machineId, sessionId } },   // ref 有值 = agent 建的
  assignee: { machineId, sessionId, agent, conversationId? } | null,
  reviewer: { machineId, sessionId } | "human" | null,             // null = 不需要 review
  requirements: { machine?, agent?, cwd?, gpu?: { minFreeMB } },   // 自动指派 / 推荐用
  auto: false,                      // true = 没人接时由 relay 自动派给「接活」会话（第 2.7 节）
  dispatch: { messageId, kind, at } | null,     // 最近一次派活消息（第 2.5 节）
  result: string | null,            // 完成时的结论，≤8000 字
  version, createdAt, updatedAt, claimedAt, doneAt,
  doc: {machineId, path, name} | {url, name} | null,   // 依据的文档（第 2.11 节）
  folderId: string | null,          // 明确选过的项目文件夹，'none' = 选了不放进项目；下面这几个只发给浏览器（第 2.10 节）
  assigneeTitle, creatorTitle: string | null,                     // 接手、建任务的会话当时显示的名字
  handedBy: { user, ref?, title? } | null,                        // 最近一次是谁交办的
  events: [{ at, actor, kind, text? }] }        // 每任务最多 200 条，超出丢最旧的
```

`actor` 统一写成 `"alice"`（人）或 `"alice@workbox/api-server"`（agent，主人@会话），看板上一眼分清。
`events.kind` ∈ `created | assigned | dispatched | claimed | note | report | handoff | review_requested | approved |
changes_requested | released | auto_released | dispatch_failed | reopened | canceled`。

每个任务最多有一个父任务。父任务可以继续拆分，有子任务的任务须等直接子任务全部完成才能完成。
前置任务须为 `done` 才满足依赖，取消不会解锁后继。阻塞中不能认领、启动 worker 或派活。
父子关系和依赖共同参与环检测，自环、间接环及把祖先作为前置任务均返回 `dependency_cycle`。
看板按树展开，显示当前仍未完成的依赖。单次编排视图显示协调者、执行会话与机器、状态、耗时和最近汇报。
直接子任务全部完成后，relay 将结果与最近汇报按子任务汇总，推送到父任务负责会话，无负责会话时使用创建会话。
父任务的审批与完成继续走原有状态机。

### 2.2 状态机

```
            claim / 派活消息送达                request_review              approve
  todo ───────────────────────────▶ in_progress ─────────────▶ in_review ─────────▶ done
   ▲  ▲                                │  ▲                       │                  │
   │  └──── release / 自动释放 ─────────┘  └── changes_requested ───┘                  │
   │                                   │                                              │
   │                                   └── done（仅 reviewer 为 null 时）──────────────▶┤
   └──────────────────────── reopen（人）◀─────────────────────────────────────────────┘
  任意非终态 ──cancel（人 / 建任务的会话）──▶ canceled
```

| 迁移 | 谁可以 |
|---|---|
| todo → in_progress | 认领者（主人自己的任一 agent 会话）；或派活消息被送达 / 被收件方从 inbox 读走时自动转（认领者 = 被派的会话） |
| in_progress → todo | 当前认领者 `release`；人；自动释放（第 2.8 节） |
| in_progress → in_review | 当前认领者；可同时指定 `reviewer` |
| in_review → done / in_progress | reviewer 会话 `approve` / `changes`；或人。**认领者不能审自己** |
| in_progress → done | 当前认领者，且 `reviewer` 为 null；人 |
| 交接 handoff | 当前认领者或人：换 `assignee`，回到 todo 并给新会话派活消息，送达后自动转 in_progress |
| done / canceled → todo | 人（reopen） |
| → canceled | 人；建任务的那个会话 |

`reviewer` 的默认值：人在 Dashboard 建任务时「需要我审」默认勾选（`"human"`）—— 人派出去的活，多半想自己过目；
agent 建的任务默认 null（agent 给自己拆的子活不该卡在等人），要互审时显式给 `reviewer`。

### 2.3 存哪：relay 持久化（待拍板 1）

用户对**消息**说过「不用保留，让 agent 自己看就行」，消息因此只存内存（`docs/session-messaging.md` 第 11 节）。
任务不一样，建议**持久化**：

| | 消息 | 任务 |
|---|---|---|
| 性质 | 传输：一次送达，送到对方 agent 的上下文里就完成了使命 | 状态：「谁在做什么、做到哪」的唯一真源 |
| 寿命 | 秒到分钟（发 → 送达 → 回复） | 小时到天（排队、做、审、返工） |
| 丢了怎么办 | 发送方 `wait` 拿到 `unknown`，自己重发即可 | 没有人记得：看板清空，正在做的 agent 不知道自己的任务已不存在，人也不知道派过什么 |
| relay 重启频率 | 每次改 relay 代码都要 `systemctl restart`（`CLAUDE.md` 部署 SOP），一天可能好几次 | 同左 —— 只存内存意味着每次部署清空看板 |
| agent 能不能「自己看」 | 能：对方终端里有原文，`read_output` 能看 | 不能：任务的状态、谁认领、review 意见只在 relay 里 |

**怎么存**：relay 数据目录（`users.db` 同目录）下的追加式日志 `tasks.jsonl`，每次变更追加一行事件，启动时重放；
行数超过 2 万或启动时发现过半是过期数据就压实一次（写新快照到临时文件再 `rename`）。不放进 `users.db` 的理由：
sql.js 每次写入都是全库导出 + `writeFileSync`（`packages/server/session-owners.js:3-12` 的注释），`users.db` 里还有头像
（见 [roadmap.md](roadmap.md)「头像挪出 users.db」），任务的进度备注比归属变更频繁得多；追加一行是常数开销，崩溃时最多丢最后半行（重放时丢弃不完整的末行）。
新模块 `packages/server/task-store.js`，形态照 `session-pins.js`：同步内存读、写时同步追加，`init()` 在 listen 前 await（`packages/server/index.js:539-550` 的启动链）。

**保留**：`done` / `canceled` 的任务 30 天后在压实时删除；进行中的不过期。每个用户未结束的任务上限 500。

> 若用户坚持「任务也不落盘」：改成只存内存同样能跑通第一期全部流程，代价是每次部署 relay 看板清空、进行中的任务丢失。这是第 11 节第 1 条。

### 2.4 权限：沿用 `ownOnly`

一条原则：**看板按人分，agent 只碰它主人的看板**，判权全部复用消息的 `_caller` / `_canReach`，不新增第二套规则。

| 动作 | agent（MCP / CLI） | 浏览器 |
|---|---|---|
| 看任务 | `task.owner === 代理身份` | `task.owner === 用户`；管理员且未开「隐藏他人会话」时可看全部（与会话列表 `_canAccess` 同一语义，`relay.js:376-378`） |
| 建任务 | 归属 = 代理身份 | 归属 = 当前用户 |
| 改 / 认领 / 审 | 见 2.2 的表，且 `task.owner === 代理身份` | 同上；管理员在非隐藏模式下可代操作他人任务（事件里记管理员名） |
| 指派给某会话 | 目标会话 `_canReach` 为真，**且其有效主人 === `task.owner`** | 同左 |

最后一条是刻意收紧的：bob 共享给 alice 的会话，alice 可以给它发消息，但不能把 alice 的任务派给它 ——
那个会话里的 agent 代理身份是 bob，它看不到 alice 的看板，接了活也没法更新状态。跨用户的团队看板放第三期。
从共用账号机器上发起的指派只能派给同机的会话，与消息同一条规则（够不着时的 `not_found` 带出路提示）；
管理员对这台机器打开「信任共用账号」后不再有这条限制，其余条件照旧（session-messaging.md 4.2 节）。

限流：每个会话每小时最多建 30 个任务；每个任务的 `note` 事件每 10 秒最多一条（多的合并进上一条）。

### 2.5 任务与消息的关系：派活 = 一条带任务引用的消息

任务是状态（落盘），消息是传输（内存）。派活、交接、请求 review、打回修改，这四个「要让某个 agent 知道并动起来」的动作，
都由 relay 生成一条**带 `taskId` 的消息**，走现成的收件箱 → 门控粘贴 → 回执链路，不另开投递通道：

| 动作 | 收件会话 | 消息 `taskKind` | 消息送达时任务的变化 |
|---|---|---|---|
| 指派 / 自动指派 | 被派的会话 | `assign` | todo → in_progress，`claimedAt` |
| 交接 | 新会话 | `handoff`（正文附上交接备注与最近 10 条事件） | 同上 |
| 请求 review | reviewer 会话 | `review` | 无（已是 in_review） |
| 打回修改 | 当前认领者；它的机器离线时先排队，连上再发 | `changes`（附 review 意见） | 无（已转 in_progress） |

**消息对象的改动**（`agent-messaging.js` / `session-messages.js`）：
- 新增可选字段 `taskId`、`taskKind`。
- 人发起的派活没有发送会话：新增 `fromUser`，此时 `from = null`。要跟着改的地方：`wire` / `summary` / `ref`（`agent-messaging.js:72-88`）、
  `canSeeMessage`（`:780`，加「`fromUser` 是本人」）、`_listSessions` 的 `pendingFromMe`（`same(x.from, …)` 遇 null）、
  store 的分桶（`session-messages.js` `index` / `unindex`，`from` 为 null 时只挂接收桶）。
  这正是消息设计第二期的「人在页面上给会话发消息」（`send_session_message`），在这里一并做掉，后者只是 `taskId` 为空的同一种消息。
- **投递正文仍用 `<hare-message>` 外壳**，只多两个属性：`<hare-message id="m_…" task="T-42" kind="assign" from="alice">`。
  `hooks/status.js` 认投递标记的正则（`lib/messaging/protocol.js` 的 `DELIVERY_TAG_RE`）一个字不用改，自动回复关联照旧。
  `formatDelivery`（`protocol.js:127`）按 `taskKind` 换一段说明文字，例如 assign：
  ```text
  <hare-message id="m_k3x9q2" task="T-42" kind="assign" from="alice">
  # T-42 把 rover 的 GRPO 训练在 L20 上跑通（P1）
  <任务正文>
  </hare-message>
  这是 Hare 任务看板派给你的任务，已记为「进行中」。做完后调用 hare_task_update（status=done 或 in_review，
  附 result）或运行 `hare task done T-42 -m "<结论>"`；做不了就 `hare task release T-42 -m "<原因>"`。
  ```
- **回复的去向**：对派活消息的回复（显式或 Stop 自动回复）**记成任务的 `report` 事件**，不再生成回给发送会话的消息
  （`fromUser` 的消息没有发送会话可回）。发送方是 agent 会话时，它用 `hare_wait { tasks: [...] }` 等状态变化，或 `hare_task_get` 看事件。
- **消息失败的处理**：派活消息 `undeliverable` / `expired` → 任务 `assignee` 清空、留在 todo，记 `dispatch_failed`（原因照搬消息的 reason）；
  `unknown`（粘贴了但没回执）→ 按「已送达」处理并记一条警告事件 —— 宁可让人看到「可能没收到」，也不重派（至多一次）。

**relay 重启时**消息全丢（内存），任务还在。任务里记着 `dispatch.messageId`：机器重新 `register` 后，对
「todo + 有 assignee + dispatch 尚未确认送达」的任务，relay **用同一个 messageId** 重建并重发派活消息。
daemon 记着粘过的 id（`delivery.js:144`，保留 24 小时），若其实已经粘过，只补回执不再粘贴 —— 跨 relay 重启仍是至多一次。
（daemon 也重启过的极端情况下可能重复粘贴一次，正文带任务号，agent 能认出重复。）

### 2.6 并发认领

relay 是单进程、单线程处理消息：每个任务变更在一个同步函数里「读当前状态 → 校验 → 写 → `version++` → 追加日志 → 广播」，
中间没有 `await`，两条认领请求天然串行，不需要锁。

- `claim T-42`：只在 `status === 'todo'` 且（`assignee` 为空或就是调用方）时成功；否则回
  `conflict { status, assignee, version }`，agent 拿到就知道被谁抢了。
- `claim { next: true, filter }`：relay 在同一个同步段里挑出最合适的 todo（第 2.7 节的打分）并认领，返回任务或 `{ task: null }`。
  调用方已经有一个 in_progress 的任务时默认拒绝（`busy`），`allowMultiple: true` 可放开。
- 浏览器的编辑（改标题 / 正文 / 优先级 / 拖列）带上看到的 `version`（`ifVersion`），不一致回 `conflict`，前端用最新数据重画，**不静默覆盖**。
  agent 的状态变更不强制带 `ifVersion`（状态机的起点校验已经挡住了大部分冲突），带了就校验。
- 广播给浏览器的是不带 `events` 的摘要（含 `lastEvent` 与 `version`），只发给握手时声明 `capability=task-summary/1` 的页面；
  打开着的详情发现手里的事件比任务旧，就用 `get_task` 重取。没声明的旧页面仍收全量，否则它的时间线会被清空。

### 2.7 与负载均衡结合：拉 + 推

两种方式都要，各管一种场景：

**拉（谁空闲谁认领）**：agent 自己调 `hare_task_claim { next: true }`。适合用户开了一排 worker 会话、让它们用 `/loop` 之类自己去领的玩法。
Hare 不提供定时器（第 1.4 节）。

**推（relay 推荐 / 自动指派）**：
- `hare_task_suggest T-42` / 看板上「推荐」按钮：返回排好序的候选会话与候选机器，每条带理由（「idle 12 分钟、cwd 相同、workbox CPU 18%」）。不改任何状态。
- `auto: true` 的任务（建任务时选「自动派」，或 `assignTo: "auto"`）：relay 在以下时机尝试派出 —— 任务进入 todo、某会话 phase 变成 idle、机器负载更新；
  2 秒防抖。优先从**标记了「接活」的空闲会话**中选择（下段）。没有候选时尝试按配额启动 worker；配额已满或没有合适的机器时，任务留在 todo 等待。

**「接活」标记**：自动指派只派给主人明确标了「接活」的会话。理由：用户的 idle 会话大多是「人刚看完、正要接着打字」，
往里粘一个任务会撞上人的思路（消息设计第 3.3 节的门控只防正在打字的 10 秒，防不住「人刚走开 30 秒」）。
标记由人在 Dashboard 会话右键里切，或会话里的 agent 自己 `hare task worker on`（只能标自己）；
存在 `task-store.js` 里，按 `machineId + sessionId`，接会话改名 / 删除（与归属、置顶同三处，`relay.js:765-779`）。

**打分**（纯函数 `packages/server/placement.js`，任务推荐与第 4.3 节的机器推荐共用）：

| 项 | 规则 |
|---|---|
| 项目 | agent 建的任务只在它自己的项目里派：发起会话归在侧栏哪个文件夹，就只派给这个文件夹里的会话；发起会话没归档时，只派给它那台机器上、与它同目录或在它目录下的会话。人从看板建的任务不受此限 |
| 硬条件 | 会话 phase 为 idle；有 `messaging/1` 与 `tasks/1` 能力；有效主人 === 任务主人；没有 in_progress 任务；满足 `requirements` 的 machine / agent / cwd 前缀；GPU 要求时该机空闲显存够 |
| 目录 | cwd 与 `requirements.cwd` 相同 +40，是其子目录或父目录 +25，同名仓库（最后一级目录名相同）+10 |
| 机器余量 | `(1 − CPU 利用率) × 15 + 内存可用比例 × 10`（第 4 节的数据）；GPU 要求时 `空闲显存比例 × 20` |
| 公平 | idle 时长每分钟 +1，封顶 +15（久没活的先接） |
| 同分 | 按 `machineId/sessionId` 字典序，保证结果可复现、测试可断言 |

没有合适的空闲接活会话时，relay 为已就绪的自动任务预约 worker。显式请求使用同一选择流程，例如
`hare_spawn { "taskId": "T-42", "name": "登录页修复" }`。请用主人一眼能看懂的几个字说明 worker 做什么，避免编号或随机串。
`name` 必填，只用于新起的会话。复用空闲 worker 时保留它的名字和地址。
自动派活和看板上的「新起工作会话」取任务标题的前 40 个 Unicode 码点。名字中的点、冒号和空白会转换为连字符。
名字清洗后不可用时，显式请求返回 `bad_request`，使用标题的入口改用任务号。名字在所选机器上已占用时，依次加 `-2`、`-3`。以返回的 worker 地址为准。
任务指定的 harness 优先，其次使用主人设置的默认 harness（初始为 Claude）。在符合要求的机器中优先使用用户默认机器，再按 placement 排序。
agent 建的任务只在项目所在的机器上开新会话：发起会话归了文件夹时，候选机器是这个文件夹里有在线会话的机器，目录取文件夹在那台机器上最近活动的会话的目录（和网页上「在文件夹里新建会话」一样），新会话启动后自动归进这个文件夹；发起会话没归档时，只在它那台机器、它的目录里开。`requirements.cwd` 也必须在项目目录里（同目录或子目录），否则返回 `no_target`。项目在在线机器上一个会话都没有时同样返回 `no_target`。
不受项目限制的任务（人从看板建的）目录取 `requirements.cwd` 或选中机器的默认工作目录。只有声明 `spawn/2` 的 daemon 可以接新会话的启动请求，使用本机的 zmx 启动。
新会话可接活且有侧栏标记，启动后报告对应 harness 的 idle 状态时才收派活消息。
每个用户的自动会话上限初始为 2，可在设置中调整，0 关闭自动启动。启动中的预约和已存在的自动会话均占名额。
任务完成保留会话，空闲时可接后续任务。配额不足时，自动任务留在队列，显式申请返回 `worker_limit`。

### 2.8 任务跟着对话走，不跟着 会话名走

- 认领时记下 `assignee.conversationId`（有绑定时）。会话改名：接 `session_renamed`，任务里的 sessionId 跟着改（与消息、置顶同一处）。
- **崩溃恢复 / 迁移后**，同一个 `conversationId` 出现在别的会话（甚至别的机器）上：relay 在 `active_sessions` 更新时按 `conversationId`
  找到原任务，把 `assignee` 指过去并记一条事件。所以 `agents restore` 与第 5 节的迁移都不会让任务「失主」。
- **自动释放**：认领会话所在机器**在线**、列表里已经没有这个会话、也找不到同 `conversationId` 的会话，持续 30 分钟 → 任务回 todo（`auto_released`）。
  机器**离线**时不释放（可能只是网络断了，恢复后 agent 还在做）。30 分钟给崩溃恢复留出余量。
- 停止会话（`stop_terminal`，人的明确操作）：立即释放，记 `released`。

---

### 2.9 任务进展推给建任务的会话；只认当前这次派发（2026-11-27，借鉴 Orca 的 `worker_done` 与 T3 Code 的「完成就唤醒」）

- **进展推送**：任务由 agent 会话建的（`createdBy.ref`），别人触发了 汇报（report，含 Stop 自动回复）/ 完成 / review 通过 / 提交 review /
  打回 / 退回待办 / 取消 / 派活没送到 时，relay 生成一条 `taskKind: 'status'`、`expectReply: false` 的消息，走消息的门控粘贴送回建任务的会话
  （外壳 `<hare-message … kind="status" from="task-board">`，说明「不用回复」）。它不用一直挂着 `hare_wait { tasks }`。
  - 自己触发的不推；它此刻挂着的 wait 已经拿到这次变化的不推；建任务的机器没声明 `msg-push/1` 的不推，
    机器只是暂时断线的排队，等它回来再推。
  - 进展通知不能回复（`bad_request`），建任务的会话处理它那一轮的自动回复也不记成汇报。
- **只认当前这次派发**（相当于 Orca 要求 `worker_done` 带对 taskId + dispatchId）：对派活消息的回答，来自当前派活消息、或来自当前认领者才记成汇报；
  改派 / 交接之后旧会话迟到的回答只记一条 note（不算汇报、不推）。完成 / 提交 review / 释放本来就只有当前认领者能做（2.2 节）。

### 2.10 任务所在的项目与会话的名字

规则在 `packages/server/task-project.mts`。这几个字段只发给浏览器，agent 的返回里没有。

**项目** `folderId` 是任务主人的一个[项目文件夹](session-folders.md)，任务显示在它的[项目页](project-page.md)上。按顺序取第一个有的：

1. 明确选过的：人在页面上建任务时选的文件夹，改任务时选的文件夹或「不放进项目」；agent 建的任务，是建的那一刻发起会话所在的文件夹；
2. 接手的会话所在的文件夹；
3. 建任务的会话所在的文件夹；
4. 父任务的项目。

都没有就是 `null`（未归类）。后三条现算，会话挪了文件夹，任务跟着换。删除文件夹时，明确放在里面的任务提到上一层。
任务失去它跟着的那个会话时（重开、退回待办、派活没送到、会话被停掉），relay 把当时的项目记成明确选过的，任务留在原处。
改项目不记事件，任务「多久没动静」按最后一条事件算，不受影响。它**只决定任务显示在哪个项目里**，不改 agent 派活的范围（2.7 节）。

文件夹是每个人私有的：`folderId` 只发给任务主人，管理员能看到、能改这个任务，但收到的任务里没有这个字段，也不能替主人改。

**名字**：指派、交接、认领时记下接手会话在列表里显示的名字，建任务时记下发起会话的，会话没了以后还说得出是谁。
会话改名、后来有了标题，没结束的任务里记的名字跟着换。任务退回待办后 `assigneeTitle` 留着，是最近接手过的那个会话。这个版本之前的任务没有记，为 `null`。

**谁交办的** `handedBy`：会话交办的带 `ref` 和 `title`，人交办的只有 `user`。自动指派、自己认领和旧任务没有交办人，用建任务的会话或人。
会话做自己建的任务时为 `null`。

### 2.11 任务依据的文档

`doc` 是这件活依据的一份文档：某台开发机上的文件 `{machineId, path, name}`，或网页、飞书文档 `{url, name}`。只在网页上建任务时能给（项目页的「按这份做」），建好以后不能改。
派活、交接、送审的消息里都带一行「依据的文档：…」；文件在另一台机器上时写明是哪台。它只是个位置，不带来任何权限：谁打开都按那份文档自己的规则。
路径要是绝对路径，地址要是 http(s)，名字最长 200 字、不能换行，不合格时整个请求回 `bad_request`，不留下任务。实现在 `task-document.mts`，测试在 `packages/server/tests/task-document.test.mts`。

## 3. 任务看板：工具与协议

### 3.1 agent 入口

| MCP 工具 | 命令行 | 说明 |
|---|---|---|
| `hare_task_list` | `task ls [--status S] [--mine] [--query Q]` | 默认列未结束的；`--mine` = 认领者是自己 |
| `hare_task_get` | `task show T-42` | 全文 + 最近 50 条事件 |
| `hare_task_create` | `task new -t <标题> [-m 正文] [--assign <ref>\|auto] [--review <ref>\|human] [--priority P1] [--cwd …] [--agent …]` | 返回任务；给了 `assign` 立即派活 |
| `hare_task_claim` | `task claim T-42` / `task claim --next [--query Q]` | 第 2.6 节 |
| `hare_task_update` | `task note T-42 -m …` / `task done T-42 -m 结论` / `task review T-42 [--to <ref>]` / `task handoff T-42 --to <ref> -m 备注` / `task release T-42 -m 原因` | `{ id, status?, note?, result?, reviewer?, handoffTo?, ifVersion? }` |
| `hare_task_review` | `task approve T-42 [-m]` / `task reject T-42 -m 意见` | 只有 reviewer 会话能调 |
| `hare_task_fanout` | `task fanout --parent T-42 --children JSON`，或用 `-t 标题` 创建父任务 | 原子创建一组子任务。每项有唯一的 `key`、标题，可指定正文、接收会话、reviewer、requirements 及前置任务。目标默认 auto，前置项可引用同批 key 或已有任务号。返回父任务及按输入顺序排列的子任务。 |
| `hare_spawn { taskId, name }` | `hare task spawn T-42 --name "登录页修复"` | 为已有任务分配 worker，返回任务和实际地址。name 只用于新会话 |

`hare_wait` 接受 `tasks: string[]`。用 `task_changed` 等变化，`task_done` 等任一结束，`tasks_done` 等全部结束（命令行 `task wait T-2 T-3 --until any|all`）。返回各子任务状态与结果。结束包括完成和取消，依赖仅在完成时解锁。
`task new --parent T-1 --blocked-by T-2,T-3` 可单独建子任务，`task links` 与 `hare_task_update` 可修改关系。
旧日志中没有关系字段的任务作为无依赖的根任务载入。任务树与尚待发送的派活、汇总随 relay 重启恢复。
`hare_list_sessions` 的返回里每个会话带 `task`（它正在做的任务号）。
`hare task worker on|off` 与 MCP 工具 `hare_task_worker { on }` 都只设置当前会话是否接受自动指派。
工具描述里写清「这是跨机器、跨 agent 的工作项看板；你自己拆步骤请继续用你自己的任务清单」，避免 Claude 把两者混用。

### 3.2 开发机 ↔ relay

全部是 agent 发起的请求，登记进 `AGENT_POLICY`（`agent-messaging.js:44-52`），回执沿用 `agent_result{requestId, result|error}`：

| type | 字段 |
|---|---|
| `agent_task_list` | requestId, fromSessionId, filter |
| `agent_task_get` | requestId, fromSessionId, id |
| `agent_task_create` | requestId, fromSessionId, title, body, assignTo?, reviewer?, priority?, requirements?, auto?, parentId?, blockedBy? |
| `agent_task_fanout` | requestId, fromSessionId, title 或 parentId, children |
| `agent_spawn` | requestId, fromSessionId, taskId, name |
| `agent_task_claim` | requestId, fromSessionId, id? \| next+filter, allowMultiple? |
| `agent_task_update` | requestId, fromSessionId, id, status?, note?, result?, reviewer?, handoffTo?, ifVersion?, parentId?, blockedBy? |
| `agent_task_review` | requestId, fromSessionId, id, verdict (`approve` \| `changes`), note? |
| `agent_task_suggest` | requestId, fromSessionId, id \| requirements |
| `agent_task_worker` | requestId, fromSessionId, on |

新错误码：`not_found`（与 `denied` 不区分，不透露别人任务是否存在）、`conflict`、`bad_transition`、`busy`、`assignee_not_owner`。
`msg_deliver` 增加 `taskId` / `taskKind` / `fromUser` 三个可选字段（`lib/ws-client.js` 的 `MESSAGE_FIELDS` 登记类型）；
`register.capabilities` 增加 `tasks/1`。实现放在新文件 `packages/server/agent-tasks.js`（与 `agent-messaging.js` 平行，共享 `_caller` / `_canReach`，
把这两个抽到 `packages/server/agent-identity.js`），`relay.js` 只做分发与生命周期接线。

### 3.3 浏览器

| 方向 | type | 鉴权 / 可见性 |
|---|---|---|
| 浏览器 → relay | `list_tasks`（filter） | `BROWSER_POLICY` 登记，`noMachine: true`；结果在 `PROJECTIONS.tasks` 里按 2.4 过滤 |
| 浏览器 → relay | `create_task` / `update_task` / `assign_task` / `review_task` / `set_task_worker` | 新增策略字段 `task: m => m.taskId`（校验任务归属）；指派类同时校验目标会话 `session` |
| relay → 浏览器 | `tasks`（全量）、`task`（单条变更，含删除标记）、`task_result` / `task_error` / `task_fanout_result`（对请求的回复） | `PROJECTIONS` / `VISIBILITY` 登记，走 `_sendTo`；2.10 节的字段在投影里补上 |

`create_task` 可以带 `doc`（第 2.11 节，relay 声明 `task-doc/1` 时）。`create_task`、`fanout_tasks`（父任务和每个子任务）、`update_task` 可以带 `folderId`，须是任务主人自己的文件夹。建任务时不带或给 `null` 表示不指定，跟着会话走；`update_task` 给 `null` 表示不放进任何项目，之后不再跟着会话走。
文件夹不存在或不是本人的，回同一个 `task_error`，code 为 `folder_not_found`。
只有项目跟着会话变了的任务，`version` 不变，以 `task` 摘要补发给任务主人声明了 `task-summary/1` 的页面。

`STRING_FIELDS`（`relay.js:60`）补 `title`、`body`、`taskId`。浏览器 → relay 的新类型都要进 `BROWSER_POLICY`，否则会被丢弃（这是好事）；
带 `sessionId` 的新请求被拒时回 `pty_error` 会关掉终端标签（LESSONS_LEARNED「2026-11-20 会话间消息前端」），看板请求的错误改回 `task_error`。

### 3.4 版本兼容

| 组合 | 表现 |
|---|---|
| 新 relay + 旧 daemon（没有 `tasks/1`） | 该机器的会话不能被指派 / 自动派（回 `unsupported_daemon`），但它上面的人仍能在看板上手动拖状态 |
| 旧 relay + 新 daemon | `agent_task_*` 被旧 relay 当成未登记的 `agent_*` 丢弃；daemon 看 `relay_hello.capabilities` 里没有 `tasks/1`，本机 socket 立即回 `unsupported` |
| 新前端 + 旧 relay | 没收到过 `tasks` 就不显示看板入口（同消息面板的做法）。`whoami.features` 里没有 `project-page/1` 的 relay 不带 2.10 节的字段，也会忽略请求里的 `folderId` |
| 旧前端 + 新 relay | 忽略 2.10 节的字段，其余不变 |
| 旧 relay 读新 relay 写过的 `tasks.jsonl`（回退，或集群里版本不一致） | 任务照常用，但旧 relay 不认识 2.10 节的字段，会把任务里存着的 `folderId` 也发给管理员、把会话名也发给任务主人的 agent。集群要先把每个节点都升级 |
| gpubox1 的旧检出 | 按旧 daemon 处理 |

部署顺序同消息：relay → 各开发机 daemon → 前端。

---

## 4. 负载感知

### 4.1 daemon 上报什么、怎么采

新消息 `machine_stats`（开发机 → relay），daemon 每 15 秒采一次；与上次相比 CPU / GPU 利用率变化不到 10 个百分点、内存与显存变化不到 5% 时不发，
但至少 60 秒发一次（兼作「负载数据还活着」的心跳）。

```json
{ "type": "machine_stats", "at": 1764000000000,
  "os": { "platform": "linux", "arch": "x64", "release": "6.8.0" },
  "cpu": { "cores": 64, "load1": 12.4, "util": 0.19 },
  "mem": { "totalMB": 515000, "availMB": 402000 },
  "gpus": [{ "index": 3, "busId": "00000000:81:00.0", "name": "NVIDIA L20", "util": 0.0,
             "memUsedMB": 512, "memTotalMB": 46068 }],
  "gpuError": null,
  "disk": [{ "path": "/home/sam/data", "freeGB": 820 }, { "path": "/", "freeGB": 31 }],
  "agents": { "claude": "2.1.329", "codex": "0.171.0", "opencode": "1.19.5" } }
```

| 项 | 采法 | 注意 |
|---|---|---|
| CPU | `os.cpus()` 两次采样的时间差算利用率；`os.loadavg()` 作参考 | Windows 上 `loadavg` 恒为 0，只用利用率 |
| 内存 | Linux 读 `/proc/meminfo` 的 `MemAvailable`；macOS 用 `os.freemem()` 加 `vm_stat` 的 inactive + speculative 页 | macOS 的 `os.freemem()` 不含可回收的 inactive 页，直接用会把 workbox 永远显示成「快满了」 |
| GPU | 有 `nvidia-smi` 才跑：`nvidia-smi --query-gpu=index,pci.bus_id,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`，**异步 `execFile`、3 秒超时** | 编号用 nvidia-smi 的编号并带上 `busId` —— GpuRig 上不加 `CUDA_DEVICE_ORDER=PCI_BUS_ID` 时 PyTorch 的编号与 nvidia-smi 不一致，推荐结果里写「GPU 3（L20）」才不会让人或 agent 用错卡。驱动与内核模块版本不一致时 nvidia-smi 会报错，填 `gpuError`，不当成「没有 GPU」 |
| 磁盘 | `fs.statfs`：`defaultWorkDir` 与 `~` 所在分区；配置项 `stats.diskPaths` 可追加（GpuRig 的 `/` 快满、大文件在另一块数据盘上，两个都要报） | — |
| agent 版本 | daemon 启动时与每小时各跑一次 `claude --version` / `codex --version` / `opencode --version`（异步、5 秒超时，不在 PATH 上就不报） | 迁移的硬条件（第 5.4 节）；也给 `ls` 显示 |

所有采集都是异步子进程或纯内存读，**不用 `spawnSync`**：daemon 的事件循环还要转终端输出（LESSONS_LEARNED「2026-11-19 性能实测」）。
采集代码放新文件 `lib/machine-stats.js`（纯函数解析 + 一个采集器），`ws-client.js` 只负责定时发送。

**忙闲会话数不由 daemon 报**，由 relay 从已有的 `active_sessions`（每个会话的 `phase` 与 `agent`）按看的人现算 ——
daemon 报的是整机数，会把别人的会话数漏给普通用户；relay 现算时可以只数这个人看得见的会话。

### 4.2 relay：存放与下发

- 存在机器表 `machines.get(id).stats`（内存，随连接；断线即清空 —— 离线机器的负载没有意义）。
- 浏览器：`machine_list`（`relay.js:575-583`）增加 `stats`，新连上的浏览器第一份列表就有；之后的变化以新类型 `machine_stats` 广播，
  在 `PROJECTIONS` 里附上按这个人可见会话现算的 `{ agentSessions, running, idle, waiting }`。
- agent：`hare_list_sessions` 返回的 `machines[]` 每项增加 `load`（CPU / 内存 / GPU 摘要 + 可见会话忙闲数）与 `agents` 版本。
- 机器能力：`register.capabilities` 增加 `stats/1`；旧 daemon 不报，界面上该机器负载显示「—」，推荐时排在有数据的机器之后（不排除）。

### 4.3 推荐目标机：`placement.js`

一个纯函数，任务推荐（第 2.7 节）、新建会话、迁移三处共用：

```text
rankMachines({ machines, purpose: "new_session" | "migrate" | "task", requirements, principal, source? })
  → [{ machineId, score, reasons: [...], blockers: [...] }]   // blockers 非空的排在最后、标灰，不删掉（让人知道为什么不行）
```

| 项 | 规则 |
|---|---|
| 硬条件（不满足进 blockers） | 在线；有对应能力（`migrate/1` 等）；要求的 agent CLI 已装，迁移时版本 ≥ 源机版本；要求 GPU 时有一张卡空闲显存 ≥ `minFreeMB`；可用磁盘 ≥ 2GB（迁移再加上要传的大小）；`gpuError` 时 GPU 要求一律不满足 |
| 「我的机器」 | agent 发起的推荐只在主人的机器里挑：主人是该机 `defaultOwner`，或在该机上有自己的会话。人在页面上可以看到全部在线机器（与现在新建会话的行为一致，`relay.js:48-50`），但不是「我的机器」的排在后面并注明 |
| 软分（0–100） | CPU 余量 30、内存余量 25、GPU 余量 25（没有 GPU 要求时这 25 分按比例摊给前两项）、在跑的 agent 会话少 20（`running` 数 / CPU 核数） |
| 就近 | 迁移：目标机上已有同一 git 远端的仓库 +15（第 5.3 节的探测结果）；新建会话：该机已有 cwd 相同的会话 +10 |
| 解释 | 每一项加减分都写进 `reasons`，例如 `["CPU 空闲 81%", "L20 空闲显存 45GB", "已有 rover 仓库"]`；同分按 machineId 字典序 |

入口：MCP `hare_suggest_target`（`{ purpose, requirements }`）、命令行 `hare machines [--suggest new|task|migrate]`、
Dashboard 目录页的推荐提示（显示理由，点击「改用它」选择）、迁移对话框的候选列表。

---

## 5. agent 跨机迁移

### 5.1 三家 agent 的对话存储与恢复（已查官方文档 / 源码）

| | Claude Code（本机 2.1.329） | Codex（本机 0.171.0） | OpenCode（本机 1.19.5） |
|---|---|---|---|
| 存储 | `~/.claude/projects/<项目>/<sessionId>.jsonl`；`<项目>` = cwd 里**所有非字母数字字符换成 `-`**，超过 200 字符截断并加整条路径的哈希；`CLAUDE_CONFIG_DIR` 改整个根目录（[sessions](https://code.claude.com/docs/en/sessions)「Where transcripts are stored」） | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<时间戳>-<uuid>.jsonl`，超过 7 天的压成 `.jsonl.zst`；首行 `session_meta` 带 `id`、`cwd`（源码 `codex-rs/rollout/src/lib.rs`、`rollout/src/compression.rs`） | SQLite 单文件 `~/.local/share/opencode/opencode.db`（`OPENCODE_DB` 可改），`session` 表带 `project_id`、`directory`；项目 ID 取 git origin 的哈希 → `.git/opencode` → 首个根提交（[troubleshooting](https://opencode.ai/docs/troubleshooting)、源码 `packages/core/src/project.ts`） |
| 同搬的附属数据 | `projects/<项目>/<sid>/` 下的 `subagents/`、`tool-results/`、`mcp-tasks/`；`file-history/<sid>/`（检查点回滚用）。`shell-snapshots/`、`session-env/` 不用搬（[claude-directory](https://code.claude.com/docs/en/claude-directory)「Application data」） | 索引库 `state_5.sqlite` 与分页历史 `thread_history_1.sqlite` **不搬**：按 ID 找不到时会回退扫描文件名并修复索引（`rollout/src/list.rs`），分页历史是 rollout 文件的投影、缺了从头补（`thread-store/src/local/thread_history.rs`） | 不需要：官方导出就是整段会话 |
| 按 ID 恢复 | `claude --resume <id>` 可在任何目录执行：先找当前项目，再找本机其他项目，**只有恰好一个项目里有这个 ID 才恢复**（手工拷出两份会直接报找不到）；也可 `--resume <jsonl 绝对路径>` | `codex resume <uuid>`；当前目录与会话记录的不同时会弹窗问用哪个，`-C <目录>` 优先级最高、等于用指定目录（[CLI reference](https://developers.openai.com/codex/cli/reference)、源码 `tui/src/session_resume.rs`） | `opencode -s <id>`；按 ID 取会话不按项目过滤 |
| 官方迁移手段 | 无本机 → 本机。`--teleport` 只能云端 → 本地单向（[claude-code-on-the-web](https://code.claude.com/docs/en/claude-code-on-the-web)） | 无（`codex migrate-rollouts` 是本机格式升级） | **有**：`opencode export <id>` 输出 `{info, messages[{info, parts}]}`（不含子会话、todo、快照）；`opencode import <file>` 保留会话 ID，并把 `projectID` / `directory` 改写成**执行导入时所在目录**对应的值（源码 `src/cli/cmd/import.ts`、`export.ts`） |
| 格式稳定性 | 官方说明是内部格式、跨版本会变 | 同左（有 `history_mode` 等演进字段） | 导出格式是官方 CLI 的输入输出 |

**实测结论**（2026-11-25，本机真 CLI，各自在临时 HOME 里跑，不碰真实 `~/.claude` / `~/.codex` / OpenCode 数据库；原「未查实」三条）：
1. **Claude**：把 transcript 放进**目标 cwd 的编码项目目录**后，在目标 cwd 里 `claude --resume <id> "<prompt>"` 能接回同一段对话（问暗号答对），进程工作目录就是启动时的目标 cwd，不会切回记录里的旧路径。所以落地时按目标 cwd 重算项目目录名，不沿用源机的目录名。
2. **Codex**：只拷 rollout 文件（按 `sessions/` 下原相对路径），不拷 `state_5.sqlite` / `thread_history_1.sqlite`，`codex resume -C <目标目录> <uuid> "<prompt>"` 能完整恢复，`-C` 生效（新一轮的 cwd 是目标目录）；`.jsonl.zst` 会被 Codex **就地解压成 `.jsonl`**，所以回滚要把两种文件名都删。（本机 Codex 账号额度到 11-27，模型回答那一步在额度恢复前测不了；恢复和 cwd 已用真 CLI 确认。）
3. **OpenCode**：`opencode export <id>` → 目标 HOME 里在目标 cwd 执行 `opencode import <file>`：会话 ID 不变，`directory` / `projectID` 改成目标目录对应的值；之后 `opencode run -s <id> "<问题>"` 在同一会话里作答（问暗号答对）。**但 TUI 的 `opencode -s <id> --prompt "<p>"` 只恢复、不提交 prompt**
（真 agent 迁移测试里实测：新会话显示了历史，输入框是空的，验证等满 120 秒失败、自动回滚）。所以 OpenCode 的恢复命令是
`opencode run -s <id> "<迁移说明>" && opencode -s <id>`：先用官方非交互命令答完迁移说明那一轮（插件照常报 hook，验证据此通过），再开 TUI。

另外两条实测得到的坑：`codex exec` / `opencode run` 在 stdin 不是终端且没关时会一直等输入（实现里调外部命令一律 `stdin` 接 `/dev/null`）；临时 HOME 里 OpenCode 认不出 `deepseek/deepseek-v4-flash` 这个模型名（报 `ProviderModelNotFoundError`，界面上只显示 `UnknownError`），实测用 `deepseek/deepseek-flash`。

### 5.2 迁移流程

迁移一律由**人在 Dashboard 发起**（第一期；理由见 5.7）。一次迁移是 relay 上的一条记录，状态机：

```
planning ──▶ planned ──(人确认)──▶ freezing ──▶ copying ──▶ starting ──▶ verifying ──▶ done
   │            │                     │            │            │             │
   └─ blocked   └─ 人取消              └────────────┴────────────┴─────────────┴──▶ rolling_back ──▶ rolled_back / failed
```

| 步骤 | 谁做 | 内容 |
|---|---|---|
| ① 规划（只读） | 源机 daemon `migrate_prepare` | 从绑定台账按 `conversationId` 拿 agent、cwd、启动参数；列出要搬的文件与大小（5.1 表）；cwd 的 git 信息：仓库根、`origin` 地址、分支、HEAD、`git status --porcelain` 条数、未推送提交数、未跟踪且未忽略的文件清单与大小 |
| ② 探测（只读） | 目标机 daemon `migrate_probe` | 目标路径（5.3）是否存在、是不是同一 `origin` 的仓库、干不干净；agent CLI 版本；登录态（用各家官方命令，实现时以 `--help` 核对，查不到的那家只提示不阻断）；磁盘余量；目标机上是否已有同 ID 的对话（有且内容不同 → blocker：两边已经分叉） |
| ③ 展示计划 | Dashboard | 要搬的文件与大小、代码同步方式、目标目录、所有 warnings / blockers；有 blocker 时确认按钮不可用 |
| ④ 冻结 | relay + 源机 | 源会话 phase 必须是 `idle`（`running` / `waiting` 一律拒绝 —— 不打断正在干活或等人确认的 agent）。relay 把对话租约（5.6）置为 `migrating`；源机 daemon 结束窗格里的 agent 进程（按 `pane_pid` 的子进程找，SIGTERM，10 秒内等它退出、文件写完），窗格留在 shell 并打印一行「正在迁移到 B …」 |
| ⑤ 传输 | 源机 → relay → 目标机 | 经已有的机器 WebSocket 分块（256KB、base64、每块带序号，每文件带 sha256），目标机每 8 块回一次 ack 做流控；relay 只转发不落盘、不缓存超过窗口的数据；单次上限 500MB。先写到目标机暂存目录 `<HARE_HOME>/migrations/<迁移id>/`，全部校验通过再移到正式位置 |
| ⑥ 落地 | 目标机 daemon | 代码同步（5.3）；对话文件放到正式位置：Claude 放进 `~/.claude/projects/<目标 cwd 的编码>/`（编码结果超过 200 字符时不自己算哈希，列为 blocker）；Codex 按原相对路径放进 `$CODEX_HOME/sessions/`；OpenCode 在目标 cwd 里跑 `opencode import <文件>` |
| ⑦ 启动 | 目标机 daemon | 新建 zmx 会话（优先沿用原会话名，撞名加 `-m`），cwd = 目标目录，命令 = 恢复命令（Claude `claude --resume <id>`、Codex `codex resume <id> -C <目录>`、OpenCode `opencode -s <id>`）+ 绑定台账记下的原启动参数（模型、权限模式）；首轮 prompt 用命令行参数给出「迁移说明」（5.4），各家是否支持「恢复 + 首轮 prompt」实现时以 `--help` 核对，不支持的那家改成排队消息，等它第一次 Stop 后投递 |
| ⑧ 验证 | relay | 60 秒内收到新会话的 hook 事件且其 agent `session_id` === `conversationId`，并完成迁移说明那一轮（Stop）→ 通过；写入目标机绑定台账 |
| ⑨ 收尾 | relay + 两端 | 租约指向新位置；源机绑定台账标 `migratedTo`；源机对话文件移入 `<HARE_HOME>/migrated/<迁移id>/`（保留 30 天，见 5.6 与待拍板 4）；关掉源 zmx 会话；任务的 `assignee` 按 `conversationId` 指到新会话（第 2.8 节）；发往源会话、还在排队的消息改投新会话（与会话改名迁移同一个函数）；归属台账给新会话登记同一个主人 |

### 5.3 cwd 与代码：只用 git，目标机上开新 worktree

**找目标目录**（按顺序，第一个命中的用）：
1. 目标机上同一绝对路径存在，且是同一 `origin` 的仓库；
2. 目标机配置的工作区根（daemon 配置新项 `migration.workspaceRoots`，默认 `[defaultWorkDir]`）下 3 层以内，有同一 `origin` 的仓库（探测结果缓存 10 分钟）；
3. 都没有：在第一个工作区根下 `git clone <origin>`，前提是目标机 `git ls-remote <origin>` 能通（凭据在目标机自己的 git 配置里，不传）。

源 cwd 是仓库子目录时，按相对仓库根的路径映射。**不是 git 仓库的 cwd 第一期不支持迁移**（blocker），第二期再做目录同步。

**带上源机的工作状态**：

| 源机状态 | 带法 |
|---|---|
| HEAD 已推送、工作区干净 | 什么都不带，目标机 `git fetch origin` |
| 有未推送的提交 | `git bundle create` 打包「远端跟踪分支..HEAD」，目标机从 bundle fetch |
| 有未提交的改动（已跟踪文件） | `git diff --binary HEAD` 生成补丁 |
| 有未跟踪、未被忽略的文件 | 打包带上（总量上限 50MB，超了是 blocker）；**被 `.gitignore` 忽略的一律不带**（`.env`、模型权重、数据集多半在这里） |

**落到哪**：目标机仓库里 `git worktree add <仓库名>.hare-<对话ID前8位> -b hare/migrate/<对话ID前8位> <源 HEAD>`，再在这个新 worktree 里应用 bundle / 补丁 / 未跟踪文件；
这个 worktree 就是迁移后会话的 cwd。**唯一的例外**：目标仓库本身就在同一分支、同一提交、工作区干净、源机也没有任何本地改动时，直接用它，不开 worktree。

为什么不在目标机现有的工作区里直接 checkout / 应用补丁：目标机的那份仓库可能正被别的会话用着、可能有人家没提交的改动，
切分支或打补丁会把别人的工作搅乱 —— 迁移只新增，不改目标机上已有的任何东西。代价是多一个 worktree 目录，第二期给「合回 / 清理」入口（见 [roadmap.md](roadmap.md)「任务看板与跨机迁移」）。

### 5.4 路径、环境与凭据的差异

- **不改对话内容**。对话里引用的绝对路径（工具调用、读过的文件）原样保留：三家的格式都是内部格式，改写它比路径不对更危险。
  取而代之的是迁移说明，作为迁移后的第一轮 prompt：
  ```text
  这个对话刚从 workbox:/Users/kai/rover 迁移到 GpuRig:/home/sam/data/rover.hare-3f9a1c2e（新 worktree，分支 hare/migrate/3f9a1c2e）。
  之前对话里出现的 /Users/kai/rover/… 现在对应 /home/sam/data/rover.hare-3f9a1c2e/…。
  这台机器的环境（conda / node / GPU / 已登录的服务）可能与原机器不同。先确认一下当前目录与 git 状态，然后回复「已就绪」，不要开始新工作。
  ```
- **凭据一律不搬**：agent 登录态（钥匙串、auth.json、`.credentials.json`）、`~/.claude.json` 里的用户级 MCP 配置、ssh key、`.env`。目标机必须自己已登录，规划阶段探测、不满足列 blocker。
- **启动参数**照绑定台账里的原样用；其中出现源机绝对路径的参数（如 `--add-dir /Users/...`）按同一映射替换，替换不了的列 warning。
- **agent 版本**：目标机版本低于源机 → blocker（新版写的格式旧版不一定读得懂）；大版本不同 → warning。
- **用户级 MCP 服务 / hooks** 两边不一致只列 warning（项目级的 `.mcp.json` 跟着仓库走）。Hare 自己的状态 hooks 与消息 MCP 目标机没装 → blocker（否则迁过去的会话看不到状态，也收不到任务）。

### 5.5 权限

- 发起：会话的**主人本人**（归属台账，不含「被共享」与管理员代操作 —— 迁移会把对话全文复制到另一台机器，比读终端更重）。
- 目标机：必须是发起人的「我的机器」（第 4.3 节），管理员可以选任意在线机器但界面上二次确认。
- 共用账号机器（`isSharedAccount`）作为目标时：只有当该机上的会话全属于发起人时允许。这条用的是纯检测，不受「信任共用账号」开关影响。
- 对话内容经过 relay 转发（与终端输出同一条通道，同一信任级别），不落盘；传输日志只记文件名、大小、sha256。

### 5.6 同一个对话不能两边同时跑

四道闸，任何一道都不依赖另一道：

| 闸 | 防的是 |
|---|---|
| **冻结在先**：先结束源 agent、文件写完，再拷贝；目标机启动前源端已经停了 | 拷到一半源端还在写，两份分叉 |
| **relay 对话租约**：`conversationId → { machineId, sessionId, state }`，迁移进行中为 `migrating`；迁移期间任何对这个对话的新迁移、任务派活都被拒绝 | 同一对话被并发发起两次迁移 |
| **源机绑定台账标 `migratedTo`**：`agents restore` 跳过 | 迁走后源机崩溃恢复又把它拉起来（依赖第 1.3 节的接口） |
| **源机对话文件移入 `migrated/` 归档** | 人在源机手动 `claude --resume <id>` / `codex resume <id>`：找不到这个对话，就不会悄悄分叉。归档保留 30 天，可一条命令放回。OpenCode 的会话在数据库里，不动它，只在源机打印提示 —— 这是已知缺口，写进风险 |

租约与迁移记录持久化在 relay（`migrations.jsonl`，与 `tasks.jsonl` 共用一个追加日志模块 `packages/server/append-log.js`）：
relay 在迁移中途重启后，按记录的阶段继续或回滚（④ 之前的直接作废；⑤–⑧ 的一律回滚 —— 不在不确定的状态上往前走）。

### 5.7 失败与回滚

| 失败在 | 回滚 |
|---|---|
| ①–③ | 什么都没动，记录标 `blocked` / 取消 |
| ④ 冻结（agent 不退出） | 不强杀超过 SIGTERM；迁移失败，源 agent 若已退出则在原窗格用恢复命令重新拉起 |
| ⑤ 传输 / ⑥ 落地 | 目标机删掉暂存目录与本次新建的 worktree / 分支（只删本次创建的，按清单）；源机在原窗格重新拉起 agent |
| ⑦ 启动 / ⑧ 验证 | 目标机结束新会话，删掉本次放进去的对话文件；源机重新拉起；租约回到源 |
| ⑨ 收尾 | 已在目标机跑起来，不回滚；未完成的收尾项（如源文件归档）在记录里标出，界面上给「重试收尾」 |

回滚本身失败（例如源机这时离线）→ 迁移标 `failed`，租约保持 `migrating`（宁可两边都不让跑，也不冒双跑的险），界面给出手工处理步骤。

每个主人在 Dashboard 设置中控制 `migration.allowAgents`，默认关闭。agent 规划、确认或重试迁移时，源会话须归主人所有、处于 idle 并且不是调用会话。现有计划与确认流程同样适用于 MCP 和 CLI。

机器的 CPU 或内存可用量持续不超过 10% 达两分钟时，机器页和看板展示可迁移的空闲会话与推荐目标。相邻样本间隔超过 90 秒重新计时。点击建议打开已有迁移对话框并预选目标机，由主人查看计划并确认。
`hare machines --suggest migrate` 和 `hare_suggest_target {purpose:"migrate"}` 返回调用会话有权查看的建议。

---

### 5.8 第一期实现与本设计的差异（2026-11-25）

| 设计 | 实现 | 原因 |
|---|---|---|
| 第一期迁移只给人用，agent 工具放第二期 | 第一期就有 MCP 工具 `hare_migrate` 与 `hare agents migrate`（用户要求三个入口）；**agent 不能迁自己所在的会话** | 用户要求；迁自己等于在一轮中途把自己杀掉 |
| 每 8 块回一次 ack | 目标机按窗口拉（`migrate_pull`，最多 8 块在途），源机按请求供块（`migrate_chunk`） | 拉模式天然限流，relay 只转发不缓存；断线重拉只需 offset |
| 目标机缺 hooks / 消息 MCP 都是 blocker | 缺状态 hooks 是 blocker（验证靠 hook）；缺消息 MCP 只是 warning | 没有消息工具不影响对话本身接着跑 |
| 验证等 60 秒 | 默认 120 秒 | 真 Claude 首轮（读迁移说明、看 git 状态）实测常超过 60 秒 |
| OpenCode 源机上那份删掉 | 源机 OpenCode 数据库里那份**不删**，源窗格里打印一行提示 | `opencode session delete` 不可逆；源会话已关、台账已标 `migratedTo`，`agents restore` 不会再拉起它 |
| 目标机「同一绝对路径」的仓库直接用 | 只认目标机自己地盘（HOME 或 `migration.workspaceRoots`）之下的同路径仓库 | 挂载进来的共享目录、别的账号的路径不是这台机器的工作区 |
| 原启动参数从绑定台账取 | 规划 / 冻结时从 `ps` 读 agent 进程的命令行，按白名单保留（模型、权限模式、`--add-dir` 等），路径参数映射到目标仓库，映射不了的丢掉并列 warning | 绑定台账不记启动参数 |
| 恢复命令带首轮 prompt（三家都用交互式恢复命令） | OpenCode 是 `opencode run -s <id> "<迁移说明>" && opencode -s <id>` 两段 | TUI 恢复时不提交 `--prompt`（5.1 第 3 条） |
| 冻结时窗格首进程就是 agent | 规划阶段报告无法冻结 | agent 退出会关闭这个 zmx 会话，原终端里需要有 shell 才能回滚 |
| — | 目标机新目录里 Claude / Codex 可能弹「信任此文件夹」：迁移**不替用户点**，也不改 `~/.claude.json` / `config.toml`；验证期间需要人在 Dashboard 上点一下（真 agent 测试里由测试扮演用户点） | 信任是用户对目录的授权，自动改配置文件还会和运行中的 agent 抢写 |

错误码：`not_found`（看不见与不存在一样）、`denied`、`not_agent`、`no_binding`、`unsupported_daemon`、`conflict`、`no_target`、`bad_state`、`busy`、`offline`、`migrating`（租约挡住派活）。

## 6. 界面

前端**不保存任务真值**：列表与单条变更都由 relay 按用户投影下发，桌面、手机、多个标签页天然一致（与消息、置顶同一思路）。
纯逻辑放 `frontend/src/tasks.js`（归并 `tasks` / `task`、按列分组、排序、过滤），可单测。

### 6.1 桌面

- **看板**：主区新增「看板」标签页（与像素小镇、用量并列，`Dashboard.jsx` 的 `lazyPanel` 懒加载，外壳绝对定位、不进 flex 行 ——
  LESSONS_LEARNED「2026-11-20 懒加载外壳别进 flex 行」）。四列待办 / 进行中 / 待审 / 完成，已取消的折叠在「完成」下面。
  - 卡片：任务号、标题、优先级色条、认领者（`机器/会话` + 状态灯，点了打开那个终端）、reviewer、在当前列待了多久、最后一条事件摘要；
    `auto` 任务没人接时显示「等空闲 worker」。
  - 拖卡换列（带 `ifVersion`，冲突时卡片弹回并刷新）；点卡片开右侧抽屉：正文、事件时间线（agent 的 `report` 可展开全文）、操作按钮
    （指派 —— 下拉里第一项是「推荐」，展开是 `placement` 的排序与理由；自动派；通过 / 退回；重开；取消）。
  - 顶部：新建任务（标题、正文、优先级、「需要我审」默认勾、指派 / 自动派 / 先不派、cwd 与 agent 要求）、按机器 / agent / 「我的」过滤。
- **会话行**（`SessionTabs.jsx` 的 `SessionItem`）：状态灯旁显示它正在做的任务号（`T-42`）；右键菜单加「派任务给它…」「接活 ✓」「迁移到…」。
- **机器负载**：侧栏顶部的「设置」面板（齿轮图标）（`SettingsModal`）里每台机器一行 CPU / 内存 / GPU 小条 + 可见会话的「跑 / 闲 / 等」数；离线或旧 daemon 显示「—」。同时展示所有在线开发机，不改变会话列表或新建目标。
  新建会话表单默认用上次在表单选的机器，否则用第一台在线机器；目录页的推荐仅作提示。
- **迁移对话框**：候选机器列表（负载、理由、blockers 灰显）→ 选定后展示计划（文件与大小、代码同步方式、目标目录、warnings）→ 确认 →
  逐步进度（冻结 / 传输 x% / 启动 / 验证）→ 结果，失败时写明回滚到哪一步、源会话是否已恢复。

### 6.2 手机

- 顶栏加「看板」入口：按状态分组的列表（`MobileSheet`，「待审」排最前 —— 在路上审 agent 的活是手机上最常做的事），卡片同桌面的精简版。
- 桌面看板上人能对任务做的事手机上都能做，部件与桌面共用（`TaskParts.jsx`、`TaskCreateForm` 的 `large` 形态；纯逻辑在 `tasks.js`），
  输入框 16px（iOS 不放大页面）、按钮至少 44px 高，全部在底部面板里，不进终端的 flex 布局：
  - 列表顶上「＋ 新建任务」：字段同桌面（标题、正文、优先级、「需要我审」默认勾、指派 / 自动派 / 先不派、cwd 与 agent 要求）。
  - 任务详情：正文、要求、时间线；**编辑**（标题 / 正文 / 优先级 / 审核人「我 / 不需要」/ 备注，一次 `update_task` 只带改了的字段，
    `ifVersion` 取打开表单时的版本，冲突时表单留着、再存以最新版本为准；会话审核人是 agent 设的，界面上只能保持或改成我 / 不需要）；
    指派 / 交接（第一项「推荐」同桌面）、自动派；通过 / 退回、取消、重开；点认领者打开那个会话的终端。
  - 桌面的拖列换成「移到 …」按钮：同样只列人能做的迁移（`moveTargets`），同样乐观更新、冲突时弹回；通过 / 退回、重开已有按钮的迁移不重复列。
  - 会话 `⋯` 里加「派任务给它…」（列待办任务派过去，或新建一个直接派给它）与「接活」（同桌面右键）。
- 手机不做看板顶部的机器 / agent /「我的」过滤（列表按状态分组），也不做迁移（手机上选机器、看迁移计划的信息密度不够）；会话列表标题栏的负载按钮展开所有机器的负载。

---

## 7. 测试方案

测试使用真实 relay、daemon、git 和 CLI。每台模拟机器有独立的临时 `HOME`、`HARE_HOME` 和 zmx socket 目录。`tests/helpers/isolated-zmx.mts` 把 Hare 的 `HARE_ZMX_DIR` 与原生 zmx 的 `ZMX_DIR` 指向同一个私有目录。清理时逐个关闭该目录中测试建立的会话，按 PID 结束测试启动的 daemon。
- 临时根目录取 `realpath`（Codex 信任键，LESSONS_LEARNED「2026-11-20」）；用户真实的 `~/.claude`、`~/.codex`、OpenCode 数据跑前后核对 mtime / sha256 不变。

### 7.1 看板：协议、权限、并发（确定性，不需要大模型）

「agent」用真 shell 会话里跑真 `hare task …` 命令扮演（它就是真实客户端，不是替身），投递用消息测试里已有的 line-agent。

| 用例 | 断言 |
|---|---|
| alice 的会话建任务、`ls`、`show` | 归属 alice；bob 的会话 `show` 同一任务 → `not_found`，与不存在的任务号返回逐字一致 |
| 指派给 bob 共享给 alice 的会话 | `assignee_not_owner` |
| 两个会话同时 `claim T-1`（两条请求在同一事件循环 tick 里到达） | 恰好一个成功，另一个 `conflict` 且带赢家的 ref；`version` 只加 1 |
| `claim --next` 在已有 in_progress 时 | `busy`；`--allow-multiple` 放开 |
| 浏览器用旧 `ifVersion` 拖列 | `conflict`，任务不变 |
| 指派 → 派活消息粘进 line-agent 窗格 | 窗格里出现 `<hare-message … task="T-1" kind="assign">`；送达后任务 in_progress；Stop 自动回复成为 `report` 事件，没有生成回给发送会话的消息 |
| 派活消息目标是 zsh 会话 | `dispatch_failed(not_agent)`，任务回 todo、assignee 清空，zsh 窗格无任何字符 |
| relay 在「派活已发出、未送达」时重启 | 任务从 `tasks.jsonl` 恢复；同一 messageId 重发；daemon 已粘过的只补回执，窗格里只出现一次 |
| `tasks.jsonl` 末行写了一半（模拟断电：截掉最后 10 字节） | 启动正常，丢弃末行，其余任务完整 |
| reviewer 流程：in_review → `reject` → 认领者窗格收到 `kind="changes"` → `review` → `approve` | 状态与事件序列正确；认领者自己 `approve` → `bad_transition` |
| 「接活」会话 idle 时建 `auto` 任务 | 2 秒内派给它；非「接活」的 idle 会话不被派；两个接活会话打分相同时按字典序，结果可复现 |
| 认领会话被 `stop_terminal` / 从列表消失 30 分钟（时钟注入）/ 机器离线 30 分钟 | 立即释放 / 自动释放 / 不释放 |
| 同一 `conversationId` 出现在新会话（模拟 `agents restore` 换了会话名） | `assignee` 指到新会话 |
| 会话改名 | 任务、接活标记跟着改 |
| 旧 daemon（检出上一版本到临时目录跑）、旧 relay | 第 3.4 节的表逐行断言 |
| 源码断言 | 每个 `agent_task_*` 在 `AGENT_POLICY`，每个浏览器新类型在 `BROWSER_POLICY`；`browser.ws.send(` 仍只在 `_sendTo` 里 |

### 7.2 负载

| 用例 | 断言 |
|---|---|
| 真 daemon 上报 | `machine_stats` 字段齐全、数值在合理范围（核数 = `os.cpus().length`，`availMB ≤ totalMB`）；15 秒内不重复发相同数据，60 秒内至少一次 |
| macOS 内存 | 与 `vm_stat` 算出的可用量误差 < 5% |
| `nvidia-smi` 解析 | 解析函数用 GpuRig 上真实采到的输出存成夹具（真实数据，不是编造的）；另在 GpuRig 上只读跑一次 `node -e` 调采集器，比对 nvidia-smi 原始输出；驱动不一致时的报错文本同样存夹具 → `gpuError` |
| 可见会话数投影 | bob 的浏览器收到的 `machine_stats` 里只数 bob 的会话 |
| `placement.rankMachines` | 纯函数：硬条件逐条触发 blockers；同输入同输出；每个加分项都出现在 reasons 里 |

### 7.3 迁移：两台模拟开发机 + 真 git + 三家真 agent

默认跳过，`HARE_REAL_AGENT_E2E=1` 才跑（照 `tests/messaging-real-agents.test.js` 的凭据处理：Claude 只读 access token 经 `CLAUDE_CODE_OAUTH_TOKEN`，不拷 refresh token；
Codex / OpenCode 拷一份 auth.json 到临时目录）。git 远端是临时目录里的裸仓库，A、B 各 clone 一份到不同路径（覆盖路径映射）。

| 用例 | 断言 |
|---|---|
| **暗号**：A 上第一轮告诉 agent「暗号是 <随机串>，只回复收到」；迁到 B 后问「暗号是什么」 | 三家各一次：B 上的回答含该随机串（证明 B 恢复的是同一段对话，而不是新对话） |
| 5.1 的三条未查实项 | Claude 在 B 的 cwd 里恢复后 `pwd` 是 B 的目录；Codex 只拷 rollout（含一份 `.jsonl.zst`）能恢复；OpenCode `import` 后 `directory` 是 B 的目录 |
| A 有未推送提交 + 未提交改动 + 未跟踪文件 + 一个被忽略的 `.env` | B 的新 worktree 里三者都在、`.env` 不在；B 上原有仓库的分支、工作区、mtime 都没变 |
| 源会话 running / waiting | 拒绝，A 不受任何影响 |
| B 的 agent 版本低于 A（PATH 里放旧版或改名的 shim 指向真旧版本二进制） | blocker |
| 注入失败：B 的目标目录只读、B 上 agent 启动即退出 | 回滚到位：B 无残留文件 / worktree / 会话；A 原窗格里 agent 重新跑起来且还是同一对话（再问一次暗号） |
| 迁移成功后，在 A 上跑绑定台账的 `agents restore`、手动 `claude --resume <id>` | restore 跳过；手动 resume 找不到该对话（文件在 `migrated/` 归档里） |
| relay 在 copying 阶段重启 | 迁移回滚，A 恢复 |
| 任务与消息跟随 | A 上被派了 T-1 的会话迁到 B：T-1 的 assignee 变成 B 的新会话；迁移前排队的消息投到 B |

### 7.4 单元测试（真模块）

`task-store.js`（真文件：重放、压实、截断末行）、状态机迁移表、`placement.js`、`machine-stats.js` 的解析、Claude 项目目录编码、
路径映射、`formatDelivery` 的任务措辞、前端 `tasks.js` 归并（vitest）。

---

## 8. 分期

### 第一期：最小但完整可用

目标：人在 Dashboard 上建任务，派给（或自动派给）某台机器上的 agent，agent 做完提交 review，人在手机上通过；
人能看到每台机器忙不忙，并把一个闲着的对话搬到另一台更合适的机器上接着跑。
两块可以分开上线，先 1a 后 1b。

**1a 看板 + 负载**

| 模块 | 内容 |
|---|---|
| `packages/server/append-log.js` | 追加式日志 + 重放 + 压实（任务与迁移共用） |
| `packages/server/task-store.js` | 任务、接活标记、事件；保留期 |
| `packages/server/agent-identity.js` | 从 `agent-messaging.js` 抽出 `_caller` / `_canReach` / `_isSharedAccount`，两边共用（之后加了「信任共用账号」：`isRestrictedToLocal`、`reachHint`） |
| `packages/server/agent-tasks.js` | `agent_task_*` 处理、状态机、派活（调消息模块）、自动指派、跟随 `conversationId`、自动释放 |
| `packages/server/placement.js` | 会话与机器的打分推荐 |
| `packages/server/agent-messaging.js`、`session-messages.js` | `taskId` / `taskKind` / `fromUser`；对派活消息的回复转成任务事件；用指定 messageId 重建消息 |
| `packages/server/relay.js` | `AGENT_POLICY` / `BROWSER_POLICY` / `PROJECTIONS` / `VISIBILITY` 新条目；`machine_stats`；改名 / 停止 / 删除接线；`index.js` 启动链加 `tasks.init()` |
| `lib/machine-stats.js`、`lib/ws-client.js` | 采集与上报；`MESSAGE_FIELDS` 登记；能力 `tasks/1`、`stats/1` |
| `lib/messaging/{protocol,daemon-endpoint,cli,mcp-server}.js` | 6 个任务工具 + `hare_suggest_target`；`hare task …` / `hare machines`；`wait` 的 `tasks` 参数；`formatDelivery` 的任务措辞 |
| 前端 | `tasks.js`、看板标签页、任务抽屉、会话行任务号与右键项、机器负载条、新建会话默认机器；手机看板 + 通过 / 退回 |
| 测试 | 7.1、7.2、7.4 |
| 文档 | 待实现清单（现在在 [roadmap.md](roadmap.md)）只写第二、三期；`CLAUDE.md` 部署清单补新文件 |

**1b 迁移**（依赖绑定台账上线）

| 模块 | 内容 |
|---|---|
| `lib/migration/{prepare,probe,transfer,apply,agents}.js` | 源端规划、目标探测、分块收发、落地与回滚；三家 agent 的文件清单与恢复命令集中在 `agents.js` 一张表里 |
| `lib/migration/git-sync.js` | 仓库探测、bundle / 补丁 / 未跟踪文件打包、worktree 落地 |
| `packages/server/migrations.js` | 迁移记录、对话租约、步骤编排、重启后续跑或回滚 |
| `lib/ws-client.js` | `migrate_*` 消息的字段校验与分发；能力 `migrate/1` |
| 前端 | 迁移对话框与进度 |
| 测试 | 7.3 |

### 后续范围
- 非 git 目录迁移（目录同步 + 大小上限）；迁移产生的 worktree 的「合回 / 清理」入口。
- 按会话归因 GPU：`nvidia-smi --query-compute-apps=pid,used_memory` + 进程树映射到窗格，`ls` 里显示「这个会话占了 GPU 3 的 30GB」。

### 第三期

- 跨用户的团队看板（任务可被共享给别人的会话认领，判权扩到 `session_shares`）。
- 热备：对指定的长期对话，定期把对话文件同步到备机，源机整机挂掉时可从备机接回（今天的迁移要求源机在线）。

---

## 9. 风险

| 风险 | 说明 | 应对 |
|---|---|---|
| 派活粘贴撞上人 | idle 会话可能是「人刚走开」 | 自动指派只派给「接活」会话；人手动指派是人的决定；粘贴门控沿用消息的 10 秒人工输入窗口 |
| 任务被提示注入扩散 | 读了恶意网页的 agent 建一堆任务派给同主人的其他会话 | agent 一律 `ownOnly`、只能派给主人自己的会话；建任务限流 30/小时；派活正文同样包在 `<hare-message>` 里并注明来自看板；所有任务与事件对人可见 |
| 迁移把秘密带出机器 | 未跟踪文件里可能有密钥 | 被忽略的文件一律不带；未跟踪文件逐个列在计划里让人确认；对话全文本来就是人发起迁移时决定要搬的 |
| 双跑 | 同一对话两边同时继续，历史分叉 | 第 5.6 节四道闸；OpenCode 源端数据库里的会话不归档是已知缺口，源机打印提示，第二期考虑用官方命令删除源会话（需先确认有此命令） |
| 对话格式随版本变化 | Claude / Codex 的会话文件是内部格式 | 只整文件搬运、不改写内容；目标版本 ≥ 源版本；7.3 的暗号用例在每次升级 agent 后重跑 |
| Claude 项目目录编码 | 超过 200 字符要加哈希，算法未公开 | 不自己算，超长路径列 blocker |
| 大对话传输占满 relay 带宽 | 对话 + tool-results 可能上百 MB | 单次 500MB 上限、ack 流控、传输期间该机器的终端输出照常优先（分块消息排在 `pty_data` 之后发送） |
| 负载采集拖慢 daemon | nvidia-smi 偶发卡住数秒 | 异步 + 3 秒超时；超时记 `gpuError` 不重试到下一周期 |
| `tasks.jsonl` 与归属台账不一致 | 两个存储 | 任务只存 sessionId 引用，判权每次现查归属台账；会话没了的引用由自动释放收敛 |
| 绑定台账字段名与本文不同 | 另一代理在做 | 本文只依赖第 1.3 节列的四个能力，字段名在实现时对齐 |

---

## 10. 参考

- Claude Code 会话存储与恢复（项目目录编码、`--resume` 的查找范围）：https://code.claude.com/docs/en/sessions
- Claude Code `~/.claude` 目录结构（会话附属数据）：https://code.claude.com/docs/en/claude-directory
- Claude Code CLI 参数（`--resume`、`--fork-session`、`--session-id`）：https://code.claude.com/docs/en/cli-reference
- Claude Code 云端会话与 `--teleport`：https://code.claude.com/docs/en/claude-code-on-the-web
- Claude Code 跨会话消息（`SendMessage` / `ListAgents` / `notify_when_idle` / `crossSessionInbound`）：https://code.claude.com/docs/en/cross-session-messaging
- Claude Code 任务清单与 `CLAUDE_CODE_TASK_LIST_ID`：https://code.claude.com/docs/en/interactive-mode 「Task list」、https://code.claude.com/docs/en/env-vars
- Codex CLI 参考（`codex resume`、`-C`、`--all`）：https://developers.openai.com/codex/cli/reference ；配置（`CODEX_HOME`、会话目录）：https://developers.openai.com/codex/config-advanced
- Codex 源码：`codex-rs/rollout/src/{lib,list,compression}.rs`、`codex-rs/thread-store/src/local/thread_history.rs`、`codex-rs/tui/src/session_resume.rs`、`codex-rs/exec/src/lib.rs`（github.com/openai/codex）
- OpenCode CLI（`-s`、`-c`、`--fork`、`export`、`import`）：https://opencode.ai/v1/docs/cli ；存储位置：https://opencode.ai/docs/troubleshooting
- OpenCode 源码 v1.19.5（github.com/anomalyco/opencode，sst/opencode 已重定向至此）：`packages/core/src/project.ts`、`packages/core/src/database/database.ts`、`src/cli/cmd/import.ts`、`src/cli/cmd/export.ts`、`src/session/session.ts`
- Raft：https://raft.build

---

## 11. 已拍板（2026-11-25 用户确认，四条都按推荐项）

1. **任务落盘**：relay 数据目录的 `tasks.jsonl`，done / canceled 30 天后清理（第 2.3 节）。
2. **自动指派只派给标了「接活」的会话**，默认所有会话都不接活（第 2.7 节）。
3. **迁移时未推送提交 / 未提交改动打包带上**，在目标机新开 worktree（分支 `hare/migrate/<id>`）还原，不碰目标机已有工作区；凭据与 `.gitignore` 忽略的文件不带（第 5.3 节）。
4. **迁移成功后源机对话文件移入 `~/.hare/migrated/<迁移id>/` 归档 30 天，并关掉源 zmx 会话**（第 5.6 节）。
