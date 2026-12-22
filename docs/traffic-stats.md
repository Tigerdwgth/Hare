# relay 流量统计

为之后定配额、估成本取数据：relay 按「方向 × 消息类型」数条数与字节数，按机器、按用户各聚合一份，每小时落一行。
代码在 `packages/server/traffic-stats.mts`，测试在 `packages/server/tests/traffic-stats.test.mts`（直接浏览的字节另在 `tests/site-preview-e2e.test.mts` 里核对）。

## 1. 记什么

**只有元数据**：方向、消息类型（消息的 `type` 字段）、帧数、字节数、机器 id、用户名。消息内容、会话名、路径、终端输出都不进统计 —— 记账函数的参数里就没有内容。

| 方向 | 计的是 | 归到 |
|---|---|---|
| `b2m` | relay 从浏览器 WebSocket 收到的每一帧（含被拒的、解析不了的） | 发帧的用户；帧里的 `machineId` 是在线机器时也归到那台机器 |
| `m2b` | relay 从开发机 WebSocket 收到的每一帧 | 那台机器（不归用户：一帧可能发给好几个人，也可能谁都不发） |
| `m2b`（只在 `users` 里） | relay 发给这个用户浏览器的每一帧（终端输出、会话列表、回执……） | 收帧的用户 |
| `http` | relay 回给浏览器的 HTTP 响应体，目前只有 `/preview/` 直接浏览（类型记作 `preview`） | 预览凭据里的用户与机器 |

- **字节数**是 WebSocket 消息负载的长度（`ws` 收到的 Buffer 长度；发出去的按序列化后字符串的 UTF-8 长度），不含 WebSocket 帧头、TLS 与 TCP 开销；
  `http` 是实际写出去的文件内容字节（Range 请求按那一段算，中途断开按断开前写出去的算），不含响应头；HEAD、304、跳转与错误页不计。
- **线上字节（`wire`）**：上面的字节数都是压缩前的负载。relay 的 WebSocket 开着 permessage-deflate（超过 1 KB 的消息压缩后再发），
  终端重绘、会话列表这类重复内容在线上往往只剩几十分之一，按流量计费要看 `wire`：每条鉴权通过的 WebSocket 连接（开发机、浏览器）
  按它 TCP socket 的 `bytesRead` / `bytesWritten` 增量记，`in` 是 relay 收到的、`out` 是 relay 发出去的，含 WebSocket 帧头、心跳与关闭帧，
  不含连接建立时的 HTTP 握手、TCP/IP 与 WireGuard 头；relay 直接用 https 监听时是 TLS 之下的明文字节。开发机连接记到 `wire.machines.<机器>`，
  浏览器连接记到 `wire.users.<用户>`（一个用户的几个标签页合在一起），`wire.total` 是两者之和。整点、取统计时按当时的计数结算，连接断开时结算最后一段。
  HTTP（页面资源、接口、`/preview/`）、多入口 relay 之间的同步（docs/multi-relay.md）都不在 `wire` 里。
- 所以 `total.m2b` / `machines.*.m2b` 是开发机上行，`users.*.m2b` 是用户下行；两者之差是广播的放大（一帧终端输出发给几个在看的人）与 relay 自己生成的消息。
- **上传 / 下载**：Hare 现在的上传（往开发机传文件、贴图）与下载（文件浏览、迁移的文件块）都走同一条 WebSocket，按各自的消息类型记
  （上传是浏览器发的 `upload_file`，文件浏览的内容是开发机回的 `file_content`，迁移的文件块是 `migrate_chunk`），不另开类别；`/preview/` 是唯一不走 WebSocket 的大流量，所以单列成 `http`。
- **类型名的上限**：每小时每个方向最多 128 种，收到的帧与投递给用户的帧共用名额。前 126 种普通类型按名称记。非字符串（含解析不了的帧）记作 `_invalid`，超过 64 个字符或普通名额已满的新类型记作 `_other`。
  机器只认在线的那些，用户只认登录过的，浏览器乱填 `machineId` 撑不大统计。

## 2. 存在哪

relay 数据目录（与 `users.db` 同目录）下的 `traffic.jsonl`，用的是任务看板同一个追加日志模块 `append-log.js`：

