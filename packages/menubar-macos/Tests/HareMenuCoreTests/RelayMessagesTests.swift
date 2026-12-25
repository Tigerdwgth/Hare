import XCTest
@testable import HareMenuCore

/// 用 relay 实际下发的形状解码（字段取自 packages/server/relay.js 的 _addBrowser / _machineListMessage /
/// PROJECTIONS.active_sessions（_filterSessions）与开发机 lib/daemon.js 发出的 hook_event）
final class RelayMessagesTests: XCTestCase {
  func testWhoami() {
    XCTAssertEqual(RelayMessage.decode(#"{"type":"whoami","username":"admin","role":"admin","publicHttpsOrigin":null}"#),
                   .whoami(username: "admin", role: "admin", publicHttpsOrigin: nil))
    XCTAssertEqual(RelayMessage.decode(#"{"type":"whoami","username":"admin","role":"admin","publicHttpsOrigin":"https://relay.example.com"}"#),
                   .whoami(username: "admin", role: "admin", publicHttpsOrigin: "https://relay.example.com"))
    XCTAssertEqual(RelayMessage.decode(#"{"type":"whoami","username":"alice","role":"admin","publicHttpsOrigin":null,"serverId":"Zm9vYmFyYmF6cXV4","entries":["http://100.64.0.10:3000","http://100.64.0.11:3000"]}"#),
                   .whoami(username: "alice", role: "admin", publicHttpsOrigin: nil, entries: ["http://100.64.0.10:3000", "http://100.64.0.11:3000"]))
  }

  func testOpenPages() {
    XCTAssertEqual(RelayMessage.decode(#"{"type":"open_pages","origins":["https://workbox.example.ts.net:3443","http://localhost:3000"]}"#),
                   .openPages(["https://workbox.example.ts.net:3443", "http://localhost:3000"]))
    XCTAssertEqual(RelayMessage.decode(#"{"type":"open_pages","origins":[]}"#), .openPages([]))
    XCTAssertNil(RelayMessage.decode(#"{"type":"open_pages"}"#))
  }

  func testMachineList() {
    let text = #"""
    {"type":"machine_list","machines":[
      {"machineId":"workbox","defaultWorkDir":"/Users/kai","stats":null,"capabilities":["messaging/1","tasks/1"],
       "load":{"agentSessions":2,"running":1,"idle":1,"waiting":0}},
      {"machineId":"gpubox1-dev","defaultWorkDir":"","stats":null,"capabilities":[],"load":null}]}
    """#
    XCTAssertEqual(RelayMessage.decode(text), .machineList(["workbox", "gpubox1-dev"]))
  }

  func testActiveSessionsAdminProjectionKeepsOwnerShapes() {
    let text = #"""
    {"type":"active_sessions","machineId":"workbox","sessions":[
      {"sessionId":"Hare","cwd":"/Users/kai/Hare","mtime":1764100000000,"tool":"claude","folderId":null,
       "statusPhase":"working","statusAt":12,"completionId":null,"completionUnread":false,"agent":"claude","conversationId":"0b7c…","owner":"admin","canShare":true,"sharedBy":null},
      {"sessionId":"robin-paper","cwd":"/Users/kai/robin/paper","mtime":1,"tool":"codex","folderId":"f1","isRunning":false,
       "statusPhase":"idle","statusAt":14,"completionId":null,"completionUnread":false,"agent":"codex","owner":null,"canShare":true,"sharedBy":null},
      {"sessionId":"old","cwd":"/tmp","mtime":1,"statusPhase":"question","statusAt":15,"completionId":null,"completionUnread":false,"tool":"zsh","folderId":null,"isRunning":false,"canShare":false,"sharedBy":"robin"},
      {"cwd":"/no/id"}
    ]}
    """#
    guard case .activeSessions(let mid, let sessions)? = RelayMessage.decode(text) else { return XCTFail("没解出来") }
    XCTAssertEqual(mid, "workbox")
    XCTAssertEqual(sessions.count, 3, "没有 sessionId 的项丢掉")
    XCTAssertEqual(sessions[0], ActiveSession(sessionId: "Hare", cwd: "/Users/kai/Hare", tool: "claude",
                                              statusPhase: .working, statusAt: 12, owner: .user("admin"), mtime: 1764100000000))
    XCTAssertEqual(sessions[1].owner, .unowned)
    XCTAssertEqual(sessions[2].owner, .absent)
    XCTAssertEqual(sessions[2].statusPhase, .question)
    XCTAssertEqual(sessions[2].sharedBy, "robin")
  }

  func testActiveSessionTitleAndWorkerFlagAreOptional() {
    let text = #"""
    {"type":"active_sessions","machineId":"workbox","sessions":[
      {"sessionId":"new-claude-1","cwd":"/w","statusPhase":"idle","statusAt":0,"completionUnread":false,
       "title":"Fix login","titleSource":"auto","agentTitle":"Fix login"},
      {"sessionId":"cc-parser","cwd":"/w","statusPhase":"idle","statusAt":0,"completionUnread":false,"autoSpawned":true},
      {"sessionId":"api","cwd":"/w","statusPhase":"idle","statusAt":0,"completionUnread":false,"agentTitle":"Fix login"}
    ]}
    """#
    XCTAssertEqual(RelayMessage.decode(text), .activeSessions(machineId: "workbox", sessions: [
      ActiveSession(sessionId: "new-claude-1", cwd: "/w", title: "Fix login"),
      ActiveSession(sessionId: "cc-parser", cwd: "/w", autoSpawned: true),
      ActiveSession(sessionId: "api", cwd: "/w"),
    ]))
  }

  func testRawHookDoesNotOverrideRelayProjection() {
    XCTAssertNil(RelayMessage.decode(#"{"type":"hook_event","machineId":"workbox","sessionId":"one","hookEvent":"Stop"}"#))
  }

  func testIgnoresContentBearingMessages() {
    XCTAssertNil(RelayMessage.decode(#"{"type":"pty_data","machineId":"m","sessionId":"s","data":"aGk="}"#))
    XCTAssertNil(RelayMessage.decode("not json"))
  }
}
