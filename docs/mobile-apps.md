# iOS / Android 客户端

两个薄的原生 app：界面就是 relay 上的手机版网页 `/m`，在系统 WebView 里打开。界面只有一份，换界面不用发新 app，页面和 relay 也不会错版本。
原生侧只做网页做不到的事。

两端进度不同：iOS 的登录、会话、多台服务器和分享已经做完，还没有通知，也没在真机上验收过；Android 还在第一阶段，能连服务器、登录、使用 `/m`。缺的部分见「待实现」。
还没有正式安装包，CI 产物只供开发测试；iPhone 上可以用 AltStore 装，见第 6 节。

要求 iOS 17 或 Android 10（API 29）以上。界面有中英文，跟随系统语言。

## 1. 现在能做什么

### Android

- 填服务器地址，打开 `<地址>/m`，用网页现有的登录页登录。地址开头要写明 `http://` 或 `https://`，下次打开时自动填好。
- 打不开时显示原因，可以重试或换一个地址；还在连的时候也能直接换。
- https 的证书不可信（自签、过期、名字不对）时不打开，也不能跳过；原因会写出来。
- 页面的确认框、提示框和输入框由系统对话框显示。
- 系统 WebView 低于 120，或缺少安全的消息接口时，停在「请更新 Android System WebView」。
- 页面在 app 里不把登录票存进网页的 localStorage，只交给 app（第 3 节）。Android app 还不会存票，所以每次打开都要重新登录，页面顶部也会这么说。

### iOS

- **添加服务器**：手输、扫码（电脑上「设置」里的二维码）或点 `hare://add?url=…` 链接。扫码和链接只填表，点「连接」才去连。系统不支持扫码的设备上没有扫码按钮。
  填进去的是实际要连的主机名，不带路径。
  - 不写协议时先试 https，再试 http。证书不受信任时停下来说明，不改用 http。自己签发的证书目前不能用。
  - 服务器让 app 转到别的地址时，先显示那个地址，同意后才用它，之后记住的也是它。已经登录过的服务器转走时，会写明登录信息将马上发到新地址。
  - 明文 http 只对 Tailscale 地址（100.64.0.0/10、fd7a:115c:a1e0::/48、`*.ts.net`）直接放行，其余先提醒「途中的人能看到你的密码」。
    `http://workbox:3000` 这样的短名字看不出是不是 tailnet，也会提醒一次。
- **登录一次就行**：登录票存在系统钥匙串里，只有这台设备读得到，不跟着备份或 iCloud 走，也不留在网页的存储里。删掉 app 再装，要重新登录。
- **几个入口算一台服务器**：在另一个入口用同一个账号登录后，app 列出两边的完整地址，问是不是同一台。点「合并」才合成一条，从此共用一份登录信息；
  点「分开保留」就一直分开，要改主意得移除其中一条再加一次。必须问，是因为服务器的编号谁都可以照抄。当前入口打不开时，出错页列出其他入口，点一下才换，
  接着打开刚才的会话。app 不会自己换入口，也不会自己从 https 退到 http。其他打开着的标签由网页按网址各存各的，不带过去。
- **切换服务器**：网页「个人信息」里有按钮；还没登录、或服务器太旧时，app 在网页上方留一条自己的。列表里可以改名和移除。
  每台服务器的网页存储彼此分开，移除时连同登录票一起删掉。
- **链接**：站外链接、项目网页（`/preview`）和新窗口在 app 内的 Safari 页面里打开，邮件和电话链接交给系统。只有飞书登录留在网页里，因为它靠网页的 cookie；
  上方那条里有「回到 Hare」。用别家单点登录的服务器暂不支持。
- **从屏幕左缘向右划**关掉网页里最上面的一层，没有可关的就什么也不做。
- 切走再回来、换网络、relay 重启后自动接上；网页进程被系统回收或崩溃后自动重开，回到刚才的会话，还没打开又崩一次就停下来说明。
  系统在后台结束了 app，再打开也回到原来的位置。
