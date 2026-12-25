# 手机 / 飞书通知

会话要你动手时提醒你：手机（或电脑浏览器）的系统通知，以及飞书群机器人的卡片。2026-11-28 起。
Hare 的 Android app 不经过推送厂商，自己和 relay 保持一条只收通知的连接（第 7 节）；iOS app 还没有。

## 1. 什么时候发、发给谁

| 种类 | 什么时候 | 判据来源 |
|---|---|---|
| 等你确认 `permission` | 权限或计划需要批准 | `session-phase.js`，与菜单栏状态灯、Dashboard 小镇同一套规则 |
| 已完成 `done` | 会话从在跑变成停下（列表 isRunning 或 Stop hook） | 同上 |
| 等你回答 `ask` | 原生提问框或 agent 调用 `hare_ask` / `msg ask` | `session-phase.js` 和 `agent-questions.js` |

- **只在「新进入」时发**：relay 第一次见到一个会话（relay 重启、机器重连）只记状态，不发；同一会话同一种通知 30 秒内只发一次。
- **发给会话的主人**（归属台账），无主会话发给这台机器的默认主人；都没有就不发。共享给别人的会话不发给被共享的人。
- **内容只有会话名、状态、机器名**，例如「已完成 · workbox」。对话内容、问题内容都不出现在通知里。
- **agent 的标题也不出现**：它概括的是用户的提问。列表里显示着[会话标题](session-folders.md#会话标题session-titles)的会话，通知里仍写会话名，自动起的会话名写目录名。
  两边是两个函数：通知用 `session-phase.js` 的 `runningSessionTitle`，列表用前端的 `getRunningSessionTitle`。
- 每个人在通知设置里关掉不想要的种类：桌面版是侧栏的「设置 → 通知」（齿轮图标），手机版是顶栏头像「个人信息 → 通知」。

relay 按开发机快照、状态事件与未回答的问题生成会话状态。每次完成事件和已读用户保存在 `users.db` 同目录的 `session-status.json`。开发机的状态消息带来的变化最多攒 1 秒写一次盘，标已读立刻写；relay 正常退出（SIGTERM / SIGINT）前把攒着的补写，被 `kill -9` 时丢掉最后这不到 1 秒的变化。在网页、手机或菜单栏打开会话后，同账号的「需要你」同步更新，原位置继续显示「已完成」。

## 2. 系统通知（Web Push）

- 服务端用 `web-push` 库（VAPID 签名 + RFC 8291 加密）发给浏览器指定的推送服务：iPhone 是 `*.push.apple.com`，
  安卓 Chrome 是 `fcm.googleapis.com`，Firefox 是 `updates.push.services.mozilla.com`。
  VAPID 密钥对第一次启动时生成、存在 users.db（`server_keys` 表），之后一直用同一对。
- 推送服务回 404 / 410（卸载、撤销了权限）就把那台设备的订阅删掉。消息 TTL 一小时，同一会话的新通知顶掉还没送到的旧通知（`Topic`）。
- 点通知：已经开着同一个入口（`/m` 或 `/`）的页面就切过去并打开那个会话，没开着就新开 `…?open=机器::会话`（`deep-link.js`）。
- **浏览器的硬性前提**：
  - 页面必须是 https。Dashboard 的 https 地址由 relay 所在机器上的 `tailscale serve` 提供：`https://<relay 机器名>.<tailnet>.ts.net`
    （tailnet 内可达，手机要装 Tailscale 并登录同一个 tailnet）。`http://<relay 的 tailnet IP>:3000` 打开的页面开不了推送。
  - iPhone / iPad（iOS 16.4+）：Safari 打开 https 地址 → 分享 → 添加到主屏幕 → 从主屏幕图标打开 → 个人信息 → 通知 → 开启。
  - 安卓 Chrome：推送走 Google 的 FCM，relay 所在网络访问不到 `fcm.googleapis.com` 时**发不出去**（出口代理还没接，见 [roadmap.md](roadmap.md)「手机 / 飞书通知」）。
- **在 Hare 的 iOS / Android app 里**没有浏览器推送，通知设置里也就不出现上面这些步骤。Android app 有自己的通知设置，页面给一个按钮打开它
  （[mobile-apps.md](mobile-apps.md) 第 1 节）；iOS app 还没有，页面会说明可以改用下面的飞书群机器人。

## 3. 飞书群机器人

- 在飞书群「设置 → 群机器人 → 添加自定义机器人」，复制 webhook 地址，建议勾「签名校验」。在通知设置（桌面版「设置 → 通知」，手机版「个人信息 → 通知」）里填 webhook 与密钥。
- 签名按官方文档：`HmacSHA256(key = "${timestamp}\n${secret}", data = "")` 再 Base64，timestamp 单位秒。
- 卡片：标题「会话名 状态」，正文「机器 · 点开查看」，两个按钮「手机打开」（`/m?open=…`）「电脑打开」（`/?open=…`），
  地址是保存设置时页面的 origin。自定义机器人的卡片只支持跳转链接，不能在卡片里直接回答问题。
- 飞书限频每个机器人 100 次 / 分钟、5 次 / 秒。

## 4. 接口

都只改自己的设置（JWT）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/notify` | `{ vapidPublicKey, kinds, feishu: { webhookTail, signed, origin } \| null, devices: [{ endpoint, base, ua, createdAt }] }`，飞书密钥不返回 |
| PUT | `/api/notify/kinds` | `{ kinds: { permission?, done?, ask? } }` |
| PUT / DELETE | `/api/notify/feishu` | `{ webhook, secret?, origin }`；webhook 只收 `open.feishu.cn` / `open.larksuite.com` 的机器人地址（第 6 节），不合规回 400 + `code: feishu_webhook_not_allowed` |
| POST / DELETE | `/api/notify/devices` | `{ subscription: PushSubscription.toJSON(), base, ua }` / `{ endpoint }`；每人最多 10 台，删除是幂等的。endpoint 不是已知推送服务回 400 + `code: push_endpoint_not_allowed`、`params.host` |
| POST | `/api/notify/test` | `{ channel: 'push' \| 'feishu' \| 'app', endpoint? }`，发一条「通知测试」，回每个通道的结果。没有可发的回 404：`push_not_subscribed` / `feishu_not_configured` / `app_not_connected` |
| WebSocket | `/api/notify/ws` | 只收通知的连接，见第 7 节 |

## 5. 测试

- `packages/server/tests/notify.test.js`：真 relay + 真开发机 WS 协议 + 真设置接口 + 真 sql.js 库 + 真 `web-push`；
  本机 HTTPS 推送服务端用设备私钥真解密、用公钥真验 VAPID 签名；本机 HTTPS 服务端按官方算法重算飞书签名。两者都经 outbound-guard 的公开配置放行
  （`tests/helpers/local-https.mts`：追加 `localhost:<端口>`、允许回环、信任现生成的证书）；同一文件里还测了不合规地址被拒、存量数据载入时过滤、
  发送前 DNS 解析到元数据地址不发、推送服务回跳转不跟随。
- `packages/server/tests/notify-stream.test.mts`：第 7 节的连接，真 relay + 真 ws 客户端：只给会话主人、票只认请求头、改密码即断、断线重连、人数与积压上限。
  经跟随者、经开发机入口、换主之后的情况在 `cluster-e2e.test.mts`。
- `packages/server/tests/outbound-guard.test.mts`：白名单与各种绕法、特殊网段、混合解析结果、按检查过的地址连接（SNI / Host 用原主机名、只解析一次）、不跟随跳转。
- `packages/server/frontend/tests/server-parity.test.js`：服务端与前端显示的会话名逐条对拍。
- `packages/server/frontend/tests/notification-settings.test.jsx`：设置界面（飞书、种类、不支持推送时的说明）。

## 6. 目的地址的守门（防 SSRF）

推送订阅的 `endpoint` 与飞书 webhook 都是用户提交的，relay 之后会向它们发 POST。不设防时任何登录用户都能让 relay 去请求内网地址；
多租户托管时这就是 SSRF 跳板。所有「relay 代用户发请求」的地方都走 `packages/server/outbound-guard.mts`：

1. **地址**（保存设置时，以及每次发送前）：
   - 必须是**规范写法**：原文与 WHATWG URL 解析后的 `href` 完全一致。大写主机名、全角字符、国际化域名、十进制 / 八进制 / 十六进制的 IP、反斜杠、
     写出来的默认端口一律不收（`web-push` 内部用旧的 `url.parse`，两个解析器对怪写法的理解可能不同）；
   - `https`，不带用户名 / 密码，不指定端口（追加的主机可以指定端口，只认那一个），主机名不以点结尾；
   - 主机名属于这一类的白名单（下表），或 relay 环境变量追加的（`HARE_PUSH_EXTRA_HOSTS` / `HARE_FEISHU_EXTRA_HOSTS`，见 README 的 relay 环境变量表）。
2. **连接**：解析一次 DNS，所有结果都要通过检查（混合应答里有一个内网地址也拒），然后**按这次解析出的地址连接**（Agent 的 `lookup` 只回这组地址），
   SNI、证书校验与 Host 头用原主机名 —— 校验的地址就是连接的地址，DNS 重绑定换不了目标。不跟随跳转。

| 类别 | 默认收 | 出处（2026-11-30 查证） |
|---|---|---|
| Chrome / Edge（FCM） | `fcm.googleapis.com` | Chromium `components/push_messaging/push_messaging_constants.cc`：`https://fcm.googleapis.com/fcm/send/`、`https://fcm.googleapis.com/wp/` |
| Firefox（autopush） | `updates.push.services.mozilla.com` | mozilla-services/autopush-rs `docs/src/http.md`：`https://updates.push.services.mozilla.com/wpush/v1/…` |
| Safari / iOS（APNs） | `*.push.apple.com` | Apple「Sending web push notifications in web apps and browsers」：allow access for `https://*.push.apple.com` |
| Windows（WNS） | `*.notify.windows.com` | Microsoft Learn「Adding WNS Traffic to the Firewall Allowlist」：CloudServiceDNS `*.notify.windows.com` |
| 飞书 / Lark 机器人 | `open.feishu.cn`、`open.larksuite.com` | 两边开放平台的「自定义机器人使用指南」里的 webhook 示例 |

`*.` 只匹配子域，不含它本身。对照：开源推送服务 ntfy（`server/server_webpush.go`）用的是同一组，另收 Chromium 的 staging 主机 `jmt17.google.com`
与 Mozilla 旧的 `*.mozaws.net`，这里不收。飞书 webhook 另外还要求路径是 `/open-apis/bot/v2/hook/<8–64 位>`、不带查询串。

解析出的地址，下面这些一律拒：

| 总是拒 | 默认拒，`HARE_OUTBOUND_ALLOW_PRIVATE=1` 时放行 |
|---|---|
| `0.0.0.0/8`、链路本地 `169.254.0.0/16`（含元数据 `169.254.169.254`）、组播 / 保留 `224.0.0.0/3`、`192.0.0.0/24`（含 `192.0.0.192`）、文档与基准网段、`192.88.99.0/24`、阿里云元数据 `100.100.100.200`、Azure `168.63.129.16`；IPv6 的未指定、映射 `::ffff:0:0/96`、NAT64、6to4、Teredo、文档、丢弃、链路本地 / 站点本地、组播、AWS IMDS `fd00:ec2::254`，以及 `2000::/3` 以外的一切 | 回环 `127.0.0.0/8`、`::1`；RFC 1918；CGNAT `100.64.0.0/10`；ULA `fc00::/7` |

**存量数据**：relay 启动载入通知设置时，不在白名单里的订阅 / webhook 从内存里滤掉，并按用户记一行日志
（`[notify] alice：1 个推送订阅不是已知的推送服务（…），不再给它们发`），relay 照常启动；库里的那条等这个用户下次改设置时被覆盖。发送前也会再查一次，
所以白名单收紧之后，已经存着的旧数据同样收不到请求。

**升级影响**：只影响指向白名单外主机的订阅 / webhook —— 正常浏览器产生的订阅都在白名单里，不受影响。自建推送服务（例如在内网跑 autopush）的，
在 relay 的环境变量里追加主机（必要时 `HARE_OUTBOUND_ALLOW_PRIVATE=1`、`HARE_OUTBOUND_CA_FILE`）。飞书测试通知从全局 `fetch` 改成了 `https.request`，
请求内容不变。

以后 relay 再有代用户发请求的地方（自定义 webhook、回调……），在 `outbound-guard.mts` 的 `Channel` 里加一类白名单，用它的 `prepare` / `post`，别直接 `fetch`。

## 7. 手机 App 的通知连接（`notify-stream/1`）

不打开页面也能知道哪些会话在等人：一条 WebSocket，relay 只往下发，客户端不用发任何消息。它不算浏览器：收不到会话列表和终端输出，不让开发机重扫。
代码在 `packages/server/notify-stream.mts`。

### 7.1 连接

```
GET /api/notify/ws
Authorization: Bearer <登录票>
```

- 登录票就是 `/api/login`、`/api/session/refresh` 给的那张。**只认请求头**；放在地址里（`?token=`）一律 401，因为地址会进日志。
- 页面收到的 `whoami` 里 `features` 有 `notify-stream/1` 才有这个接口。
- 经集群里任意一台入口、经开发机的 7383 入口都能连，请求头原样转给主。

握手的结果：

| 结果 | 意思 | 客户端怎么做 |
|---|---|---|
| 101 | 连上了 | 等第一条消息 |
| 401 | 票不对，**或者**这台 relay 是旧版本（不认识这个接口） | 用同一张票调 `GET /api/me`：也是 401 才是票失效，要重新登录；200 说明 relay 是旧版本，隔一小时以上再试 |
| 502 / 503 | 正在换主，或入口连不上主 | 当网络错误重试，应答里有 `Retry-After: 2` |

### 7.2 relay 发来的消息

都是 JSON 文本帧。不认识的 `type` 和字段忽略。

**`notify_snapshot`**：此刻该处理的会话，每次都是**完整清单**，不是增量。连上立刻发一份（没有就是空的 `items`），之后内容变了才再发；250 毫秒内的改动合成一份。

```json
{
  "type": "notify_snapshot",
  "heartbeatMs": 240000,
  "items": [
    { "machineId": "workbox", "sessionId": "docs", "kind": "ask", "at": 1798012805000, "title": "docs 等你回答", "body": "workbox · 点开回答" },
    { "machineId": "workbox", "sessionId": "notes", "kind": "permission", "at": 1798012800000, "title": "notes 等你确认", "body": "workbox · 点开查看" },
    { "machineId": "laptop-a", "sessionId": "build", "kind": "done", "at": 1798012790000, "title": "build 已完成", "body": "laptop-a · 点开查看" }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `machineId` + `sessionId` | 哪个会话，每个会话最多一条。点通知打开 `/m?open=<machineId>::<sessionId>`（整个值做 URL 编码） |
| `kind` | `permission` 等你确认、`ask` 等你回答、`done` 做完了还没看。同时符合几种时按这个顺序取第一个没被关掉的 |
| `at` | 进入这个状态的时间，毫秒。清单按它从大到小排 |
| `title`、`body` | 已按收件人的语言写好，只有会话名、状态、机器名，直接显示 |
| `heartbeatMs` | 心跳间隔，见 7.3 |

清单里有什么：

- 只有**主人是自己**的会话（无主会话算机器的默认主人）。共享来的不算，管理员也收不到别人的。
- 关掉的通知种类、标了「不上浮」的会话不在里面；「做完了」在任何一端看过就消失。
- 开发机离线时它的会话照样留着，机器从 relay 移除后才去掉。仍在用旧全局 token 的机器离线就不算。
- agent 用 `hare_ask` 提的问题只在 relay 内存里，最多留 24 小时：relay 重启或换主后，没回答的 `ask` 就不在清单里了；
  那个会话要是还有没看过的「做完了」，会换成一条 `done`，`at` 是那一轮做完的时间。agent 自带提问工具的 `ask` 不受影响。

客户端按（会话，`kind`）记住上次提醒过的 `at`，拿到清单后逐条比：

- 没记过，或 `at` 和记着的**不一样**，就提醒。不要只认「更晚」：`at` 有的来自开发机的时钟，有的来自 relay 的，两边可能差几秒。
  例外：上一份清单里就有这一条，`at` 只是变早了。这是两个提问先答了后一个，不提醒，只更新记录。
- 同一条连接里，会话在上一份清单是 `ask`、这一份直接变成 `done`：只记不响。这个「做完了」早就有了，是问题刚被回答才露出来的。
- 刚打开通知后的第一份清单只记不响，否则以前没看的「已完成」会一起响。
- 同一会话同一种 30 秒内不重复响；正在看的会话不响。两种情况都照样更新记录。Android app 对前一种照样显示、只是没有声音，对后一种不显示。
- 一份清单里同时有好几条新的（重新打开某一种、断线很久）：都显示，合成一组，只响一声，按新的几条里最紧急的那种响，不看早就在通知栏里的。
  relay 不限制清单的长度，而手机系统限制一个 app 的通知条数，超出的直接丢掉，所以客户端自己要限；Android app 的做法见 [mobile-apps.md](mobile-apps.md)「Android 的后台通知」。
- 清单里没有了的，撤掉它的通知，但记录留着（留一天够了）：再回来时 `at` 不变，不该再响。relay 重启后的第一份清单里，
  还没重新连上来的开发机的会话都不在，几秒后才回来；Android app 把刚撤掉的通知重新显示，没有声音。手机重启、app 更新、强行停止、
  用户关掉通知又打开之后也这样，关着时新来的同样补上。只补本来该在通知栏里的：第一份清单里的旧消息、当时正在看的、由 `ask` 露出来的 `done`、用户划掉或点开过的，都不补。
- 重连、换入口、relay 重启后，还在清单里的 `at` 不变，已经提醒过的不会再响；relay 重启后由 `ask` 露出来的 `done` 没提醒过，会响一次。退出登录时客户端自己关掉连接。

**`notify_alive`**：每 `heartbeatMs` 一条，证明连接还活着。

```json
{ "type": "notify_alive" }
```

**`notify_test`**：设置页点了「发一条试试」，直接显示，不进清单。

```json
{ "type": "notify_test", "title": "Hare 通知测试", "body": "收到这条说明通知通了" }
```

`POST /api/notify/test`，请求体 `{ "channel": "app" }`，发给这个账号连着的每一条。成功回 `{ "results": [{ "channel": "app", "ok": true, "connections": 1 }], … }`；
一条都没连着回 404，`code` 是 `app_not_connected`。

### 7.3 心跳

relay 每 240 秒发一次协议层 ping（WebSocket 库会自动回 pong），紧跟一条 `notify_alive`。60 秒没收到 pong 就断开。
客户端超过 `heartbeatMs` 加一分钟什么都没收到，就当连接已经死了，关掉重连。

### 7.4 断开

| 关闭码 | 原因 | 客户端怎么做 |
|---|---|---|
| 4001 | 票作废：改了密码，或票到期 | 用现在存着的票重连一次；再得到 401 按 7.1 处理 |
| 4000 | 这个账号的连接超过 10 条，最早的一条被关掉 | 至少隔一分钟再连 |
| 1012 | relay 重启或换主 | 很快重连，加一点随机间隔 |
| 1009 | 客户端发来的一帧超过 1 KiB | 客户端不该发消息 |
| 1011 | relay 内部出错 | 按退避重连 |
| 1006 / 没有关闭帧 | 网络断了、主突然挂了，或太久不读数据 | 按退避重连 |

重连后第一条就是完整清单，断线期间的变化不会漏。
