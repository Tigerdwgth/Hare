// swift-tools-version:6.0
// Hare 菜单栏状态灯（macOS）。
//   HareTicketStore     钥匙串里的登录票，iOS app（packages/ios）也用它
//   HareMenuCore        纯逻辑 + 网络：协议解码、灯色状态机、归属过滤、relay 连接、登录续期
//   HareMenuBar         AppKit 菜单栏应用（install.sh 把它包成 HareMenuBar.app）
//   hare-menubar-probe  命令行 harness：同一套核心连真 relay，把灯的状态逐行打成 JSON（端到端测试用）
import PackageDescription

let package = Package(
  name: "HareMenuBar",
  platforms: [.macOS(.v13), .iOS(.v17)],
  products: [
    .library(name: "HareTicketStore", targets: ["HareTicketStore"]),
    .executable(name: "HareMenuBar", targets: ["HareMenuBar"]),
    .executable(name: "hare-menubar-probe", targets: ["hare-menubar-probe"]),
  ],
  targets: [
    .target(name: "HareTicketStore"),
    .target(name: "HareMenuCore", dependencies: ["HareTicketStore"]),
    .executableTarget(name: "HareMenuBar", dependencies: ["HareMenuCore", "HareTicketStore"]),
    .executableTarget(name: "hare-menubar-probe", dependencies: ["HareMenuCore", "HareTicketStore"]),
    .testTarget(name: "HareTicketStoreTests", dependencies: ["HareTicketStore"]),
    .testTarget(name: "HareMenuCoreTests", dependencies: ["HareMenuCore", "HareTicketStore"]),
    .testTarget(name: "HareMenuBarTests", dependencies: ["HareMenuBar"]),
  ]
)
