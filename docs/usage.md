# Usage views and API / 用量视图与接口

The Usage view is available in the desktop view switcher and the chart button in the `/m` top bar. Both use the same component. Amounts are USD; tokens are shown in billions (`1.23B tokens`, including input, output and cache tokens as reported by the collector).

桌面从侧栏「用量」进入，手机版 `/m` 从顶栏图表按钮进入，两者使用同一组件。金额单位为 USD，token 统一用 billion（`1.23B tokens`），统计口径沿用采集器。

## Views / 视图

### Share a report with the session / 在会话里展示报告

Run `hare show board/ --title "Usage report"` inside the session to display a generated HTML report next to its terminal. The directory needs an `index.html`. The preview reloads when a data file it has fetched changes. On mobile, tap the board notification to open the report full screen. Use **Recently shown** to return to it.

在会话里用 `hare show board/ --title '用量报告'` 展示已生成的 HTML 报告。也可告诉 agent「打开用量报告」。手机点终端底部的「打开」查看全屏，以后可从「最近展示」找回。[项目文档面板](project-docs.md#12-从会话直接展示)

### Usage metrics / 用量统计

- Group by machine, user, harness or model. Combine any grouping with machine multiselect and a date range: today, 7 days, 30 days, all time or custom. Presets end on the latest reported machine-local date among the selected machines and users. All machines in that selection share the same inclusive interval. The default is 30 days.
- The overview shows total cost, total tokens, the most expensive machine and the most expensive harness in the filtered range.
- Machine rows show short names, live connection status, cost, tokens and percentage of selected spending. Expand a row for harness/model breakdowns and a daily harness trend. Full machine IDs remain in tooltips and filters; short names are never used as storage keys.
- Daily stacked bars follow the selected grouping. The legend names and numbers each series; each segment has its date, series name and USD amount. Days without reports appear as zero bars. Refresh reloads the reported totals.
- Ordinary users see only their own records. Administrators default to everyone and may switch to only themselves. Choosing a machine does not widen that scope.

分组可选开发机、用户、harness、模型，均可组合机器多选与时间范围（今天、7 天、30 天、全部、自定义，默认 30 天）。时间边界按本地自然日且包含首尾。总览显示筛选后的总花费、总 token、最贵机器和最贵 harness。机器行提供短名、实时在线状态、金额、token、花费占比，展开后显示 harness / 模型拆分和每日趋势。悬停保留完整机器 ID，存储与筛选始终用完整 ID。普通用户只能看自己，管理员可看全员或仅自己。

「今天」指当前用户与机器筛选范围内最新的上报自然日，近 7 / 30 天以同一天为终点倒数。不同机器合并时按各自上报的日期归组，离线机器仍可查看最后一次有记录的日期。筛选范围内没有记录时显示空状态。

## Account quota / 账号额度

The bar at the top of the page, on desktop and `/m`, shows one remaining percentage per subscription account, next to the provider's logo. Account names appear only in the opened bar. It takes the **lowest weekly allowance** across model groups. An account with no weekly window shows its longest window with its name. Open the bar to see every window, including five-hour limits, reset times, the plan and reporting machines. Values older than 15 minutes are marked stale. On desktop you can drag the bar left, center or right. Tab to the bar and press Enter to expand it, or Esc to close.

To hide an account, open the bar and click the eye next to it. **Hide bar** takes the bar away. On the desktop, bring it back in Settings → Appearance → Quota bar; on the phone and in narrow windows it shrinks to a small icon that still opens the quotas. Each browser remembers its own choice, and hidden accounts are still collected.

桌面和 `/m` 顶部浮条为每个订阅账号显示服务商图标和一个剩余百分比，账号名只在点开后显示。多个模型各有周额度时取**最低的周额度**。没有周窗口时显示最长窗口，并标出窗口名。点开可查看五小时等全部窗口、重置时间、套餐和上报机器。超过 15 分钟的数据会标记为过期。桌面可拖到顶部左、中、右三个位置。也可用 Tab 选中浮条、Enter 展开、Esc 收起。

要隐藏某个账号，点开浮条，点它旁边的眼睛。**隐藏浮条**把整条收起来：桌面在「设置 → 外观 → 额度条」里再打开；手机版和窄窗口留一个小图标，点它可以查看额度或恢复浮条。每个浏览器各记各的，隐藏的账号照常采集额度。

| CLI | Quota source / 额度来源 | Account identity / 账号识别 |
| --- | --- | --- |
| Claude Code | Subscription OAuth → `GET https://api.anthropic.com/api/oauth/usage` (`five_hour`, `seven_day*`) | `.claude.json` → `oauthAccount.accountUuid`, `emailAddress` |
| Codex | ChatGPT login / ChatGPT 登录 → local `codex app-server` → `account/rateLimits/read` (windows, plan, credits) | `$CODEX_HOME/auth.json` → ChatGPT account ID / 账号 ID, email |
| agy (Antigravity CLI) | `agy usage --json` → `command.data.groups[].buckets` | Login email when available, otherwise one account per machine / 登录信息有邮箱时按邮箱，否则每台机器单列 |
| Grok Build | `https://grok.com/rest/subscriptions` → active plan / 生效套餐<br>`https://cli-chat-proxy.grok.com/v1/billing?format=credits` → billing window / 计费窗口 | Grok Build `auth.json` → `user_id`, email |
| Grok Bot (macOS app / 桌面应用) | The app’s own last weekly-usage reading in `~/Library/Application Support/Grok Bot/sand-client-persistence` (no network, no token) / 应用自己缓存的最近一次周用量（不联网、不读令牌）. Updated whenever Grok Bot refreshes it / Grok Bot 刷新后才更新 | Signed-in account slot / 当前登录账号；shown as “Grok Bot” / 显示为「Grok Bot」 |
| OpenCode Go | Console OAuth → `https://opencode.ai/console/api/go/status`<br>Go key → `https://opencode.ai/zen/go/v1/usage` (5h, week, month) | Console member and workspace / 成员与工作区<br>Go key fingerprint / Go key 指纹 |

### Codex accounts on a self-hosted relay / 自建中转上的 Codex 账号

Machines that reach Codex through a self-hosted [claude-relay-service](https://github.com/Wei-Shaw/claude-relay-service) (CRS) use an API key, so they have no local ChatGPT login to read. List the relay under `accountQuota.crs` in the `~/.hare/config.json` of one machine that can reach it. That machine's daemon signs in to the CRS admin API and reads `GET /admin/openai-accounts`. The admin password stays in that config file.

```json
{
  "accountQuota": {
    "crs": [{ "name": "team-relay", "url": "http://192.0.2.20:3000", "username": "admin", "password": "<CRS admin password>" }]
  }
}
```

CRS saves the `x-codex-*` allowance headers from the last request each account served. The bar shows those values with the time CRS saved them, so an idle account is marked stale. Accounts that are disabled, on the free plan, or have not served a request yet are skipped. The label carries the relay name, e.g. `alice@example.com（team-relay）`, and the machine list names the machine that read it. If an account is also signed in on a machine, the live local reading takes precedence once it is newer.

走自建 CRS 中转用 Codex 的机器用的是中转发的 API key，本机没有 ChatGPT 登录可读。在一台能连到中转的机器的 `~/.hare/config.json` 里写上 `accountQuota.crs`（格式见上），该机 daemon 用管理员账号登录 CRS 管理接口，读 `GET /admin/openai-accounts`。管理员密码只存在这份配置里。CRS 每转发一次请求就记下该号的 `x-codex-*` 额度头；浮条显示这份记录和 CRS 记下它的时间，没流量的号会标成过期。停用的号、free 号、还没转发过请求的号不显示。账号名后面带中转名（如 `alice@example.com（team-relay）`），「所在开发机」是读取它的那台。同一个号在某台机器上也登录着时，本机现查的那份更新就用本机的。

OpenCode reads its credential table in read-only mode where present, or the older `auth.json` format. The Go key endpoint omits the member ID, so identical keys match across machines. Two different keys for the same subscription appear separately. Claude API-key and gateway configurations and Codex API-key or custom-provider configurations are excluded.

OpenCode 从现有凭据表只读获取登录信息，也支持旧版 `auth.json`。Go key 接口不提供成员 ID，因此同一把 key 跨机只显示一次，同一订阅的两把不同 key 会分列。Claude 的 API key 或网关配置，以及 Codex 的 API key 或自定义 provider 配置，不参与订阅额度统计。

Opening a visible page shows the relay’s saved snapshot, then requests fresh quota. Returning to the tab or expanding the bar also requests an update. The relay forwards these requests to each visible online daemon with `quota/1` at most once per 60 seconds, shared across viewers. A background tab sends no quota requests. Select **Refresh** to bypass the relay’s 60-second limit. The button shows progress until fresh data arrives. Provider rate limits still apply, and overlapping requests share the collection already in progress.

To check one machine locally, run `hare quota --once` (from a checkout, `node bin/cli.js quota --once`). It prints normalized JSON, including provider errors. Hare reads credentials locally and sends only account and quota data to the relay. For an expired login, open the indicated CLI once on that machine. Hare reads credential files and keychain entries without writing them back or requesting OAuth refresh. The official Codex app-server manages its own login. agy runs in a temporary home with only the access credential it needs.

打开页面后先显示 relay 保存的额度快照，再请求更新。切回标签页或展开额度条也会请求更新。relay 向每台可见、在线且声明了 `quota/1` 的开发机转发这类请求，两次转发至少间隔 60 秒，所有查看者共享该间隔。页面在后台时不会请求额度。点浮层里的**刷新**可跳过 relay 的 60 秒限制，按钮显示「正在刷新」，直到新数据到达。开发机会合并同时到达的采集请求，并遵守服务商的限流退避。

开发机本地核对可运行 `hare quota --once`，从源码运行用 `node bin/cli.js quota --once`。输出为归一化 JSON，包含采集错误。Hare 仅读取本机凭据，只向 relay 上报账号与额度。凭据过期时，在提示的机器上打开一次对应 CLI。Hare 不发起 OAuth 令牌刷新，也不写回凭据。Codex 由官方 app-server 自行处理登录。agy 在临时主目录里运行，只接收查询所需的访问凭据。

Quota uses the same machine catalog as the new-session picker (`GET /api/launch-machines`). Every signed-in user can see registered machines, including offline ones, plus any other online machines. Administrators can also see retained quota for machines that have since left that catalog. Session ownership and the “only me” spending filter apply to their respective views. The relay filters machines first, then groups by provider and account identity. It shows the latest successful reading and the latest error from each reporting machine that encountered one. A machine’s next report removes accounts it has signed out of. The relay atomically saves these readings and their timestamps in `account-quota.json` next to `users.db`, and sends the full visible snapshot to a browser on connection and on updates.

额度沿用新建会话的机器目录（`GET /api/launch-machines`）。所有登录用户都能看到已登记的机器（含离线）和其余在线机器。管理员还能查看已移出目录机器的最近额度。会话归属和花费视图里的「仅我」各自作用于相应视图。relay 先过滤机器，再按服务商与账号标识去重，展示可见机器中最新一次成功的数据，并列出各机器当前遇到的错误。开发机上退出的账号会在该机下次上报时移除。relay 将数据和采集时间原子写入 `users.db` 同目录的 `account-quota.json`。浏览器连上时先收到可见全量，之后通过 WebSocket 收到更新，relay 重启后仍能看到上次的值和时间。

## Relay API

Each daemon reports two minutes after it starts and then hourly (`lib/usage-reporter.mts`), using the ccusage bundled with Hare. The first report from a machine to a relay carries its whole history; later ones look back `usage.lookbackDays` days (default 7). Reports larger than 2,000 records are split into several requests.

每台开发机的 daemon 启动 2 分钟后上报一次，之后每小时一次，用 Hare 自带的 ccusage。一台机器第一次向某个 relay 上报时带全部历史，之后只回溯 `usage.lookbackDays` 天（默认 7）。超过 2000 条分几次发。

`POST /api/usage/report` is unchanged: a machine token authenticates cumulative records, upserted by `(username, machineId, agent, date, model)` in `users.db`. Re-reporting the same key replaces the cumulative totals.

`GET /api/usage/summary` requires a user JWT:

| Parameter | Meaning |
| --- | --- |
| `since`, `until` | Inclusive date bounds, `YYYY-MM-DD` |
| `days` | A preset of `1`, `7` or `30`. Mutually exclusive with explicit date bounds. |
| `username` | Admin-only user restriction; ignored for ordinary users, who are always restricted to themselves |
| `groupBy` | `machine` (default), `user`, `harness`, `model` |
| `machineId` | Optional full ID; repeat the parameter to select multiple machines |

Example: `/api/usage/summary?groupBy=harness&since=2026-11-01&until=2026-11-30&machineId=workbox&machineId=laptop-a`.

SQL performs the aggregation. `since` and `until` return the effective inclusive bounds. Presets use the maximum stored `date` within scope, including offline machines. An upload of an older date leaves this maximum unchanged. A preset with no matching reports returns null bounds and empty groups. An omitted explicit bound also returns null. `groups` contains the selected dimension (`key`) with token/cost sums; `trend` adds `date`. `byMachine` and `byAgent` supply the overview. `machineHarnesses`, `machineModels`, `machineDates` supply expanded machine rows. `availableMachines` follows the user scope and any explicit date bounds. Presets list machines with any reports in the user scope so an older offline machine can be selected. No raw usage records are sent to the browser.

所有聚合均在 relay 的 SQL 中完成；浏览器只展示聚合结果。开发机筛选项受用户权限与显式日期约束。预设区间列出有上报记录的所有可见机器，以便选中较早离线的机器。在线状态来自现有 WebSocket 机器列表；离线机器的历史用量仍可查看。

## Limitations / 已知限制

The Usage view reports estimated spending in USD. Provider invoices give billed amounts, and the account quota bar shows remaining subscription allowances. `date` follows the reporting machine's local calendar; machines in different time zones retain their reported dates. No report on a date cannot distinguish zero usage from missing collection. Machine identity is the stored full ID: renaming a machine creates a separate historical group. No machine-ID migration is required by this change.

用量视图中的金额为采集器估算的美元花费，实际收费以服务商账单为准。套餐剩余额度见顶部浮条。跨时区机器沿用各自上报的自然日。无记录的日期不能区分「未使用」与「未采集」。机器按完整 ID 区分，改名后的记录与旧名称分别统计；本次不需要机器 ID 数据迁移。
