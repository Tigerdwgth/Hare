import XCTest
@testable import HareMenuCore

final class SessionPhaseTests: XCTestCase {
  func testEveryWirePhaseHasAMenuLightInPriorityOrder() {
    XCTAssertEqual(SessionPhase.ranked, [.permission, .question, .done, .working, .idle])
    XCTAssertEqual(Set(SessionPhase.ranked), Set(SessionPhase.allCases))
    for phase in SessionPhase.allCases {
      XCTAssertEqual(AggregateLight(phase: phase).phase, phase)
    }
    XCTAssertNil(AggregateLight.empty.phase)
  }
}