- **分享进来**：在别的 app 的分享面板里选 Hare，把文字、链接或图片存下，可以一次好几样。存好后自己打开 Hare（系统不许分享面板打开 app），
  在网页里挑一个会话：文字和链接进输入框，图片传到开发机，都不替你按回车。
  - 内容交给当前打开的那台服务器。还没登录、没挑会话就关掉了 app，下次打开会再问，最多留一天。
  - 一次最多 200 MB；单个文件超过 20 MB 的不传，只说明。文本文件按文件传，不进输入框。
- 状态栏的字色和键盘跟着网页的深浅色走。
- 10 秒没有和 app 接上话的服务器（旧版 relay，或根本不是 Hare）会先问要不要继续。继续用时由网页自己保存登录信息。
- 在网页里点「粘贴」时，剪贴板的内容如果来自别的 app，iOS 会先问一次，这是系统的规定。
- 页面固定原始大小，不能双指放大：不固定的话，选完语言、用户名框自动得到焦点时，WebKit 会把整页放大 5 倍（iOS 26.5 模拟器实测）。

## 2. 目录

| 位置 | 内容 |
|---|---|
| `packages/ios` | XcodeGen 工程（`project.yml`）、app（`Hare`）、分享扩展（`ShareExtension`）、两者共用的代码（`Shared`）、单元测试与界面测试。`Hare.xcodeproj` 由 `./generate.sh` 生成，不进仓库。钥匙串里存取登录票的代码与菜单栏共用，在 `packages/menubar-macos` 的 `HareTicketStore` |
| `packages/android` | Gradle 工程，单模块 `app/` |
| `packages/mobile-contract/bridge-v1.json` | 桥的消息名、字段和样例，两端的测试都读它 |
| `packages/mobile-e2e/serve.mts` | 起一套真 relay、真 daemon 和一个真 zmx 会话给界面测试连；`page/` 是两端测试共用的页面和脚本 |
| `.github/workflows/mobile.yml` | 编译、测试、产物 |

应用标识每个平台只写一处，自己编译时改这一行：iOS 在 `packages/ios/Config/App.xcconfig` 的 `HARE_BUNDLE_ID`（分享扩展和 App Group 的名字由它得出），Android 在
`packages/android/gradle.properties` 的 `hare.applicationId`。debug 包自动加 `.debug`，能和正式包同时装。

版本号取根 `package.json`，构建号是「主×10000 + 次×100 + 修订」。

## 3. 桥

页面经 `hareNative` 给 app 发消息，请求和应答都是 JSON 文本：

- Android：`hareNative.postMessage(text)`，应答从 `hareNative.onmessage` 来。
- iOS：`webkit.messageHandlers.hareNative.postMessage(text)`，返回 Promise。

页面这一侧（`packages/server/frontend/src/native/`）已经全部接好，浏览器里没有桥，行为不变。iOS 处理除 `notifications.open` 以外的全部消息；
Android 只回答 `hello`。没处理的回 `unsupported`。

**只有绑定来源的主框架拿得到应答**，来源按协议、主机、端口逐项比较：

| 谁在问 | iOS | Android |
|---|---|---|
| 绑定来源的主框架 | 应答 | 应答 |
| 别的来源（换个端口也算），整页或 iframe | 拒绝 | 没有这个对象 |
| `/preview` 下的项目网页，整页或 iframe | 拒绝 | 没有这个对象 |
| 同来源的 iframe，包括 `srcdoc` | 拒绝 | 不回应 |

`/preview` 的网页和 relay 是同一个主机和端口，靠响应头里的 `CSP: sandbox` 落在不透明来源上，所以对不上。

### 页面怎么用桥

- **握手**：页面渲染前先发 `hello`，等 3 秒。没有应答或被拒绝就停在出错页，不会退回 localStorage。
- **能力**：`hello` 的应答里 `capabilities` 列出 app 会处理的消息名，如 `["ticket.set","servers.open"]`。页面用它决定「切换服务器」（`servers.open`）
  和「打开 app 的通知设置」（`notifications.open`）两个按钮出不出现，没有后者时说明可以改用飞书群机器人。`clipboard.write`、`clipboard.read` 也要写进来：
  没写的那一样页面用浏览器自己的办法，因为浏览器只在点按的那一刻允许复制，不能先问 app 再退回来。其余消息照发，回 `unsupported` 不影响使用。
  请求里的 `capabilities` 是页面会处理的事件：`back`、`network`、`share`、`edges`。