- 每个整点追加一行上一小时的汇总；这一小时一帧都没有、线上也没有任何字节（连心跳都没有）就不写。relay 正常退出（SIGTERM / SIGINT）时把没满的这一小时也写下去，
  所以同一小时可能有两行（重启前后各一行），读的时候按小时相加。被 `kill -9` 时丢掉这一小时还没写的部分。
- 保留最近 720 个有流量的小时。行数超过上限的两倍时按小时合并并原子替换日志，启动时多于上限也压实。末行写了一半（断电）丢弃末行，读不出来的行跳过并记一行日志。
- 文件在 `packages/server/.gitignore` 里。

一行的形状（`HourRecord`）：

```json
{
  "hour": "2026-11-30T05:00:00.000Z",
  "total":    { "b2m": { "terminal_input": { "frames": 812, "bytes": 96410 } }, "m2b": { "pty_data": { "frames": 20311, "bytes": 18734002 } }, "http": { "preview": { "frames": 14, "bytes": 3480211 } } },
  "machines": { "workbox": { "b2m": { "terminal_input": { "frames": 812, "bytes": 96410 } }, "m2b": { "pty_data": { "frames": 20311, "bytes": 18734002 } }, "http": { "preview": { "frames": 14, "bytes": 3480211 } } } },
  "users":    { "alice":   { "b2m": { "terminal_input": { "frames": 812, "bytes": 96410 } }, "m2b": { "pty_data": { "frames": 40622, "bytes": 37900310 } }, "http": { "preview": { "frames": 14, "bytes": 3480211 } } } },
  "wire":     { "total": { "in": 2210431, "out": 4187220 }, "machines": { "workbox": { "in": 2150020, "out": 61233 } }, "users": { "alice": { "in": 60411, "out": 4125987 } } }
}
```

| 字段 | 含义 |
|---|---|
| `hour` | 这一小时的起点，UTC |
| `total` | 全 relay 的汇总，`方向 → 类型 → { frames, bytes }` |
| `machines` | 机器 id → 同形的三方向 |
| `users` | 用户名 → 同形的三方向（`m2b` 是发给这个用户的，见上表） |
| `frames` | 帧数（`http` 下是响应数） |
| `bytes` | 字节数，口径见第 1 节 |
| `wire` | 线上字节：`total` / `machines.<机器>` / `users.<用户>` 各一个 `{ in, out }`，口径见第 1 节。旧版 relay 写的行没有这个字段，按小时合并时当作 0 |

## 3. 怎么取

`GET /api/admin/traffic?hours=N`，只有管理员（普通用户 403 `admin_required`，没登录 401）；`N` 默认 24，取值 1–720。返回：

```json
{ "window": 24, "hours": [HourRecord, …], "current": HourRecord }
```

`hours` 按时间升序返回最近 N 个已结束小时中有流量的小时。`current` 是当前小时的累计值，包含本小时重启前已经落盘的流量。

## 4. 开销

热路径（每一帧终端输入输出）只加了 Map 查找与加法：不取时间（整点由定时器切）、不拼字符串、不复制消息。
in-process 基准（relay 收到一帧 `pty_data` → 发给 3 个在看的浏览器，`ws.send` 为空操作，只测 relay 自己的 CPU；Apple M 系列，Node 25，7 轮交替取中位）：

| 负载 | 帧长 | 计量关 | 计量开 | 多出 |
|---|---|---|---|---|
| 64 B | 134 B | 576 ns | 625 ns | 49 ns（8.5%） |
| 1 KB | 1.4 KB | 1117 ns | 1160 ns | 43 ns（3.8%） |
| 16 KB | 21.9 KB | 9494 ns | 9569 ns | 76 ns（0.8%） |
| 64 KB | 87.4 KB | 33664 ns | 34173 ns | 509 ns（1.5%） |

每帧多出几十纳秒（发给 3 个浏览器就是 1 次收帧记账 + 3 次发帧记账）；大帧多出的部分是发帧时现算 UTF-8 长度。真实连接上这点开销淹没在网络与 WebSocket 帧处理里。
内存：每小时 ≤ 3 × 128 个类型的总量，加上每台在线机器、每个活跃用户各一份，整点清零。
