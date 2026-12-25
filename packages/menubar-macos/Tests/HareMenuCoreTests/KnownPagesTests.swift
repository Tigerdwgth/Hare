import Foundation
import Network
import XCTest
@testable import HareMenuCore

final class KnownPagesTests: XCTestCase {
  private let server = "http://127.0.0.1:3000"
  private let workbox = "https://workbox.example.ts.net:3443"
  private let tailnet = "http://100.64.0.10:3000"
  private let relay = "https://relay.example.com"

  private func pages(_ saved: KnownPages.Saved? = nil, username: String? = "alice") throws -> KnownPages {
    try XCTUnwrap(KnownPages(config: .defaults, username: username, saved: saved))
  }

  func testOriginMatchesBrowserSpelling() {
    XCTAssertEqual(KnownPages.origin(of: "https://Workbox.Example.TS.net:443/m?x=1#y"), "https://workbox.example.ts.net")
    XCTAssertEqual(KnownPages.origin(of: "http://workbox:80"), "http://workbox")
    XCTAssertEqual(KnownPages.origin(of: "https://workbox:80/"), "https://workbox:80")
    XCTAssertEqual(KnownPages.origin(of: "http://[fd7a:115c:a1e0::7]:7383/"), "http://[fd7a:115c:a1e0::7]:7383")
    for bad in ["not a url", "", "workbox:3000", "file:///etc/hosts", "javascript:alert(1)", "https://"] {
      XCTAssertNil(KnownPages.origin(of: bad), bad)
    }
    var cfg = MenuBarConfig.defaults
    cfg.serverURL = "not a url"
    XCTAssertNil(KnownPages(config: cfg, username: "alice", saved: nil))
  }

  func testUnionOfAllSourcesConnectedOnesFirst() throws {
    var known = try pages()
    XCTAssertEqual(known.all, [server])
    XCTAssertFalse(known.apply(.whoami(username: "alice", role: "admin", publicHttpsOrigin: relay, entries: [tailnet, server])))
    XCTAssertEqual(known.all, [relay, tailnet, server])
    XCTAssertTrue(known.apply(.openPages([workbox, tailnet])))
    XCTAssertEqual(known.all, [workbox, tailnet, relay, server])
    XCTAssertFalse(known.apply(.openPages([workbox, tailnet])), "没变")
    XCTAssertTrue(known.apply(.openPages([tailnet, workbox])), "次序变了也算")
    known.foundHere(workbox)
    XCTAssertEqual(known.all.prefix(2), [workbox, tailnet], "这台 Mac 上用的在前")
    // 页面断开（标签页休眠）：还认得，但排在连着的后面
    XCTAssertTrue(known.apply(.openPages([tailnet])))
    XCTAssertEqual(known.all, [tailnet, workbox, relay, server])
    XCTAssertFalse(known.apply(.machineList(["workbox"])))
  }

  func testConnectedOnlyKnownWhenRelayReportsPages() throws {
    var known = try pages()
    XCTAssertTrue(known.isConnected(workbox), "旧 relay 不报：当作连着")
    _ = known.apply(.openPages([tailnet]))
    XCTAssertTrue(known.isConnected(tailnet))
    XCTAssertFalse(known.isConnected(workbox))
  }

  func testLearnedOriginsSurviveRestartButNotAccountChange() throws {
    let suite = "hare-known-pages-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let store = KnownPagesStore(serverURL: "http://127.0.0.1:3000/", defaults: defaults)
    XCTAssertNil(store.load())
    var known = try pages()
    _ = known.apply(.openPages([workbox]))
    known.foundHere(tailnet)
    try store.save(known.saved)

    XCTAssertEqual(try pages(store.load()).all, [tailnet, workbox, server])
    XCTAssertEqual(try pages(store.load(), username: "bob").all, [server])
    XCTAssertEqual(try pages(store.load(), username: nil).all, [tailnet, workbox, server], "还没登录：沿用上次的")
    XCTAssertEqual(try pages(username: nil).all, [server])
    XCTAssertNil(KnownPagesStore(serverURL: "http://127.0.0.1:3001/", defaults: defaults).load(), "每个 serverURL 各记各的")
    // relay 说是另一个人：之前记的也丢掉
    var other = try pages(store.load())
    _ = other.apply(.whoami(username: "bob", role: "user", publicHttpsOrigin: nil))
    XCTAssertEqual(other.all, [server])
  }

  func testLearnedOriginsAreBoundedNewestKept() throws {
    var known = try pages()
    for port in 4001...4040 { _ = known.apply(.openPages(["http://localhost:\(port)"])) }
    XCTAssertEqual(known.saved.learned.count, KnownPages.capacity)
    XCTAssertEqual(known.saved.learned.first, "http://localhost:4040")
  }

  private func tab(_ browser: SupportedBrowser, _ place: HareTab.Place, _ id: String, _ origin: String) -> HareTab {
    HareTab(browser: browser, place: place, windowId: "1", tabId: id, origin: origin)
  }

