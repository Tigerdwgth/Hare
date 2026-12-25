import XCTest
@testable import HareMenuCore

/// 与 packages/server/session-phase.js 的 runningSessionTitle 同一套规则（网页那边由 server-parity.test.js 核对）
final class SessionTitleTests: XCTestCase {
  private func title(_ sessionId: String, _ cwd: String, autoSpawned: Bool = false) -> String {
    SessionTitle.runningSessionTitle(sessionId: sessionId, cwd: cwd, autoSpawned: autoSpawned)
  }

  func testAutomaticIdsShowTheFolder() {
    for id in ["", "cc-1712345678", "new-claude-17", "new-codex-17", "new-agy-17", "new-opencode-17", "new-bash-17",
               "0f8fad5b-d9cb-469f-a165-70867728950e"] {
      XCTAssertEqual(title(id, "/home/a/proj"), "proj", id)
    }
    XCTAssertEqual(title("cc-17", "  /w/x/ "), "x")
    XCTAssertEqual(title("cc-17", "/"), "/")
  }

  func testAutomaticIdsWithoutAFolderLoseTheirPrefix() {
    XCTAssertEqual(title("new-agy-17", ""), "17")
    XCTAssertEqual(SessionTitle.stripSessionPrefix("agy-17"), "17")
    XCTAssertEqual(title("", ""), "/")
  }

  func testOtherNamesAndWorkersShowTheirOwnName() {
    for id in ["fix-bug", "bash-1", "codex-abc", "agy-abc"] { XCTAssertEqual(title(id, "/home/a/proj"), id) }
    for id in ["cc-parser", "new-codex-check"] { XCTAssertEqual(title(id, "/workspace", autoSpawned: true), id) }
  }
}
