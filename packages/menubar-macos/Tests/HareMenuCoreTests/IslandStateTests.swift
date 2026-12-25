import XCTest
@testable import HareMenuCore

/// 从 relay 的消息走到岛的状态：真的 SessionTracker 处理消息，岛接它的结果，与应用里的接法相同。
final class IslandStateTests: XCTestCase {
  private var tracker = SessionTracker(config: .defaults)
  private var island = IslandState(link: .connecting)
  private var now = Date(timeIntervalSince1970: 1_790_000_000)

  override func setUp() {
    tracker = SessionTracker(config: .defaults)
    island = IslandState(link: .connecting)
  }

  @discardableResult
  private func receive(_ message: RelayMessage) -> [IslandEvent] {
    tracker.apply(message)
    return island.received(message, sessions: tracker.sessions, now: now)
  }

  /// 连上时 relay 依次发 whoami、在线机器、各机器的列表
  private func connect(as user: String = "alice", _ machines: [(String, [ActiveSession])]) -> [IslandEvent] {
    island.linkChanged(.connected)
    return receive(.whoami(username: user, role: "user", publicHttpsOrigin: nil))
      + receive(.machineList(machines.map(\.0)))
      + machines.flatMap { list($0.0, $0.1) }
  }

  @discardableResult
  private func list(_ machine: String, _ sessions: [ActiveSession]) -> [IslandEvent] {
    receive(.activeSessions(machineId: machine, sessions: sessions))
  }

  private func row(_ name: String, _ phase: SessionPhase, at time: Double = 1000, unread: String? = nil,
                   read: String? = nil, created: Double? = nil) -> ActiveSession {
    ActiveSession(sessionId: name, statusPhase: phase, statusAt: time, completionId: unread ?? read,
                  completionUnread: unread != nil, createdAt: created)
  }

  // MARK: - 新事件

  func testSessionsAlreadyWaitingAtStartAreShownButNotNew() {
    XCTAssertEqual(connect([("workbox", [row("api", .permission), row("web", .done, unread: "a")])]), [])
    XCTAssertEqual(island.activity(lampHidden: false), IslandActivity(waiting: 1))
    XCTAssertEqual(island.rows.filter(\.isUnreadFinish).count, 1)
  }

  func testChangesAfterTheFirstListAreNewOnce() {
    _ = connect([("workbox", [row("api", .working), row("web", .working)])])
    let changed = [row("api", .permission, at: 2000), row("web", .done, at: 2000, unread: "a")]
    XCTAssertEqual(Set(list("workbox", changed).map(String.init(describing:))),
                   Set([IslandEvent.waiting("workbox::api"), .finished("workbox::web")].map(String.init(describing:))))
    XCTAssertEqual(list("workbox", changed), [])
    XCTAssertEqual(list("workbox", [row("api", .question, at: 3000), changed[1]]), [.waiting("workbox::api")])
  }

  func testTheSameSessionCanAskAndFinishAgain() {
    _ = connect([("workbox", [row("api", .done, unread: "a")])])
    XCTAssertEqual(list("workbox", [row("api", .done, at: 2000, unread: "b")]), [.finished("workbox::api")])
    XCTAssertEqual(list("workbox", [row("api", .permission, at: 3000)]), [.waiting("workbox::api")])
    XCTAssertEqual(list("workbox", [row("api", .working, at: 4000)]), [])
    XCTAssertEqual(list("workbox", [row("api", .permission, at: 5000)]), [.waiting("workbox::api")])
  }