  func testPrefersVisibleTabThenRecentOriginThenBrowserOrder() throws {
    let tabs = [
      tab(.chrome, .background, "a", workbox), tab(.chrome, .active, "b", tailnet), tab(.chrome, .active, "c", workbox),
      tab(.safari, .background, "d", workbox), tab(.safari, .front, "e", tailnet),
    ]
    var known = try pages()
    _ = known.apply(.openPages([workbox, tailnet]))
    XCTAssertEqual(known.ranked(tabs).map(\.tabId), ["e", "c", "b", "a", "d"])
    _ = known.apply(.openPages([tailnet, workbox]))
    XCTAssertEqual(known.ranked(tabs).map(\.tabId), ["e", "b", "c", "a", "d"])
  }

  /// 正显示着的登录页、已经关了的入口，都不能抢在连着的页面前面，哪怕那个页面在后台
  func testAConnectedTabInTheBackgroundBeatsAVisibleOneThatIsNot() async throws {
    let hare = try await LocalServer(body: #"{"buildId":"1766570000000"}"#)
    var known = try pages()
    _ = known.apply(.openPages([hare.origin, tailnet]))   // 以前见过
    _ = known.apply(.openPages([workbox]))
    let tabs = [tab(.chrome, .front, "login", hare.origin), tab(.chrome, .active, "dead", tailnet), tab(.chrome, .background, "live", workbox)]
    let usable = await known.usable(tabs)
    XCTAssertEqual(usable.map(\.tabId), ["live"])
  }

  /// 没有连着的：真的 HTTP 应答。登录页、休眠的标签页照样切过去；端口给了别的程序、入口关了的不去
  func testWithoutAConnectedTabOnlyAddressesStillServingHareAreUsed() async throws {
    let hare = try await LocalServer(body: #"{"buildId":"1766570000000"}"#)
    let other = try await LocalServer(body: #"{"name":"another app"}"#)
    let closed = try await LocalServer(body: #"{"buildId":"1766570000000"}"#)
    closed.stop()
    let tabs = [tab(.chrome, .front, "other", other.origin), tab(.chrome, .active, "closed", closed.origin), tab(.chrome, .background, "hare", hare.origin)]
    var known = try pages()
    known.foundHere(hare.origin); known.foundHere(other.origin); known.foundHere(closed.origin)
    var usable = await known.usable(tabs)
    XCTAssertEqual(usable.map(\.tabId), ["hare"], "旧 relay 不报连着的页面")
    _ = known.apply(.openPages([]))
    usable = await known.usable(tabs)
    XCTAssertEqual(usable.map(\.tabId), ["hare"])
    usable = await known.usable([tabs[0]])
    XCTAssertEqual(usable, [])
  }

  /// 新开页面选哪个：真的 HTTP 应答。用过的那个打得开就用它，再是别处连着的；关了、卡住、换成别的程序都往后找，最后是 serverURL
  func testOpensLastUsedEntryThatAnswersAsHare() async throws {
    let hare = try await LocalServer(body: #"{"buildId":"1766570000000"}"#)
    let other = try await LocalServer(body: #"{"name":"another app"}"#)
    let stuck = try await LocalServer(body: nil)
    func choice(lastHere: String?, open: [String] = [], https: String?) async throws -> String {
      var known = try pages()
      _ = known.apply(.whoami(username: "alice", role: "user", publicHttpsOrigin: https))
      if let lastHere { known.foundHere(lastHere) }
      _ = known.apply(.openPages(open))
      return await known.originToOpen()
    }
    var picked = try await choice(lastHere: hare.origin, https: other.origin)
    XCTAssertEqual(picked, hare.origin)
    picked = try await choice(lastHere: other.origin, https: hare.origin)
    XCTAssertEqual(picked, hare.origin)
    picked = try await choice(lastHere: nil, open: [other.origin, hare.origin], https: relay)
    XCTAssertEqual(picked, hare.origin, "没找到标签页，但知道正从哪个入口用着")
    let started = Date()
    picked = try await choice(lastHere: stuck.origin, https: hare.origin)
    XCTAssertEqual(picked, hare.origin)
    XCTAssertLessThan(Date().timeIntervalSince(started), 4)
    hare.stop()
    picked = try await choice(lastHere: hare.origin, https: nil)
    XCTAssertEqual(picked, server)
    picked = try await choice(lastHere: nil, https: nil)
    XCTAssertEqual(picked, server)
  }
}

/// 127.0.0.1 上的一个真 HTTP 服务；body 为 nil 时收了请求不应答
private final class LocalServer: Sendable {
  let origin: String
  private let listener: NWListener

  init(body: String?) async throws {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    let listener = try NWListener(using: parameters)
    listener.newConnectionHandler = { connection in
      connection.start(queue: .global())
      connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
        guard let body else { return }
        let response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
        connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
      }
    }
    let port: UInt16 = await withCheckedContinuation { ready in
      listener.stateUpdateHandler = { if case .ready = $0 { ready.resume(returning: listener.port!.rawValue) } }
      listener.start(queue: .global())
    }
    self.listener = listener
    origin = "http://127.0.0.1:\(port)"
  }

  func stop() { listener.cancel() }
  deinit { listener.cancel() }
}
