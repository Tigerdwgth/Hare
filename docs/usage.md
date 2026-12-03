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

## Relay API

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

所有聚合均在 relay 的 SQL 中完成；浏览器只展示聚合结果。开发机筛选项受用户权限与显式日期约束。预设区间列出有上报记录的所有可见机器，以便选中较早离线的机器。在线状态来自现有 WebSocket 机器列表；离线机器的历史用量仍可查看。不新增 WebSocket 消息类型，不修改采集器和 `lib/`。

## Limitations / 已知限制

Cost is the collector's reported estimate, not a billing invoice or remaining subscription quota. `date` follows the reporting machine's local calendar; machines in different time zones retain their reported dates. No report on a date cannot distinguish zero usage from missing collection. Machine identity is the stored full ID: renaming a machine creates a separate historical group. No machine-ID migration is required by this change.

金额为采集器上报的估算费用，并非账单或套餐剩余额度。跨时区机器沿用各自上报的自然日。无记录的日期不能区分「未使用」与「未采集」。机器按完整 ID 区分，改名后的记录与旧名称分别统计；本次不需要机器 ID 数据迁移。