  /// 权限框和提问会暂时盖住下面的状态（packages/server/session-notifier.js 的 project），回到原来那件事不算新
  func testComingBackToWhatWasUnderneathIsNotNew() {
    _ = connect([("workbox", [row("api", .working)])])
    let question = [row("api", .question, at: 2000)]
    XCTAssertEqual(list("workbox", question), [.waiting("workbox::api")])
    XCTAssertEqual(list("workbox", [row("api", .permission, at: 3000)]), [.waiting("workbox::api")])
    XCTAssertEqual(list("workbox", question), [])
    let finished = [row("api", .done, at: 4000, unread: "a")]
    XCTAssertEqual(list("workbox", finished), [.finished("workbox::api")])
    XCTAssertEqual(list("workbox", [row("api", .question, at: 5000, unread: "a")]), [.waiting("workbox::api")])
    XCTAssertEqual(list("workbox", finished), [])
  }

  func testAFinishAlreadyReadElsewhereIsNotNew() {
    _ = connect([("workbox", [row("api", .working)])])
    XCTAssertEqual(list("workbox", [row("api", .done, at: 2000, read: "a")]), [])
    XCTAssertTrue(island.activity(lampHidden: false).isEmpty)
  }

  func testReconnectingAnnouncesNothing() {
    _ = connect([("workbox", [row("api", .working), row("web", .working)])])
    list("workbox", [row("api", .permission, at: 2000), row("web", .working)])
    island.linkChanged(.disconnected(reason: "x"))
    XCTAssertTrue(island.rows.isEmpty)
    // 断开期间 web 做完了：显示出来，但不算刚发生
    let after = [row("api", .permission, at: 2000), row("web", .done, at: 2500, unread: "a")]
    XCTAssertEqual(connect([("workbox", after)]), [])
    XCTAssertEqual(island.rows.map(\.sessionId), ["api", "web"])
    XCTAssertEqual(list("workbox", after), [])
  }

  func testMachinesReportingOneByOneAfterARelayRestartAreNotNew() {
    XCTAssertEqual(connect([("workbox", [row("api", .permission)])]), [])
    XCTAssertEqual(receive(.machineList(["workbox", "laptop-a"])), [])
    XCTAssertEqual(list("laptop-a", [row("web", .question)]), [])
    XCTAssertEqual(list("laptop-a", [row("web", .question, at: 9000)]), [.waiting("laptop-a::web")])
  }

  func testAMachineThatDropsOutAndReturnsIsNotNew() {
    _ = connect([("workbox", [row("api", .permission)]), ("laptop-a", [])])
    receive(.machineList(["laptop-a"]))
    XCTAssertTrue(island.rows.isEmpty)
    receive(.machineList(["workbox", "laptop-a"]))
    XCTAssertEqual(list("workbox", [row("api", .permission), row("web", .permission, at: 5000)]), [])
    // 会话从列表里少了一次又回来，还是同一件事
    XCTAssertEqual(list("workbox", []), [])
    XCTAssertEqual(list("workbox", [row("api", .permission)]), [])
  }

  // MARK: - 显示什么

  func testManyReadSessionsLeaveTheIslandEmptyAndAtTheEndOfTheList() {
    let read = (0..<25).map { row("read-\($0)", .done, read: "r\($0)", created: Double($0)) }
    _ = connect([("workbox", read)])
    XCTAssertTrue(island.activity(lampHidden: false).isEmpty)
    list("workbox", read + [row("busy", .working, created: 90), row("fresh", .done, unread: "n", created: 91),
                            row("ask", .question, created: 92), row("allow", .permission, created: 93)])
    XCTAssertEqual(island.rows.prefix(5).map(\.sessionId), ["ask", "allow", "fresh", "busy", "read-0"])
    XCTAssertEqual(island.rows.last?.sessionId, "read-24")
  }

  /// 等你的、做完没看的、其余的：刚变成这样的在最上面，自己展开时一眼看得到是哪个。工作中的不动
  func testTheLatestComesFirstInItsGroup() {
    _ = connect([("workbox", [])])
    list("workbox", [
      row("ask-old", .permission, at: 1000, created: 1), row("ask-new", .question, at: 9000, created: 2),
      row("fresh-old", .done, at: 1000, unread: "a", created: 3), row("fresh-new", .done, at: 9000, unread: "b", created: 4),
      row("busy-old", .working, at: 1000, created: 5), row("busy-new", .working, at: 9000, created: 6),
      row("rest-old", .done, at: 1000, read: "c", created: 7), row("rest-new", .idle, at: 9000, created: 8),
    ])
    XCTAssertEqual(island.rows.map(\.sessionId),
                   ["ask-new", "ask-old", "fresh-new", "fresh-old", "busy-old", "busy-new", "rest-new", "rest-old"])
  }