- **登录票**：登录和每次续期发 `ticket.set`，退出或登录被撤销发 `ticket.clear`。`clear` 只删与存着的那张相同的票；
  只清 app 可能存着的票：都没存成就不发，有一张还在写就可能连发两条。app 要按收到的先后处理消息。页面内存里的票随页面消失，重新加载后从 `hello` 的 `ticket` 拿回来。
- **app 发来的事件**：Android 从 `hareNative.onmessage` 来；iOS 由 app 在主框架的 `window` 上派发 `CustomEvent('hare-native', { detail })`，
  `detail` 是事件的 JSON 文本。事件要等页面发过 `hello` 再发，之前没有人听。
- **返回**：`back.state` 在握手后先报一次，之后层数一变就报。`depth` 大于 0 时 app 拦下返回、发 `back`。
- **`session.visible`**：屏幕上是哪个会话的终端；列表、整页盖住终端或页面隐藏时是 `null`。app 自己在后台时一律按没在看处理，那时页面可能已经停住。
- **`server.info`**：relay 的 `whoami` 带 `serverId` 时才发，每次连上发一次；没有 `entries` 时是空数组。
- **`appearance`**：`background` 是 `#rrggbb`。页面铺到屏幕物理边缘，状态栏的字色由 app 按 `theme` 换。
- **`edges`**（Android）：四边各要避开多少，`hole` 是顶边上摄像头的左右边界，单位都是 CSS 像素。握手之后和每次变化时发。
  页面报了会处理它，app 就让页面铺满屏幕：登录后收起状态栏（从顶边往下滑能临时看一眼），页面的顶栏上到摄像头那一行，
  按键条的底色铺到底。软键盘由 app 让位，那时 `bottom` 是 0。没报的（旧 relay 的页面）照旧由 app 四边留空。
- **`network`**：页面马上探一次 relay 连接，正在等重连就立刻连。
- **省电**：页面隐藏满 60 秒、没有上传时断开 relay 连接和终端直连，再显示时马上连上。app 切到后台时要让页面变成 `hidden`，回来时变回 `visible`。

iOS 收到一条就在主线程上处理完（包括写钥匙串）才收下一条，所以不会乱序；只有读剪贴板例外，系统可能要先问用户。
关掉的页面再发来的消息不再理会。

### 分享

app 发 `share`，页面列出会话让用户挑一个，打开它的终端：文字放进输入框，文件走平常的上传，都不替用户按回车。

- 文件由页面用 `share.read` 分块取：`index` 是 `items` 里的下标，`offset` 是解码后的字节数，每块最多 1 MiB，最后一块 `done` 为 `true`。
  超过 20 MB 的文件不取，只在面板里说明。
- 用户挑好或关掉面板后发 `share.done`，app 才能删它那份。在那之前，每次 `hello` 之后都要把没完的分享再发一遍；同一个 `id` 重复发没有关系。

iOS 上接收分享的是另一个进程（`ShareExtension`），它和 app 只通过 App Group 里的一个文件夹来往（`ShareInbox`）：

- 扩展只往里存，不联网，拿不到登录票：票不在 App Group 里，两边也不共享钥匙串。
- 每次分享一个文件夹，文件按序号存，不用对方给的名字；清单 `share.json` 最后写，所以存到一半的不会被读到。用完就删，超过一天的也删，不进备份。
- 系统只给分享扩展约 120 MB 内存，所以图片按文件复制，不解码，一样一样来。只有对方给的是内存里的图（比如截屏后的编辑界面）时才存成 PNG。
- app 在启动、回到前台和每次 `hello` 之后去看一眼；从 app 自己打开的 Safari 页面里分享时 app 一直在前台，由扩展通知它。
- App Group 的名字写在 `Info.plist` 的 `HareAppGroup`。AltStore 重签时会把组改名为 `<组>.<团队>`，新名字写进 `ALTAppGroups`，`ShareGroup` 先看那里。

## 4. 明文 http

