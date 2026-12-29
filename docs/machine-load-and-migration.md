# 开发机负载与 agent 跨机迁移

> 两件事：daemon 上报机器负载，新建会话和迁移时按它推荐目标机；把一个 agent 对话从机器 A 搬到机器 B 接着跑。
> 身份和判权沿用[会话间消息](session-messaging.md)第 4 节。开发机 daemon 管理 zmx 会话和 agent 对话 ID 的绑定，开机恢复与跨机迁移都使用这份台账；源端冻结时需要保留 shell 供回滚，首进程本身就是 agent 的会话会在规划阶段给出原因（[终端与恢复](terminal-backends.md)）。
>
> 代码注释按节号引用这份文档，所以节号不连续。

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 负载上报 | `machine_stats`：CPU、内存（macOS 按可回收页修正）、GPU（nvidia-smi 编号 + busId，驱动坏了报 `gpuError`）、磁盘、已装 agent CLI 版本；15 秒采、变化才发、60 秒保底；忙闲会话数由 relay 按看的人现算 |
| 推荐 | 一个纯函数 `placement.js`：硬条件进 blockers（灰显不删），软分按 CPU / 内存余量与在跑会话数，每项加分写进 reasons；新建会话和迁移共用 |
| 三家对话怎么搬（已查官方文档 / 源码） | Claude：拷 `projects/<编码 cwd>/<id>.jsonl` + 同名附属目录 + `file-history/<id>/`，`claude --resume <id>`；Codex：拷 rollout 文件（索引库可自愈，不搬），`codex resume <id> -C <目录>`；OpenCode：官方 `export` / `import`，在目标 cwd 里导入即改挂到该目录。三条未查实的行为列为第一个真机用例 |
| cwd 与代码 | 只支持 git 仓库：目标机按「同路径 → 工作区根下同 origin 的仓库 → clone」找仓库；源机的未推送提交 / 未提交改动 / 未跟踪文件打包带上，在目标机**新开 worktree** 还原，不碰目标机已有工作区；被忽略的文件与所有凭据一律不搬；对话内容不改写，用迁移后第一轮 prompt 说明路径映射 |
| 不两边同时跑 | 先冻结源 agent 再拷贝；relay 对话租约；源机绑定台账标 `migratedTo` 让 `agents restore` 跳过；源对话文件移入 `migrated/` 归档。任何回滚失败都停在「两边都不跑」 |
| 谁能迁 | 主人可以在 Dashboard 发起。开启 `migration.allowAgents` 后，其 agent 可迁移主人的其他空闲会话。目标限「我的机器」。 |

### 1.3 依赖：会话与对话绑定

状态 hook 报告 agent 的对话 ID 与 zmx 会话名。本机 daemon 将绑定持久化到 `agent-bindings.json`，并在 `active_sessions` 中报告。手动命名的会话也可通过 hook 绑定原对话。

迁移依赖下列能力：

| 需要的能力 | 用途 |
|---|---|
| `active_sessions` 里每个会话带 `conversationId` 与 `agent`（claude / codex / opencode） | 迁移时知道要搬哪个对话 |
| 本机能按 `conversationId` 查到：agent 种类、cwd、启动命令行（含 `--model` 等参数）、对话文件位置 | 迁移的源端准备（第 5.3 节） |
| 台账条目可标记 `migratedTo: <machineId>`（或删除），`agents restore` 跳过这类条目 | 防止迁走之后源机崩溃恢复又把同一个对话拉起来（第 5.6 节） |
| 目标机写入一条新绑定（会话名 → 对话 ID） | 迁过去之后目标机的 `agents restore` 也能接回它 |

没有绑定的会话不能迁移（`unsupported: no_binding`）。

### 2.3 追加式日志

迁移记录存在 relay 数据目录的 `migrations.jsonl`，由 `append-log.js` 读写：只在末尾追加，启动时重放，截掉写了一半的末行，变长以后压实成一份新的。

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

一个纯函数，新建会话和迁移共用：

```text
rankMachines({ machines, purpose: "new_session" | "migrate", agent?, cwd?, source? })
  → [{ machineId, score, reasons: [...], blockers: [...] }]   // blockers 非空的排在最后、标灰，不删掉（让人知道为什么不行）
```

