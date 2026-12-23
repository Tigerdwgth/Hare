# iOS / Android 客户端

两个薄的原生 app：界面就是 relay 上的手机版网页 `/m`，在系统 WebView 里打开。界面只有一份，换界面不用发新 app，页面和 relay 也不会错版本。
原生侧只做网页做不到的事。

**现在是第一阶段**：两端的工程、桥和 CI 已经就位，能连服务器、登录、使用 `/m`。还不能替代浏览器长期使用，缺的部分见「待实现」。
还没有正式安装包，CI 产物只供开发测试。

## 1. 现在能做什么

- 填服务器地址，打开 `<地址>/m`，用网页现有的登录页登录。地址开头要写明 `http://` 或 `https://`，下次打开时自动填好。
- 打不开时显示原因，可以重试或换一个地址；还在连的时候也能直接换。
- 界面有中英文，跟随系统语言。
- Android 系统 WebView 低于 120，或缺少安全的消息接口时，停在「请更新 Android System WebView」。
- iOS 上页面固定原始大小，不能双指放大：不固定的话，选完语言、用户名框自动得到焦点时，WebKit 会把整页放大 5 倍（iOS 26.5 模拟器实测）。

要求 iOS 17 或 Android 10（API 29）以上。

登录票目前由网页自己存在 WebView 的 localStorage 里，和浏览器一样。

## 2. 目录

| 位置 | 内容 |
|---|---|
| `packages/ios` | XcodeGen 工程（`project.yml`）、app、单元测试与界面测试。`Hare.xcodeproj` 由 `./generate.sh` 生成，不进仓库 |
| `packages/android` | Gradle 工程，单模块 `app/` |
| `packages/mobile-contract/bridge-v1.json` | 桥的消息名、字段和样例，两端的测试都读它 |
| `packages/mobile-e2e/serve.mts` | 起一套真 relay、真 daemon 和一个真 zmx 会话给界面测试连；`page/` 是两端测试共用的页面脚本 |
| `.github/workflows/mobile.yml` | 编译、测试、产物 |

应用标识每个平台只写一处，自己编译时改这一行：iOS 在 `packages/ios/Config/App.xcconfig` 的 `HARE_BUNDLE_ID`，Android 在
`packages/android/gradle.properties` 的 `hare.applicationId`。debug 包自动加 `.debug`，能和正式包同时装。

版本号取根 `package.json`，构建号是「主×10000 + 次×100 + 修订」。

## 3. 桥

页面经 `hareNative` 给 app 发消息，请求和应答都是 JSON 文本：

- Android：`hareNative.postMessage(text)`，应答从 `hareNative.onmessage` 来。
- iOS：`webkit.messageHandlers.hareNative.postMessage(text)`，返回 Promise。

app 现在只回答 `hello`（平台、版本、支持的能力），别的消息一律回 `unsupported`。`/m` 还没有接桥，目前只有测试在用。

**只有绑定来源的主框架拿得到应答**，来源按协议、主机、端口逐项比较：

| 谁在问 | iOS | Android |
|---|---|---|
| 绑定来源的主框架 | 应答 | 应答 |
| 别的来源（换个端口也算），整页或 iframe | 拒绝 | 没有这个对象 |
| `/preview` 下的项目网页，整页或 iframe | 拒绝 | 没有这个对象 |
| 同来源的 iframe，包括 `srcdoc` | 拒绝 | 不回应 |

`/preview` 的网页和 relay 是同一个主机和端口，靠响应头里的 `CSP: sandbox` 落在不透明来源上，所以对不上。

## 4. 明文 http

很多 relay 在 tailnet 里用 `http://100.x.y.z`。

- iOS 只开 `NSAllowsArbitraryLoadsInWebContent`：网页内容可以走 http 和 ws，app 自己的请求仍受 ATS 限制。测试里有一条专门核对后半句。
- Android 在 `network_security_config.xml` 放行明文。

## 5. 编译与测试

本机不需要装 Xcode 或 Android SDK，推分支后看 `Mobile` 工作流，产物在运行页面下载：

| 产物 | 是什么 |
|---|---|
| `Hare-android-debug` | debug APK。每次构建的签名可能不同，更新前要先卸载旧的 |
| `Hare-ios-simulator` | 模拟器用的 `.app` |
| `Hare-ios-unsigned` | 没有签名的 ipa，要自己签名后才能装 |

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
cd packages/ios && TEST_RUNNER_HARE_E2E="$(cat /tmp/hare-e2e.json)" xcodebuild test -project Hare.xcodeproj -scheme Hare \
  -destination 'platform=iOS Simulator,name=iPhone 17'

kill "$(cat /tmp/hare-e2e.json.pid)"   # 用完结束服务端，它会删掉自己的临时目录
```

服务端的端口由系统分配，数据都在临时目录里，不碰本机正在用的 Hare。

## 6. 依赖版本

Android 的版本都在 `packages/android/gradle/libs.versions.toml`。几条不明显的约束：

- AGP 9 自己编译 Kotlin，不要再加 `org.jetbrains.kotlin.android` 插件；Kotlin 版本由根 `build.gradle.kts` 的 classpath 决定。
- Compose 1.13.1 要求 `compileSdk` 至少 37.1。
- `targetSdk` 停在 36：37 起访问本地网络要运行时权限，官方定义对 100.64.0.0/10 的说法前后不一，要先在真机上测过。

iOS 没有第三方运行库。XcodeGen 的版本和 sha256 写在 `mobile.yml` 里。

## 7. 待实现

- 服务器列表、扫码和 `hare://add` 添加、换入口、省略协议时自动尝试 https、连非 tailnet 的明文地址前先确认。
- 主框架导航规则：站外链接和 `/preview` 交给系统浏览器；跟随跳转后绑定最终来源。
- `/m` 接桥：登录票存进系统的安全存储、剪贴板、返回键、切换服务器。
- Android：选图和拍照、后台通知、分享进来、网页进程崩溃后恢复、签名的正式包。
- iOS：左缘返回、侧载说明、分享扩展、通知。
- 真机验收：国产系统锁屏过夜、耗电、Wi-Fi 与蜂窝切换、中文输入法、iOS 上点密码框时软键盘是否弹出（模拟器里没出现）、iOS 17 / 18（CI 的模拟器只有 iOS 26）。
