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
       "isRunning":true,"phase":"running","agent":"claude","conversationId":"0b7c…","owner":"admin","canShare":true,"sharedBy":null},
      {"sessionId":"robin-paper","cwd":"/Users/kai/robin/paper","mtime":1,"tool":"codex","folderId":"f1","isRunning":false,
       "phase":"idle","agent":"codex","owner":null,"canShare":true,"sharedBy":null},
      {"sessionId":"old","cwd":"/tmp","mtime":1,"tool":"zsh","folderId":null,"isRunning":false,"canShare":false,"sharedBy":"robin"},
      {"cwd":"/no/id"}
    ]}
    """#
    guard case .activeSessions(let mid, let sessions)? = RelayMessage.decode(text) else { return XCTFail("没解出来") }
    XCTAssertEqual(mid, "workbox")
    XCTAssertEqual(sessions.count, 3, "没有 sessionId 的项丢掉")
    XCTAssertEqual(sessions[0], ActiveSession(sessionId: "Hare", cwd: "/Users/kai/Hare", tool: "claude",
                                              isRunning: true, phase: "running", owner: .user("admin"), mtime: 1764100000000))
    XCTAssertEqual(sessions[1].owner, .unowned)
    XCTAssertEqual(sessions[2].owner, .absent)
    XCTAssertNil(sessions[2].phase, "旧 daemon 不带 phase")
    XCTAssertEqual(sessions[2].sharedBy, "robin")
  }

  func testHookEvent() {
    let text = #"""
    {"type":"hook_event","hookEvent":"Stop","hookState":"done","sessionId":"7d1f0c1e-2b8a-4c55-9a3e-0f6f3f0a8b11",
     "tmuxSession":"cc-7d1f0c1e-2b8a-4c55-9a3e-0f6f3f0a8b11","cwd":"/Users/kai/x","machineId":"workbox"}
    """#
    XCTAssertEqual(RelayMessage.decode(text), .hookEvent(HookEvent(
      machineId: "workbox", hookEvent: "Stop", hookState: "done",
      sessionId: "7d1f0c1e-2b8a-4c55-9a3e-0f6f3f0a8b11", tmuxSession: "cc-7d1f0c1e-2b8a-4c55-9a3e-0f6f3f0a8b11")))
  }

  func testIgnoresContentBearingMessages() {
    XCTAssertNil(RelayMessage.decode(#"{"type":"pty_data","machineId":"m","sessionId":"s","data":"aGk="}"#))
    XCTAssertNil(RelayMessage.decode("not json"))
  }
}
