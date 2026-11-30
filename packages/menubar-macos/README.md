# Hare 菜单栏状态灯（macOS）

菜单栏上一颗灯，实时反映**你自己的**会话（所有开发机，claude / codex / opencode 都算）的状态。
只显示灯和「机器:会话名」，**不显示任何消息或回答内容**，不弹窗、不出声。

## 灯的含义

| 图标 | 含义 |
|------|------|
| 红色圆 + `!` | 有会话**等你确认**（权限请求 / 提问框 / agent 用 `hare_ask` 提的问题还没人答） |
| 绿色圆 + `✓` | 有会话**完成 · 等你**（从工作中变成停下，你还没看过） |
| 黄色圆 | 有会话**工作中**（深色菜单栏 `#facc15`，浅色 `#ca8a04`） |
| 绿色圆 | 都**空闲** |
| 灰色小点 | 已连上，但没有属于你的会话 |
| 灰色空心圈 | 未连上，正在重连 |
| 灰色空心圈 + 斜杠 | 未登录 |

多个会话时取最要紧的那个：等你确认 → 完成 · 等你 → 工作中 → 空闲（与菜单顺序无关：置顶的空闲会话排在第一，灯照样取别的会话的等你确认）。
agent 用 `hare_ask` / `msg ask` 提的问题没人答时，relay 给会话带 `askOpen`，这个会话就是「等你确认」，点开菜单不会消掉，
到 Dashboard 或手机上回答后才恢复（问题本身不在菜单栏显示）。
有会话**新进入**「完成 · 等你」或「等你确认」时，图标闪 4 秒（`flashSeconds`）。
**点开菜单 = 看过了**：「完成 · 等你」回到空闲，灯回常态；「等你确认」要你去处理，点开菜单不会消掉。

下拉菜单列出你的会话（色点 + 会话名 + 状态），顺序与状态无关、不会跳：在 Dashboard 里**置顶**的排最上面（按置顶先后，下面一道分隔线），其余按 tmux 会话**创建先后**（先建的在上；daemon 在会话列表里带 `createdAt`，旧 daemon 不带的排最后；同一秒建的——比如 tmux 崩溃后一起重建的——按名字排）。默认不显示是哪台开发机；只有重名时才加后缀区分
（跨机重名加机器短名 `main · gpu-node-05`，同一台机器上也重名再加会话 ID 前 8 位）。
点一项打开那个会话的终端（会话不在或无权访问时页面上提示一句）：

- 浏览器里**已经开着** Dashboard（Chrome 或 Safari，地址以 `serverURL` 的 `scheme://host:port/` 开头）：切到那个标签页、
  窗口提到最前，只把它的 hash 改成 `#open=<machineId::sessionId>`，页面不刷新，已开的终端都在
  （`Sources/HareMenuCore/BrowserTabScript.swift`；默认浏览器先找，没在运行的浏览器不碰）。
  3 秒后回头看一眼：地址里还挂着这个 `#open=…`，说明页面没接住（部署前打开的旧页面不认 hash），
  就把这个标签页带 `?open=…` 重新载入一次，日志记「没接住跳转……已带深链接重新载入」；
- 没开着：用深链接 `<serverURL>?open=<machineId::sessionId>` 新开一个。

两种都由前端 `packages/server/frontend/src/deep-link.js` 接着处理。「打开 Dashboard」同理，开着就切过去。
第一次点时 macOS 会问「HareMenuBar 想要控制 Google Chrome」，点允许；点了不允许就一直新开标签页，
日志里会写怎么到 系统设置 → 隐私与安全性 → 自动化 里补开。

日志里每次灯色或计数变化记一行，如 `灯=working（等你确认 0 · 完成 · 等你 1 · 工作中 2 · 空闲 3）`，不写会话名与内容。

### 规则出处

与 Dashboard 同一套规则，Swift 版逐条照搬（`Sources/HareMenuCore/SessionPhase.swift`）：

- 阶段状态机：`packages/server/frontend/src/pixel-office/sessionPhase.ts`（`phaseFromRunning` / `phaseFromHook` /
  `phaseAfterFocus` / `rosterRank`）；
