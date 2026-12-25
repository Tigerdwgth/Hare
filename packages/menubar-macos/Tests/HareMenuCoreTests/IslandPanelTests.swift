import CoreGraphics
import XCTest
@testable import HareMenuCore

final class IslandPanelTests: XCTestCase {
  private let start = Date(timeIntervalSince1970: 1_790_000_000)
  private var panel = IslandPanel()

  private let away = CGPoint(x: 100, y: 100), onIsland = CGPoint(x: 700, y: 970)

  override func setUp() { panel = IslandPanel() }

  private func point(_ inside: Bool, _ now: Date) { panel.pointer(at: inside ? onIsland : away, inside: inside, now: now) }

  func testRestingOnTheIslandForASecondOpensIt() {
    point(true, start)
    panel.fire(now: start + 0.9)
    XCTAssertFalse(panel.isOpen)
    panel.fire(now: start + 1)
    XCTAssertEqual(panel.cause, .hover)
    XCTAssertNil(panel.deadline)
  }

  func testOpenedByRestingOnItItClosesSoonAfterThePointerLeaves() {
    func openByHover() {
      point(true, start)
      panel.fire(now: start + 1)
      XCTAssertEqual(panel.cause, .hover)
    }
    openByHover()
    point(false, start + 5)
    XCTAssertEqual(panel.deadline, start + 5 + IslandPanel.leaveDelay)
    point(true, start + 5.5)
    XCTAssertNil(panel.deadline, "又回来了")
    point(false, start + 9)
    panel.fire(now: start + 9 + IslandPanel.leaveDelay)
    XCTAssertFalse(panel.isOpen)

    openByHover()
    panel.press(inside: true, onNotch: false, now: start + 2)
    XCTAssertEqual(panel.cause, .click)
    point(false, start + 3)
    XCTAssertNil(panel.deadline, "点过一下就不自动收")
  }

  /// 岛展开时正好盖在停着的鼠标下面：鼠标没动过之前，照常自动收起，点击算点在下面的窗口上
  func testAPointerThatWasAlreadyThereDoesNotCountUntilItMoves() {
    let nudged = CGPoint(x: onIsland.x + 2, y: onIsland.y - 1), moved = CGPoint(x: onIsland.x + 20, y: onIsland.y)
    func open() {
      panel.open(.waiting, pointer: onIsland, now: start)
      point(true, start)
      XCTAssertFalse(panel.isPointerOnIsland)
      XCTAssertEqual(panel.deadline, start + IslandPanel.autoCloseDelay)
    }
    open()
    panel.pointer(at: nudged, inside: true, now: start + 3)
    XCTAssertFalse(panel.isPointerOnIsland)
    panel.fire(now: start + IslandPanel.autoCloseDelay)
    XCTAssertFalse(panel.isOpen)
    // 收起以后鼠标还停在刘海上，不会马上又因为停留而展开
    point(true, start + 7)
    XCTAssertNil(panel.deadline)
    point(false, start + 8)

    open()
    panel.press(inside: true, onNotch: false, now: start + 1)
    XCTAssertFalse(panel.isOpen)
    point(false, start + 2)

    open()
    panel.pointer(at: moved, inside: true, now: start + 1)
    XCTAssertTrue(panel.isPointerOnIsland)
    XCTAssertNil(panel.deadline)
    panel.press(inside: true, onNotch: false, now: start + 2)
    XCTAssertEqual(panel.cause, .click)
  }

  func testPassingOverTheIslandDoesNotOpenIt() {
    point(true, start)
    point(false, start + 0.5)
    XCTAssertNil(panel.deadline)
    panel.fire(now: start + 5)
    XCTAssertFalse(panel.isOpen)
  }

  func testAClickOnTheNotchClosesAndTheRestingPointerDoesNotReopen() {
    point(true, start)
    panel.press(inside: true, onNotch: true, now: start)
    XCTAssertEqual(panel.cause, .click)
    panel.press(inside: true, onNotch: false, now: start)
    XCTAssertTrue(panel.isOpen)
    panel.press(inside: true, onNotch: true, now: start)
    XCTAssertFalse(panel.isOpen)
    XCTAssertNil(panel.deadline)
    point(true, start + 1)
    XCTAssertNil(panel.deadline)
  }

  func testOpenedForAWaitingSessionItClosesByItselfUnlessThePointerIsOnIt() {
    panel.open(.waiting, pointer: away, now: start)
    XCTAssertEqual(panel.deadline, start + IslandPanel.autoCloseDelay)
    point(true, start + 5)
    XCTAssertNil(panel.deadline)
    panel.fire(now: start + 60)
    XCTAssertTrue(panel.isOpen)
    point(false, start + 60)
    panel.fire(now: start + 60 + IslandPanel.autoCloseDelay)
    XCTAssertFalse(panel.isOpen)
  }

  func testAnotherWaitingSessionStartsTheCountdownAgain() {
    panel.open(.waiting, pointer: away, now: start)
    panel.open(.waiting, pointer: away, now: start + 4)
    XCTAssertEqual(panel.deadline, start + 4 + IslandPanel.autoCloseDelay)
  }

  func testClickingInsideKeepsItOpenAndAWaitingSessionDoesNotTakeOverAnOpenIsland() {
    panel.open(.waiting, pointer: away, now: start)
    point(true, start + 1)
    panel.press(inside: true, onNotch: false, now: start + 1)
    XCTAssertEqual(panel.cause, .click)
    panel.show(.menu)
    panel.open(.waiting, pointer: away, now: start + 2)
    XCTAssertEqual(panel.cause, .click)
    XCTAssertEqual(panel.page, .menu)
    XCTAssertNil(panel.deadline)
    panel.close()
    XCTAssertEqual(panel.page, .list)
  }
}
