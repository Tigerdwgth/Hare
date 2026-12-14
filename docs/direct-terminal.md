# 终端直连

浏览器和开发机在同一个 Tailscale 网络里时，终端的输出和按键直接走浏览器 ↔ 开发机，不再绕到 relay 上转一圈。
登录、权限、会话列表、开关终端这些仍然经 relay；直连只管字节流。

relay 在远处（比如另一个城市的云主机）而你和开发机在同一个局域网时，经 relay 每个按键要往返一次 relay；
直连后按键的延迟就是你到开发机的延迟。

## 1. 什么时候走直连

同时满足这几条时，打开终端会先试直连：

- relay 声明了 `direct-terminal/1`（whoami 的 features）；
- 这台开发机在 register 时报了直连地址（machine_list 里这台机器带 `direct.urls`）；
- 页面能连这个地址：https 页面只能连 `wss://`（浏览器禁止混合内容），http 页面 `ws://` / `wss://` 都行；
- 这个地址最近一分钟没有连失败过。

任何一步不成（要票被拒、连不上、订阅被拒、超时）都照旧经 relay 打开，用户看到的只是终端正常打开了。

## 2. 流程

```
浏览器 ──direct_ticket──▶ relay            （relay 按会话权限判断，签一张 30 秒有效的票）
浏览器 ◀─direct_ticket {subId, ticket}── relay
浏览器 ──WebSocket──▶ 开发机直连地址
浏览器 ──subscribe {subId, ticket}──▶ 开发机   （开发机用 relay 下发的钥匙验票）
浏览器 ◀─subscribed── 开发机
浏览器 ──open_terminal {…, direct: subId}──▶ relay ──pty_open──▶ 开发机
          此后：输出 开发机 ──pty_data──▶ 浏览器（直连）；relay 不再把这个会话的输出转给这个浏览器
                按键 浏览器 ──terminal_input {subId, data}──▶ 开发机（直连）
```

- **钥匙**：开发机每次 register，relay 生成一把随机钥匙（32 字节）用 `direct_key {key, instance}` 发给它，只在内存里。
  票是 `base64url(JSON{machineId, sessionId, subId, exp}).base64url(HMAC-SHA256)`。
  开发机保留最近两把钥匙（重连那一下刚签出去的票还认）；`instance` 变了（relay 重启）就断开全部订阅。
- **一个订阅号只属于拿着票订阅它的那条连接**：别的连接拿同一个订阅号订阅、写输入，一律不认。
  浏览器拿别人的订阅号去 `open_terminal`，relay 不会因此停发。
- **收回**：观众关标签、换会话、浏览器断开、经 relay 重新打开（不带订阅号）时，relay 给开发机发 `direct_close {subId}`，
  开发机给浏览器回 `direct_closed` 并摘掉订阅。权限变化走的也是这条路。

## 3. 换网络

直连只用 tailnet 地址（`100.64.0.0/10`）。笔记本换 Wi-Fi、开热点、合盖再打开时：

- 旧 TCP 连接往往不会马上报断。浏览器连着时每 3 秒发一次应用层 `ping`，7 秒没收到任何回话（输出、回执、`pong`）就认定断了；
  浏览器报离线（`offline` 事件）时立刻认定断了。
- 认定断了的终端立刻经 relay 重新打开（不带订阅号），继续可用；relay 那条连接有自己的重连。
- Tailscale 在新网络上连回来后地址不变，下一次打开终端又会走直连。
- 开发机这边：每 20 秒一次协议层 ping，没有回应的连接直接断开，订阅随之摘掉。

## 4. 开发机配置

`~/.hare/config.json` 的 `directTerminal`（不写就是默认）：

| 键 | 默认 | 说明 |
|---|---|---|
| `directTerminal` | 开 | 写 `false` 或 `{ "enabled": false }` 关闭直连 |
| `directTerminal.host` | 本机的 tailnet IPv4 | 监听地址。没有 tailnet 地址时不开直连（日志里会说），终端照常经 relay |
| `directTerminal.port` | `0`（系统随便给一个） | 监听端口 |
| `directTerminal.advertise` | `["ws(s)://<host>:<port>/"]` | 报给 relay 的地址列表（最多 4 个，按顺序试；反向代理 / 端口映射时用） |
| `directTerminal.tls` | 无 | `{ "cert": "…", "key": "…", "hostname": "…" }`：用 wss 监听，报 `wss://<hostname>:<port>/`。Dashboard 用 https 打开时只能连 wss，证书可以用 `tailscale cert` 签 |

daemon 启动时日志里有一行「终端直连监听 ws://…」。

## 5. 代码位置

| 位置 | 作用 |
|---|---|
| `lib/direct-ticket.mts` | 票的签发与校验、直连地址格式 |
| `lib/direct-terminal.mts` | 开发机上的直连服务：验票、按订阅推输出、收输入、心跳 |
| `lib/ws-client.js`、`lib/daemon.js` | 启动直连服务、register 时报地址、收 `direct_key` / `direct_close` |
| `packages/server/direct-terminal.mts` | relay 的账：钥匙、签票、哪些观众在走直连、收回 |
| `packages/server/frontend/src/direct-terminal.ts` | 浏览器：要票、连、订阅、共用连接、心跳与离线、失败冷却 |
| `packages/server/frontend/src/terminal-transport.ts` | 桌面与手机终端共用：选直连还是 relay、断了退回 |

测试：`tests/direct-terminal.test.mts`、`packages/server/tests/direct-terminal-relay.test.mts`、
`packages/server/frontend/tests/direct-terminal.test.tsx`，真链路在 `tests/zmx-e2e.test.mts`。
