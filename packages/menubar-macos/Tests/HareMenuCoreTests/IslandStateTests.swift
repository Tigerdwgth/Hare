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
    island.open(.waiting, now: now)
    XCTAssertEqual(island.activity(lampHidden: false).justFinished, 1)
    island.close()
    island.open(.click, now: now)
    XCTAssertEqual(island.activity(lampHidden: false).justFinished, 0)
    XCTAssertNil(island.deadline)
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
