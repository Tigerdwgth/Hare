# iOS / Android 客户端

两个薄的原生 app：界面就是 relay 上的手机版网页 `/m`，在系统 WebView 里打开。界面只有一份，换界面不用发新 app，页面和 relay 也不会错版本。
原生侧只做网页做不到的事。

两端的登录、会话、多台服务器和分享都做完了；后台通知只有 Android 有。Android 在一台小米 17 Pro Max 上试过主要功能，iOS 还没在真机上验收过。缺的部分见「待实现」。
还没有正式安装包，CI 产物只供开发测试；iPhone 上可以用 AltStore 装，见第 6 节。

要求 iOS 17 或 Android 10（API 29）以上。界面有中英文，跟随系统语言。

## 1. 现在能做什么

### Android

- **添加服务器**：手输、扫码（电脑上「设置」里的二维码）或点 `hare://add?url=…` 链接。扫码和链接只填表，点「连接」才去连。
  填进去的是实际要查的主机名，不带路径；用形近字母冒充的域名会显示成 `xn--…`。
  - 不写协议时先试 https，再试 http。证书有问题（自签、过期、名字不对）时停下来写明是哪一种，不能跳过，也不改用 http。自己签发的证书目前不能用。
    已经添加的服务器换了这样的证书时也不打开，出错页照样列出其他入口和「切换服务器」。
  - 服务器让 app 转到别的地址时，先显示那个地址，同意后才用它，之后记住的也是它。已经登录过的服务器转走时，会写明登录信息将马上发到新地址。
  - 明文 http 只对 Tailscale 地址（100.64.0.0/10、fd7a:115c:a1e0::/48、`*.ts.net`）直接放行，其余先提醒「途中的人能看到你的密码」。
    `http://workbox:3000` 这样的短名字看不出是不是 tailnet，也会提醒一次。
- **登录一次就行**：登录票用系统密钥库里的密钥加密（AES-GCM）后存在 app 私有目录，不进备份，也不留在网页的存储里。密钥丢了就重新登录；
  系统密钥库只是暂时出错时，票和密钥都不动：网页说明出了什么问题，后台通知过一会儿再读。
- **几个入口算一台服务器**：在另一个入口用同一个账号登录后，app 列出两边的完整地址，问是不是同一台。点「合并」才合成一条，从此共用一份登录信息；
  点「分开保留」就一直分开，要改主意得移除其中一条再加一次。必须问，是因为服务器的编号谁都可以照抄。当前入口打不开时，出错页列出其他入口，点一下才换，
  接着打开刚才的会话。app 不会自己换入口，也不会自己从 https 退到 http。其他打开着的标签由网页按网址各存各的，不带过去。
- **切换服务器**：网页「设置 → 账号」里有按钮；还没登录、或服务器太旧时，app 在网页上方留一条自己的。列表里可以改名和移除，移除时一并删掉登录票。
  旧版 relay 的登录信息在网页自己的存储里，移除前要先在网页里退出登录；移除最后一台时网页存储会全部清空。
- **后台通知**：会话等你确认、等你回答、做完了，手机会提醒，默认关着，见下面「Android 的后台通知」。
- **分享进来**：在别的 app 里把文字或图片（可以多张）分享给 Hare，到网页里挑一个会话：文字进输入框，图片传到开发机、在输入框上面成为卡片，都不替你按回车。
  内容交给当前打开的那台服务器；没登录、或还没挑会话就关掉了 app，下次打开网页会再问，最多留一天。一次最多 200 MB，单个文件超过 20 MB 的不传，只说明。
- **`hare://open?server=…&open=<机器>::<会话>`** 打开手机上已有的服务器和会话，`server` 是 relay 的 `serverId`。手机上没有这台服务器就只提示一句，不会添加。
- **链接**：站外链接、项目网页（`/preview`）和新窗口在浏览器标签里打开，邮件和电话链接交给对应的 app。只有飞书登录留在 app 里，因为它靠网页的 cookie；
  按返回键回到 Hare。用别家单点登录的服务器暂不支持。
