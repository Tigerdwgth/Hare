import XCTest
@testable import HareMenuCore

extension MenuBarConfig {
  /// 测试用的带排除规则的配置。默认配置不排除任何人，要测排除就显式给规则：
  /// 用户 robin 名下的不算我的；workbox 上 /Users/kai/robin 之下的无主会话不算我的。
  static let excludingRobin = MenuBarConfig(
    serverURL: MenuBarConfig.defaults.serverURL,
    excludeOwners: ["robin"],
    excludeCwdPrefixes: [CwdExclusion(machineId: "workbox", prefix: "/Users/kai/robin")],
    flashSeconds: MenuBarConfig.defaults.flashSeconds)
}

final class OwnershipAndConfigTests: XCTestCase {
  let filter = OwnershipFilter(selfUsername: "admin", config: .excludingRobin)

  func testDefaultsExcludeNobody() {
    let d = MenuBarConfig.defaults
    XCTAssertEqual(d.serverURL, "http://127.0.0.1:3000/")
    XCTAssertEqual(d.excludeOwners, [])
    XCTAssertEqual(d.excludeCwdPrefixes, [])
    // 没有规则时：无主会话不论在哪个目录、哪台机器都算我的；我名下的算我的
    let f = OwnershipFilter(selfUsername: "admin", config: .defaults)
    XCTAssertTrue(f.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin/paper", owner: .unowned), machineId: "workbox"))
    XCTAssertTrue(f.isMine(ActiveSession(sessionId: "a", cwd: "/anywhere", owner: .absent), machineId: "any"))
    XCTAssertTrue(f.isMine(ActiveSession(sessionId: "a", owner: .user("admin")), machineId: "workbox"))
    // 别人名下的、别人共享来的，本来就不算（与排除规则无关）
    XCTAssertFalse(f.isMine(ActiveSession(sessionId: "a", owner: .user("robin")), machineId: "workbox"))
    XCTAssertFalse(f.isMine(ActiveSession(sessionId: "a", owner: .absent, sharedBy: "robin"), machineId: "workbox"))
  }

  func testOwnedByMeCounts() {
    XCTAssertTrue(filter.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin/x", owner: .user("admin")), machineId: "workbox"),
                  "主人是我：即使 cwd 在 robin 目录下也算我的（cwd 规则只管无主会话）")
  }

  func testOtherOwnersExcluded() {
    XCTAssertFalse(filter.isMine(ActiveSession(sessionId: "a", owner: .user("robin")), machineId: "workbox"))
    XCTAssertFalse(filter.isMine(ActiveSession(sessionId: "a", owner: .user("bob")), machineId: "workbox"))
  }

  func testExcludeOwnersBeatsSelf() {
    var cfg = MenuBarConfig.excludingRobin
    cfg.excludeOwners = ["admin"]
    let f = OwnershipFilter(selfUsername: "admin", config: cfg)
    XCTAssertFalse(f.isMine(ActiveSession(sessionId: "a", owner: .user("admin")), machineId: "m"))
  }

  func testUnownedUnderRobinOnWorkboxExcluded() {
    XCTAssertFalse(filter.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin", owner: .unowned), machineId: "workbox"))
    XCTAssertFalse(filter.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin/paper/x", owner: .unowned), machineId: "workbox"))
    // 同名前缀但不是子目录
    XCTAssertTrue(filter.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin2", owner: .unowned), machineId: "workbox"))
    // 别的机器上同一路径不受这条规则管
    XCTAssertTrue(filter.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin/x", owner: .unowned), machineId: "laptop-a"))
    XCTAssertTrue(filter.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/Hare", owner: .unowned), machineId: "workbox"))
  }

  func testSharedWithMeExcluded() {
    XCTAssertFalse(filter.isMine(ActiveSession(sessionId: "a", owner: .absent, sharedBy: "robin"), machineId: "m"))
  }

  func testNonAdminViewWithoutOwnerField() {
    let f = OwnershipFilter(selfUsername: "alice", config: .excludingRobin)
    XCTAssertTrue(f.isMine(ActiveSession(sessionId: "a", cwd: "/w", owner: .absent), machineId: "m"))
    // 没有 owner 字段的也按 cwd 再排除一次
    XCTAssertFalse(f.isMine(ActiveSession(sessionId: "a", cwd: "/Users/kai/robin/x", owner: .absent), machineId: "workbox"))
  }

  func testWildcardMachineAndTrailingSlash() {
    var cfg = MenuBarConfig.defaults
    cfg.excludeCwdPrefixes = [CwdExclusion(machineId: "*", prefix: "/data/shared/")]
    let f = OwnershipFilter(selfUsername: "admin", config: cfg)
    XCTAssertFalse(f.isMine(ActiveSession(sessionId: "a", cwd: "/data/shared/x", owner: .unowned), machineId: "any"))
    XCTAssertFalse(f.isMine(ActiveSession(sessionId: "a", cwd: "/data/shared", owner: .unowned), machineId: "any"))
  }

  func testConfigPartialFileFillsDefaults() throws {
    let cfg = try JSONDecoder().decode(MenuBarConfig.self, from: Data(#"{"excludeOwners":["x","y"]}"#.utf8))
    XCTAssertEqual(cfg.excludeOwners, ["x", "y"])
    XCTAssertEqual(cfg.serverURL, MenuBarConfig.defaults.serverURL)
    XCTAssertEqual(cfg.excludeCwdPrefixes, [])
    XCTAssertEqual(cfg.flashSeconds, MenuBarConfig.defaults.flashSeconds)
  }

  func testConfigFileWithRulesDecodesToSameRules() throws {
    let json = #"{"excludeOwners":["robin"],"excludeCwdPrefixes":[{"machineId":"workbox","prefix":"/Users/kai/robin"}]}"#
    let cfg = try JSONDecoder().decode(MenuBarConfig.self, from: Data(json.utf8))
    XCTAssertEqual(cfg, .excludingRobin)
  }

  func testLoadOrCreateWritesDefaultsThenReadsEdits() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("haremenubar-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let url = dir.appendingPathComponent("config.json")
    XCTAssertEqual(try ConfigStore.loadOrCreate(at: url), .defaults)
    XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    // 自动生成的那份里两个排除列表都是空的（键在，方便用户照着填）
    let written = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    XCTAssertEqual(written?["excludeOwners"] as? [String], [])
    XCTAssertEqual((written?["excludeCwdPrefixes"] as? [Any])?.count, 0)
    try Data(#"{"serverURL":"https://example.test:8443/","flashSeconds":0}"#.utf8).write(to: url)
    let edited = try ConfigStore.loadOrCreate(at: url)
    XCTAssertEqual(edited.serverURL, "https://example.test:8443/")
    XCTAssertEqual(edited.flashSeconds, 0)
  }

  func testOpenSessionDeepLinkMatchesEncodeURIComponent() throws {
    let cfg = MenuBarConfig.defaults
    XCTAssertEqual(try cfg.openSessionURL(machineId: "workbox", sessionId: "Hare").absoluteString,
                   "http://127.0.0.1:3000/?open=workbox%3A%3AHare")
    // encodeURIComponent('gpu.ts.net::a+b 论文') 的结果
    XCTAssertEqual(try cfg.openSessionURL(machineId: "gpu.ts.net", sessionId: "a+b 论文").absoluteString,
                   "http://127.0.0.1:3000/?open=gpu.ts.net%3A%3Aa%2Bb%20%E8%AE%BA%E6%96%87")
  }

  func testBrowserOpensHttpsOriginWhileConnectionKeepsServerURL() throws {
    let cfg = MenuBarConfig.defaults
    var tracker = SessionTracker(config: cfg)
    XCTAssertEqual(cfg.forBrowser(publicHttpsOrigin: tracker.publicHttpsOrigin), cfg)
    tracker.apply(try XCTUnwrap(RelayMessage.decode(
      #"{"type":"whoami","username":"alice","role":"user","publicHttpsOrigin":"https://relay.example.com"}"#)))
    let browser = cfg.forBrowser(publicHttpsOrigin: tracker.publicHttpsOrigin)
    XCTAssertEqual(try browser.openSessionURL(machineId: "workbox", sessionId: "Hare").absoluteString,
                   "https://relay.example.com/?open=workbox%3A%3AHare")
    XCTAssertEqual(try browser.dashboardTabPrefix(), "https://relay.example.com/")
    XCTAssertEqual(try cfg.relayWebSocketURL(token: "t").absoluteString, "ws://127.0.0.1:3000/ws?token=t&ownOnly=1")
  }

  func testURLs() throws {
    let cfg = MenuBarConfig.defaults
    XCTAssertEqual(try cfg.relayWebSocketURL(token: "a.b-c_d").absoluteString,
                   "ws://127.0.0.1:3000/ws?token=a.b-c_d&ownOnly=1")
    XCTAssertEqual(try cfg.apiURL("/api/login").absoluteString, "http://127.0.0.1:3000/api/login")
    var tls = cfg
    tls.serverURL = "https://dash.example.test/"
    XCTAssertEqual(try tls.relayWebSocketURL(token: "t").absoluteString, "wss://dash.example.test/ws?token=t&ownOnly=1")
  }
}