| 项 | 规则 |
|---|---|
| 硬条件（不满足进 blockers） | 在线；有对应能力（`migrate/1` 等）；要求的 agent CLI 已装，迁移时版本 ≥ 源机版本；可用磁盘 ≥ 2GB（迁移再加上要传的大小） |
| 「我的机器」 | agent 发起的推荐只在主人的机器里挑：主人是该机 `defaultOwner`，或在该机上有自己的会话。人在页面上可以看到全部在线机器（与现在新建会话的行为一致，`relay.js:48-50`），但不是「我的机器」的排在后面并注明 |
| 软分（0–100） | CPU 余量约 44、内存余量约 36、在跑的 agent 会话少 20（`running` 数 / CPU 核数） |
| 就近 | 迁移：目标机上已有同一 git 远端的仓库 +15（第 5.3 节的探测结果） |
| 解释 | 每一项加减分都写进 `reasons`，例如 `["CPU 空闲 81%", "内存可用 60%", "已有 rover 仓库"]`；同分按 machineId 字典序 |

入口：迁移对话框的候选列表，Dashboard 目录页的推荐提示（显示理由，点击「改用它」选择），`hare_list_sessions` 和 `hare machines` 给出的每台机器的负载。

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
| ⑨ 收尾 | relay + 两端 | 租约指向新位置；源机绑定台账标 `migratedTo`；源机对话文件移入 `<HARE_HOME>/migrated/<迁移id>/`（保留 30 天，见 5.6 ）；关掉源 zmx 会话；发往源会话、还在排队的消息改投新会话（与会话改名迁移同一个函数）；归属台账给新会话登记同一个主人 |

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
切分支或打补丁会把别人的工作搅乱 —— 迁移只新增，不改目标机上已有的任何东西。代价是多一个 worktree 目录，第二期给「合回 / 清理」入口（见 [roadmap.md](roadmap.md)「跨机迁移」）。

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
- **用户级 MCP 服务 / hooks** 两边不一致只列 warning（项目级的 `.mcp.json` 跟着仓库走）。Hare 自己的状态 hooks 与消息 MCP 目标机没装 → blocker（否则迁过去的会话看不到状态）。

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
| **relay 对话租约**：`conversationId → { machineId, sessionId, state }`，迁移进行中为 `migrating`；迁移期间任何对这个对话的新迁移都被拒绝 | 同一对话被并发发起两次迁移 |
| **源机绑定台账标 `migratedTo`**：`agents restore` 跳过 | 迁走后源机崩溃恢复又把它拉起来（依赖第 1.3 节的接口） |
| **源机对话文件移入 `migrated/` 归档** | 人在源机手动 `claude --resume <id>` / `codex resume <id>`：找不到这个对话，就不会悄悄分叉。归档保留 30 天，可一条命令放回。OpenCode 的会话在数据库里，不动它，只在源机打印提示 —— 这是已知缺口，写进风险 |

租约与迁移记录持久化在 relay（`migrations.jsonl`，追加日志模块 `packages/server/append-log.js`）：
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

机器的 CPU 或内存可用量持续不超过 10% 达两分钟时，「设置 → 开发机负载」和手机的负载面板展示可迁移的空闲会话与推荐目标。相邻样本间隔超过 90 秒重新计时。点击建议打开已有迁移对话框并预选目标机，由主人查看计划并确认。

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

错误码：`not_found`（看不见与不存在一样）、`denied`、`not_agent`、`no_binding`、`unsupported_daemon`、`conflict`、`no_target`、`bad_state`、`busy`、`offline`、`migrating`（租约挡住）。

## 6. 界面

列表与单条变更都由 relay 按用户投影下发，桌面、手机、多个标签页天然一致。

### 6.1 桌面

- **机器负载**：侧栏顶部的「设置」面板（齿轮图标）（`SettingsModal`）里每台机器一行 CPU / 内存 / GPU 小条 + 可见会话的「跑 / 闲 / 等」数；离线或旧 daemon 显示「—」。同时展示所有在线开发机，不改变会话列表或新建目标。
  新建会话表单默认用上次在表单选的机器，否则用第一台在线机器；目录页的推荐仅作提示。