- **返回键**先关网页里最上面的一层，没有可关的才退到后台。
- **网页的提示框、确认框和输入框**由 app 显示。问的不是 relay 自己的页面时，标题写明是哪个地址在问。
- **选图**可以拍照、用系统相册或选文件。
- 平板接着实体键盘时，打开 app 就能打字，不用先碰一下屏幕。
- 网页进程崩溃或被系统回收后自动重开，回到刚才的会话；还没打开又崩一次就停下来说明。
- 10 秒没有和 app 接上话的服务器（旧版 relay，或根本不是 Hare）会先问要不要继续。继续用时由网页自己保存登录信息。
- 系统 WebView 低于 120，或缺少安全的消息接口时，停在「请更新 Android System WebView」。

### Android 的后台通知

在网页「设置 → 通知」里点「打开 app 的通知设置」，或在服务器列表里点「通知」，按服务器分别打开。要哪几种提醒仍在网页上选，那是跟着账号走的。

- 不经过 Google 或任何推送厂商：打开后，一个前台服务为每台服务器保持一条连接（协议见 [notifications.md](notifications.md) 第 7 节），所以有一条常驻通知。
  全部关掉，服务就结束。
- **点通知**打开那台服务器的那个会话。正在屏幕上看的会话不提醒；平板[左右分屏](split-view.md#7-平板)时只算当前那一半的，它被盖住时算另一半的。同时来好几条时合成一组，只响一声，用的是新来的里面最紧急、又没被你关掉声音的那一种的设置。
- 声音、振动、锁屏显示在系统设置里按种类分开设：等你确认、等你回答、已完成、连接状态。
- **等着的会话很多时**，不是每个都有自己的通知：一个 app 的通知超过上限（Android 10 是 25 条），多出来的系统直接丢掉，也不告诉 app。
  所以每台服务器分到同样多的位置（只开一台时 10 条，两台各 6 条，三台各 4 条，更多时更少），一台占不了别台的。位置先给最紧急的，再给最新的，
  更紧急的来了就换下不那么紧急的；其余的只算在那一组的汇总里，新来的由汇总出声。前面的处理掉了，它们再补上来，没有声音。划掉或点开汇总，算全部处理过。
- **接连来提醒时**，后一次可能晚一两秒：系统嫌一个 app 发得太快（每秒超过 5 条）时，会直接丢掉对已有通知的改动，也不告诉 app。
  所以 app 隔够时间再改，改完核对系统里显示的是不是新的，被丢了就再发一次，那一次约晚五秒，仍只响一声。
  另外，Android 16 默认会把短时间里接连来的通知调轻，甚至不出声，通知照样显示；这是手机自己的设置，可以在系统的通知设置里关掉，app 改不了。
- **断线**：换了网络，或连不上正等着重试时又有网了，马上重连（开着 Tailscale 也一样：app 另外看着 VPN 下面的真实网络），relay 重启过几秒重连，其余从 2 秒起逐次加倍、最长 10 分钟。几个入口轮着试，只试你确认过的地址，不会从 https 退到 http。
  VPN 下换网时连接多半还活着，app 不主动断开；万一其实已经死了，最久约 5 分钟后发现（心跳间隔加一分钟）。手机休眠时协程的计时会停，另有闹钟（`setAndAllowWhileIdle`）顶上。
- **手机重启、app 更新后**自己恢复，不用打开 app。在系统设置里「强行停止」过的，要再打开一次 app。
- **被系统撤掉的通知会回来**：手机重启、app 更新、强行停止、在系统设置里关掉通知又打开之后，还在等你的会话重新显示，没有声音，关着的时候来的也在内。
  你划掉或点开过的、当时就没提醒的（刚打开通知时的旧消息、正在看的会话）不会冒出来。
- 手机存储满了、记不下提醒过什么时，通知照常；app 重启后可能把已经提醒过的再响一次。添加过的服务器照样能打开和切换；
  合并、改名、移除、开关通知这些存不下时会提示「没有存上」，服务器列表不变；移除时登录票可能已经删掉，再移除一次就行。
- **登录**：很久不打开 app 时服务自己续期（剩不到 20 天就换新票），所以通知不会因为没打开 app 而停。退出登录立刻断开，已经显示的通知一起撤掉。
  在别处改了密码，通知里会提示重新登录。
- 通知设置页另有：通知权限、省电白名单、上次联系时间、「发一条试试」（走通知正在用的那个入口），以及小米、华为 / 荣耀、OPPO / 一加 / 真我、vivo、三星、魅族各自要打开的开关。
  这些厂商开关的说明来自公开资料，没有在这些手机上核对过；菜单名随系统版本变，找不到时在系统设置里搜。
- 服务器太旧（`whoami.features` 里没有 `notify-stream/1`）时开关是灰的。

代码：`AlertRecord` 是提醒规则、`RetryPlan` 是重连间隔，两个都不碰 Android，有单元测试；`NotificationLink` 是一台服务器的连接，`NotificationService` 管着它们，`Notices` 画通知，`Shade` 把通知交给系统并核对有没有显示出来（间隔由 `PostPace` 算，不碰 Android，有单元测试）。

### iOS

- **第一次打开**先说明 Hare 是什么、要自己先装一台服务器，「怎样装服务器」指到官网的「快速开始」。「连接」下面写着输入的内容会到哪里。
  最后两行是「帮助与联系」和「隐私政策」，服务器列表的最后也有。
- **添加服务器**：手输、扫码（电脑上「设置」里的二维码）或点 `hare://add?url=…` 链接。扫码和链接只填表，点「连接」才去连。系统不支持扫码的设备上没有扫码按钮；没给相机权限时说明到哪里打开；「屏幕使用时间」不让用相机时（扫到一半才禁掉也算），说明现在用不了，改为手输。
  填进去的是实际要连的主机名，不带路径。
  - 不写协议时先试 https，再试 http。证书不受信任时停下来说明，不改用 http。自己签发的证书目前不能用。
  - 服务器让 app 转到别的地址时，先显示那个地址，同意后才用它，之后记住的也是它。已经登录过的服务器转走时，会写明登录信息将马上发到新地址。
  - 明文 http 只对 Tailscale 地址（100.64.0.0/10、fd7a:115c:a1e0::/48、`*.ts.net`）直接放行，其余先提醒「途中的人能看到你的密码」。
    `http://workbox:3000` 这样的短名字看不出是不是 tailnet，也会提醒一次。
- **登录一次就行**：登录票存在系统钥匙串里，只有这台设备读得到，不进 iCloud，也不能从备份恢复到别的设备；网页的存储里没有。删掉 app 再装，要重新登录。
- **不能建账号**：没有「注册」和「添加用户」，账号由管理员在浏览器或 Android app 里添加（原因见第 7 节）。
- **几个入口算一台服务器**：在另一个入口用同一个账号登录后，app 列出两边的完整地址，问是不是同一台。点「合并」才合成一条，从此共用一份登录信息；
  点「分开保留」就一直分开，要改主意得移除其中一条再加一次。必须问，是因为服务器的编号谁都可以照抄。当前入口打不开时，出错页列出其他入口，点一下才换，
  接着打开刚才的会话。app 不会自己换入口，也不会自己从 https 退到 http。其他打开着的标签由网页按网址各存各的，不带过去。
- **切换服务器**：网页「设置 → 账号」里有按钮；还没登录、或服务器太旧时，app 在网页上方留一条自己的。列表里可以改名和移除。
  每台服务器的网页存储彼此分开，移除时连同登录票一起删掉。
- **链接**：站外链接、项目网页（`/preview`）和新窗口在 app 内的 Safari 页面里打开，邮件和电话链接交给系统。只有飞书登录留在网页里，因为它靠网页的 cookie；
  上方那条里有「回到 Hare」。用别家单点登录的服务器暂不支持。
- **从屏幕左缘向右划**关掉网页里最上面的一层，没有可关的就什么也不做。
- 切走再回来、换网络、relay 重启后自动接上；网页进程被系统回收或崩溃后自动重开，回到刚才的会话，还没打开又崩一次就停下来说明。
  系统在后台结束了 app，再打开也回到原来的位置。
- **分享进来**：在别的 app 的分享面板里选 Hare，把文字、链接或图片存下，可以一次好几样。存好后自己打开 Hare（系统不许分享面板打开 app），
  在网页里挑一个会话：文字和链接进输入框，图片传到开发机、在输入框上面成为卡片，都不替你按回车。
  - 内容交给当前打开的那台服务器。还没登录、没挑会话就关掉了 app，下次打开会再问，最多留一天。还没加过服务器时，添加服务器那一页会说明分享的内容还在。
  - 一次最多 200 MB；单个文件超过 20 MB 的不传，只说明。文本文件按文件传，不进输入框。
- 状态栏的字色和键盘跟着网页的深浅色走。
- 「设置 → 通知」里的提示音不用先点一下屏幕就能响。app 要在前面，它没有后台运行。
- iPad 上把 app 缩成窗口时，网页的顶栏排在系统的窗口按钮下面，app 自己的顶栏排在它们右边。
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
| `packages/mobile-e2e/store.mts` | 拍商店截图用的服务端：两台开发机、一个编出来的项目，内容在 `store-samples.mts` |
| `.github/workflows/mobile.yml` | 编译、测试、产物 |

应用标识每个平台只写一处，自己编译时改这一行：iOS 在 `packages/ios/Config/App.xcconfig` 的 `HARE_BUNDLE_ID`（分享扩展和 App Group 的名字由它得出），Android 在
`packages/android/gradle.properties` 的 `hare.applicationId`。debug 包自动加 `.debug`，能和正式包同时装。

版本号取根 `package.json`，构建号是「主×10000 + 次×100 + 修订」。要上传到 App Store Connect 的 iOS 包用 `HARE_UPLOAD=1 packages/ios/generate.sh` 生成工程，构建号后面接上日期和时间（UTC），
例如 `40300.261231.930`：同一个版本再传一次时，[构建号必须更大](https://developer.apple.com/library/archive/technotes/tn2420/_index.html)。

## 3. 桥

页面经 `hareNative` 给 app 发消息，请求和应答都是 JSON 文本：

- Android：`hareNative.postMessage(text)`，应答从 `hareNative.onmessage` 来。
- iOS：`webkit.messageHandlers.hareNative.postMessage(text)`，返回 Promise。

页面这一侧（`packages/server/frontend/src/native/`）已经全部接好，浏览器里没有桥，行为不变。Android 处理全部消息；iOS 处理除 `notifications.open` 以外的全部消息，没处理的回 `unsupported`。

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
  和「打开 app 的通知设置」（`notifications.open`）两个按钮出不出现；没有后者时通知设置里不提这台设备。`clipboard.write`、`clipboard.read` 也要写进来：
  没写的那一样页面用浏览器自己的办法，因为浏览器只在点按的那一刻允许复制，不能先问 app 再退回来。其余消息照发，回 `unsupported` 不影响使用。
  请求里的 `capabilities` 是页面会处理的事件：`back`、`network`、`share`、`edges`。
- **登录票**：登录和每次续期发 `ticket.set`（只收能放进 `Authorization: Bearer` 的字符，不超过 4096 个，否则回 `invalid`），退出或登录被撤销发 `ticket.clear`。`clear` 只删与存着的那张相同的票；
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
- **省电**：页面隐藏满 60 秒、没有上传时断开 relay 连接和终端直连，再显示时马上连上。app 切到后台时要让页面变成 `hidden`，回来时变回 `visible`。按 Home 键时窗口先隐藏、系统稍后才通知 app 停下，页面在这中间就会报「没在看会话」；app 要看窗口还在不在屏幕上，不能把它当成用户离开了会话。

Android 收到的消息排成一队逐条处理，写完存储才应答，关掉页面时已经收到的也会写完。`hello` 就是新一页的开始：层数归零，事件从这时起发给它。
Chromium 会把连不上的 WebSocket 连同地址写进系统日志，而地址里有票，所以 app 不让网页的控制台输出进系统日志。
iOS 收到一条就在主线程上处理完（包括写钥匙串）才收下一条，所以不会乱序；只有读剪贴板例外，系统可能要先问用户。
关掉的页面再发来的消息不再理会。

### 分享

app 发 `share`，页面列出会话让用户挑一个，打开它的终端：文字放进输入框，文件和选的图片一样，传上去、在输入框上面成为卡片，都不替用户按回车。

- 文件由页面用 `share.read` 分块取：`index` 是 `items` 里的下标，`offset` 是解码后的字节数，每块最多 1 MiB，最后一块 `done` 为 `true`。
  超过 20 MB 的文件不取，只在面板里说明。
- 用户挑好或关掉面板后发 `share.done`，app 才能删它那份。在那之前，每次 `hello` 之后都要把没完的分享再发一遍；同一个 `id` 重复发没有关系。

Android 把别的 app 给的内容先拷进私有缓存，因为对方只允许 app 读一会儿。任何 app 都能发起分享，所以只收 `content:` 地址，不收 Hare 自己的：
否则别的 app 能让 Hare 把自己的私有文件交给网页。缓存里的文件按序号存，不用对方给的名字。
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
- Android 在 `network_security_config.xml` 放行明文（那里写不了地址段）。

哪些地址要先提醒，两端都由 app 里的 `ServerOrigin` 判断。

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
packages/android/device-tests.sh /tmp/hare-e2e.json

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

relay 的日志在 `/tmp/hare-e2e.json.log`，daemon 的在 `/tmp/hare-e2e.json.daemon.log`，结束后都留着。

服务端的端口由系统分配，数据都在临时目录里，不碰本机正在用的 Hare。它还带一个只给测试用的控制口（`serve.mts` 里的 `controlUrl`）：
重启 relay、关掉第二个入口、触发会话里的真 hook 让它等人或做完、列出开发机收到的文件。

Android 的测试代码就跑在 app 的进程里，杀掉 app 测试也没了。所以「杀进程后仍登录」分成两半，`device-tests.sh` 跑完前一半，强制停止 app，再跑后一半。
后台通知也有一段在 `device-tests.sh` 里跑，那时 app 的进程里没有测试代码（带着测试的 app 在后台受的限制比普通 app 少）：
退到桌面、强制进入 Doze、休眠时断线再连、更新 app、强行停止、收回通知权限再给、重启手机，每一步都等一个真的会话状态变成真的通知。
有一条测试会开一个真的 VPN（`androidTest` 里的 `SplitVpn`），证明断网再恢复时不等重连间隔走完。
脚本还会关掉模拟器的 Wi-Fi，改走模拟的移动网络：模拟器的 Wi-Fi 连宿主机时会变慢，还出现过没有应答的请求（原因和数字见脚本里的注释）。
测试失败时，`serve.mts` 的日志里有每个请求几点到、答没答完。
API 29 的系统镜像自带的 WebView 太旧，那里只测升级页、登录票的存储和不需要网页的通知服务。

iOS 的 `Tests` 跑在 app 的进程里，直接看网页的内容；终端的文字不在辅助功能树里，`UITests` 看不到，所以那边让命令写一个文件，再经 relay 的 `/preview` 读回来。
测试都从「刚装好」开始：debug 包认启动参数 `-fresh`，清掉服务器和登录票。模拟器设成深色时要另外传 `TEST_RUNNER_HARE_PHONE_IS_DARK=1`，
`testTheListOfServers` 用它核对 app 自己的界面是不是跟着变深。`WindowUITests` 只在 iPad 上跑：先把窗口拖小，再点系统窗口按钮旁边和下面的东西。
CI 有两个任务：iPhone 跑全部，iPad 跑 `WindowUITests` 和 `JourneyUITests`。iPhone 的跑完还会在模拟器的系统日志里找登录票。截图在产物 `ios-screenshots` 和 `ipad-screenshots` 里。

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

## 7. App Store 的规定

还没有上架，也没有提交过。下面这些已经做了，改到相关的地方时要保持住。条款号是 Apple 的 [App 审核指南](https://developer.apple.com/app-store/review/guidelines/)（2026-10-16 版）。

| 规定 | 怎么做的 |
|---|---|
| 5.1.1(v)：能建账号的 app 必须能在里面注销 | Hare 还没有注销，所以 iOS 版的界面里不给建账号的入口：登录页没有「注册」，管理员设置里没有「添加用户」；会打开 relay 电脑版页面的链接（文档的「新标签页」、飞书的「改用 HTTPS 打开」）也不给，它们会开在没有登录的 Safari 视图里，那里有「注册」。终端和文档内容里指到 relay 的链接不拦，点了仍会开在那里，但已经有账号的 relay 不收注册。页面看的是 `nativeApp.platform`，浏览器和 Android 不变 |
| 5.1.1(i)、1.5：隐私政策和联系方式要在 app 里容易找到 | 添加服务器和服务器列表两页的最后两行（`Website.swift`），指到官网的 `privacy.html`、`support.html`。数据流向有变就要改隐私政策，见 [website/README.md](../website/README.md) |
| 5.1.2(i)：内容会交给第三方 AI 的，要先说明并得到同意 | 「连接」下面那段话。它在所有发送之前，也管得到早就在跑的会话和分享进来的内容 |
| 2.1：界面里不能有没做完的东西 | iOS 版还不会发通知，通知设置里就不提这台设备；没有别的设备开着网页推送、也没配飞书群机器人时，不列「推哪几种」 |
| [隐私清单](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api)：用到名单里的接口要申报 | `Shared/PrivacyInfo.xcprivacy`，进 app 和分享扩展两个包。现在只有一条：读共用文件夹里文件的时间。`check-ipa.sh` 核对两边都在。新用 `UserDefaults`、磁盘剩余空间、开机时间这类接口，要在这里加上 |
| [加密申报](https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations) | `Info.plist` 里 `ITSAppUsesNonExemptEncryption` 是 `false`：只用系统自带的 TLS 和钥匙串。加进自己的加密代码时要重新判断 |

「怎样装服务器」必须指到用 `hare server init --admin` 的步骤：它同时建好第一个账号。`hare --server start` 起的 relay 要到网页上注册第一个账号，iOS 版里没有这个入口。

页面的改动随 relay 更新，不随 app 更新：连着旧 relay 时，上面靠页面做到的几条不成立。

### 商店截图

在 GitHub 的 Actions 里手动运行 `Store pictures`（`.github/workflows/store-pictures.yml`），图在产物 `store-pictures-*` 里：
英文、中文各一套，iPhone 1320×2868 和 1206×2622，iPad 2752×2064（横屏），没有透明通道。拍的是真 app 连着真 relay；
改内容改 `packages/mobile-e2e/store-samples.mts`，改拍哪几屏改 `packages/ios/UITests/StorePictures.swift`。
示例里不能出现真实的人名、机器名，也不能出现别家产品的名字和图标（5.2.1）：会话报给 relay 的 agent 名字因此不是任何一家，界面上就没有厂商图标。

## 8. 依赖版本

Android 的版本都在 `packages/android/gradle/libs.versions.toml`。几条不明显的约束：

- AGP 9 自己编译 Kotlin，不要再加 `org.jetbrains.kotlin.android` 插件；Kotlin 版本由根 `build.gradle.kts` 的 classpath 决定。
- Compose 1.13.1 要求 `compileSdk` 至少 37.1。
- `targetSdk` 停在 36：37 起访问本地网络要运行时权限，官方定义对 100.64.0.0/10 的说法前后不一，要先在真机上测过。

iOS 没有第三方运行库。XcodeGen 的版本和 sha256 写在 `mobile.yml` 里。

## 9. 待实现

- Android：签名的正式包和发布流程。
- iOS：通知（含 `notifications.open`）、`hare://open` 链接。
- 上架 App Store：用付费的开发者账号签名、归档和上传；给审核员用的演示服务器和账号；
  「帮助与联系」里除 GitHub issue 以外的联系方式。
- 真机验收，模拟器证明不了的：
  - 两端都要：Wi-Fi 与蜂窝切换时的 Tailscale、中文输入法的直连模式、耗电、飞书登录。
  - Android 通知：锁屏过夜后还收得到吗，几点收到的（小米、华为、OPPO、vivo 各一台，先不改设置，再按设置页说的改）；
    重启后锁屏没解过时要等解锁；真的响一声、振动、锁屏上显示什么；各家设置页里的开关叫什么、在哪。
  - Android 分享：从系统相册、微信、浏览器各分享一次（测试里的图片来自系统图库，但由 Hare 自己放进去，没经过别的 app 授权这一步）。
  - Android 其他：扫码、拍照、Android 10 至 15 配新版 WebView。
  - iPhone 安装：照第 6 节用 AltStore 装一遍，分享能用（组名被 AltStore 改过），7 天内自动续签，更新后仍是登录状态。
  - iPhone 分享：从「照片」一次分享多张大图（系统会不会因为内存结束扩展）、「照片」里的实况照片和 HEIC、截屏后的编辑界面、微信和备忘录里的文字、
    从 Hare 里打开的 Safari 页面分享。
  - iPhone 其他：扫码，再在「屏幕使用时间」里禁掉相机试一次；提示音，手机静音时也试一次；在 `/m` 终端点图片按钮再选「拍照」；长按图片存进相册；点密码框时软键盘是否弹出；锁屏过夜后打开能接上；iOS 17 和 18（CI 的模拟器只有 iOS 26）。
  - iPad：接着键盘时手指点开会话后打的第一个字（iPadOS 26 的模拟器上用真按键试过，进了输入框；27 还没试）；从主屏幕打开 app、一下没碰就打的字（模拟器上进不了网页，系统自己的输入框却收得到）；触控板（用真的鼠标事件在 Chrome 里按平板的屏幕、在 Mac 的 WebKit 里试过，iPad 上还没有）：点链接、拖着选、右键、指着会变亮；手写笔拖动是滚动。
- 两端以后再做的见 [roadmap.md](roadmap.md) 的「手机 App」一节。
