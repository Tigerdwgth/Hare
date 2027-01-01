# src/mobile —— 手机版前端

独立的第二个 Vite 入口（`../../mobile.html` → `main.jsx`），与桌面版（`../main.jsx` → `App.jsx`）
是两棵各自完整的 React 应用，只共用 `src/` 下的模块。服务端路由 `/m`、`/m/*` 指向
`dist/mobile.html`，**必须排在 `app.get('*')` 这条 SPA fallback 之前**，否则会被吞成桌面版。

## 文件索引

| 文件 | 职责 |
|---|---|
| `main.jsx` | 入口：装 `--app-height` 校准 + 渲染；在 Hare app 里先和 app 握手 |
| `MobileApp.jsx` | 登录 / 注册 / 主界面切换；登录态与主题沿用桌面版的 localStorage 键 |
| `MobileShell.jsx` | 布局：顶栏 + 会话抽屉 + 终端；已打开会话的增删与切换。平板横着时左右两半，每半各一份；大平板上会话列表站在左边一列 |
| `MobileHeader.tsx`、`MobileHalfHeader.tsx` | 一条顶栏；它显示的连接状态跟着哪个会话 |
| `tablet-halves.ts`、`useTabletSplit.ts`、`pair-store.ts` | 平板左右分屏：放不放得下（左边那一列列表也在这里算）、两半各放什么、当前是哪一半、配对（[docs/split-view.md](../../../../../docs/split-view.md#7-平板)） |
| `list-column.ts`、`stage.ts` | 大平板左边那一列会话列表：站没站在那里、收没收起、正填着东西时等一等。`stage.ts` 量它右边那一块从哪儿到哪儿 |
| `root-mark.ts` | 网页根上给样式用的记号（`data-split`、`data-list-column` 等） |
| `TabletSplit.tsx`、`header-drag.ts` | 正中的分隔条，拖着顶栏分屏、对调（横着拿才加载） |
| `TabletHeader.tsx` | 平板顶栏多出来的按钮：「文档」、会话所在的项目、「等你」 |
| `TabletKeys.tsx` | 平板接着键盘：打的字归谁、换会话和搜索的键、Esc 收起抽屉 |
| `tablet-mouse.ts` | 平板接着鼠标、触控板：右键就是那里的 ⋯（`data-more`），指着的亮一点。终端里点链接、拖着选是 `../terminal-pointer.js` |
| `tablet.ts` | 上面两个合成一个分块：只有平板加载，第一次画之前就拉好 |
| `MobileProject.tsx` | 项目页，铺满手机的屏幕，或者平板的一半；里面是和桌面共用的 `../FolderProjectPanel.tsx` |
| `MobileSettings.jsx` | 设置和从它里面打开的对话框（懒加载） |
| `MobileSessionList.jsx` | 机器胶囊、置顶组、项目文件夹（跨开发机，不跟机器胶囊切换）、选中机器上没归类的会话、新建会话面板 |
| `MobileSheet.jsx` | 底部动作面板 / 输入面板（触屏上替代右键菜单） |
| `ListSheet.jsx` | 会话列表里 ⋯ 的菜单和它打开的面板（改名、移动、分享、转让） |
| `list-place.ts` | 会话列表停在哪儿：抽屉关了再开、新建和负载面板收起、搜索清空后回到原处；搜的字留到打开一个会话为止 |
| `keyboard-focus.ts` | 软键盘收起时让输入框失去焦点；记下键盘开没开、屏幕矮不矮，给样式用 |
| `MobileTerminal.jsx` | xterm + 手势 + 上传 + composer + 工具条 |
| `useTerminalClipboard.tsx`、`ClipboardSheets.tsx` | 终端的复制和粘贴；浏览器不让时，把文字摊开自己拷、给个框自己贴 |
| `terminal-touch-select.ts` | 长按选一行，按住接着拖选几行或一行里的一段 |
| `MobileKeyBar.jsx` | 输入框里的发送键、下面的一排按键、「更多」里的内容、权限确认的回答 |
| `terminal-controls.css` | 上面这些的样子和排法：竖屏、横屏、底部安全区 |
| `key-press.ts` | 手机上每个键共用的事件：不抢焦点、长按不出系统菜单、按下的样子 |
| `useKeyRepeat.ts` | 方向键：点一下发一次，按住连发 |
| `MobileUsage.jsx` | 用量整页（懒加载） |
| `MobileShareSheet.tsx` | 从别的 app 分享进来时挑会话（只在 Hare app 里，懒加载） |
| `key-sequences.js` | 工具条每个键发给 PTY 的字节（单独成文件，供单测直接断言） |

## 与桌面版共用的模块

改这些会同时影响两端，动之前先跑两端的测试：

`../useRelay.js`（一条 WebSocket + 它带来的全部会话状态和操作：whoami、机器 / 会话列表、停止、改名、置顶、迁移、项目文件夹；
只有一个页面要做的事用回调传进去）、`../relay-reconnect.ts`（建连与断线重连）、`../last-viewed.ts`（关掉标签后回到上次看的那个）、
`../theme.js`、`../Login.jsx` / `../Register.jsx`、`../TerminalComposer.jsx`（输入框与 IME 回车）、
`../useTerminalSession.ts`（终端面板与 relay / 开发机的接线：打开、尺寸、输入、输出、上传、直连）、
`../useComposerAttachments.ts`（选的、拖的、贴的文件在输入框上面成为卡片，回车时路径和文字一起发）、
`../PreviewDialog.tsx`（盖住整个窗口看一样东西：附件的预览、文档里放大的图）、
`../terminal-io.js`（字节编解码 / 尺寸判据 / 写入合批）、`../clipboard.js`、`../session-merge.js`、
`../app-height.js`、`../terminal-follow.ts`（没人往上翻就停在末尾）、`../terminal-touch-scroll.js`、`../terminal-mouse-click.js`、`../terminal-ime.js`、
`../terminal-upload.js`、`../launch-config.js`、`../machine-prefs.js`、`../session-list-utils.js`、`../sound.js`、
`../folder-tree.js`（建树 / 路径拍平 / 防环）、`../useFolderCollapse.js`（文件夹折叠状态，存 localStorage）、
`../session-pins.js`（置顶组的切分与本地先改）、`../useStoredCollapse.js`（分组折叠状态）。

## 整页和屏幕边

项目页、打开的文档、设置、会话文档、迁移页和主界面共用一种顶栏（`../../mobile.html` 里的 `.page-header`、`.page-title`）：在 app 里和摄像头同一行。
整页的外壳只让左右（`../layers.ts` 的 `SIDE_INSETS`）；底边由最后那一条或滚动区用 `--safe-bottom` 自己让，底色铺到屏幕边。新加一页照这样做，不要在外壳上让四边。
盖在主界面顶栏下面的用量页也铺到屏幕两边（`mobile.html` 的 `.mobile-usage`），再用内边距让出摄像头；底部面板在 `MobileSheet.jsx` 里自己让。

平板左右分屏时，属于一个会话或一份列表的整页和底部面板只盖住自己那一半。整页（文档页、项目页）由 `MobileShell.jsx` 画进那一半的框里；
底部面板渲染时包一层 `../split/InHalf.tsx`。`position: fixed`、`--app-height`、`--safe-*` 在那一半里照常能用。设置、迁移、确认框是整个屏幕的，不放进去。样式里不要用窗口的宽度判断终端有多宽（`@media (min-width)`），用容器查询。

大平板左边站着会话列表时，它右边的一切都在 `mobile.html` 的 `.mobile-stage` 里：整页从那一块的边算起，里面 `--safe-left` 是 0。
`100vw` 写成 `var(--stage, 100vw)`，`window.innerWidth` 写成 `stage.ts` 的 `stage()`。没有那一列时它不成盒子。
在那一列和那一块里，`--app-height` 是它们自己的高度；那一块里 `--header-*` 也从它自己的边算起（那一列里没有顶栏，还是窗口的），所以整页、底部面板、顶栏的样式不用分情况。
这两块之外、盖住整个屏幕的（设置、迁移，和它们开着时的提示）用的还是窗口的那一份。
窗口多宽用 `tablet-halves.ts` 的 `windowWidth()`：iPad 的 Safari 双指放大时 `window.innerWidth` 会变小，平板就不像平板了。

## 返回键

每个盖住下面内容的页面都要能被返回键 / 返回手势关掉（`../back-stack.ts`）：底部面板、确认框这类用
`useDialogFocus` 的自动登记；`MobileShell.jsx` 里的整页用 `LazyPage` 的 `onBack`，或在内容前面放一个 `<BackLayer onBack>`；整页里的二级页用
`useBackLayer(open, close)`。新加一层时别漏了登记。它不写浏览器历史，浏览器自己的返回键照旧离开页面；`closeTop()` 由 Hare app 发来的 `back` 事件调用。
左右分屏时先退当前那一半里的，那里没有了再退另一半的；在哪一半由 `../split/half-place.ts` 自己认，登记时不用说。

盖住整个窗口的预览（`../PreviewDialog.tsx`）画在 `body` 上，外壳的哪个状态里都没有它，要从这份登记里问：`usePreviewing()` 是有没有，
开着时下面的终端不算在看，提示画到它上面；别的会话要到前面来时用 `leavePreviews()` 请它让开。

## 终端下面的按键

- 一排九个键在 360px 宽的屏上要一眼看全，每个至少 38px 宽、44px 高。再加一个键就放不下了：AGY 的 Alt M 因此放在输入框里，和发送键并排。
- 按钮一格挨一格、一直铺到屏幕底边，看得见的键帽（`.mobile-key-cap`）画在里面，所以键之间没有点不中的缝。
- 新加的键展开 `KEY_PRESS`（`key-press.ts`），图标用 `../icons`，20px。放进「更多」的用 `PanelKey`，归到一个 `PanelGroup` 里。
- 两个 app 的真机测试按 `.mobile-terminal-dock`、`.mobile-terminal-keys` 和按钮的英文名字找键，改名要一起改。

## 盖在终端上的

长高的输入框、附件条和提示都盖在终端上，不改终端的大小（一改，程序就要重画一遍）。`--screen-h` 是终端有多高（`MobileTerminal.jsx` 量的），
它们加起来不高过它：附件条先缩、里面滚，缩到只剩一张卡片再轮到输入框；提示没地方放时压在附件条上，附件条不挪。
输入框和按键并排时，有附件等着，权限提问的回答就只占按键那一侧。`tests/mobile-attachments-layout-browser.test.mts` 在几种窗口里逐个量它们互不遮挡、都点得到。

## 在 Hare app 里

`../native/` 是页面与原生 app 之间的桥（约定见 [docs/mobile-apps.md](../../../../../docs/mobile-apps.md) 第 3 节）。首屏只有 `app.ts` 里的一个空位
`nativeApp`，浏览器里始终是 `null`；`main.jsx` 看见桥才下载 `start.tsx` 那一块，握完手再渲染。要按「是不是在 app 里」分支时读 `nativeApp`，
不要去看 `window.hareNative`。

## 文件夹交互为什么长这样

桌面版靠**拖拽**把会话拖进文件夹、靠**右键菜单**改名删除。这两样在手机上都不能照搬：

- 拖拽库的 sensor 会和列表的滚动手势抢同一串 touch 事件（2026-08-23 的「会话列表滑不动」
  就是这么来的）。
- 触屏没有右键；桌面版 `ContextMenu` 按鼠标坐标定位，在手机上会飘出屏幕、被软键盘顶掉。

所以这里统一走「点 ⋯ → 底部面板里选」：不碰滚动手势，目标也比拖一段距离更准。
平板上顶栏的 ⋯ 不从底边升起，就挂在按钮下面（`MobileSheet.jsx` 的 `hanging`）：那两处隔着整个屏幕。
「停止会话」一并收进面板——它会杀进程，不该在手指常扫过的行尾放一个一碰就中的按钮。

## 测试

`packages/server/frontend/tests/` 下与手机版相关的：`mobile-entry.test.js`（入口与构建契约）、
`mobile-terminal.test.jsx`、`mobile-session-list.test.jsx`、`mobile-key-bar.test.jsx`（按键的尺寸、排法和真触摸在仓库根的 `tests/mobile-keys-browser.test.mts`）、
`native-host.test.ts` / `native-app.test.tsx` / `native-share.test.tsx`（在 app 里，真浏览器那份是仓库根的 `tests/native-bridge-browser.test.mts`），
以及两端共用模块的 `terminal-composer.test.jsx`、`terminal-io.test.js`、`session-merge.test.js`、
`app-height.test.js`。服务端路由在仓库根的 `tests/mobile-route.test.js`。

```bash
cd packages/server/frontend && npx vitest run     # 前端
cd /Users/kai/Hare && npm test            # 后端（含 /m 路由）
```

## 待实现

本目录范围内尚未做的事，详见 [docs/roadmap.md](../../../../../docs/roadmap.md) 的「手机版 `/m`」一节：
真机验收、软键盘弹起时的底部留白、文件浏览器、
终端之外的面板、桌面浏览器打开 `/m` 时的鼠标能力、离线可用、已打开会话的跨端同步。
