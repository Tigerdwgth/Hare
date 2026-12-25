import AppKit
import SwiftUI
import Testing
import HareMenuCore
@testable import HareMenuBar

/// 设了 HARE_RENDER_DIR 就把岛的真实界面画成 PNG（2 倍），给人看对齐、截断和对比度。窗口从不上屏。
/// 截图不带图层滤镜，标题里个别图标（macwindow、line.3.horizontal）的灰色靠滤镜上色，在图里是纯白，屏幕上是灰的。
@MainActor
@Suite(.enabled(if: ProcessInfo.processInfo.environment["HARE_RENDER_DIR"] != nil), .serialized)
struct IslandRenderTests {
  private static let laptop = IslandScreen(id: "A", name: "Built-in Retina Display", frame: CGRect(x: 0, y: 0, width: 1710, height: 1112),
                                           isBuiltin: true, isMain: true, notch: CGSize(width: 189, height: 33), menuBarHeight: 34)
  private static let external = IslandScreen(id: "B", name: "Studio Display", frame: CGRect(x: 0, y: 0, width: 1920, height: 1080),
                                             isBuiltin: false, isMain: false, notch: nil, menuBarHeight: 24)

  @Test func renderEveryState() throws {
    _ = OffscreenApplication.shared
    let folder = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HARE_RENDER_DIR"]!)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let suite = "com.hare.menubar.render-\(UUID().uuidString)"
    let settings = IslandSettings(defaults: UserDefaults(suiteName: suite)!)
    defer { UserDefaults.standard.removePersistentDomain(forName: suite) }

    for (language, only) in [("zh-Hans", nil), ("en", ["opened-list", "menu", "logged-out"])] as [(String, [String]?)] {
      let words = try MenuWords(language)
      defer { words.remove() }
      try MenuText.$bundle.withValue(words.bundle) {
        for screen in [Self.laptop, Self.external] {
          for (name, state) in states() where only?.contains(name) ?? true {
            let model = IslandModel(state: state, geometry: IslandGeometry(screen: screen), settings: settings)
            model.server = "https://relay.example.com/"
            model.screens = [Self.laptop, Self.external]
            model.isAdmin = name == "opened-empty"
            model.showsLamp = !name.hasPrefix("closed-trouble")
            model.activity = state.activity(lampHidden: !model.showsLamp)
            model.shape = model.geometry.shape(of: state, activity: model.activity)
            let file = "\(name)-\(screen.notch == nil ? "pill" : "notch")-\(language).png"
            try draw(desktops(model), size: CGSize(width: 1160, height: 372), to: folder.appendingPathComponent(file))
          }
        }
        // 要滚动才看得到的部分，按原高度画出来；最右边是菜单在岛里放不下时的样子
        let mixed = IslandModel(state: states().first { $0.0 == "opened-list" }!.1, geometry: IslandGeometry(screen: Self.laptop), settings: settings)
        mixed.screens = [Self.laptop, Self.external]
        mixed.chosenScreen = (id: "C", name: "Projector")
        let whole = HStack(alignment: .top, spacing: 24) {
          IslandListView(model: mixed).frame(width: 456, height: 620)
          IslandMenuView(model: mixed, isPickingScreen: true).frame(width: 456, height: 620)
          IslandMenuView(model: mixed, isPickingScreen: true).frame(width: 456, height: 275)
        }
        .padding(12).background(.black).environment(\.colorScheme, .dark)
        try draw(whole, size: CGSize(width: 1440, height: 644), to: folder.appendingPathComponent("whole-\(language).png"))
      }
    }
  }

