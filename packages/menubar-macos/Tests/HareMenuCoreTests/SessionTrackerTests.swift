import XCTest
@testable import HareMenuCore

/// 灯色状态机：喂 relay 原文（同 RelayMessagesTests 的真实形状），看灯与「做完未看」怎么走。
final class SessionTrackerTests: XCTestCase {
  private var tracker = SessionTracker(config: .defaults)

  override func setUp() {
    tracker = SessionTracker(config: .defaults)
    feed(#"{"type":"whoami","username":"admin","role":"admin"}"#)
  }

  @discardableResult
  private func feed(_ json: String, file: StaticString = #filePath, line: UInt = #line) -> [String] {
    guard let m = RelayMessage.decode(json) else {
      XCTFail("解码失败：\(json)", file: file, line: line)
      return []
    }
    return tracker.apply(m)
  }

  @discardableResult
  private func list(_ machine: String, _ rows: [ActiveSession]) -> [String] {
    tracker.apply(.activeSessions(machineId: machine, sessions: rows))
  }

  private func row(_ name: String, _ phase: SessionPhase, time: Double = 0, folder: String? = nil,
                   done: String? = nil, unread: Bool = false) -> ActiveSession {
    var session = ActiveSession(sessionId: name, statusPhase: phase, statusAt: time,
                                completionId: done, completionUnread: unread)
    session.folderId = folder
    return session
  }

  func testEmptyUntilSessionsArrive() {
    XCTAssertEqual(tracker.light, .empty)
  }

  func testUnfiledMenuOrdersActivityThenMachineThenTitle() {
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"old","statusPhase":"idle","statusAt":0,"completionUnread":false,"createdAt":1,"mtime":1},{"sessionId":"row10","statusPhase":"idle","statusAt":0,"completionUnread":false,"mtime":50},{"sessionId":"row2","statusPhase":"idle","statusAt":0,"completionUnread":false,"mtime":50},{"sessionId":"restored","statusPhase":"idle","statusAt":0,"completionUnread":false,"mtime":"2026-01-01T00:00:00.000Z"}]}"#)
    feed(#"{"type":"active_sessions","machineId":"laptop-a","sessions":[{"sessionId":"z","statusPhase":"idle","statusAt":0,"completionUnread":false,"mtime":50}]}"#)
    let ids = tracker.menuEntries.compactMap { entry -> String? in
      if case .session(let session) = entry { return session.sessionId }
      return nil
    }
    XCTAssertEqual(ids, ["restored", "z", "row2", "row10", "old"])
  }

  func testProjectMenuFollowsFolderSnapshotsAndSessionMoves() {
    func paths(_ entries: [MenuEntry], prefix: String = "") -> [String] {
      entries.flatMap { entry -> [String] in
        switch entry {
        case .folder(let folder, let children, _):
          let path = prefix + folder.name + "/"
          return [path] + paths(children, prefix: path)
        case .session(let row):
          return [prefix + row.key]
        }
      }
    }
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A","parentId":null},{"id":"b","name":"B","parentId":"a"},{"id":"c","name":"C","parentId":"a","pinnedOrder":0}]}"#)
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"b","folderOrder":1},{"sessionId":"two","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"a","pinnedAt":5},{"sessionId":"three","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"deleted"},{"sessionId":"four","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"c","owner":"bob"}]}"#)
    feed(#"{"type":"active_sessions","machineId":"laptop-a","sessions":[{"sessionId":"one","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"b","folderOrder":0}]}"#)
    XCTAssertEqual(paths(tracker.menuEntries), ["C/", "workbox::two", "A/", "A/B/", "A/B/laptop-a::one", "A/B/workbox::one", "workbox::three"])
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"a","folderOrder":0}]}"#)
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A2","parentId":null}]}"#)
    XCTAssertEqual(paths(tracker.menuEntries), ["A2/", "A2/workbox::one", "laptop-a::one"])
    feed(#"{"type":"whoami","username":"alice","role":"user"}"#)
    XCTAssertTrue(tracker.menuEntries.isEmpty)
  }

  func testOpeningRowsAcknowledgesOnlyTheDisplayedEventAcrossMenuRefreshes() throws {
    let first = row("one", .done, done: "first", unread: true)
    let second = row("two", .done, done: "second", unread: true)
    XCTAssertEqual(list("workbox", [first, second]), ["workbox::one", "workbox::two"])
    let open = try XCTUnwrap(tracker.needsYou.first { $0.sessionId == "one" })
    _ = tracker.menuEntries
    XCTAssertEqual(tracker.needsYou.count, 2)
    let newer = row("one", .done, done: "third", unread: true)
    XCTAssertEqual(list("workbox", [newer, second]), ["workbox::one"])
    let receipt = try XCTUnwrap(open.receipt)
    let wire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)) as? [String: String]
    XCTAssertEqual(wire, ["type":"read_session_completion", "machineId":"workbox", "sessionId":"one", "completionId":"first"])
    list("workbox", [row("one", .done, done: "third"), second])
    XCTAssertEqual(tracker.needsYou.map(\.sessionId), ["two"])
    XCTAssertEqual(tracker.sessions.first { $0.sessionId == "one" }?.phase, .done)
    XCTAssertNil(tracker.sessions.first { $0.sessionId == "one" }?.receipt)
  }

  private func folderSummaries(_ entries: [MenuEntry]) -> [String: PhaseSummary] {
    var result: [String: PhaseSummary] = [:]
    for case let .folder(folder, children, summary) in entries {
      result[folder.id] = summary
      result.merge(folderSummaries(children)) { _, _ in
        XCTFail("Folder appears twice in menu")
        return summary
      }
    }
    return result
  }

  func testEmptyAndAllIdleFolderLightsHaveNoCountText() throws {
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A"},{"id":"b","name":"B"}]}"#)
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"b"},{"sessionId":"two","statusPhase":"idle","statusAt":0,"completionUnread":false,"folderId":"b"}]}"#)
    let folders = folderSummaries(tracker.menuEntries)
    let empty = try XCTUnwrap(folders["a"])
    let idle = try XCTUnwrap(folders["b"])
    XCTAssertEqual(empty.light, .empty)
    XCTAssertEqual(idle.light, .idle)
    XCTAssertEqual(empty.countText(label: \.rawValue), "")
    XCTAssertEqual(idle.countText(label: \.rawValue), "")
  }

  func testAttentionPriorityAndFolderSummariesKeepTheOriginalMembership() throws {
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A"},{"id":"b","name":"B","parentId":"a"}]}"#)
    var question = row("question", .question, time: 90, folder: "b")
    question.pinnedAt = 1
    list("workbox", [row("older", .permission, time: 5, folder: "a"), question,
                     row("finished", .done, time: 100, folder: "b", done: "first", unread: true),
                     row("seen", .done, done: "second"), row("work", .working)])
    list("laptop-a", [row("newer", .permission, time: 15), row("tied", .permission, time: 5)])
    XCTAssertEqual(tracker.needsYou.map(\.sessionId), ["newer", "tied", "older", "question", "finished"])
    XCTAssertEqual(tracker.light, .permission)
    let folders = folderSummaries(tracker.menuEntries)
    let root = try XCTUnwrap(folders["a"])
    XCTAssertEqual(root.counts, [.permission: 1, .question: 1, .done: 1])
    XCTAssertEqual(root.countText(label: \.rawValue), "1 permission · 1 question · 1 done")
    XCTAssertEqual(folders["b"]?.counts, [.question: 1, .done: 1])
    XCTAssertEqual(folders["b"]?.light, .question)
    list("laptop-a", [])
    list("workbox", [row("seen", .done, done: "second")])
    XCTAssertTrue(tracker.needsYou.isEmpty)
  }

  func testProjectionFiltersOwnersAndMergesMachinesUntilTheyDisconnect() {
    tracker.updateConfig(.excludingRobin)
    list("workbox", [row("one", .idle),
                     ActiveSession(sessionId: "other", statusPhase: .question, owner: .user("bob")),
                     ActiveSession(sessionId: "excluded", cwd: "/Users/kai/robin", statusPhase: .permission)])
    list("laptop-a", [row("two", .working)])
    XCTAssertEqual(Set(tracker.sessions.map(\.sessionId)), ["one", "two"])
    XCTAssertEqual(tracker.light, .working)
    tracker.apply(.machineList(["workbox"]))
    XCTAssertEqual(tracker.sessions.map(\.sessionId), ["one"])
    XCTAssertEqual(tracker.light, .idle)
  }

  func testRosterCreationAndPinOrderAreIndependentOfLightPriorityAndNameSuffixes() {
    list("workbox", [ActiveSession(sessionId: "one", createdAt: 3),
                     ActiveSession(sessionId: "two", statusPhase: .permission, createdAt: 2)])
    list("laptop-a", [ActiveSession(sessionId: "one", pinnedAt: 5),
                      ActiveSession(sessionId: "loose")])
    XCTAssertEqual(tracker.sessions.map(\.menuName), ["one · laptop-a", "two", "one · workbox", "loose"])
    XCTAssertEqual(tracker.light, .permission)
  }

  /// 菜单与岛各按自己显示的名字判断重名：标题相同、会话名不同，或反过来
  func testMenuShowsTitlesAndTheIslandNever() {
    list("workbox", [ActiveSession(sessionId: "new-claude-11112222aaaa", cwd: "/w/api", title: "Fix login"),
                     ActiveSession(sessionId: "new-claude-33334444bbbb", cwd: "/w/api", title: "Add tests"),
                     ActiveSession(sessionId: "web", cwd: "/w/web", title: "Fix login"),
                     ActiveSession(sessionId: "docs", cwd: "/w/docs")])
    let rows = Dictionary(uniqueKeysWithValues: tracker.sessions.map { ($0.sessionId, $0) })
    XCTAssertEqual(rows.mapValues(\.menuName), [
      "new-claude-11112222aaaa": "Fix login · workbox/aaaa", "new-claude-33334444bbbb": "Add tests",
      "web": "Fix login · workbox/web", "docs": "docs"])
    XCTAssertEqual(rows.mapValues(\.islandName), [
      "new-claude-11112222aaaa": "api · aaaa", "new-claude-33334444bbbb": "api · bbbb",
      "web": "web", "docs": "docs"])
  }

  /// 名字开头一样、时间戳差几秒的，在菜单里也分得清
  func testEqualTitlesStayApart() {
    func names(_ ids: [String], title: String?) -> Set<String> {
      list("workbox", ids.map { ActiveSession(sessionId: $0, cwd: "/w/shop", title: title) })
      return Set(tracker.sessions.map(\.menuName))
    }
    XCTAssertEqual(names(["payments-api", "payments-web"], title: "Fix login"),
                   ["Fix login · workbox/payments-api", "Fix login · workbox/payments-web"])
    for title in ["Fix login", nil] {
      XCTAssertEqual(names(["new-claude-1766490001234", "new-claude-1766490005678"], title: title),
                     ["\(title ?? "shop") · workbox/1234", "\(title ?? "shop") · workbox/5678"])
    }
  }

  func testLongTitlesAreCutInTheMenuAndStayApart() {
    let start = String(repeating: "长", count: 60)
    list("workbox", [ActiveSession(sessionId: "api", title: start + "a"), ActiveSession(sessionId: "web", title: start + "b"),
                     ActiveSession(sessionId: "docs", title: String(repeating: "x", count: 40))])
    let rows = Dictionary(uniqueKeysWithValues: tracker.sessions.map { ($0.sessionId, $0) })
    let shown = String(repeating: "长", count: 39) + "…"
    XCTAssertEqual(rows.mapValues(\.menuName), [
      "api": "\(shown) · workbox/api", "web": "\(shown) · workbox/web", "docs": String(repeating: "x", count: 40)])
    XCTAssertEqual(rows["api"]?.tooltip, "\(start)a\nworkbox/api")
  }

  func testUnfiledMenuSortsByTheTitleItShows() {
    list("workbox", [ActiveSession(sessionId: "a", title: "zebra", mtime: 5), ActiveSession(sessionId: "m", mtime: 5)])
    XCTAssertEqual(tracker.menuEntries.compactMap { if case .session(let s) = $0 { s.menuName } else { nil } }, ["m", "zebra"])
  }

  func testNewAccountGetsCleanRosterAndRole() {
    XCTAssertTrue(tracker.isAdmin)
    list("workbox", [row("one", .question)])
    tracker.apply(.whoami(username: "alice", role: "user", publicHttpsOrigin: nil))
    XCTAssertFalse(tracker.isAdmin)
    XCTAssertEqual(tracker.light, .empty)
    XCTAssertTrue(tracker.needsYou.isEmpty)
    tracker.reset()
    list("workbox", [row("one", .question)])
    XCTAssertTrue(tracker.sessions.isEmpty)
  }
}
