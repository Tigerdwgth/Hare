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
- 这台设备上次连这个地址连上了，或者还没试过。

任何一步不成（要票被拒、连不上、订阅被拒、超时）都照旧经 relay 打开，用户看到的只是终端正常打开了。

连不上、或者连上了却不回话的地址记在这台设备上（只记地址，最多 20 个；退出登录时清掉），刷新页面后也在。之后打开终端时跳过它，
马上经 relay 打开：手机不在 tailnet 里时，只有第一个终端多等 1.5 秒。打开之后马上在后台试它一次（3.1 节），有回话就不再跳过，
这个终端也随即升回直连。这台开发机报了几个地址、用上了其中一个时，跳过的那些也在后台各试一次，下次打开还按原来的顺序。
浏览器自己断网时连不上不记。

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
  票是一次性的：第一次订阅成功后，即使那条连接断了，别的连接在票的有效期内拿它也进不来；被收回（`direct_close`，
  包括先于 `subscribe` 到达的）的订阅号同一张票再来也不认。开发机把用过 / 收回的订阅号记 60 秒（票有效期的两倍）。
  浏览器拿别人的订阅号去 `open_terminal`，relay 不会因此停发。
- **收回**：观众关标签、换会话、浏览器断开、经 relay 重新打开（不带订阅号）时，relay 给开发机发 `direct_close {subId}`，
  开发机给浏览器回 `direct_closed` 并摘掉订阅。权限变化走的也是这条路：取消共享、转交、隐藏他人会话时，
  relay 连同「只拿了票、没经 relay 打开」的订阅一起收回（`code: revoked`）；改密码踢人时不等关闭握手，当场收回。

## 3. 换网络

直连只用 tailnet 地址（`100.64.0.0/10`）。笔记本换 Wi-Fi、开热点、合盖再打开时：

- 旧 TCP 连接往往不会马上报断。浏览器连着时每 3 秒发一次应用层 `ping`，发出的 `ping` 7 秒没等到任何回话（输出、回执、`pong`）就认定断了，
  刚从输入框发了很长一段、还没得到确认时至少等 30 秒，文字越长等得越久（按每秒发出 8 KB 算，最多 150 秒）；
  浏览器报离线（`offline` 事件）时立刻认定断了。
  判的是「ping 发出去多久没回」，不是「多久没收到东西」：后台标签页的定时器会被浏览器拖到一分钟一次，两次之间收不到 `pong` 是正常的。
- 认定断了的终端立刻经 relay 重新打开（不带订阅号），继续可用；relay 那条连接有自己的重连。

## 3.1 升回直连

经 relay 开着、而开发机报了直连地址的终端，会自己再试直连（`terminal-transport.ts`）：

- 第一次 10 秒后试，没成就翻倍（20、40、80、160 秒），之后每 5 分钟一次；直连上了就停。
- 因为地址以前连不上才走 relay 的，不等 10 秒，打开之后马上试第一次。
- 开发机报了新地址（daemon 每次重启直连端口都会变，`machine_list` 随之更新）、面板重新显示、浏览器报网络恢复（`online`）、
  页面回到前台时，马上在后台试一次。
- 试的过程和打开时一样（要票、连、订阅）；成了带着订阅号经 relay 重新发一次 `open_terminal`（开发机重新附着，整屏重放），
  不成什么也不发，终端照旧走 relay，不会多一次重开。
- 直连开着时，经 relay 到的输出不写进终端。刚打开就升上去的时候，relay 那边还在路上的是上一次打开的重放，网络慢时比直连的重放到得晚：
  写进去会把刚放完的盖掉，停在历史中间，或者一片空白。
- 面板量不到尺寸（隐藏着）时这一轮跳过；另一次打开还在路上时也不试，免得作废那次打开。

标签页往往一开好几天，没有这一步的话，终端只要掉过一次（daemon 重启、换网络），之后就一直绕 relay，直到重新打开那个会话。
- 开发机这边：每 20 秒一次协议层 ping，没有回应的连接直接断开，订阅随之摘掉。
  连上 10 秒还没凭票订阅成功的连接、积压超过 8 MB 还没发出去的连接，同样断开。