  /// 机器写在第二行，名字里不再写一遍；同一台机器上重名才加会话 ID
  func testIslandNamesLeaveOutTheMachine() {
    _ = connect([("workbox", [row("main", .idle), ActiveSession(sessionId: "cc-11112222aaaa", cwd: "/w/api"),
                              ActiveSession(sessionId: "cc-33334444bbbb", cwd: "/x/api")]),
                 ("laptop-a", [row("main", .idle)])])
    XCTAssertEqual(Set(island.rows.map(\.islandName)), ["main", "api · 11112222", "api · 33334444"])
    XCTAssertEqual(Set(island.rows.map(\.menuName)), ["main · workbox", "main · laptop-a", "api · workbox/11112222", "api · workbox/33334444"])
  }

  /// 岛会自己展开，标题概括了你的提问，所以岛里从来没有标题
  func testTheIslandThatOpensItselfShowsNoTitle() {
    let session = ActiveSession(sessionId: "new-claude-1", cwd: "/w/api", title: "Fix login")
    _ = connect([("workbox", [session])])
    var waiting = session
    waiting.statusPhase = .permission
    waiting.statusAt = 1000
    XCTAssertEqual(list("workbox", [waiting]), [.waiting("workbox::new-claude-1")])
    XCTAssertTrue(island.opensItself(for: ["workbox::new-claude-1"], now: now))
    XCTAssertEqual(island.rows.map(\.islandName), ["api"])
    XCTAssertEqual(island.rows.map(\.menuName), ["Fix login"])
  }

  func testTheCheckLastsThirtySecondsOrUntilTheSessionIsRead() {
    _ = connect([("workbox", [row("api", .working), row("web", .working)])])
    list("workbox", [row("api", .done, at: 2000, unread: "a"), row("web", .done, at: 2000, unread: "b")])
    XCTAssertEqual(island.activity(lampHidden: false).justFinished, 2)
    XCTAssertEqual(island.deadline, now + 30)
    list("workbox", [row("api", .done, at: 2000, read: "a"), row("web", .done, at: 2000, unread: "b")])
    XCTAssertEqual(island.activity(lampHidden: false).justFinished, 1)
    now += 30
    island.fire(now: now)
    XCTAssertTrue(island.activity(lampHidden: false).isEmpty)
    XCTAssertEqual(island.rows.filter(\.isUnreadFinish).count, 1)
    XCTAssertNil(island.deadline)
  }

  func testOpeningTheIslandYourselfAcknowledgesTheCheckButOpeningByItselfDoesNot() {
    _ = connect([("workbox", [row("api", .working)])])
    list("workbox", [row("api", .done, at: 2000, unread: "a")])
    list("workbox", [row("api", .done, at: 2000, unread: "a"), row("ask", .permission, at: 2000)])
    island.openItself(for: ["workbox::ask"], pointer: .zero, now: now)
    XCTAssertEqual(island.panel.cause, .waiting)
    XCTAssertEqual(island.activity(lampHidden: false).justFinished, 1)
    island.close()
    island.open(now: now)
    XCTAssertEqual(island.activity(lampHidden: false).justFinished, 0)
    XCTAssertNil(island.deadline)
  }

