import XCTest
@testable import HareMenuCore

final class IslandPanelTests: XCTestCase {
  private let start = Date(timeIntervalSince1970: 1_790_000_000)
  private var panel = IslandPanel()

  override func setUp() { panel = IslandPanel() }

  func testRestingOnTheIslandForASecondOpensIt() {
    panel.pointer(inside: true, now: start)
    panel.fire(now: start + 0.9)
    XCTAssertFalse(panel.isOpen)
    panel.fire(now: start + 1)
    XCTAssertEqual(panel.cause, .hover)
    XCTAssertNil(panel.deadline)
    panel.pointer(inside: false, now: start + 2)
    XCTAssertTrue(panel.isOpen)
    panel.press(inside: false, onNotch: false, now: start + 3)
    XCTAssertFalse(panel.isOpen)
  }

  func testPassingOverTheIslandDoesNotOpenIt() {
    panel.pointer(inside: true, now: start)
    panel.pointer(inside: false, now: start + 0.5)
    XCTAssertNil(panel.deadline)
    panel.fire(now: start + 5)
    XCTAssertFalse(panel.isOpen)
  }

  func testAClickOnTheNotchClosesAndTheRestingPointerDoesNotReopen() {
    panel.pointer(inside: true, now: start)
    panel.press(inside: true, onNotch: true, now: start)
    XCTAssertEqual(panel.cause, .click)
    panel.press(inside: true, onNotch: false, now: start)
    XCTAssertTrue(panel.isOpen)
    panel.press(inside: true, onNotch: true, now: start)
    XCTAssertFalse(panel.isOpen)
    XCTAssertNil(panel.deadline)
    panel.pointer(inside: true, now: start + 1)
    XCTAssertNil(panel.deadline)
  }

  func testOpenedForAWaitingSessionItClosesByItselfUnlessThePointerIsOnIt() {
    panel.open(.waiting, now: start)
    XCTAssertEqual(panel.deadline, start + IslandPanel.autoCloseDelay)
    panel.pointer(inside: true, now: start + 5)
    XCTAssertNil(panel.deadline)
    panel.fire(now: start + 60)
    XCTAssertTrue(panel.isOpen)
    panel.pointer(inside: false, now: start + 60)
    panel.fire(now: start + 60 + IslandPanel.autoCloseDelay)
    XCTAssertFalse(panel.isOpen)
  }

  func testAnotherWaitingSessionStartsTheCountdownAgain() {
    panel.open(.waiting, now: start)
    panel.open(.waiting, now: start + 4)
    XCTAssertEqual(panel.deadline, start + 4 + IslandPanel.autoCloseDelay)
  }

  func testClickingInsideKeepsItOpenAndAWaitingSessionDoesNotTakeOverAnOpenIsland() {
    panel.open(.waiting, now: start)
    panel.press(inside: true, onNotch: false, now: start + 1)
    XCTAssertEqual(panel.cause, .click)
    panel.show(.menu)
    panel.open(.waiting, now: start + 2)
    XCTAssertEqual(panel.cause, .click)
    XCTAssertEqual(panel.page, .menu)
    XCTAssertNil(panel.deadline)
    panel.close()
    XCTAssertEqual(panel.page, .list)
  }
}