很多 relay 在 tailnet 里用 `http://100.x.y.z`。

- iOS 只开 `NSAllowsArbitraryLoadsInWebContent`：网页内容可以走 http 和 ws，app 自己的请求仍受 ATS 限制。测试里有一条专门核对后半句。
  所以添加服务器时试探地址用的也是一个 WebView（`RelayProbe`）：没有桥、不留数据，看到应答头就停，不运行对方的任何内容。
  哪些地址要先提醒由 `ServerOrigin.isReadableOnTheWay` 判断。
- Android 在 `network_security_config.xml` 放行明文。

## 5. 编译与测试

本机不需要装 Xcode 或 Android SDK，推分支后看 `Mobile` 工作流，产物在运行页面下载：

| 产物 | 是什么 |
|---|---|
| `Hare-android-debug` | debug APK。每次构建的签名可能不同，更新前要先卸载旧的 |
| `Hare-ios-simulator` | 模拟器用的 `.app` |
| `Hare-ios-unsigned` | 没有开发者签名的 ipa，要重签后才能装（第 6 节）。只有临时签名，里面写着 App Group，CI 会拆开核对（`check-ipa.sh`） |

有工具链时在本机跑：

```bash
# Android（JDK 21）
cd packages/android && ./gradlew testDebugUnitTest assembleDebug

# iOS（Xcode 26、XcodeGen 2.49.1）
cd packages/ios && ./generate.sh && open Hare.xcodeproj
```

界面测试要先起服务端（需要 zmx），再把它写出的连接信息传给测试：

```bash
# Android 模拟器：10.0.2.2 就是宿主机的 127.0.0.1
packages/mobile-e2e/start.sh /tmp/hare-e2e.json --host 127.0.0.1 --public-host 10.0.2.2
cd packages/android && ./gradlew connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.hareE2e="$(base64 < /tmp/hare-e2e.json | tr -d '\n')"

# iOS 模拟器：给回环网卡加一个 Tailscale 网段的地址，才测得到系统对这种地址的限制
sudo ifconfig lo0 alias 100.64.0.10/32
packages/mobile-e2e/start.sh /tmp/hare-e2e.json --host 100.64.0.10
# 「照片」分享的那条测试要相册里最新的一张是它
xcrun simctl io booted screenshot /tmp/photo.png && xcrun simctl addmedia booted /tmp/photo.png
cd packages/ios && TEST_RUNNER_HARE_E2E="$(cat /tmp/hare-e2e.json)" TEST_RUNNER_HARE_PHOTO_SHA256="$(shasum -a 256 /tmp/photo.png | cut -d' ' -f1)" \
  xcodebuild test -project Hare.xcodeproj -scheme Hare \
  -destination 'platform=iOS Simulator,name=iPhone 17'

kill "$(cat /tmp/hare-e2e.json.pid)"   # 用完结束服务端，它会删掉自己的临时目录
```

服务端的端口由系统分配，数据都在临时目录里，不碰本机正在用的 Hare。它还带一个只给测试用的控制口（`serve.mts` 里的 `controlUrl`）：
重启 relay、关掉第二个入口、让会话等人、列出开发机收到的文件。

iOS 的 `Tests` 跑在 app 的进程里，直接看网页的内容；终端的文字不在辅助功能树里，`UITests` 看不到，所以那边让命令写一个文件，再经 relay 的 `/preview` 读回来。
测试都从「刚装好」开始：debug 包认启动参数 `-fresh`，清掉服务器和登录票。模拟器设成深色时要另外传 `TEST_RUNNER_HARE_PHONE_IS_DARK=1`，
`testTheListOfServers` 用它核对 app 自己的界面是不是跟着变深。跑完后 CI 还会在模拟器的系统日志里找登录票，截图在产物 `ios-screenshots` 里。

分享分三层测：`ShareInboxTests` 用真的 `NSItemProvider` 跑扩展取内容的代码；`ShareTests` 从共用文件夹一直测到开发机收到的文件；
`ShareUITests` 在 Safari 和「照片」里点开系统的分享面板选 Hare，那时扩展跑在自己的进程里。

## 6. 用 AltStore 装到 iPhone