- 灯色 / 文案：`frontend/src/theme.js`（`T.working` / `T.success` / `T.danger`）、`pixel-components/SessionRoster.jsx`；
- 列表合并：`frontend/src/session-merge.js`（按机器分区、下线机器摘掉、hook 乐观改 `isRunning`）；
- 会话名：`frontend/src/session-list-utils.js` `getRunningSessionTitle`、`machine-name.js` `shortMachineId`。

菜单栏常驻、断线期间会错过 hook，所以多用了一个开发机已经在发的字段：`active_sessions` 里的 `phase`
（`lib/ws-client.js` `phaseForHook`）。列表说 `waiting` → 等你确认；记着等你确认、列表却已不是 `waiting` → 完成 · 等你。
旧 daemon 不带这个字段时行为与 Dashboard 完全一致。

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

改完点菜单里的「重新载入配置」生效。

## 安装 / 卸载

需要 Xcode（Swift 6）。在要装的那台 Mac 上：

```bash
./install.sh            # 编译 → ~/Applications/HareMenuBar.app，LaunchAgent 登录自启；可重复执行（覆盖升级）
./uninstall.sh          # 移除应用与自启
./uninstall.sh --purge  # 另外删掉配置、日志和钥匙串里的登录票
```

- LaunchAgent：`~/Library/LaunchAgents/com.hare.menubar.plist`（崩溃自动拉起；菜单里「退出」则不拉起）；
  已安装时 `install.sh` 用 `launchctl kickstart -k` 按服务名重启。日志：`~/Library/Logs/HareMenuBar.log`（只记连接状态）。
- 首次运行弹登录框（用户名默认 `admin`）。换到的登录票存**钥匙串**，不存密码；启动、每 6 小时、睡眠唤醒后自动续期，
  票失效时再弹登录框。断线按 1s→30s 指数退避重连，睡眠唤醒 / 切换网络后立即重连。
- 默认 ad-hoc 签名：重装后第一次读钥匙串里的登录票，macOS 会问一次是否允许，点「始终允许」。
  用证书签名（`SIGN_IDENTITY="Apple Development: …" ./install.sh`）则不再问，但要在终端.app 里跑（ssh 会话用不了钥匙串）。

### 找不到图标（带刘海的 MacBook）

新加的菜单栏图标默认排在最左边，右侧图标一多就被刘海挡住。`install.sh` 首次安装时把位置设在距右边缘 180 点
（`defaults` 里的 `NSStatusItem Preferred Position HareMenuBarLight`，已有记录不覆盖）。仍被挡住时：
**按住 ⌘ 把图标往右拖**到刘海右侧，位置会被记住。

## 测试

```bash
swift test                       # 纯逻辑：灯色状态机、排除规则、协议解码、配置；钥匙串读写走真钥匙串
./test-in-gui-session.sh         # 在 ssh 里跑：钥匙串只在图形会话里可用，脚本把 swift test 投到 launchd gui 域里跑
```

端到端（真 relay + 扮演开发机的 WS 连接 + 菜单栏核心的命令行 harness `hare-menubar-probe`），probe 可在另一台机器上：

```bash
swift build --scratch-path /tmp/vmb-build      # 在 probe 所在机器上
E2E_PROBE_SSH=kai@192.0.2.20 E2E_RELAY_HOST=<本机 tailnet IP> \
E2E_PROBE_BIN=/tmp/vmb-build/debug/hare-menubar-probe node --test packages/menubar-macos/e2e/relay-e2e.test.js
```

## 待实现

- **「问你问题」时灯仍是黄的**：Claude 的 `AskUserQuestion` / `ExitPlanMode`、Codex 的 `request_user_input` 在等你回答时
  只触发 `PreToolUse`，`hooks/status.js` 把它当工具心跳（running），daemon 也不转发心跳。需要 `hooks/status.js` 把这几个工具的
  `PreToolUse` 判成等人、`lib/ws-client.js` 的 `phaseForHook` 给出 `waiting`；菜单栏不用改（列表里 `phase=waiting` 即等你确认）。
- 「完成 · 等你」的已读状态与 Dashboard 同步（现在各自记：Dashboard 里打开过终端不会让菜单栏的灯消掉）。
