// swift-tools-version:6.0
// Hare 菜单栏状态灯（macOS）。
//   HareMenuCore        纯逻辑 + 网络：协议解码、灯色状态机、归属过滤、relay 连接、登录续期、钥匙串
//   HareMenuBar         AppKit 菜单栏应用（install.sh 把它包成 HareMenuBar.app）
//   hare-menubar-probe  命令行 harness：同一套核心连真 relay，把灯的状态逐行打成 JSON（端到端测试用）
import PackageDescription

let package = Package(
  name: "HareMenuBar",
  platforms: [.macOS(.v13)],
  products: [
    .executable(name: "HareMenuBar", targets: ["HareMenuBar"]),
    .executable(name: "hare-menubar-probe", targets: ["hare-menubar-probe"]),
  ],
  targets: [
    .target(name: "HareMenuCore"),
    .executableTarget(name: "HareMenuBar", dependencies: ["HareMenuCore"]),
    .executableTarget(name: "hare-menubar-probe", dependencies: ["HareMenuCore"]),
    .testTarget(name: "HareMenuCoreTests", dependencies: ["HareMenuCore"]),
    .testTarget(name: "HareMenuBarTests", dependencies: ["HareMenuBar"]),
  ]
)
