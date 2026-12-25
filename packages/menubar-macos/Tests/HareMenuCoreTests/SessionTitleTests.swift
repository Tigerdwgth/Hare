import Foundation
import XCTest
@testable import HareMenuCore

/// 网页和通知那边由 packages/server/frontend/tests/server-parity.test.js 核对，读的是同一张表
final class SessionTitleTests: XCTestCase {
  private struct Table: Decodable {
    struct Session: Decodable {
      let sessionId: String, cwd: String, name: String, idPart: String
      let autoSpawned: Bool?
    }
    let sessions: [Session]
    let machines: [String: String]
  }

  func testNamesFollowTheTableSharedWithTheWebPage() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../session-names.json")
    let table = try JSONDecoder().decode(Table.self, from: Data(contentsOf: file))
    XCTAssertGreaterThan(table.sessions.count, 0)
    for s in table.sessions {
      let spawned = s.autoSpawned ?? false
      XCTAssertEqual(SessionTitle.runningSessionTitle(sessionId: s.sessionId, cwd: s.cwd, autoSpawned: spawned), s.name, s.sessionId)
      XCTAssertEqual(SessionTitle.distinctIdPart(sessionId: s.sessionId, autoSpawned: spawned), s.idPart, s.sessionId)
    }
    for (id, short) in table.machines { XCTAssertEqual(SessionTitle.shortMachineId(id), short, id) }
  }
}