不需要付费的开发者账号。下面按 [AltStore Classic 的文档](https://faq.altstore.io/altstore-classic/your-altstore)和它的源码写（2026-12 查），还没有在真 iPhone 上走过一遍。
要用的是 AltStore **Classic**；AltStore PAL 只装经 Apple 公证的 app，装不了这个 ipa。

1. 在电脑上装 AltServer，用它把 AltStore 装到 iPhone：[macOS](https://faq.altstore.io/altstore-classic/how-to-install-altstore-macos)、
   [Windows](https://faq.altstore.io/altstore-classic/how-to-install-altstore-windows)。其中要在 iPhone 上信任自己的 Apple ID，并打开「开发者模式」。
2. 从 `Mobile` 工作流的运行页面下载 `Hare-ios-unsigned`（要登录 GitHub），解压出 `Hare-unsigned.ipa`，传到 iPhone 的「文件」里。
3. iPhone 和开着 AltServer 的电脑连同一个 Wi-Fi，或用数据线连着。打开 AltStore 的「My Apps」，点左上角的 +，选这个 ipa。
4. AltStore 问要不要去掉 app 的扩展时，选「**Keep App Extensions**」。去掉也能装，但别的 app 的分享面板里就没有 Hare 了。

免费 Apple ID 的限制：

- **7 天到期**，到期后打不开。AltStore 会在后台续签，也可以点「Refresh All」；两种都要能连上 AltServer，所以让它在电脑上一直开着。
- 同时最多装 3 个这样的 app，AltStore 自己也算一个，分享扩展不算。
- 每个 App ID 占一周的名额，最多 10 个。Hare 占两个：app 和分享扩展各一个。

更新时用同一个 Apple ID 再装一次新的 ipa，服务器和登录都还在。删掉 app 再装，要重新添加服务器和登录。

用别的办法重签也行，但要给 app 和分享扩展开通同一个 App Group；没有的话 app 照常用，分享时会说明存不下。

## 7. 依赖版本

Android 的版本都在 `packages/android/gradle/libs.versions.toml`。几条不明显的约束：

- AGP 9 自己编译 Kotlin，不要再加 `org.jetbrains.kotlin.android` 插件；Kotlin 版本由根 `build.gradle.kts` 的 classpath 决定。
- Compose 1.13.1 要求 `compileSdk` 至少 37.1。
- `targetSdk` 停在 36：37 起访问本地网络要运行时权限，官方定义对 100.64.0.0/10 的说法前后不一，要先在真机上测过。

iOS 没有第三方运行库。XcodeGen 的版本和 sha256 写在 `mobile.yml` 里。

## 8. 待实现

- Android：
  - 服务器列表、扫码和 `hare://add` 添加、换入口、省略协议时自动尝试 https、连非 tailnet 的明文地址前先确认。
  - 主框架导航规则：站外链接和 `/preview` 交给系统浏览器；跟随跳转后绑定最终来源。
  - 处理页面发来的消息：登录票存进系统的安全存储、剪贴板、返回键、切换服务器、状态栏颜色。
  - 选图和拍照、后台通知、分享进来、网页进程崩溃后恢复、签名的正式包。
- iOS：通知（含 `notifications.open`）、`hare://open` 链接、签名的正式包。
- 真机验收，模拟器证明不了的：
  - 两端都要：Wi-Fi 与蜂窝切换时的 Tailscale、中文输入法（含直连模式）、耗电、飞书登录。
  - Android：国产系统锁屏过夜。
  - iPhone 安装：照第 6 节用 AltStore 装一遍，分享能用（组名被 AltStore 改过），7 天内自动续签，更新后仍是登录状态。
  - iPhone 分享：从「照片」一次分享多张大图（系统会不会因为内存结束扩展）、「照片」里的实况照片和 HEIC、截屏后的编辑界面、微信和备忘录里的文字、
    从 Hare 里打开的 Safari 页面分享。
  - iPhone 其他：扫码；在 `/m` 终端点图片按钮再选「拍照」；长按图片存进相册；锁屏过夜后打开能接上；iOS 17 和 18（CI 的模拟器只有 iOS 26）。