  /// 每种状态都由 relay 的消息一步步走出来
  private func states() -> [(String, IslandState)] {
    let now = Date()
    func ago(_ minutes: Double) -> Double { (now.timeIntervalSince1970 - minutes * 60) * 1000 }
    func row(_ name: String, _ phase: SessionPhase, _ minutes: Double, tool: String = "claude", done: String? = nil, unread: Bool = false) -> ActiveSession {
      ActiveSession(sessionId: name, tool: tool, statusPhase: phase, statusAt: ago(minutes), completionId: done, completionUnread: unread,
                    createdAt: -minutes)
    }
    func connected(_ steps: [[(String, [ActiveSession])]]) -> IslandState {
      var tracker = SessionTracker(config: .defaults)
      var state = IslandState(link: .connected)
      func receive(_ message: RelayMessage) {
        tracker.apply(message)
        _ = state.received(message, sessions: tracker.sessions, now: now)
      }
      receive(.whoami(username: "alice", role: "admin", publicHttpsOrigin: nil))
      for (machine, sessions) in steps.joined() { receive(.activeSessions(machineId: machine, sessions: sessions)) }
      return state
    }
    func opened(_ state: IslandState, page: IslandPanel.Page = .list) -> IslandState {
      var state = state
      state.open(now: now)
      state.show(page)
      return state
    }
    func link(_ link: IslandLink) -> IslandState {
      var state = IslandState(link: .connecting)
      state.linkChanged(link)
      return state
    }
    func hovered(_ state: IslandState) -> IslandState {
      var state = state
      state.pointer(at: .zero, inside: true, now: now)
      return state
    }

    let mixed = connected([[
      ("workbox", [
        row("修复结算页面在窄屏手机上按钮被键盘挡住的问题并补上回归测试", .permission, 3),
        row("api-gateway", .done, 26, tool: "codex", done: "a", unread: true),
        row("docs", .working, 0.3), row("notes", .done, 60 * 30, done: "b"), row("scratch", .idle, 60 * 24 * 6),
        row("登录流程重构", .working, 12, tool: "opencode"),
      ]),
      ("gpubox1.example.ts.net", [
        row("train-vision-encoder-with-a-very-long-experiment-name-lr3e-4-bs256", .question, 41, tool: "codex"),
        row("评测脚本", .done, 4, done: "c", unread: true), row("main", .working, 95), row("data-clean", .done, 60 * 5, done: "d"),
      ]),
      ("laptop-a", [row("main", .idle, 0), row("release-notes", .done, 60 * 50, tool: "codex", done: "e")]),
    ]])
    let busy = connected([[("workbox", (0..<3).map { row("s\($0)", .working, 5) })]])
    let one = connected([[("workbox", [row("api", .working, 5)])]])
    let waiting = connected([[("workbox", [row("a", .permission, 1), row("b", .question, 2), row("c", .working, 2)])]])
    let finished = connected([[("workbox", [row("a", .working, 3), row("b", .working, 3)])],
                              [("workbox", [row("a", .done, 0, done: "x", unread: true), row("b", .working, 3)])]])
    let many = connected([[("workbox", (0..<12).map { row("p\($0)", .permission, 3) } + (0..<14).map { row("s\($0)", .working, 5) })]])
    return [
      ("closed-idle", hovered(connected([[("workbox", [row("a", .idle, 5)])]]))),
      ("closed-working-one", one), ("closed-working", busy), ("closed-waiting", waiting), ("closed-many", many),
      ("closed-finished", finished),
      ("closed-trouble-link", link(.disconnected(reason: ""))), ("closed-trouble-login", link(.loggedOut)),
      ("opened-list", opened(mixed)), ("opened-short", opened(waiting)), ("opened-empty", opened(connected([]))), ("opened-empty-user", opened(connected([]))),
      ("connecting", opened(link(.connecting))),
      ("disconnected", opened(link(.disconnected(reason: "无法连接到服务器，请检查服务器地址和网络。")))),
      ("logged-out", opened(link(.loggedOut))), ("menu", opened(mixed, page: .menu)),
    ]
  }

  private func desktops(_ model: IslandModel) -> some View {
    HStack(spacing: 0) {
      desktop(model, colors: [0xDCE9F5, 0xF6E3D3], menuBar: .white.opacity(0.55), ink: .black)
      desktop(model, colors: [0x1B2440, 0x3A2140], menuBar: .black.opacity(0.25), ink: .white)
    }
  }

  private func draw(_ view: some View, size: CGSize, to file: URL) throws {
    let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: true)
    let host = NSHostingView(rootView: view.environment(\.displayScale, 2))
    window.contentView = host
    host.layoutSubtreeIfNeeded()
    RunLoop.main.run(until: Date() + 0.1)
    let image = try #require(NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: Int(size.width) * 2, pixelsHigh: Int(size.height) * 2, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
    image.size = size
    host.cacheDisplay(in: host.bounds, to: image)
    try #require(image.representation(using: .png, properties: [:])).write(to: file)
  }

  /// 桌面和菜单栏：看得出岛的边缘，也看得出挡住了多少菜单
  private func desktop(_ model: IslandModel, colors: [UInt32], menuBar: Color, ink: Color) -> some View {
    ZStack(alignment: .top) {
      LinearGradient(colors: colors.map { Color(nsColor: NSColor(hex: $0)) }, startPoint: .topLeading, endPoint: .bottomTrailing)
      HStack {
        Text(verbatim: "Finder  File  Edit  View  Go")
        Spacer()
        Text(verbatim: "Thu 24 Dec  9:41")
      }
      .font(.system(size: 13)).foregroundStyle(ink.opacity(0.85)).padding(.horizontal, 12)
      .frame(height: model.geometry.barHeight).background(menuBar)
      IslandView(model: model)
    }
    .frame(width: 580)
    .clipped()
  }
}
