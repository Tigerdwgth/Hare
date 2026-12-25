# Hare 菜单栏状态灯（macOS）

菜单栏上一颗灯，加上屏幕上沿中间的一个「岛」，实时反映**你自己的**会话（所有开发机，claude / codex / opencode 都算）的状态。
只显示状态、会话名称、机器、工具和过了多久，**不显示任何消息、工具参数或提问内容**，不出声。

## 岛

带刘海的 MacBook 上，岛是刘海的延伸；没有刘海的显示器上，是贴着上沿的一个小条。

**收着时**，刘海左边是 Hare 的标志，右边是状态，超过一个会话才写个数：

| 显示 | 含义 |
|------|------|
| 左边的红色 `!` | 有会话等你确认或等你回答 |
| 右边的黄色转圈 | 有会话工作中 |
| 右边的绿色 ✓ | 有会话刚做完，显示 30 秒；看过了，或你自己打开过岛，就提前消失 |
| 什么都没有 | 没有要你知道的事。岛缩回刘海里；没有刘海的显示器上完全隐藏，鼠标顶到上沿正中间才出来 |

**展开**：点一下，或把鼠标停在上面 1 秒。点别处、点刘海或按 Esc 收起（鼠标停留展开的，要先在岛里点一下，Esc 才有用：
键盘还在你正用的窗口里）。列表从上到下是等你的、做完没看的、工作中的、其余的。
点一行打开那个会话（见下面「打开会话」）；做完没看的那一行右边有个勾，点它只标为已读、不打开。

**自己展开**：有会话新进入等你确认或等你回答时，岛自己展开，6 秒后收起，鼠标停在上面就不收；不抢键盘。
浏览器在最前面、当前标签页就是 Hare 时，你正看着页面，岛只弹一下（没给过控制浏览器的权限时认不出来，照样展开）。
有会话新做完时弹一下、显示 ✓。启动时、断线重连后、开发机掉线又回来时本来就停着的会话不算新，不展开也不弹。

**菜单**（岛右上角的三条横线）：显示在哪个屏幕（自动 = 自带屏幕，合上盖子就用主显示器）、有会话等你时自动展开、
在菜单栏显示状态灯，以及打开面板、立即重连、重新登录、编辑排除规则、重新载入配置、退出。
关掉状态灯以后，这些都还能在岛里做，没连上和未登录也改由岛表示。

岛跟着去每个桌面空间和全屏的应用。它不需要辅助功能授权，只看鼠标在哪里；窗口只有看得见的那么大，旁边的菜单栏图标照常能点。
系统设置里开了「减弱动态效果」时，不弹动、不转圈。