  /// 灯关着时没有别的地方告诉你，对勾一直留到看过
  func testWithTheLampHiddenTheCheckStaysUntilTheSessionIsRead() {
    _ = connect([("workbox", [row("api", .working)])])
    list("workbox", [row("api", .done, at: 2000, unread: "a")])
    island.fire(now: now + 3600)
    XCTAssertEqual(island.activity(lampHidden: true), IslandActivity(justFinished: 1))
    XCTAssertTrue(island.activity(lampHidden: false).isEmpty)
    island.open(now: now + 3600)
    island.close()
    XCTAssertEqual(island.activity(lampHidden: true).justFinished, 1)
    list("workbox", [row("api", .done, at: 2000, read: "a")])
    XCTAssertTrue(island.activity(lampHidden: true).isEmpty)
  }

  /// 灯关着又没有动静时，窗口还在（VoiceOver 要找得到它），灯开着时不占屏幕
  func testTheWindowStaysWhenItIsTheOnlyWayIn() {
    _ = connect([("workbox", [row("api", .idle)])])
    XCTAssertFalse(island.needsWindow(lampHidden: false))
    XCTAssertTrue(island.needsWindow(lampHidden: true))
    list("workbox", [row("api", .working, at: 2000)])
    XCTAssertTrue(island.needsWindow(lampHidden: false))
  }

  // MARK: - 自己展开

  func testItClosesOnceNobodyWaitsUnlessThePointerIsOnIt() {
    _ = connect([("workbox", [row("api", .working)])])
    func ask(_ time: Double) {
      let waiting = [row("api", .permission, at: time)]
      list("workbox", waiting)
      island.openItself(for: ["workbox::api"], pointer: .zero, now: now)
      XCTAssertEqual(island.panel.cause, .waiting)
    }
    ask(2000)
    list("workbox", [row("api", .working, at: 3000)])
    XCTAssertFalse(island.panel.isOpen)

    now += IslandState.waitingCooldown
    ask(4000)
    island.pointer(at: CGPoint(x: 50, y: 0), inside: true, now: now)
    list("workbox", [row("api", .working, at: 5000)])
    XCTAssertTrue(island.panel.isOpen)
    island.close()

    now += IslandState.waitingCooldown
    ask(6000)
    island.linkChanged(.disconnected(reason: "x"))
    XCTAssertFalse(island.panel.isOpen)
  }

  /// 在终端里连着批准：30 秒里只为这个会话展开一次，别的会话照样展开
  func testARunOfPromptsFromOneSessionOpensItOnce() {
    let api = "workbox::api", web = "workbox::web"
    _ = connect([("workbox", [row("api", .working), row("web", .working)])])
    list("workbox", [row("api", .permission, at: 2000), row("web", .working)])
    island.openItself(for: [api], pointer: .zero, now: now)
    XCTAssertTrue(island.panel.isOpen)
    list("workbox", [row("api", .working, at: 3000), row("web", .working)])
    list("workbox", [row("api", .permission, at: 4000), row("web", .working)])
    XCTAssertFalse(island.opensItself(for: [api], now: now + 5))
    island.openItself(for: [api], pointer: .zero, now: now + 5)
    XCTAssertFalse(island.panel.isOpen)
    XCTAssertFalse(island.opensItself(for: [web], now: now + 5), "没在等你")
    list("workbox", [row("api", .permission, at: 4000), row("web", .question, at: 5000)])
    XCTAssertTrue(island.opensItself(for: [web], now: now + 5))
    XCTAssertTrue(island.opensItself(for: [api], now: now + IslandState.waitingCooldown))
  }

  func testTroubleIsOnlyTheIslandsBusinessWhenTheLampIsHidden() {
    _ = connect([("workbox", [row("api", .working)])])
    island.linkChanged(.disconnected(reason: "x"))
    XCTAssertTrue(island.activity(lampHidden: false).isEmpty)
    XCTAssertEqual(island.activity(lampHidden: true), IslandActivity(trouble: .disconnected))
    island.linkChanged(.loggedOut)
    XCTAssertEqual(island.activity(lampHidden: true), IslandActivity(trouble: .loggedOut))
    island.linkChanged(.connecting)
    XCTAssertTrue(island.activity(lampHidden: true).isEmpty)
  }
}
