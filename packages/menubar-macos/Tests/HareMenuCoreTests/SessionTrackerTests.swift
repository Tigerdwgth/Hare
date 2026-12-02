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

  private func sessions(_ machine: String, _ items: [(id: String, cwd: String, running: Bool, phase: String?, owner: String?)]) -> String {
    let parts = items.map { s -> String in
      let owner = s.owner.map { "\"\($0)\"" } ?? "null"
      let phase = s.phase.map { ",\"phase\":\"\($0)\"" } ?? ""
      return #"{"sessionId":"\#(s.id)","cwd":"\#(s.cwd)","mtime":1,"tool":"claude","folderId":null,"isRunning":\#(s.running)\#(phase),"agent":"claude","owner":\#(owner),"canShare":true,"sharedBy":null}"#
    }
    return #"{"type":"active_sessions","machineId":"\#(machine)","sessions":[\#(parts.joined(separator: ","))]}"#
  }

  private func hook(_ machine: String, _ event: String, state: String?, sid: String, tmux: String? = nil, type: String? = nil) -> String {
    var obj: [String: Any] = ["type": "hook_event", "hookEvent": event, "sessionId": sid, "cwd": "/x", "machineId": machine]
    if let state { obj["hookState"] = state }
    if let tmux { obj["tmuxSession"] = tmux }
    if let type { obj["notificationType"] = type }
    return String(decoding: try! JSONSerialization.data(withJSONObject: obj), as: UTF8.self)
  }

  func testEmptyUntilSessionsArrive() {
    XCTAssertEqual(tracker.light, .empty)
  }

  func testUnfiledMenuOrdersActivityThenMachineThenTitle() {
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"old","createdAt":1,"mtime":1},{"sessionId":"row10","mtime":50},{"sessionId":"row2","mtime":50},{"sessionId":"restored","mtime":"2026-01-01T00:00:00.000Z"}]}"#)
    feed(#"{"type":"active_sessions","machineId":"laptop-a","sessions":[{"sessionId":"z","mtime":50}]}"#)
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
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","folderId":"b","folderOrder":1},{"sessionId":"two","folderId":"a","pinnedAt":5},{"sessionId":"three","folderId":"deleted"},{"sessionId":"four","folderId":"c","owner":"bob"}]}"#)
    feed(#"{"type":"active_sessions","machineId":"laptop-a","sessions":[{"sessionId":"one","folderId":"b","folderOrder":0}]}"#)
    XCTAssertEqual(paths(tracker.menuEntries), ["C/", "workbox::two", "A/", "A/B/", "A/B/laptop-a::one", "A/B/workbox::one", "workbox::three"])
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","folderId":"a","folderOrder":0}]}"#)
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A2","parentId":null}]}"#)
    XCTAssertEqual(paths(tracker.menuEntries), ["A2/", "A2/workbox::one", "laptop-a::one"])
    feed(#"{"type":"whoami","username":"alice","role":"user"}"#)
    XCTAssertTrue(tracker.menuEntries.isEmpty)
  }

  func testWorkingThenDoneThenAcknowledged() {
    feed(sessions("gpu", [("s1", "/w/a", true, "running", "admin")]))
    XCTAssertEqual(tracker.light, .working)
    let flash = feed(sessions("gpu", [("s1", "/w/a", false, "idle", "admin")]))
    XCTAssertEqual(tracker.light, .done)
    XCTAssertEqual(flash, ["gpu::s1"], "从工作中变成完成 · 等你要闪")
    XCTAssertTrue(tracker.acknowledge())
    XCTAssertEqual(tracker.light, .idle, "点开菜单 = 看过了，灯回常态")
    XCTAssertFalse(tracker.acknowledge())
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
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","folderId":"b"},{"sessionId":"two","folderId":"b"}]}"#)
    let folders = folderSummaries(tracker.menuEntries)
    let empty = try XCTUnwrap(folders["a"])
    let idle = try XCTUnwrap(folders["b"])
    XCTAssertEqual(empty.light, .empty)
    XCTAssertEqual(idle.light, .idle)
    XCTAssertEqual(empty.countText(), "")
    XCTAssertEqual(idle.countText(), "")
  }

  func testLateIdleSnapshotAfterPromptKeepsFolderWorkingUntilRosterShowsCompletion() {
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A"}]}"#)
    func snapshot(running: Bool) {
      feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","folderId":"a","isRunning":\#(running)}]}"#)
    }
    func light() -> AggregateLight? { folderSummaries(tracker.menuEntries)["a"]?.light }
    snapshot(running: false)
    feed(hook("workbox", "UserPromptSubmit", state: "running", sid: "one"))
    XCTAssertEqual(light(), .working)
    snapshot(running: false)
    XCTAssertEqual(light(), .working)
    snapshot(running: true)
    snapshot(running: false)
    XCTAssertEqual(light(), .done)
    tracker.acknowledge()
    XCTAssertEqual(light(), .idle)
  }

  func testNestedFolderCountsIncludePinnedMembersAndFollowAcknowledgement() throws {
    feed(#"{"type":"project_folders","folders":[{"id":"a","name":"A"},{"id":"b","parentId":"a","name":"B"},{"id":"c","parentId":"b","name":"C","pinnedOrder":0}]}"#)
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"one","folderId":"a","isRunning":true},{"sessionId":"two","folderId":"c","isRunning":true},{"sessionId":"three","folderId":"c","pinnedAt":3,"askOpen":true},{"sessionId":"outside","askOpen":true}]}"#)
    feed(#"{"type":"active_sessions","machineId":"laptop-a","sessions":[{"sessionId":"one","folderId":"b","isRunning":true}]}"#)
    feed(hook("workbox", "Stop", state: "done", sid: "two"))
    let folders = folderSummaries(tracker.menuEntries)
    let parent = try XCTUnwrap(folders["a"])
    XCTAssertEqual(parent.light, tracker.light)
    XCTAssertEqual(parent.light, .permission)
    XCTAssertEqual(parent.counts, [.working: 2, .done: 1, .permission: 1])
    XCTAssertEqual(folders["b"]?.counts, [.working: 1, .done: 1, .permission: 1])
    XCTAssertEqual(folders["c"]?.counts, [.done: 1, .permission: 1])
    let resources = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Resources")
    let chinese = try XCTUnwrap(Bundle(url: resources.appendingPathComponent("zh-Hans.lproj")))
    let english = try XCTUnwrap(Bundle(url: resources.appendingPathComponent("en.lproj")))
    XCTAssertEqual(parent.countText(in: chinese), "1 等你 · 1 完成 · 2 工作中")
    XCTAssertEqual(parent.countText(in: english), "1 waiting · 1 done · 2 working")
    tracker.acknowledge()
    let after = folderSummaries(tracker.menuEntries)
    XCTAssertEqual(after["a"]?.countText(in: english), "1 waiting · 2 working")
    XCTAssertEqual(after["c"]?.light, .permission)
    feed(#"{"type":"active_sessions","machineId":"workbox","sessions":[{"sessionId":"two","folderId":"c","isRunning":true}]}"#)
    XCTAssertEqual(folderSummaries(tracker.menuEntries)["a"]?.light, .working)
    feed(hook("workbox", "Stop", state: "done", sid: "two"))
    XCTAssertEqual(folderSummaries(tracker.menuEntries)["a"]?.light, .done)
  }

  func testHookStopIsImmediateAndHookMatchesTmuxName() {
    feed(sessions("workbox", [("proj", "/Users/kai/proj", false, "idle", nil)]))
    XCTAssertEqual(tracker.light, .idle)
    // claude 的 UUID 与 tmux 名不同域：靠 tmuxSession 认出来
    feed(hook("workbox", "UserPromptSubmit", state: "running", sid: "0b7c2f8e-aaaa-bbbb-cccc-111122223333", tmux: "proj"))
    XCTAssertEqual(tracker.light, .working)
    feed(hook("workbox", "PreToolUse", state: "running", sid: "0b7c2f8e-aaaa-bbbb-cccc-111122223333", tmux: "proj"))
    let flash = feed(hook("workbox", "Stop", state: "done", sid: "0b7c2f8e-aaaa-bbbb-cccc-111122223333", tmux: "proj"))
    XCTAssertEqual(tracker.light, .done)
    XCTAssertEqual(flash, ["workbox::proj"])
    // 下一轮列表（daemon 已是 idle）不会让它变回去，也不再闪
    XCTAssertEqual(feed(sessions("workbox", [("proj", "/Users/kai/proj", false, "idle", nil)])), [])
    XCTAssertEqual(tracker.light, .done)
  }

  func testCcPrefixedTmuxMatchesStrippedSessionId() {
    feed(sessions("gpu", [("abc123", "/w", false, "idle", "admin")]))
    feed(hook("gpu", "UserPromptSubmit", state: "running", sid: "zzz", tmux: "cc-abc123"))
    XCTAssertEqual(tracker.phase(machineId: "gpu", sessionId: "abc123"), .working)
  }

  func testPermissionOutranksEverythingAndSurvivesAcknowledge() {
    feed(sessions("gpu", [("a", "/w/a", true, "running", "admin"), ("b", "/w/b", true, "running", "admin")]))
    let flash = feed(hook("gpu", "PermissionRequest", state: "done", sid: "a"))
    XCTAssertEqual(flash, ["gpu::a"])
    XCTAssertEqual(tracker.light, .permission)
    tracker.acknowledge()
    XCTAssertEqual(tracker.light, .permission, "等你确认要动手，点开菜单不算处理")
    // 批准后继续干：心跳点亮 → 工作中
    feed(hook("gpu", "PostToolUse", state: "running", sid: "a"))
    XCTAssertEqual(tracker.phase(machineId: "gpu", sessionId: "a"), .working)
    XCTAssertEqual(tracker.light, .working)
  }

  func testDaemonWaitingPhaseOnFirstSight() {
    let flash = feed(sessions("gpu", [("a", "/w/a", false, "waiting", "admin")]))
    XCTAssertEqual(tracker.light, .permission)
    XCTAssertEqual(flash, ["gpu::a"])
  }

  func testMissedStopWhileDisconnected() {
    feed(sessions("gpu", [("a", "/w/a", false, "waiting", "admin")]))
    // 断线期间批准、干完、Stop 都错过了：重连后的列表 isRunning=false、phase=idle
    feed(sessions("gpu", [("a", "/w/a", false, "idle", "admin")]))
    XCTAssertEqual(tracker.light, .done)
  }

  func testOldDaemonWithoutPhaseBehavesLikeDashboard() {
    feed(sessions("old", [("a", "/w/a", true, nil, "admin")]))
    feed(hook("old", "Notification", state: "done", sid: "a"))
    XCTAssertEqual(tracker.light, .permission, "没带子类型、正在干活时的 Notification = 权限确认")
    feed(sessions("old", [("a", "/w/a", false, nil, "admin")]))
    XCTAssertEqual(tracker.light, .permission)
  }

  func testExclusionRulesAppliedToListsAndHooks() {
    // 默认配置不排除任何人：换成带规则的配置（robin 名下的、workbox 上 robin 目录下的无主会话不算我的）
    tracker = SessionTracker(config: .excludingRobin)
    feed(#"{"type":"whoami","username":"admin","role":"admin"}"#)
    feed(sessions("workbox", [
      ("mine", "/Users/kai/Hare", false, "idle", "admin"),
      ("robin-free", "/Users/kai/robin/paper", true, "running", nil),
      ("robin-owned", "/Users/kai/x", true, "running", "robin"),
      ("free", "/Users/kai/other", false, "idle", nil),
    ]))
    XCTAssertEqual(tracker.sessions.map(\.sessionId).sorted(), ["free", "mine"])
    XCTAssertEqual(tracker.light, .idle, "robin 的两个在跑，但不点我的灯")
    // robin 会话的 hook 也不影响
    XCTAssertEqual(feed(hook("workbox", "Stop", state: "done", sid: "x", tmux: "robin-free")), [])
    XCTAssertEqual(tracker.light, .idle)
  }

  func testDefaultConfigHasNoExclusionRules() {
    // 同一份列表喂给默认配置：robin 目录下的无主会话没有规则可排，算我的，它在跑就点我的灯；
    // robin 名下的那个本来就不是我的（与排除规则无关）
    feed(sessions("workbox", [
      ("mine", "/Users/kai/Hare", false, "idle", "admin"),
      ("robin-free", "/Users/kai/robin/paper", true, "running", nil),
      ("robin-owned", "/Users/kai/x", true, "running", "robin"),
      ("free", "/Users/kai/other", false, "idle", nil),
    ]))
    XCTAssertEqual(tracker.sessions.map(\.sessionId).sorted(), ["free", "mine", "robin-free"])
    XCTAssertEqual(tracker.light, .working, "robin 目录下那个无主会话在跑，没有规则排它，就点我的灯")
  }

  func testMachinePartitionMergeAndOffline() {
    feed(sessions("m1", [("a", "/w/a", true, "running", "admin")]))
    feed(sessions("m2", [("b", "/w/b", false, "idle", "admin")]))
    XCTAssertEqual(tracker.sessions.count, 2, "按机器分区合并，不整表替换")
    feed(#"{"type":"machine_list","machines":[{"machineId":"m2"}]}"#)
    XCTAssertEqual(tracker.sessions.map(\.key), ["m2::b"])
    XCTAssertEqual(tracker.light, .idle)
  }

  /// 跨机器混排：置顶的按置顶先后在最上面；其余按 tmux 会话创建先后，与状态无关；旧 daemon 不带创建时刻的垫底
  func testPinnedFirstThenCreationOrder() {
    func item(_ id: String, created: Int?, pinned: Int? = nil, running: Bool = false, phase: String = "idle") -> String {
      let c = created.map { ",\"createdAt\":\($0)" } ?? ""
      let p = pinned.map { ",\"pinnedAt\":\($0)" } ?? ""
      return #"{"sessionId":"\#(id)","cwd":"/w/\#(id)","isRunning":\#(running),"phase":"\#(phase)","owner":"admin"\#(c)\#(p)}"#
    }
    func list(_ machine: String, _ items: [String]) -> String {
      #"{"type":"active_sessions","machineId":"\#(machine)","sessions":[\#(items.joined(separator: ","))]}"#
    }
    feed(list("gpu", [item("new", created: 300_000), item("old", created: 100_000),
                      item("pin2", created: 50_000, pinned: 20)]))
    feed(list("m", [item("legacy", created: nil), item("mid", created: 200_000, running: true, phase: "running"),
                    item("pin1", created: 400_000, pinned: 10, phase: "waiting")]))
    XCTAssertEqual(tracker.sessions.map(\.menuName), ["pin1", "pin2", "old", "mid", "new", "legacy"])
    XCTAssertEqual(tracker.sessions.map(\.isPinned), [true, true, false, false, false, false])
    XCTAssertEqual(tracker.light, .permission, "灯照旧取最要紧的，顺序只管菜单")
  }

  func testLightIsMostUrgentNotFirstInMenu() {
    // 置顶的空闲会话排在菜单第一，但灯要取最要紧的：另一个会话在等确认
    feed(#"{"type":"active_sessions","machineId":"gpu","sessions":[{"sessionId":"top","cwd":"/w/top","isRunning":false,"phase":"idle","owner":"admin","pinnedAt":1},{"sessionId":"b","cwd":"/w/b","isRunning":false,"phase":"waiting","owner":"admin","createdAt":5}]}"#)
    XCTAssertEqual(tracker.sessions.map(\.sessionId), ["top", "b"])
    XCTAssertEqual(tracker.light, .permission)
  }

  func testAskOpenIsPermissionUntilAnsweredAndFlashes() {
    func list(_ ask: Bool) -> String {
      #"{"type":"active_sessions","machineId":"gpu","sessions":[{"sessionId":"a","cwd":"/w/a","isRunning":false,"phase":"idle","owner":"admin"\#(ask ? ",\"askOpen\":true" : "")}]}"#
    }
    feed(list(false))
    tracker.acknowledge()
    XCTAssertEqual(tracker.light, .idle)
    XCTAssertEqual(feed(list(true)), ["gpu::a"], "新提的问题要闪灯")
    XCTAssertEqual(tracker.light, .permission)
    XCTAssertEqual(tracker.sessions.first?.phase, .permission)
    tracker.acknowledge()
    XCTAssertEqual(tracker.light, .permission, "点开菜单不算回答")
    feed(list(false))
    XCTAssertEqual(tracker.light, .idle, "答完 relay 撤掉 askOpen，灯回原状")
  }

  func testRosterOrderAndDisplayName() {
    feed(sessions("gpubox1.tail.ts.net", [
      ("cc-7d1f0c1e", "/home/sam/proj-z", false, "idle", "admin"),
      ("w", "/w", true, "running", "admin"),
    ]))
    feed(sessions("m", [("p", "/p", false, "waiting", "admin")]))
    XCTAssertEqual(Set(tracker.sessions.map(\.menuName)), ["p", "w", "proj-z"], "默认不显示机器")
    XCTAssertEqual(tracker.summary, "灯=permission（等你确认 1 · 完成 · 等你 0 · 工作中 1 · 空闲 1）")
  }

  func testDuplicateNamesGetSuffixOnlyWhenNeeded() {
    feed(sessions("workbox", [("api", "/w/api", false, "idle", "admin"),
                              ("cc-1111aaaa-x", "/Users/kai/proj", false, "idle", "admin"),
                              ("cc-2222bbbb-y", "/tmp/proj", false, "idle", "admin")]))
    feed(sessions("gpubox1.tail.ts.net", [("api", "/home/api", false, "idle", "admin"),
                                             ("solo", "/home/solo", false, "idle", "admin")]))
    XCTAssertEqual(Set(tracker.sessions.map(\.menuName)), [
      "api · gpubox1", "api · workbox",                     // 跨机重名：加机器短名
      "proj · workbox/1111aaaa", "proj · workbox/2222bbbb",    // 同机也重名：再加会话 ID 前 8 位
      "solo",
    ])
  }

  func testUserSwitchResetsMemory() {
    feed(sessions("m", [("a", "/w", true, "running", "admin")]))
    feed(#"{"type":"whoami","username":"alice","role":"user"}"#)
    XCTAssertEqual(tracker.light, .empty)
  }

  func testSessionsBeforeWhoamiAreIgnored() {
    var t = SessionTracker(config: .defaults)
    t.apply(RelayMessage.decode(sessions("m", [("a", "/w", true, "running", "admin")]))!)
    XCTAssertEqual(t.light, .empty)
  }
}