外观和行为照 [Claude Island](https://github.com/farouqaldori/vibe-notch)（现名 Vibe Notch，Farouq Aldori，Apache-2.0）做。
刘海轮廓 `Sources/HareMenuBar/Island/NotchShape.swift` 改自它的代码，许可证在 [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt)；其余代码是 Hare 自己写的。

## 灯的含义

| 图标 | 含义 |
|------|------|
| 红色圆 + `!` | 有会话**等你确认**（权限请求），或**等你回答**（提问） |
| 绿色圆 + `✓` | 有会话**已完成** |
| 黄色圆 | 有会话**工作中**（深色菜单栏 `#facc15`，浅色 `#ca8a04`） |
| 绿色圆 | 都**空闲** |
| 灰色小点 | 已连上，但没有属于你的会话 |
| 灰色空心圈 | 未连上，正在重连 |
| 灰色空心圈 + 斜杠 | 未登录 |

灯按等你确认、等你回答、已完成、工作中、空闲的顺序显示。
「需要你」列在菜单顶部，收录等你确认、等你回答、已完成未读的会话，同状态下最近的排在前面。
新的提醒会闪灯 4 秒（`flashSeconds`）。打开会话后，本次完成事件的已读状态同步到网页和手机；
展开菜单或文件夹保留未读。已读会话仍显示「已完成」及勾号。

下拉菜单列出你的会话（色点 + 会话名 + 状态）。Dashboard 中置顶的文件夹和会话排在最上面。项目文件夹显示为子菜单，层级、文件夹顺序及文件夹内的会话顺序随 Dashboard 同步。未归类的会话放在最后，最近活动的排在前面。默认不显示是哪台开发机；只有重名时才加后缀区分
（跨机重名加机器短名 `main · gpu-node-05`，同一台机器上也重名再加会话 ID 前 8 位）。

菜单栏按开发机合并服务器推送的 `active_sessions`。每行的 `statusPhase`、`statusAt`、`completionId` 和
`completionUnread` 与网页共用。安装脚本从共享词表 `packages/server/i18n/session-status.json` 生成原生中英状态词表。
日志只记录灯色和计数。

## 打开会话

在菜单或岛里点一个会话，打开它的终端（会话不在或无权访问时页面上提示一句）：

- 浏览器里**已经开着** Hare（Chrome 或 Safari，从哪个入口打开的都算）：切到那个标签页、窗口提到最前，
  只把它的 hash 改成 `#open=<machineId::sessionId>`，页面不刷新，已开的终端都在，桌面版和手机版 `/m` 都认；
- 没开着：新开一个，带深链接 `?open=<machineId::sessionId>`。

「打开面板」同理。「添加开发机」总是新开一个：页面只在载入时认 `?panel=machines`。
两种都由前端 `packages/server/frontend/src/deep-link.js` 接着处理。几种特殊情况：

- **那个标签页停在登录页**：照样切过去，登录后自动打开要去的会话。
- **部署前就开着的旧页面不认这个 hash**：3 秒后地址里还挂着 `#open=…`、而且那个网址的页面连着 relay，就带 `?open=…` 重新载入一次，
  日志记「没接住跳转……已带深链接重新载入」。

第一次点时 macOS 会问「HareMenuBar 想要控制 Google Chrome」，点允许；点了不允许就一直新开标签页，
日志里会写怎么到 系统设置 → 隐私与安全性 → 自动化 里补开。没在运行的浏览器不碰；只有你点了会话或「打开面板」才会弹这个询问。

### 怎么找到开着的页面

一个服务器可以有好几个入口（`docs/multi-relay.md`），每个入口网址不同。菜单栏认这些网址：

- 你现在连着的页面的网址，由 relay 报来（`open_pages`），页面开、关后跟着更新；只有你自己的；
- 以前见过的：标签页被浏览器休眠后不再连着 relay，但仍找得到。每个 `serverURL` 最多记 24 个，存在偏好设置里，换账号就清掉；
- relay 配的 `HARE_PUBLIC_HTTPS_ORIGIN`、集群各节点的地址（管理员才收得到），以及 `serverURL` 自己。

`scheme://主机:端口` 要完全一样才算；在新标签里打开的项目网页（`/preview/`）不算。别的网页的地址只在脚本里比一下，不返回、不记日志。
开着几个时，先选最前窗口的当前标签，再选其他窗口的当前标签，最后才是别的标签；同一档里，现在连着的排在前面，其中这台 Mac 上最近用过的最先。
选中的切不过去就换下一个，都不行会重新找一遍。

新开时用哪个网址：这台 Mac 上最近用过的 → `HARE_PUBLIC_HTTPS_ORIGIN` → `serverURL`。前两个先问一下，1.5 秒内没有应答或那里已经不是 Hare，就换下一个。
每个网址的登录各记各的，第一次打开某个入口要登录一次。

菜单栏自己的连接和登录始终走 `serverURL`。

## 哪些会话算「我的」

连接时带 `ownOnly=1`：relay 只下发你名下的 + 无主的会话与 hook 事件（别人的会话名都不会到这台机器上）。
菜单栏再按 `~/Library/Application Support/HareMenuBar/config.json` 收窄（首次运行自动生成，没写的键取默认值）。
默认不排除任何人、任何目录（两个列表都是空的）；下面是加了规则的样子 —— 用户 `robin` 名下的不算，
`workbox` 上 `/Users/kai/robin` 之下的无主会话也不算：

```json
{
  "serverURL": "http://127.0.0.1:3000/",
  "excludeOwners": ["robin"],
  "excludeCwdPrefixes": [{ "machineId": "workbox", "prefix": "/Users/kai/robin" }],
  "flashSeconds": 4
}
```

1. 别人共享给你的（`sharedBy` 有值）不算；
2. 主人在 `excludeOwners` 里的不算；有主人的只有主人是你才算；
3. 无主会话：`cwd` 等于或在 `prefix` 之下、且机器是 `machineId`（`*` = 任意机器）的不算，其余算。

改完点菜单里的「高级 → 重新载入配置」，或岛的菜单里的「重新载入配置」生效。

## 安装 / 卸载

需要 Xcode（Swift 6）。在要装的那台 Mac 上：

```bash
./install.sh            # 编译 → ~/Applications/HareMenuBar.app，LaunchAgent 登录自启；可重复执行（覆盖升级）
./uninstall.sh          # 移除应用与自启
./uninstall.sh --purge  # 另外删掉配置、日志和钥匙串里的登录票
```

- LaunchAgent：`~/Library/LaunchAgents/com.hare.menubar.plist`（崩溃自动拉起；菜单里「退出」则不拉起）；
  已安装时 `install.sh` 用 `launchctl kickstart -k` 按服务名重启。日志：`~/Library/Logs/HareMenuBar.log`（只记连接状态）。
- 首次运行弹登录框，之后按服务器记住上次填写的用户名。「重新登录…」在新登录成功后才替换旧票。换到的登录票存**钥匙串**，不存密码；启动、每 6 小时、睡眠唤醒后自动续期，
  票失效时再弹登录框。断线按 1s→30s 指数退避重连；relay 卡死或对端机器消失时一分钟内发现并重连。菜单中可查看断线原因并点「立即重连」，睡眠唤醒或切换网络也会重连。
- 默认 ad-hoc 签名：重装后第一次读钥匙串里的登录票，macOS 会问一次是否允许，点「始终允许」。
  用证书签名（`SIGN_IDENTITY="Apple Development: …" ./install.sh`）则不再问，但要在终端.app 里跑（ssh 会话用不了钥匙串）。

### 找不到图标（带刘海的 MacBook）

新加的菜单栏图标默认排在最左边，右侧图标一多就被刘海挡住。`install.sh` 首次安装时把位置设在距右边缘 180 点
（`defaults` 里的 `NSStatusItem Preferred Position HareMenuBarLight`，已有记录不覆盖）。仍被挡住时：
**按住 ⌘ 把图标往右拖**到刘海右侧，位置会被记住。

## 测试

```bash
swift test                       # 纯逻辑：灯色状态机、排除规则、协议解码、配置、认页面网址、岛的新事件判定、排序、位置和展开收起规则；
                                 # 切标签页的脚本按本机浏览器的词典编译（不运行）；登录框的编辑快捷键；
                                 # 岛的按钮、VoiceOver 名称和 Esc（窗口不上屏）；钥匙串读写走真钥匙串
HARE_RENDER_DIR=/tmp/island swift test --filter IslandRenderTests   # 把岛的每种状态画成 PNG，改了界面后看一遍
./test-in-gui-session.sh         # 在 ssh 里跑：钥匙串只在图形会话里可用，脚本把 swift test 投到 launchd gui 域里跑
```

端到端（真 relay + 扮演开发机的 WS 连接 + 菜单栏核心的命令行 harness `hare-menubar-probe`），probe 可在另一台机器上：

```bash
swift build --scratch-path /tmp/vmb-build      # 在 probe 所在机器上
E2E_PROBE_SSH=kai@192.0.2.20 E2E_RELAY_HOST=<本机 tailnet IP> \
E2E_PROBE_BIN=/tmp/vmb-build/debug/hare-menubar-probe node --test packages/menubar-macos/e2e/relay-e2e.test.js
```