- **迁移对话框**：候选机器列表（负载、理由、blockers 灰显）→ 选定后展示计划（文件与大小、代码同步方式、目标目录、warnings）→ 确认 →
  逐步进度（冻结 / 传输 x% / 启动 / 验证）→ 结果，失败时写明回滚到哪一步、源会话是否已恢复。
- **会话行**：在迁移的会话有一个标记，写着去哪台、到哪一步，点它打开迁移对话框；右键菜单里有「迁移到…」。

### 6.2 手机

会话列表标题栏的负载按钮展开所有机器的负载和迁移建议。会话行上的迁移标记只读，迁移要在桌面上发起。

---

## 7. 测试方案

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
| 消息跟随 | 迁移前排队的消息投到 B |

### 7.4 单元测试（真模块）

`append-log.js`（真文件：重放、压实、截断末行）、`placement.js`、`machine-stats.js` 的解析、Claude 项目目录编码、路径映射。

### 后续范围

见 [roadmap.md](roadmap.md)「跨机迁移」。

---

## 9. 风险

| 风险 | 说明 | 应对 |
|---|---|---|
| 迁移把秘密带出机器 | 未跟踪文件里可能有密钥 | 被忽略的文件一律不带；未跟踪文件逐个列在计划里让人确认；对话全文本来就是人发起迁移时决定要搬的 |
| 双跑 | 同一对话两边同时继续，历史分叉 | 第 5.6 节四道闸；OpenCode 源端数据库里的会话不归档是已知缺口，源机打印提示，第二期考虑用官方命令删除源会话（需先确认有此命令） |
| 对话格式随版本变化 | Claude / Codex 的会话文件是内部格式 | 只整文件搬运、不改写内容；目标版本 ≥ 源版本；7.3 的暗号用例在每次升级 agent 后重跑 |
| Claude 项目目录编码 | 超过 200 字符要加哈希，算法未公开 | 不自己算，超长路径列 blocker |
| 大对话传输占满 relay 带宽 | 对话 + tool-results 可能上百 MB | 单次 500MB 上限、ack 流控、传输期间该机器的终端输出照常优先（分块消息排在 `pty_data` 之后发送） |
| 负载采集拖慢 daemon | nvidia-smi 偶发卡住数秒 | 异步 + 3 秒超时；超时记 `gpuError` 不重试到下一周期 |

---

## 10. 参考

- Claude Code 会话存储与恢复（项目目录编码、`--resume` 的查找范围）：https://code.claude.com/docs/en/sessions
- Claude Code `~/.claude` 目录结构（会话附属数据）：https://code.claude.com/docs/en/claude-directory
- Claude Code CLI 参数（`--resume`、`--fork-session`、`--session-id`）：https://code.claude.com/docs/en/cli-reference
- Claude Code 云端会话与 `--teleport`：https://code.claude.com/docs/en/claude-code-on-the-web
- Codex CLI 参考（`codex resume`、`-C`、`--all`）：https://developers.openai.com/codex/cli/reference ；配置（`CODEX_HOME`、会话目录）：https://developers.openai.com/codex/config-advanced
- Codex 源码：`codex-rs/rollout/src/{lib,list,compression}.rs`、`codex-rs/thread-store/src/local/thread_history.rs`、`codex-rs/tui/src/session_resume.rs`、`codex-rs/exec/src/lib.rs`（github.com/openai/codex）
- OpenCode CLI（`-s`、`-c`、`--fork`、`export`、`import`）：https://opencode.ai/v1/docs/cli ；存储位置：https://opencode.ai/docs/troubleshooting
- OpenCode 源码 v1.19.5（github.com/anomalyco/opencode，sst/opencode 已重定向至此）：`packages/core/src/project.ts`、`packages/core/src/database/database.ts`、`src/cli/cmd/import.ts`、`src/cli/cmd/export.ts`、`src/session/session.ts`

---

## 11. 已拍板（2026-11-25 用户确认）

1. **迁移时未推送提交 / 未提交改动打包带上**，在目标机新开 worktree（分支 `hare/migrate/<id>`）还原，不碰目标机已有工作区；凭据与 `.gitignore` 忽略的文件不带（第 5.3 节）。
2. **迁移成功后源机对话文件移入 `~/.hare/migrated/<迁移id>/` 归档 30 天，并关掉源 zmx 会话**（第 5.6 节）。