## 4. 开发机配置

`~/.hare/config.json` 的 `directTerminal`（不写就是默认）：

| 键 | 默认 | 说明 |
|---|---|---|
| `directTerminal` | 开 | 写 `false` 或 `{ "enabled": false }` 关闭直连 |
| `directTerminal.host` | 本机的 tailnet IPv4 | 监听地址。没有 tailnet 地址时不开直连（日志里会说），终端照常经 relay |
| `directTerminal.port` | `0`（系统随便给一个） | 监听端口 |
| `directTerminal.advertise` | `["ws(s)://<host>:<port>/"]` | 报给 relay 的地址列表（最多 4 个，按顺序试；反向代理 / 端口映射时用） |
| `directTerminal.tls` | 无 | `{ "cert": "…", "key": "…", "hostname": "…" }`：用 wss 监听，报 `wss://<hostname>:<port>/`。Dashboard 用 https 打开时只能连 wss，证书可以用 `tailscale cert` 签 |

用 https 打开 Dashboard 时推荐让 `tailscale serve` 提供 wss，证书自动续期，端口也固定下来（daemon 重启后地址不变）：

```sh
tailscale serve --bg --https=7443 http://127.0.0.1:7384
```

```json
{ "directTerminal": { "host": "127.0.0.1", "port": 7384, "advertise": ["wss://workbox.example.ts.net:7443/"] } }
```

daemon 启动时日志里有一行「终端直连监听 ws://…（端口 …）」。端口被别的程序占着时日志写「终端直连没开」，终端照常经 relay。

## 3.2 没人经 relay 看就不往 relay 发

直连的观众由开发机直推，relay 不转给他；可开发机原来照样把每一段输出发给 relay 一份，relay 收下就丢。
relay 在云上、按流量计费时，这一份是白花的。现在：

- 某个会话的一段输出 relay 一份也没送出去、而这个会话有观众在走直连，relay 给开发机发 `relay_feed {sessionId, on: false}`，
  开发机之后不再把这个会话的 `pty_data` 发给 relay，直连订阅照推。同一会话只说一次。一个观众也没有的会话不在此列（最后一个观众离开时 relay 本来就发 `pty_close`）。
- 有观众经 relay 打开这个会话（直连断了退回、或这个浏览器连不上直连），relay 先发 `relay_feed {sessionId, on: true}` 再发 `pty_open`，
  附着时的整屏重放就经 relay 到他，画面不缺。
- 开发机每次连上 relay 都从「照发」开始，relay 那边的账随 register 清空；会话改名后也从照发开始。
- 只对在 register 里声明了 `relay-feed/1` 的开发机发；旧开发机照旧全发，旧 relay 不发这条消息，开发机就一直照发。

## 5. 代码位置

| 位置 | 作用 |
|---|---|
| `lib/direct-ticket.mts` | 票的签发与校验、直连地址格式 |
| `lib/direct-terminal.mts` | 开发机上的直连服务：验票、按订阅推输出、收输入、心跳 |
| `lib/ws-client.js`、`lib/daemon.js` | 启动直连服务、register 时报地址、收 `direct_key` / `direct_close` |
| `packages/server/direct-terminal.mts` | relay 的账：钥匙、签票、哪些观众在走直连、收回 |
| `packages/server/relay.js` 的 `_pauseFeed` / `_resumeFeed` | 没人经 relay 看时让开发机停发、有人经 relay 打开时恢复（3.2 节） |
| `packages/server/frontend/src/direct-terminal.ts` | 浏览器：要票、连、订阅、共用连接、心跳与离线、记住连不上的地址 |
| `packages/server/frontend/src/terminal-transport.ts` | 桌面与手机终端共用：选直连还是 relay、断了退回 |

测试：`tests/direct-terminal.test.mts`、`packages/server/tests/direct-terminal-relay.test.mts`、
`packages/server/frontend/tests/direct-terminal.test.tsx`，真链路在 `tests/zmx-e2e.test.mts`，
真浏览器连一个不回话的地址在 `tests/dead-direct-address-browser.test.mts`。
