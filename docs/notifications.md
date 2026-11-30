# 手机 / 飞书通知

会话要你动手时提醒你：手机（或电脑浏览器）的系统通知，以及飞书群机器人的卡片。2026-11-28 起。

## 1. 什么时候发、发给谁

| 种类 | 什么时候 | 判据来源 |
|---|---|---|
| 等你确认 `permission` | 会话停在权限框 / AskUserQuestion 之类的提问框上 | `session-phase.js`，与菜单栏状态灯、Dashboard 小镇同一套规则 |
| 做完了 `done` | 会话从在跑变成停下（列表 isRunning 或 Stop hook） | 同上 |
| 在问你 `ask` | agent 调了 `hare_ask` / `msg ask` | `agent-questions.js` |

- **只在「新进入」时发**：relay 第一次见到一个会话（relay 重启、机器重连）只记状态，不发；同一会话同一种通知 30 秒内只发一次。
- **发给会话的主人**（归属台账），无主会话发给这台机器的默认主人；都没有就不发。共享给别人的会话不发给被共享的人。
- **内容只有会话名、状态、机器名**，例如「hare-proj 做完了 · m1 · 点开查看」。对话内容、问题内容都不出现在通知里。
- 每个人在通知设置里关掉不想要的种类：桌面版是侧栏的「设置 → 通知」（齿轮图标），手机版是顶栏头像「个人信息 → 通知」。

状态只在 relay 内存里（`session-notifier.js`），由开发机的 `active_sessions` 与 `hook_event` 推出来，不需要开发机改任何东西。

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
| PUT / DELETE | `/api/notify/feishu` | `{ webhook, secret?, origin }`；webhook 只收 `open.feishu.cn` / `open.larksuite.com` 的机器人地址 |
| POST / DELETE | `/api/notify/devices` | `{ subscription: PushSubscription.toJSON(), base, ua }` / `{ endpoint }`；每人最多 10 台，删除是幂等的 |
| POST | `/api/notify/test` | `{ channel: 'push' \| 'feishu', endpoint? }`，发一条「通知测试」，回每个通道的结果 |

## 5. 测试

- `packages/server/tests/notify.test.js`：真 relay + 真开发机 WS 协议 + 真设置接口 + 真 sql.js 库 + 真 `web-push`；
  本机 HTTPS 推送服务端用设备私钥真解密、用公钥真验 VAPID 签名；本机 HTTP 服务端按官方算法重算飞书签名。
- `packages/server/frontend/tests/server-parity.test.js`：服务端阶段判据 / 会话名与前端逐条对拍。
- `packages/server/frontend/tests/notification-settings.test.jsx`：设置界面（飞书、种类、不支持推送时的说明）。
