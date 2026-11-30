# 待实现清单

这里列的是 Hare **还没做**的事，按主题分节；已经能用的功能见 [README.zh-CN.md](../README.zh-CN.md)（英文版 [README.md](../README.md)）和本目录下的各篇设计文档。
最近核对日期：2026-11-29（逐条对照当时工作区的代码，已经实现的条目已从清单里删掉）；「项目文档」一节 2026-11-30 随 HTML 直接浏览更新。

| 主题 | 小节 |
|---|---|
| 会话与终端 | [会话归属隔离](#会话归属隔离)、[终端滚动](#终端滚动)、[终端上传](#终端上传)、[会话置顶](#会话置顶)、[项目文件夹（跨开发机）](#项目文件夹跨开发机)、[会话的 git 仓库 / 分支 / 工作树标记](#会话的-git-仓库--分支--工作树标记)、[项目文档](#项目文档)、[终端后端（zmx / tmux）](#终端后端zmx--tmux) |
| 界面 | [界面多语言](#界面多语言)、[界面图标（表情 → 线性图标）](#界面图标表情--线性图标)、[个人信息](#个人信息)、[像素小镇](#像素小镇)、[手机版 `/m`](#手机版-m)、[macOS 菜单栏状态灯](#macos-菜单栏状态灯) |
| 提醒与协作 | [手机 / 飞书通知](#手机--飞书通知)、[会话间消息](#会话间消息)、[任务看板与跨机迁移](#任务看板与跨机迁移)、[崩溃恢复后接回 agent 对话](#崩溃恢复后接回-agent-对话) |
| 工程 | [装机与分发](#装机与分发)、[测试与 CI](#测试与-ci)、[2026-11 全面审核遗留](#2026-11-全面审核遗留)、[TypeScript 接入的遗留](#typescript-接入的遗留) |

## 会话归属隔离

会话的归属由 relay 登记并强制鉴权，无主会话只有管理员看得到。

### 归属转交的 UI 入口

当前只有 HTTP 接口（`GET/POST /api/session-owners`、`POST /api/session-owners/claim-all`），管理员要用 curl 转交归属。
侧边栏已显示归属徽章，但右键菜单里还没有「转交给…」的操作项。

**开发机上判不出归属的旧文件夹没有认领入口**：`GET /api/session-owners` 返回的 `folderLedger` 是各开发机本地旧文件夹的归属
（只在导入项目文件夹时用），没有对应的写接口。判不出归属的旧文件夹（根级空文件夹、里面全是无主会话的）不会导进任何人的项目文件夹，
一直留在开发机上；要导得给那台机器配默认主人（`PUT /api/machines/:machineId/default-owner`），或直接改 `folder_owners` 表。

### 会话列表之外的隔离面

- **`read_file` / `list_dir` 仍对所有登录用户开放**：任何人都能浏览任意开发机的整个文件系统（只受开发机侧 `fileAccess` 黑名单限制）。
  根因是机器本身没有归属概念 —— 普通用户本来就能在任意开发机上新建会话。要收口得先引入「谁能用哪台机器」的授权模型，
  再改 `relay.js` `BROWSER_POLICY` 里这两项的 `{ open: true }`。
- **存量历史会话没有归属**：历史列表里的 claude UUID 只有在 hook 事件把它和一个有主的 tmux 会话对上之后才有主人。
  在此之前就已存在、再没跑过 hook 的历史会话一直无主，只有管理员看得到；需要的话得补一次性迁移（例如按 cwd 匹配已登记会话）或由管理员手工转交。
- **用量上报的 username 未绑定机器归属**：`POST /api/usage/report` 只校验 machineToken，记录里的 `username` / `machineId` 由采集器自报，
  任何一把有效 token 都能替任何人写用量。要绑定同样得先有「机器属于谁」的模型。

### 尺寸声明的服务端兜底

权威尺寸取所有观众的最小值，而「我还在看、我有多大」完全靠前端主动上报：面板可见才声明尺寸，切到后台发 `release_size` 撤销声明。
浏览器被系统冻结、或页面进程被杀而 WS 尚未断开时，滞留的声明在心跳判死前（最长 `PING_INTERVAL + PONG_TIMEOUT` = 40s）仍会当天花板压着其他观众。

relay 目前没有独立判据能识别「这个观众其实已经不看了」。方向是给尺寸声明加 TTL，或让浏览器带 `document.visibilityState` 定期续约，
过期即自动降级为「不参与协商」。

### 等宽字体自托管

桌面版与登录页的 JetBrains Mono / Plus Jakarta Sans 从 fonts.googleapis.com 取（手机版 `/m` 不外链字体）。网页字体是异步到的，
终端的格子尺寸因此会在字体到位后变一次（已有 `installWebFontRefit` 负责重量并重新宣告尺寸，见 `src/terminal-io.js`），代价是首屏会看到一次重排；
取不到字体的网络里（离线内网等）桌面版只能用回退字体。

把两套字体的 latin 子集放进 `public/fonts/` 自己用 `@font-face` 声明，就能同时去掉这两条。注意 woff2 子集别漏 latin-ext
（界面里有带音标的字符）；中文本来就走系统回退字体，不需要打包。

## 终端滚动

「⤓ 最新」按钮靠开发机侧退出 tmux 的 copy-mode 回到最新输出。

### 查清「自动滚到最顶端」的根因

用户反馈的原始现象是「窗口自动滑到最顶端，然后回不到底部」。当前只补了「回不到底部」这半边的出口，**为什么会自己滚上去没有查**。
可疑的地方有两处，都还没有证据：

- 触摸 / 滚轮的位移累计（`terminal-touch-scroll.js` 的 `takeWheelSteps`）在某些情况下可能一次合成出远超预期的滚轮步数 ——
  `MAX_WHEEL_STEPS_PER_MOVE` 只卡单次 touchmove，累计值 `accum` 本身没有上限。
- 重连 / 尺寸协商触发的重绘可能让 tmux 进 copy-mode。

复现条件也还不清楚（是在一个长时间运行的会话里遇到的）。在拿到稳定复现之前不猜着改。

### 手机上够不着的那些控制键

工具条与桌面版对齐了，但两端**都**没有的键在手机上是真的打不出来 —— 手机软键盘给不了 Ctrl 组合键，`⌨直连` 模式也只能转发键盘本身能产生的按键：

- `Ctrl+D`（退出 shell / EOF）、`Ctrl+Z`（挂起）、`Ctrl+R`（历史反查）、`Ctrl+L`（清屏）
- `Home` / `End` / `PageUp` / `PageDown`
- `F1`–`F12`

字节序列本身很简单（都能加进 `mobile/key-sequences.js`），没做是因为工具条是单行横向滚动，再往里塞会把常用键挤到要滑动才看得见的位置。
要加得先决定分组方式 —— 比如常用键留在第一行，其余收进一个可展开的「更多」抽屉。

### 按钮只在「真的滚上去了」时才出现

现在按钮是常驻的。想做成「滚上去才浮出来」，前端需要知道 tmux 的 `pane_in_mode`，而那个状态只有开发机侧查得到 ——
要么让 ws-client 把它随 `active_sessions` 一起上报（多一次 `tmux display-message`，得掂量轮询开销），
要么解析终端内容里的 copy-mode 指示器（脆，tmux 配置一改就失效）。

### 键盘快捷键

「回到最新」没有快捷键：终端里所有按键都归 PTY，抢不到。要做只能加在终端底部的输入框上（那里焦点不在终端），
或者走一个全局组合键并显式排除终端聚焦的情况。

## 终端上传

粘贴图片与拖入文件由开发机的 daemon 落盘（`lib/upload-store.js`），再把路径敲进终端；桌面版的输入框会先把它们挂成附件卡片，回车时才发路径。

### 输入框附件的剩余部分

- 手机版的输入框不接管粘贴的文件，仍然只有「＋图片」按钮（传完直接把路径敲进终端）。
- 卡片被移除后，已经传到开发机的那个文件不会删除，留在上传目录里。
- 预览只支持图片和文本类文档；PDF、Office 文档只显示文件名和大小。
- 上传没有超时：连接一直在、但开发机始终不回执时，卡片会停在「上传中」，需要手动移除（回执前连接断开的已经会变成可重试的失败）。

### 上传目录的自动清理

`uploads/<日期>/` 只增不减，长期使用会累积。需要一个保留期策略（按天数或总大小）在 daemon 启动时或定时清理，目前只能手工删。

### 大文件的分片与进度

整个文件编码成 base64 放在**一条** ws 消息里发送，因此有 20MB 的硬上限，且上传过程只有「上传中…」一句提示，没有百分比。
要支持更大的文件得改成分片 + 断点，并把进度回报给前端。

### 移动端与「粘贴」按钮

手机端 xterm 的 helper textarea 被设成 `readonly`（防止自动弹键盘），系统粘贴能不能把文件事件送进来未经验证。
工具条上的「粘贴」按钮走的是 `navigator.clipboard.readText`：https 页面上能读文本，读不了图片；http 页面上浏览器不给这个接口，只能弹手动粘贴框。
图片粘贴依赖的是 paste **事件**上的 `clipboardData`，和按钮是两条路。手机上传图片现在只能用「＋图片」从相册选。

## 会话置顶

置顶按登录用户记在 relay 上（`packages/server/session-pins.js`，`session_pins` 表）。

### 置顶组内手动排序

置顶组按置顶先后排，先置顶的在上，不能调顺序。要调得给 `session_pins` 加一列序号，桌面用拖拽、手机用「上移 / 下移」
（手机上不能用拖拽，原因见 [手机版的 README](../packages/server/frontend/src/mobile/README.md)）。

### 会话自己退出后的置顶记录清理

点「停止」、删除、改名时置顶记录会跟着清掉或迁移；但会话是自己退出的（在里面敲 `exit`、tmux 崩了）时 relay 不知道，记录会留着 ——
以后这台机器上再出现同名会话，它一出现就是置顶的。对 `claude --resume` 恢复的会话这正好是想要的，对随手起的 `main` 之类不一定。
不能简单按「列表里没有就删」做：开发机扫描偶发失败会报一份空列表，那样会把所有置顶清空。

## 项目文件夹（跨开发机）

文件夹树按登录用户记在 relay 上，一个文件夹里可以放几台开发机的会话（`packages/server/session-folders.mts`），
已落地的部分见 [session-folders.md](session-folders.md)。

### 部署

relay 侧新增 `packages/server/session-folders.mts`（数据文件 `project-folders.json`，与 `users.db` 同目录）、改了 `relay.js` / `index.js`
/ `session-owners.js` / `session-pins.js`，并开始引用 `lib/messaging/protocol.js`（relay 机器上的 `lib/` 要一起同步）；前端要重新构建；现有的部署还没有升级。
relay 所在机器的 Node 要 ≥ 22.18（`.mts` 靠 Node 自带的 type stripping 运行，见 [typescript.md](typescript.md)）。
升级顺序：relay → 前端（反过来的话新前端连着旧 relay，文件夹入口会整个消失，直到 relay 升级）。开发机的 daemon 不用动。
升级 relay 的那一刻还开着的旧页面看不到文件夹，在旧页面上建文件夹会提示「请刷新页面」，刷新后恢复。

### 文件夹与文件夹里会话的手动排序

文件夹按名字排，文件夹里的会话按开发机、再按列表原有顺序排，都不能手动调。拖拽现在只表示「放进去 / 拿出来 / 改层级」，
要支持排序得给文件夹和归属各加一个序号，并把「拖到两行之间」和「拖到文件夹上」区分开。

### 新建会话时直接选文件夹

新建会话的面板（桌面版与手机版）里没有「放进哪个文件夹」这一项，建完要再归一次类。
会话的 sessionId 是开发机起完 tmux 会话才定下来的，要做得让 relay 记住「这次启动请求要进哪个文件夹」，等会话报上来再落归属。

### 合并两个文件夹

从各开发机导进来的同名文件夹不会自动合并（两台机器上各有一个「机械臂」，导进来是两个，后一个带机器名后缀）。
要并成一个只能把会话逐个拖过去再删掉空的那个，没有「合并到…」的操作。

### 把文件夹共享给别人 / 管理员查看别人的树

文件夹是每个人自己的，别人看不到，管理员也一样（管理员仍能看到所有会话，但只能归进自己的文件夹）。
「整个项目组共用一棵树」「管理员替别人整理」都没有做 —— 那需要文件夹自己的访问控制，现在只有「是不是本人的」这一条。

### 筛选某台开发机时也能看到别的机器上的会话

桌面版侧栏顶部选中某台开发机时，文件夹里只显示那台机器的会话，别的只给一个数（「另有 N 个会话在其他开发机上」）。
下拉默认落在某一台上，所以第一次用的人看到的是筛过的文件夹，要看全得手动选「所有开发机」。没有「文件夹不受筛选影响」的开关。

手机版正相反，文件夹段**不能按开发机筛选**：它始终显示所有开发机上的会话，机器胶囊只切换下面「没归进文件夹的会话」那一段。
文件夹多、会话多的时候只能靠收起文件夹。

### 会话自己退出、跨机迁移后的归类

与置顶同样的遗留：会话自己退出时归类记录留着，以后这台机器上再出现同名会话会直接落回原来的文件夹。
跨机迁移（[agent-tasks.md](agent-tasks.md) 1b）之后，新机器上的会话是另一个 `machineId + sessionId`，不会自动跟进原来的文件夹。

### 旧文件夹的折叠状态与开发机上旧数据的清理

导入时文件夹换了 id，原来「哪些文件夹是收起的」没有带过来。各开发机上的 `~/.hare/session-folders.json` 与 daemon 里处理旧文件夹消息的代码
（`lib/session-metadata.js`）都原样留着供回退，还没有清理；daemon 也仍在每轮上报里带旧的 `folders`，这部分流量可以在确认不再回退后去掉。

## 会话的 git 仓库 / 分支 / 工作树标记

已落地的部分见 [git-worktree-display.md](git-worktree-display.md)。

### 把读对话记录尾部的版本部署到各开发机

claude 会话按对话记录尾部的 cwd 认仓库（`lib/transcript-cwds.js`）。现有的开发机还没有升级到这一版：要一起同步
`lib/git-info.js` + `lib/transcript-cwds.js` + `lib/ws-client.js` 并重启 daemon（三个文件必须一起到，否则 daemon 起不来）。前端不用动。

### 台账里没有的会话对不上对话记录

手动起名的 tmux 会话只能靠对话台账（hook 事件）知道它在跑哪个 claude 对话。很久没动过的会话不在台账里，只能看启动目录，多半没有标记；
它下一次有 hook 事件后才标得上。实测一台开发机上 34 个会话里有 20 个是这种。
Claude 自己有一份进程登记（`~/.claude/sessions/<进程号>.json`，带对话 ID），顺着 tmux 窗格的进程树能把其中一部分对上
（实测能多对上 5 个会话：4 个当时不在仓库里；另 1 个的窗格下有 3 个 claude 进程，只有后台那个在仓库里）。
没有做：这个文件不是公开接口，而且一个窗格下面有几个 claude 进程时对哪个得另定规则。

### codex 会话跟着它干活的目录变

codex 只看窗格当前目录（codex 进程的 cwd，即启动目录）。它的记录里没有逐条的 cwd，去别的仓库是在命令里 `cd 别处 && …`，要跟上得解析命令文本。
在仓库 / 工作树里启动的 codex 会话不受影响。`codex -C <目录>` 启动时进程 cwd 是不是那个目录没有核对过。

### 新对话与超大记录

刚开始的对话要等 jsonl 文件列表的 15 秒缓存过期后的那轮全量扫描才被看到；最后一条记录超过 256KB 时这一轮读不到 cwd。

### 没有会话的工作树也列出来

现在只标「有会话的工作树」。仓库里还有哪些工作树（`git worktree list`）没有会话在用、能不能点一下在里面起一个会话，都没有做。

### 切分支后立刻刷新

切分支、新建 / 删除工作树最迟一分钟后才显示（靠每 60 秒的全量扫描）。要即时得监听各仓库的 `HEAD` 文件。

### 工作区状态

有没有未提交的改动、比远端领先 / 落后几个提交都不显示（那要多跑 `git status`，开销比现在的一次 `rev-parse` 大得多）。

### 按仓库 / 工作树筛选或分组

标记只是每一行上的显示。项目文件夹是用户自己建、自己排的，没有动；「只看某个仓库的会话」「同一仓库的会话聚在一起」没有做。

## 项目文档

已落地的部分见 [project-docs.md](project-docs.md)。

### 在浏览器里编辑文档

面板只读。改文档要靠 agent 或自己的编辑器；面板上只有「把路径给 agent」和「复制路径」。

### 跨文档搜索

清单上的过滤框只按路径过滤。在所有文档的正文里搜一个词（要开发机跑一次全文检索）没有做。

### 删掉 HTML 的单文件方式

HTML 现在直接浏览（[project-docs.md](project-docs.md) 第 11 节）。relay 或那台开发机的 daemon 是旧版本时，前端退回单文件方式
（`HtmlDoc.jsx` + `html-inline.js`：只内联 `<img src>`、`<script src>`、`<link rel="stylesheet">` 三种，页面脚本 `fetch` 数据、相对模块、
CSS 里的资源、视频音频、页间跳转都不行，正文上限 8 MB）。等各开发机都升级到声明 `site/1` 的版本（Node ≥ 22.18）、确认不再需要回退之后，
删掉这两个文件、`DocViewer` 里那条分支和 `read_project_asset` 里只为它服务的部分。

### 直接浏览的收尾

- **预览放到独立的源上**：现在靠每个响应的 `CSP: sandbox`（不含 `allow-same-origin`）让页面运行在不透明源里。再进一步可以给预览单独配一个域名 / 端口
  （`preview.<主域名>`），即使哪天某条路径漏了这个头，页面也不和 Dashboard 同源。要多一套 TLS 证书与反代配置，没有做。
- **预览页能向用户浏览器够得着的网络发请求**：与单文件方式一样，没有用 `connect-src` 之类收紧（看板常取 CDN 上的库、站外的接口，一刀切会弄坏它们）。
- **单张预览凭据不能单独撤销**：凭据是签名的、不落库，作废靠到期（默认 60 分钟）或改密码（`token_version`）。复制出去的地址在到期前一直能用。
- **自动刷新整页重来**：重新载入会丢掉页面里的滚动位置和筛选状态；页面用 `history.pushState` 换的「页」relay 看不到，重新载入回到最后一次真正导航到的页面；
  relay 重启后各凭据「取过哪些文件」的记录是空的，要等页面再取一次文件才重新开始检测；整页打开的新标签页没有自动刷新、凭据到期后也不会自己续。
- **站外链接**：在面板里点站外链接是在 iframe 里打开（单文件方式由面板开新标签页）；很多站点禁止被嵌，会显示空白。要拦下来得重新往页面里注入脚本，没有做。
- **markdown 文档里的图片变了自动刷新**：markdown 正文的自动刷新只盯正文文件的修改时间，引用的图片换了内容要点「刷新」。
- **权限跟着 `read_file` 走**：不从会话打开的预览（「目录」Tab）与 `read_file` 同一档，任何登录用户都能对任意在线开发机申请；
  「会话列表之外的隔离面」那一节的 `read_file` 收口落地时，`site_grant` 要跟着收（`relay.js` 的 `BROWSER_POLICY` 与 `site-preview.mts` 的 `_grant`）。

### 核心文档的范围可配置

哪些目录算文档目录（`docs/` `spec/` `design/`……）、哪些算看板 / 报告目录（`dashboard/` `reports/` `out/`……）、跳过哪些目录、
清单上限（400 篇 / 6 层 / 20000 项）都写在 `lib/project-docs.js` 里，不能按项目或按机器配置；界面上也没有「把这个目录 / 文件加入文档清单」的操作
（清单之外的 HTML 要从「目录」Tab 点开）。指向目录的软链接也不跟进去。

### 不打开会话也能看某个项目的文档

桌面版的「📚 文档」要先打开一个会话，按那个会话所在的项目列文档；手机版从会话的 ⋯ 进。从文件夹树、或者直接指定一个目录看它的文档，没有入口。

### 清单的手动刷新与读取范围收紧

清单每 10 秒自动重读，没有手动刷新按钮。`list_project_docs` / `read_project_asset` 与 `read_file` 同一档权限
（登录用户都能发，只受开发机 `fileAccess.blockedDirs` 约束），随上文[会话列表之外的隔离面](#会话列表之外的隔离面)一起收紧。

## 个人信息

昵称与头像存在 `users` 表里，读写走 `GET /api/me` 与 `PATCH /api/profile`，只能改自己的。

### 昵称在别人眼里也生效

昵称目前只用在「自己那一行」（桌面版「设置」面板的账号页、手机版顶栏的头像与个人信息弹窗）。管理员看到的会话归属徽章、
用量面板的用户列仍然显示**用户名**，因为后端只有 `/api/me` 能读 profile，没有批量口。要打通得加一个 `GET /api/profiles`
（返回 username → {nickname, avatar}），并想清楚缓存策略 —— 归属徽章是跟着会话列表每次推送一起渲染的，不能每条都发一次请求。

### 管理员代改 / 重置他人头像

没有任何代改入口，头像昵称只有本人能动。真要加（比如有人传了不合适的头像），需要一个管理员专用的
`PATCH /api/admin/users/:username/profile`，并决定是否留审计记录。

### 头像挪出 users.db

头像以 data URI 存在 `users.avatar` 列里，尺寸卡在 256KB（实际 256×256 的 JPEG 通常 15–25KB）。这样持久数据只有 `users.db` 一处，
不会多出一条容易漏同步的头像目录。

代价是 sql.js 每次 `saveDb` 都全量导出整个库，而**会话归属的每一次写入都会触发它**。用户数上到几十人时这里会开始拖慢归属登记。
届时的方向是把头像挪到独立文件 / 对象存储，`users.avatar` 只存 URL，并给它配 ETag 缓存；同时 `/api/me` 就不必每次把整段 data URI 带回来了。

### 自选裁剪框

现在是无条件取原图中间最大的正方形。想把人脸挪到框里、或只取图的一角，都做不到 —— 需要一个可拖拽缩放的裁剪框
（`squareCropOf` 已经把「取哪一块」和「怎么画」分开了，接裁剪框只需换掉这个函数的来源）。

## 像素小镇

「像素」视图是从 VS Code 扩展 **pixel-agents**（MIT）移植来的子系统（`packages/server/frontend/src/pixel-*`）：
一台开发机一个标签页，一间房对应一个文件夹，房里的工位就是会话。

### TypeScript 真的被检查

项目没有 `tsconfig.json`，`npm run build` 只跑 vite（esbuild 擦掉类型、不做检查），所以这个子系统的一万多行 TS **零类型检查** ——
`import type` 写错路径都不会报错（已经踩过两处）。要补得先加一份 `tsconfig.json` 并把现存错误清一遍，再把 `tsc --noEmit` 挂进 CI，否则加了也是红的。

### 美术资产由服务端下发

地板现在是纯色块、家具只有内置 8 件、墙是扁平填色。子系统本来支持 `floorTilesLoaded` / `wallTilesLoaded` / `furnitureAssetsLoaded` /
`characterSpritesLoaded` 四条资产消息（上游由扩展宿主读 PNG 后发过来），移植后**没有任何一端发它们**。
要让小镇真的像镇子，得在服务端放一份资产目录并按这四条消息下发。

### 工具级进度与子 agent

名牌上只有「正在跑 / 空闲 / 等待确认 / 离线」四档，看不出在用什么工具；子 agent（Task 工具派生的小人）和授权气泡同理 ——
它们依赖 `agentToolStart` / `subagentToolStart` / `agentToolPermission` 这些消息里的工具粒度，而 relay 从不下发 `agent_status`，
要做只能走 Claude Code 的 `PreToolUse` / `PostToolUse` hook，两端都得加。

### 渲染的墙体与 z 排序缓存

`engine/renderer.ts` 每帧重建全部墙体实例并对 drawable 做一次全量 z 排序。墙与家具在两次布局变更之间是不变量，可以缓存；
地板瓦片已经做了视口裁剪，墙与家具还没有。地图大（比如十几台开发机）时这一项会先成为瓶颈。

### 离开编辑模式时的未保存改动

带着未保存改动退出编辑模式，Save / Reset 按钮会消失（改动还在，只是没有入口）—— `editorState` 是模块级单例而 `isEditMode` 是组件级 state，
两者生命周期不一致。要修得把「有未保存改动」提升到与编辑模式同一层。

### 布局重建时保住用户摆的家具

楼层只在构成（分类树及名称 / 工位台阶 / **画布尺寸**）变化时重建，期间用户在编辑模式里摆的家具都留着；但一旦重建，手摆的那些就被新生成的布局顶掉了 ——
现在网格跟着画布走，拖一次窗口或侧栏分隔条就可能重建一次。要保住得把「用户的改动」存成相对房间的增量叠加层，而不是整张布局存档。

### 所有开发机的总览

一台开发机一个标签页之后，没有「一眼看完全部机器」的视图了（四台机器挤一张图时，取整缩放只剩 1×、谁都看不清，所以才改成标签页）。
要做得是另一种画法 —— 比如每台机器缩成一个带人数的小方块，而不是把四层楼按原尺寸拼在一起。

## 手机版 `/m`

手机版是**独立的第二个前端入口**（`packages/server/frontend/mobile.html` + `src/mobile/`），不是桌面版的响应式变体。
已有的功能和设计取舍见 [手机版的 README](../packages/server/frontend/src/mobile/README.md)。

### 真机验收

目前只做了 jsdom 级回归（真 xterm、真事件）与生产构建，**没有在 iOS / Android 真机上逐项走过**。需要真机确认的几件事互相独立：
软键盘弹出后 `--app-height` 是否跟手、`env(safe-area-inset-bottom)` 有没有把工具条顶到 home indicator 之上、
中文输入法在「⌨ 直连」模式下候选框是否跟着光标、长按选中整行后系统菜单会不会抢走手势、相册选图在 iOS 上是否直接调起图库。

### 软键盘弹起时的底部留白

底部工具条恒定按 `env(safe-area-inset-bottom)` 留出 home indicator 的高度。软键盘弹起时 home indicator 其实盖在键盘上、不在页面上，
那 34px 就成了工具条与键盘之间的一条空隙。要消掉得先判断键盘是否弹起（`window.innerHeight - visualViewport.height` 超过阈值），
判据是启发式的，需要真机标定后再加。

### 文件浏览器与历史会话

新建会话的工作目录只能手输，或从「这台机器上已有会话的 cwd」里挑一个。桌面版那棵目录树（`list_dir` / `read_file`）和历史会话列表
（`scan_history`，即 `~/.claude/projects/**/*.jsonl` 扫出来的记录，含「恢复历史会话」）手机版都没接。

### 分屏

tmux 分屏（`split_terminal` / `select_pane` / `kill_pane`）没有入口 —— 窄屏上分屏不实用，
但手机版**能**通过 tap 切换已有分屏的焦点（tmux 鼠标上报开着时 tap 会合成 SGR 左键）。

### 终端之外的面板

手机版在终端之外已经有消息、任务看板、提问卡片、项目文档和个人信息（含通知设置）。
用量统计、像素视图、文件浏览里的 Markdown 预览、添加用户、修改密码这几个桌面版面板手机版还没有。
管理员的「隐藏他人会话」开关也没有 UI —— 手机版握手时直接沿用桌面版存下的那份偏好（`localStorage` 的 `hideOthers`），要改只能先去桌面版切。

### 桌面浏览器打开 `/m` 时的鼠标能力

`terminal-pointer.js`（修饰键豁免的拖选、可点链接、点击切 pane）是桌面版的接线，手机版没挂。
用桌面浏览器打开 `/m` 时终端只有触摸那套能力：能滚、能长按选整行，但拖选和点链接不可用。

### 离线可用

`public/mobile.webmanifest` 让页面能「添加到主屏幕」并以独立窗口启动。Service Worker（`public/sw.js`）只收推送，不缓存任何页面资源，
断网状态下打开的是浏览器的离线页。要真正离线可用得缓存入口 HTML 与 `assets/` 下的 chunk。

### 已打开会话的跨端同步

手机版的「已打开哪些会话」存在自己的 localStorage 键（`mobileOpenTerminals` / `mobileActiveSession`），与桌面版的 `openTerminals` 互不干扰 ——
在手机上随手关一个标签不会动到桌面的工作区。反过来说两端也不同步，要同步得把这份状态挪到服务端。

## macOS 菜单栏状态灯

菜单栏小应用在 `packages/menubar-macos/`，用法见 [它的 README](../packages/menubar-macos/README.md)。

### 提问框「等你确认」的实机核对

`hooks/status.js` 把 `AskUserQuestion` / `ExitPlanMode` / `request_user_input` 的 `PreToolUse` 判成「等你确认」，测试是拿 hook 输入真跑 `hooks/status.js` 做的。
还没在真的 Claude、Codex 会话里各触发一次提问框，核对灯变红、答完变回黄。Codex 那边尤其要确认 hook 输入里的 `tool_name` 确实是 `request_user_input`。

### 「完成 · 等你」已读跨端同步

菜单栏点开菜单算看过、Dashboard 打开终端算看过，两边各记各的。要同步得由 relay 按用户记一份「已看到哪次 Stop」，随 `active_sessions` 投影下发。

## 界面图标（表情 → 线性图标）

2026-11-30 已换成 `src/icons` 线性图标的：桌面侧栏工具条（改密码 / 添加用户 / 设置 / 开发机 / 退出）、视图切换（文档 / 终端 / 像素 / 用量 / 看板 / 预览）、
侧栏窄条的页签与消息、顶栏的提示音与主题、终端区的空状态、手机顶栏（会话列表 / 消息 / 看板 / 主题）、登录页的主题按钮。
图标规范、对照表与接法见 [`src/icons/README.md`](../packages/server/frontend/src/icons/README.md)；`ContextMenu` 与手机的 `MobileActionSheet` 已支持菜单项的 `icon` 字段。

下面这些还是表情或符号字符。大多和文字写在同一个字符串里（「📌 置顶」），等中英文切换把文案搬进词条之后一次换掉：
调用处去掉字符串里的表情、给菜单项补 `icon`、给按钮放 `<Icon>`，再把文件加进 `tests/icons.test.tsx` 的守护清单。图标名都已经画好、登记在
`src/icons/legacy-emoji.ts`（`LEGACY_EMOJI_ICONS` 是默认对照，`LEGACY_EMOJI_EXCEPTIONS` 是同一个表情换了意思的几处）。

### 右键菜单与手机操作菜单

| 文件 | 现在 | 该用的图标 |
|---|---|---|
| `src/SessionTabs.jsx` 会话菜单 | `📌 置顶` / `取消置顶` | `pin` / `pin-off` |
| 同上 | `✉ 查看消息` | `mail` |
| 同上 | `📋 派任务给它…` | `clipboard` |
| 同上 | `接活` / `接活 ✓`（✓ 表示已开） | `inbox`（开着时另加 `check` 或改成勾选态） |
| 同上 | `🚚 迁移到…` / `🚚 迁移中…` | `truck` |
| 同上 | `共享窗口…` | `share` |
| 同上 | `✎ 重命名` | `pencil` |
| `src/session-conversation.js` | `⧉ 复制对话 ID（…）` | `copy` |
| `src/SessionTabs.jsx` 会话菜单的文件夹段 | `↳ 移出文件夹`、`📁 <文件夹>`、当前所在的 `✓ <文件夹>` | `folder-out`、`folder`、`check` |
| `src/SessionTabs.jsx` 文件夹菜单 | `✎ 重命名`、`＋ 新建子文件夹`、`🗑 删除文件夹` | `pencil`、`folder-plus`、`trash` |
| `src/mobile/MobileSessionList.jsx` 会话 ⋯ 菜单（没有表情，可直接补 `icon`） | 重命名 / 移动到文件夹… / 共享窗口… / 消息 / 项目文档 / 派任务给它… / 接活 / 关闭标签 / 停止会话 | `pencil` / `folder` / `share` / `mail` / `book` / `clipboard` / `inbox` / `close` / `stop` |
| 同上，文件夹 ⋯ 菜单 | 在里面新建子文件夹 / 重命名 / 移动到… / 删除文件夹 | `folder-plus` / `pencil` / `folder-out` / `trash` |
| `src/mobile/MobileSheet.jsx` | 选中项的 `✓` | `check` |

### 会话行、分组与列表

| 文件 | 现在 | 该用的图标 |
|---|---|---|
| `src/SessionTabs.jsx` | 置顶行的 `📌`（点了取消置顶）、置顶组标题的 `📌` | `pin-off`、`pin` |
| 同上 | 已开会话的 `✕`（关标签）、`■`（停止） | `close`、`stop` |
| 同上 | 分组 / 文件夹的展开箭头 `▸` `▾` | `chevron-right` / `chevron-down` |
| 同上 | 文件夹行与项目标题的 `📁`、新建按钮 `＋📁`（空状态提示里也写着「＋📁」） | `folder`、`folder-plus` |
| 同上 | 按人分组的 `👤` | `user` |
| 同上 | 历史会话的 `▶ 新建`、`↩ 恢复`、`✕ 删除` | `play`、`restore`、`trash` |
| `src/mobile/MobileSessionList.jsx` | 展开箭头 `▶`、`📁` / `📂`、置顶组 `📌`、文件夹组 `🗂`、按人分组 `👤` | `chevron-right`、`folder` / `folder-open`、`pin`、`folders`、`user` |
| 同上 | 行尾 `⋯`、关标签 `✕`、`＋ 文件夹`、`＋ 新建`（两处提示文字里也提到 ⋯ 和「＋ 新建」） | `more`、`close`、`folder-plus`、`plus` |
| `src/SessionMessageBadge.jsx` | 等回复 `⇄`、排队中 `⏸` | `swap`、`pause` |
| `src/MigrationBadge.jsx` | `🚚 <状态>` | `truck` |
| `src/FileBrowser.jsx` | `▶`（在此目录开终端）、`▼` `▶` 展开、`📁`、`📄` / `📃`、`↑`（上一级）、`🏠` | `play`、`chevron-down` / `chevron-right`、`folder`、`file-text` / `file`、`arrow-up`、`home` |
| `src/ComposerAttachments.tsx` | 附件卡片的 `📄` / `📎`、`✕` | `file-text` / `paperclip`、`close` |
| `src/UsagePanel.jsx` | `👥 全员` / `👤 仅我` | `users` / `user` |
| `src/Dashboard.jsx` 顶栏 | `🙈 只看我的` / `👥 全部会话` | `eye-off` / `users` |
| `src/Dashboard.jsx` 侧栏 | 消息入口 `✉ 消息` | `mail` |

### 面板标题、对话框与提示条

| 文件 | 现在 | 该用的图标 |
|---|---|---|
| `src/MigrateDialog.jsx` | 标题 `🚚 迁移`、`★ 推荐`、步骤标记 `✓` `●` `○` `✕`、`✓ 已迁到`、`▾` `▸` 过程记录、关闭 `✕` | `truck`、`star`、`check` / `circle-dot` / `circle` / `x-circle`、`check-circle`、`chevron-down` / `chevron-right`、`close` |
| `src/TaskParts.jsx` | `▾` `▸` `★ 推荐` | `chevron-down` / `chevron-right`、`star` |
| `src/TaskBoard.jsx` | `▾` `▸ 已取消`、`＋ 新建任务`、`＋ 新建任务派给它`、关闭 `✕` | `chevron-*`、`plus`、`close` |
| `src/mobile/MobileTasks.jsx` | `＋ 新建任务`、`＋ 新建任务派给它` | `plus` |
| `src/MachinesPanel.jsx` | `＋ 添加开发机` | `plus` |
| `src/QuestionStack.jsx`、`src/mobile/MobileQuestions.jsx` | 「N 个问题等你回答」后面的 `▸` `▾` / `▾` `▴` | `chevron-right` / `chevron-down` / `chevron-up` |
| `src/docs/ProjectDocsPanel.jsx` | `清单 ▸` / `清单 ▾`、关闭 `✕` | `chevron-right` / `chevron-down`、`close` |
| `src/docs/DocViewer.jsx` | 回上一篇 `←`、`▼` `▶` 未加载资源 | `arrow-left`、`chevron-down` / `chevron-right` |
| `src/AddUser.jsx`、`src/MessagesPanel.jsx`（两处）、`src/NoticeStack.jsx`、`src/SessionSharing.jsx`、`src/TaskCreateForm.jsx`、`src/TaskDrawer.jsx` | 关闭 `✕` | `close` |
| `src/MessageThreads.jsx` | 线程行「发起方 → 接收方」的 `→`（装饰） | `arrow-right` |

### 键帽与分屏方向（要不要换待定）

这些是「按键本身」的符号，单色、系统字体里渲染一致，换不换图标看效果再定；图标已经画好。

| 文件 | 现在 | 可用的图标 |
|---|---|---|
| `src/Dashboard.jsx` 顶栏分屏 | `↑` `↓` `←` `→`（新建 / 切换）、删除分屏 `✕` | `arrow-*`、`close` |
| `src/Dashboard.jsx` 窄窗口 | 抽屉按钮 `☰`（还没有 `aria-label`，换图标时要补） | `menu` |
| `src/TerminalPanel.jsx` 触屏键盘条 | `↑` `↓` `←` `→`、`⤓ 最新`、`⏎`、`⇥` | `arrow-*`、`arrow-down-to-line`、`corner-down-left`、`arrow-right-to-line` |
| `src/mobile/MobileKeyBar.jsx` | `⇥` `↑` `↓` `←` `⇧←` `→` `⤓` `⏎`、`＋图片`、`⌨直连` | 同上，`image`、`keyboard` |

像素小镇（`src/pixel-office/` 等）里的字符与像素角色不在这张表里。

## 手机 / 飞书通知

设计见 [notifications.md](notifications.md)。

- **安卓 Chrome 推送**：推送服务是 Google 的 FCM。relay 所在网络访问不到 `fcm.googleapis.com` 时发不出去；
  要么给 relay 配一个出口代理（`web-push` 的 `proxy` 选项，还没接），要么安卓改用飞书。
- **订阅轮换**：浏览器换了推送订阅（`pushsubscriptionchange`）时 Service Worker 拿不到登录票据，没法自己报给服务端。现在要人重新点一次「开启」。
- **真机走查**：iPhone 加到主屏幕后开推送、点通知跳到会话，以及飞书真群机器人，都还没在真设备上走一遍。
- **人在电脑前时不推**：现在不看你是不是正开着那个会话的终端，坐在电脑前也会收到手机通知。

## 会话间消息

设计见 [session-messaging.md](session-messaging.md)。

### 第一期前端的遗留

- **更早的消息翻页**：页面只拉最近 500 条（relay 上限），`list_session_messages` 的 `before` 还没接「加载更早」。
  列表被截断时会话行的未读数取 relay 给的数与本地数里大的那个，单条推送进来的新消息在 relay 下一次重推前是近似值。
- **已读粒度是「会话 + 时间点」**：`mark_messages_read` 只带 `upTo`，展开一个线程会把发给同一会话、更早的其他线程里的消息一并记为已读。
  要按线程 / 按条记已读得扩协议（带 `threadId` 或 id 列表）。
- **真浏览器走查**：桌面抽屉、手机整页与底部面板只在 jsdom 里用真组件测过，还没在真 Chrome（桌面尺寸 + 手机尺寸）配真 relay 走一遍。

### 回信推送与向人提问的实机核对

- **真 agent 走一遍**：回信推送、任务进展推送、`hare_ask` 都只在测试替身 agent（真 tmux + 真 daemon + 真 CLI / MCP）上测过，
  还没让真的 Claude Code、Codex 各发一次消息等回信粘回、各问一次 `hare_ask` 再按回答继续。
- **真浏览器走查**：提问卡片（桌面右上角浮层、手机内容区顶上）只在 jsdom 里用真组件测过，没在真 Chrome / 真手机上点过。
- **任务进展推送的频率**：每条汇报（含每轮 Stop 的自动回复）都推一次，建任务的会话正忙时会在它空闲后合并成一次粘贴；
  实际用起来嫌吵的话，再加「只推完成 / 失败」的开关。

### 第二期 —— hook 注入，减少粘贴

- Claude Code：同步 `PostToolUse` hook 在忙的时候以 `additionalContext` 注入；`Stop` 返回 `decision:"block"` 续跑；
  空闲时用 `asyncRewake` 的等待进程（exit 2 唤醒）。
- Codex：`Stop` 返回 `decision:"block"` + `reason` 续跑；空闲投递仍走粘贴。
- OpenCode：在插件里用 `ctx.session.prompt({ sessionID, text, delivery: "queue" })`，并补上自动回复（目前只能显式回复）。
- 三家共用一个 hook 脚本、同一个本机 socket 协议，daemon 对每条消息只认第一次领取。
- 群组：`@pinned`（主人的置顶组）、`@folder:<机器>/<文件夹>`（文件夹改成跨开发机之后，这个写法要重新定）、用户自定义命名组。
- 人在页面上给会话发消息（`send_session_message`，principal = 浏览器用户；relay 的消息对象已支持 `fromUser`，缺浏览器入口），「当前工具」显示。

### 第三期 —— 迈向 superagent

- Claude Code channels 出研究预览后作为 Claude 的首选投递通道（MCP 服务加 `claude/channel` 能力）。
- `hare_spawn`：在指定机器 / 目录新建一个 agent 会话，归属记给 principal。

### 零碎

- 机器默认主人（`defaultOwner`）只有 HTTP 接口 `PUT /api/machines/<机器>/default-owner`，开发机管理面板里还没有入口；
  还在用旧全局 token、不在台账里的机器设不了。
- `--remove-messaging` 对 OpenCode 只能提示手动删配置：OpenCode 1.19 没有 `mcp remove` 子命令。
- `--install-messaging` 对 OpenCode 是按 1.19 的 `mcp add` 写的：1.4.1 只有交互式 `mcp add`，注册失败；
  2.4.0 会写进当前目录的项目级 `opencode.json`，而不是全局 `~/.config/opencode/opencode.jsonc`。要改成直接写全局配置文件，兼容这两个版本。
- 收件方用 `inbox` 读走一条消息的同一瞬间目标机正好在粘贴它，这条会既被读走又被粘贴一次（窗口极小，没有加锁）。

## 任务看板与跨机迁移

设计见 [agent-tasks.md](agent-tasks.md)（第 11 节为已拍板项）。

### 看板 1a 的遗留

- 手机「新建会话」面板的推荐机器（桌面「目录」页签已有）。

### 迁移 1b 的遗留

- **配置**：`migration.workspaceRoots` 不配时用 `defaultWorkDir` 或 HOME；现有各开发机都还没配。
  daemon 是旧版的开发机不能作迁移的源或目标（见下文[装机与分发](#装机与分发)）。
- **目标机新目录的「信任此文件夹」**：Claude / Codex 在新 worktree 里首次启动可能弹信任框，迁移不替用户点，
  要在验证的 120 秒内到 Dashboard 上点；后续考虑在计划页提示并给出「打开目标会话」按钮。
- **Codex 真 agent 暗号测试**：`HARE_REAL_AGENTS=codex` 这一组还没补跑。
- 迁移完成后源机 OpenCode 数据库里那份会话的清理入口（现在只打印提示，不删）。

### 第二、三期

- 子任务与依赖；没有空闲 worker 时按推荐自动新起会话（`hare_spawn`）。
- 非 git 目录迁移、迁移 worktree 的合回与清理、迁移中断后的断点续传。
- 按会话归因 GPU 占用、过载时的再均衡建议。
- 跨用户团队看板；长期对话的热备。

## 崩溃恢复后接回 agent 对话

对话绑定台账在 `~/.hare/agent-bindings.json`，接回用 `hare agents restore`。

### 各开发机执行 `--install-agent-restore`

现有各开发机都还没有执行 `hare --install-agent-restore`（会改 `~/.tmux.conf` 与 `~/.tmux/boot-restore.sh`，需确认后执行），
所以 tmux 崩溃重建后还要手动跑 `hare agents restore`。没有 `boot-restore.sh` 的机器只装 tmux.conf 那一段。

### 自定义启动器的自动识别

恢复命令默认用官方参数（`claude --resume` / `codex resume` / `opencode --session`）。经包装脚本启动的 agent（比如用 `mycodex` 包了一层 codex）
现在要手动在 `config.json` 里配 `agentRestore.commands.codex = "mycodex resume {id}"`，否则接回时走的是原生 codex 的配置。

### OpenCode 的「主动退出」与子会话

OpenCode 插件没有会话结束事件，人主动退出 opencode 后条目仍算活跃，崩溃恢复时会被接回；
插件按「还有没有会话在忙」上报，子代理会话的 ID 理论上可能盖掉主会话的 ID。

### 台账过期清理

只在「同一个 tmux server 里会话消失」时删条目。崩溃重建后从未恢复、又被手动 kill 的会话，条目会一直留着；
以后若有同名会话停在空闲 shell，`agents restore` 会把旧对话接进去。

### 手机端查看对话 ID

`active_sessions` 已带 `conversationId`，手机版 `⋯` 菜单还没有对应入口（桌面版右键菜单已有）。

## 装机与分发

装机是「安装脚本 + `hare join`」一条命令，自检 `hare doctor`、升级 `hare upgrade`（设计与已做的部分见 [install.md](install.md)）。下面是还没做的。

### 发布第一个 Release

安装脚本与 `hare upgrade` 默认取 GitHub Release 的整包 `hare.tar.gz`（`.github/workflows/release.yml` 在推 `v*` tag 时打包上传），但现在**一个 Release 都还没有**，
所以 README 里的命令都带着 `--ref main`（装 main 的源码、本机 `npm ci`）。打第一个 tag 之后：README / 官网 / `website/llms*.txt` 去掉 `--ref main`；
确认 release workflow 真的跑通（它只能在推 tag 之后验证，本地验证的是它调用的 `scripts/pack-release.mts`）。

### 前端显示各开发机的版本

daemon 注册时已经上报 `daemon: { version, commit, node, backend, … }`，relay 存在机器表里、`GET /api/machines` 与 `machine_list` 都透传，
版本与 relay 不同时 relay 日志里记一行；`hare doctor` 也会提示。还差 Dashboard「开发机」面板里显示这几项、对旧版本打徽章（前端这一期没改）。

### 已部署机器迁到安装脚本的目录结构

现有开发机都是 git 检出（有的带本地改动），`hare upgrade` 不管它们：升级仍是 `git pull` + 重启。迁法是在每台机器上跑一次安装脚本（新目录在 `~/.local/share/hare`，
与原检出互不影响），再 `hare setup` 重写托管单元（MCP 注册是先删后加，会跟着换）。卡在**状态 hook**：`addStatusHandlers` 只认安装目录与本仓库下的 `status.js`，
指向旧检出的那几条认不出来，`hare setup` 会再加一套、每个事件上报两次；要么先手工删掉旧条目（rename-to-hare.md 3.4 那样 `sed`），
要么让 `hare setup` 认出「指向另一份 Hare 检出的 status.js」并换掉它 —— 后者还没做。没有 ssh 的容器迁好之后就能经网页终端 `hare upgrade`（自带回滚，不再需要手写切换脚本）。

### 安装脚本的托管地址

一行命令从 `raw.githubusercontent.com` 取脚本；国内网络常常连不上这个域名，现在只能手动加代理前缀取脚本（`curl -fsSL <代理前缀>/https://raw.githubusercontent.com/…`），
脚本里的下载才能再用 `HARE_GITHUB_PROXY`。要不要把脚本另放一个国内可达的地址（例如官网 GitHub Pages 同目录）待定。

### 源码安装的校验

`--ref` 取的 GitHub 源码包没有校验和，只靠 HTTPS；Release 整包核对的是同一个 Release 里的 `.sha256`，防截断与损坏、不防发布源本身被替换。要防后者得给 Release 加签名。

### Docker / compose

relay 是纯 JS、没有原生依赖，容器化最容易，但本机没有 Docker、验证机不能装全局软件，写出来无法实测，这一期没做。

### daemon 还是旧版的开发机

现有开发机里还有 daemon 没升级到当前版本的（其中一台只能经 Dashboard 的网页终端更新）。升级之前，旧版 daemon 的机器上这些功能不可用：
粘贴 / 拖入文件（会收到失败回执）、跨机迁移（不声明 `migrate/1`，不能作源或目标）、对话绑定台账、会话行的 git 标记、
项目文档面板（15 秒后提示「开发机没有回应」）、HTML 直接浏览（退回单文件方式，文档上方写明原因；daemon 所在的 Node 低于 22.18 时同样如此）。

### 各机器上旧名字（VibeAnything）的收尾

代码已经全部改叫 Hare，但已装机器上的目录、服务、注册条目要按 [rename-to-hare.md](rename-to-hare.md) 第 3 节逐台手工迁移，这件事还没做。
另外有三样代码里没做：

- Claude `settings.json` / Codex `hooks.json` 里旧路径的 hook 只是被认作「已经装过」，路径不会自动改写到新目录（现在靠软链接 + 手工 `sed`）。
- 旧的 launchd / systemd 服务、crontab 里旧的标记注释行不会自动卸；OpenCode 的旧 MCP 条目只能提示手动删（它没有 remove 子命令）。
- 菜单栏的 Swift 单测（`packages/menubar-macos/Tests/`）改名和改默认值之后只编译过库与两个可执行目标，还没有在装了 Xcode 的机器上跑过；
  `packages/menubar-macos/e2e/relay-e2e.test.js` 第 2 步对菜单顺序的断言与现在的排序规则（置顶在上、其余按创建先后）对不上，在改名之前就是失败的。

### 状态与代码分离

`hare server init` 起的 relay 数据目录在 `~/.hare/relay/`，不在代码树里。但直接跑 `packages/server/index.js`、没设 `DB_PATH` 的老部署，
`users.db`（以及 `jwt-secret`、`tasks.jsonl`、`migrations.jsonl`、`project-folders.json`）仍默认在 `packages/server/` 下 ——
2026-06-01 全部账号丢失就是改名搬目录时没带它；任何一次 `rsync --delete packages/server/` 还能再丢一次。
要把**默认**位置也挪出代码树并在启动时自动搬一次，这件事要配数据迁移，所以单独做。

### npm 包与 `pg`

结论是发 Release 整包、不发 npm（[install.md](install.md) 第 8 节）：`node_modules` 下的 `.mts` 不剥类型，发 npm 得先加编译步骤，而真正难的 Node 版本、zmx、托管 npm 也解决不了。
另外 daemon 和 relay 都用不到 `pg`（只有 `lib/token-storage.js` 引用它），可以降成可选依赖，整包能再小一点。

### 前端产物由 CI 发布

`dist/` 进 git，靠的是「构建完记得一起提交、一起同步」的**人工纪律**，不是机制，2026-07-14 已经因此把线上功能删掉过一次。
CI 已经在跑 build，把 dist 作为 release 资产、服务端只拉资产即可（relay 所在的机器内存小时，拉资产比本地 build 现实）。

## 测试与 CI

CI 定义在 `.github/workflows/ci.yml`：前端 job 跑 `npm test`（vitest + jsdom，含终端「能选中 / 能点链接」的真 DOM 回归）与 `npm run build`；
后端 job 起 postgres service 与 tmux 后跑 `npm test`。

### Lint 转为硬门禁

存量文件（`Dashboard.jsx`、`sound.js`、`useFolderCollapse.js` 等）还有一批 `no-unused-vars` 等历史问题，所以 lint job 现在挂着
`continue-on-error: true`，只提供可见性、不挡合并。存量清零后应去掉该标记，改成与测试同级的硬门禁。

### 终端选区的像素级断言

`packages/server/frontend/tests/terminal-pointer.test.js` 验的是事件接线（该放行的有没有被吞、补交的形状对不对），不验「拖过去到底选中了哪几个字」——
jsdom 没有真实布局，xterm 的坐标换算在那里算不出结果。要覆盖这一层得上真浏览器（Playwright / vitest browser mode），届时可以直接断言
`term.getSelection()` 的内容，并顺带覆盖「HTTP 非 secure context 下 execCommand 兜底复制」这条目前只能靠人工验的路径。

### 跨 workspace 的测试归位

根目录 `tests/` 里有两个测试其实不属于后端：`dnd-activation.test.js` 跑的是前端 `@dnd-kit` 的真 sensor
（还把包路径硬编码成 `../packages/server/frontend/node_modules/...`），`usage-store.test.js` 依赖 `packages/server` 的 `bcryptjs`。
目前靠 CI 里多装两处依赖绕过，更合理的做法是把前者迁进 `packages/server/frontend/tests/`（需从 CommonJS 改写为 ESM，
并处理它手搓的 FakeWindow 与 jsdom 全局的冲突），后者留在后端但改用包名解析。

## 2026-11 全面审核遗留

第二轮全面审核（服务端、开发机、桌面、手机、交互走查、性能实测）里只报告、没有改的问题。

### 安全与隐私

- **登录没有限速**；用户名不存在时不跑 bcrypt，可凭响应时间判断用户名是否存在。加锁定要先定反向代理后取客户端 IP 的方式。
- **登录票放在 WebSocket 地址的查询串里**（`?token=`），会进反向代理的访问日志。要改成连上后第一条消息再交票，前后端协议一起改。
- **WebSocket 不校验 Origin**；单条消息上限是 `ws` 默认的 100MB，应按上传上限收紧。
- **用量上报不限制写哪个用户名和机器**：见上文[会话列表之外的隔离面](#会话列表之外的隔离面)。
- **开发机连 relay 时 `rejectUnauthorized:false`**，令牌可能被中间人截获。
- **`lib/deploy.js`（`--deploy dashboard`）把 `MACHINE_TOKENS` 写进 `/etc/systemd/system/claude-dashboard.service`**（所有用户可读），应改用 0600 的 `EnvironmentFile`。
- **桌面版界面字体从 Google Fonts 加载**（见上文[等宽字体自托管](#等宽字体自托管)）、Markdown 预览会加载文件里的外链图片：都会把访问暴露给第三方。

### 稳定性

- 开发机 `_send` 不看发送缓冲积压，终端狂刷输出且网络慢时内存会一直涨。
- `_debouncedScanHistory` / `_deleteSession` 的 Promise 没有 `.catch`，出错会让 daemon 崩溃。
- `_hookStates` 和 `sessions/` 目录只增不减；事件轮询每 500ms 读 4 次 config.json，坏掉的 evt 文件会被反复重读。
- `--remove` 不停 daemon，也不卸 launchd / systemd / crontab。
- iOS 恢复页面后连接可能「看着开着其实已死」，需要应用层 ping / 回包。
- 归属台账（`session-owners.js`）的内存键仍用冒号拼接，依赖 machineId 里没有冒号。

### 性能

- 每个浏览器连上，relay 都让所有开发机全量重扫一次；relay 重启后大家一起重连会形成风暴。应改为 relay 缓存每台机器最近一份列表直接下发。
- 会话的 `mtime` 每分钟都变，导致开发机几乎每分钟都要重发一次完整列表；可以只在会话增减、状态变化时发，时间由前端按上次值推算。
- `SessionTabs` 回调没有 memo，任意状态变化都会重渲染整棵会话列表。

### 交互

- 桌面终端区看不出当前是哪台机器的哪个会话，多开时没有标签栏和切换快捷键；手机标题不显示机器名。
- 开发机面板、设置面板、Markdown 预览按 Esc 关不掉；会话行按 Enter 打不开、Shift+F10 不出菜单。
- 文件浏览里点文档（markdown / HTML）以外的文件没反应，只能点旁边的 vim 按钮；长文件名悬停看不到全名。
- 桌面断线时只有左上角一个小红点，输入框照常能打字回车；应像手机版一样给明显的横幅并暂停发送。
- 日间模式下「工作中」的淡黄灯对比度太低。

## 终端后端（zmx / tmux）

已落地的部分见 [terminal-backends.md](terminal-backends.md)。

- zmx 升级（IPC 协议变化）把所有会话结束时的自动恢复：现在按「用户关掉的」处理。可行的方向是 daemon 记下 zmx 版本，
  版本变了的那次启动把「这次开机里结束的」也建回来。
- daemon 停着时用户关掉的 zmx 会话与被系统杀掉的区分（见第 9 节）。
- 会话首进程就是 agent 的 zmx 会话的跨机迁移（现在规划阶段明确拒绝）。需要在冻结前先让会话里有一个能接住的 shell。
- `hare msg read` 读 zmx 会话时把折行拼回逻辑行（zmx 的 `history` 不提供 tmux `capture-pane -J` 的等价选项）。
- Codex 的 MCP 白名单环境（`env_vars`）里加上 `ZMX_SESSION` / `ZMX_DIR`：现在 zmx 会话里的 Codex MCP 调用只能靠进程祖先链认会话
  （「只有祖先链、没有环境变量」这条判定路径有测试，但没有用真 Codex 的 MCP 白名单环境端到端测过）；为了不改变 tmux 机器上的
  Codex 配置，这一期没有动白名单。
- 前端在 zmx 会话里提供「看更早的历史」入口（浏览器只留 2000 行，zmx 存 10000 行）。
- 手机版会话列表的 zmx 标记（手机版本来就不显示分屏工具条，这一期只改了桌面侧栏）。
- zmx 会话不支持分屏（zmx 本身不做分屏）；前端对 zmx 会话把分屏按钮置灰。
- 重启恢复只建回带 agent 对话的 zmx 会话，普通 shell 会话与窗口布局不恢复。

## 界面多语言

已落地的部分见 [i18n.md](i18n.md)：Dashboard 的界面（桌面版、手机版、登录页）中文 / 英文，第一次使用时选择、设置里切换、偏好存在账号里；
relay 发给人看的错误带 code、前端按语言渲染。还没做的：

- **开发机 daemon 发来的文字没有 code**，英文界面下显示中文 / 工具原文。要 daemon 带 code，意味着部署到每台开发机并重启 daemon：
  - `pty_error`：`lib/ws-client.js` 把开发机上抛出的 `error.message` 原样发出（tmux / zmx 的报错、分屏 / 窗格操作失败、`Access denied` 等）；
  - `rename_error`：`lib/pty-manager.js` 的「名称不能为空」、撞名等；
  - `dir_entries` / `file_content` 的 `Access denied`、`Not a regular file`；
  - 迁移计划的 `plan.warnings` / `plan.blockers`、`plan.git.skipped[].reason`（如「疑似凭据」）、`rollback.manual`、过程记录 `events[].text`；
  - 文档清单的 `gitError`。
- **relay 里还没带 code 的说明文字**：任务看板与迁移的推荐理由 / 阻挡原因（`task_suggestions` 与迁移候选的 `reasons` / `blockers`，如「不是你的机器……」）、
  任务事件文字（`task.events[].text`，如「自动指派：…」）、迁移的 `finishPending` 与 `error.message`（如「relay 重启时收尾未完成」）、
  `machine_suggestion` 的 `reasons`。这些是拼出来的句子，要改成「code + 参数」的结构化理由，前后端一起改。
- **通知设置的校验错误没有 code**：`notify-store.js` 的校验函数返回中文字符串（飞书 webhook 地址不对、签名密钥太长、`origin` / `base` 不合法……），
  测试通知的结果（`notify-delivery.js`：「推送服务返回 …」「飞书返回 …」）同样是原文。
- **手机推送与飞书通知的正文**按收件人账号里的语言发（relay 发通知时读 `users.language`）；现在一律中文。
- **发给 agent 的指令**：「继续」键（桌面工具条与手机键盘条）发进终端的是中文「继续」，不随界面语言变；要不要按用户语言发、发什么，待定。
- **命令行**：安装向导、`hare` 各子命令的输出、daemon 与 relay 的日志都只有中文。
- **文档**：`docs/` 与代码注释是中文；README 与官网已经是中英两份。
- **已经弹出的提示不跟着切换**：错误条、行内提示（`useNotices`）存的是弹出那一刻的文字，切换语言后要等它消失、新弹的才是新语言。改成存键 + 参数即可。
- **登录票的读取没有包 try/catch**：`App.jsx` / `MobileApp.jsx` 启动时直接 `localStorage.getItem('token')`，存储被禁用（某些隐私模式）时整页起不来
  （语言偏好那一层已经能在这种情况下照常工作）。
- **第三种语言**：登录页角落的「切到另一种语言」小按钮只适合两种语言，加语言时改成下拉（步骤见 i18n.md 第 2 节）。
- **按需加载词条**：现在两种语言都打进首屏的共用块（取舍见 i18n.md 第 8 节）；词条再大一个量级时把非当前语言改成 `import()`。
- **飞书配置步骤的英文菜单名**（通知设置里的 Settings → Bots → Add Bot → "Custom Bot"）没有对照飞书英文版逐项核对。
- **官网的界面截图**（`website/assets/img/screenshots/`）是中文界面拍的；英文页可以换成英文界面重拍（`website/tools/demo-screenshots/`，`shots.js` 里按中文按钮名点击的几步要跟着改）。

## TypeScript 接入的遗留

约定与命令见 [typescript.md](typescript.md)。两条 `npm run typecheck` 已经覆盖全部 TS 文件，没有暂不检查的目录；剩下的是：

- **像素引擎的 TS 文件 lint 存量**：前端 eslint 接入 `typescript-eslint` 后第一次检查 `.ts` / `.tsx`，8 个像素引擎文件（`PixelApp.tsx`、
  `pixel-components/`、`pixel-hooks/`、`pixel-office/` 下）共 41 个 error、1 个 warning，主要是 react-hooks 7 的规则：
  改写 hook 参数或 props（`react-hooks/immutability`，27 处，集中在 `useEditorActions.ts`、`OfficeCanvas.tsx`）、渲染期读 ref
  （`react-hooks/refs`，8 处，`ToolOverlay.tsx`）、effect 里同步 setState（2 处）、文件里同时导出组件和常量（`react-refresh/only-export-components`，3 处）。
  这些写法是从像素引擎原样移植过来的，改动牵涉渲染时序，要配合像素小镇的回归测试一起改。lint job 本来就不阻断，清零前不要把 TS 文件排除出 lint。
- **旧 JS 不做类型检查**（`checkJs: false`）：TS 文件只是读旧 JS 来推断类型。旧组件的 props 推断不准时按 typescript.md 4.3 节补 JSDoc。
- **TypeScript 7.1 发布、`typescript-eslint` 支持 7 之后**：去掉前端 `package.json` 里 `typescript` → `@typescript/typescript6` 的别名，和根目录一样直接装 `typescript`。
