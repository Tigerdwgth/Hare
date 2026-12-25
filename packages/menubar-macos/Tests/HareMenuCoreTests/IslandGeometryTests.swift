import XCTest
@testable import HareMenuCore

final class IslandGeometryTests: XCTestCase {
  private let laptop = IslandScreen(id: "A", name: "Built-in", frame: CGRect(x: 0, y: 0, width: 1512, height: 982),
                                    isBuiltin: true, isMain: false, notch: CGSize(width: 189, height: 32), menuBarHeight: 33)
  /// 摆在笔记本右上方的外接显示器，原点不在 0
  private let external = IslandScreen(id: "B", name: "Studio", frame: CGRect(x: 1512, y: 200, width: 1920, height: 1080),
                                      isBuiltin: false, isMain: true, notch: nil, menuBarHeight: 24)

  func testTheScreenIsTheChosenOneThenTheBuiltInThenTheMainOne() {
    let screens = [external, laptop]
    XCTAssertEqual(IslandScreen.choose(from: screens, wanted: nil), laptop)
    XCTAssertEqual(IslandScreen.choose(from: screens, wanted: "B"), external)
    XCTAssertEqual(IslandScreen.choose(from: screens, wanted: "gone"), laptop)
    XCTAssertEqual(IslandScreen.choose(from: [external], wanted: nil), external)
    XCTAssertNil(IslandScreen.choose(from: [], wanted: nil))
  }

  /// 合着盖子启动：没有屏幕，鼠标报在原点，不能当成停在岛上
  func testWithoutAScreenThePointerIsNeverOnTheIsland() {
    let geometry = IslandGeometry(screen: .disconnected)
    XCTAssertFalse(geometry.contains(.zero, shape: geometry.tuckedAway()))
  }

  func testWithoutActivityTheIslandIsNoWiderThanTheNotch() {
    let geometry = IslandGeometry(screen: laptop)
    XCTAssertEqual(geometry.closed(IslandActivity()).size, laptop.notch)
    XCTAssertEqual(geometry.tuckedAway(), geometry.closed(IslandActivity()))
  }

  func testTheIslandGrowsEquallyOnBothSidesOfTheNotch() {
    let geometry = IslandGeometry(screen: laptop)
    for activity in [IslandActivity(working: 1), IslandActivity(waiting: 12), IslandActivity(waiting: 1, working: 14)] {
      let shape = geometry.closed(activity)
      let side = (shape.size.width - 189) / 2
      XCTAssertGreaterThanOrEqual(side, IslandGeometry.leftWidth(activity) + 17)
      XCTAssertGreaterThanOrEqual(side, IslandGeometry.rightWidth(activity) + 17)
      XCTAssertEqual(geometry.frame(of: shape).midX, laptop.frame.midX)
      XCTAssertEqual(geometry.frame(of: shape).maxY, laptop.frame.maxY)
      XCTAssertEqual(shape.size.height, 32)
    }
  }

  func testThePillStaysCompactAndHidesAboveTheEdge() {
    let geometry = IslandGeometry(screen: external)
    let busy = geometry.closed(IslandActivity(waiting: 2, working: 3))
    XCTAssertLessThan(busy.outerWidth, 120)
    XCTAssertEqual(busy.size.height, 24)
    let hidden = geometry.tuckedAway()
    XCTAssertTrue(hidden.isTuckedAway)
    let middle = external.frame.midX, top = external.frame.maxY
    XCTAssertTrue(geometry.contains(CGPoint(x: middle, y: top), shape: hidden))
    XCTAssertFalse(geometry.contains(CGPoint(x: middle, y: top - 10), shape: hidden))
    XCTAssertTrue(geometry.contains(CGPoint(x: middle, y: top - 10), shape: busy))
    XCTAssertFalse(geometry.contains(CGPoint(x: middle + 100, y: top), shape: hidden))
  }

  func testOpenedSizeFollowsTheListUpToTheLimit() {
    let geometry = IslandGeometry(screen: laptop)
    XCTAssertEqual(geometry.openedList(rows: 12).size, CGSize(width: 480, height: 320))
    XCTAssertLessThan(geometry.openedList(rows: 2).size.height, 200)
    XCTAssertGreaterThan(geometry.openedList(rows: 3).size.height, geometry.openedList(rows: 2).size.height)
    XCTAssertEqual(geometry.openedMenu().size.height, 320)
    var small = external
    small.frame.size.width = 1024
    XCTAssertEqual(IslandGeometry(screen: small).openedWidth, 1024 * 0.4)
  }

  func testTheWindowIsExactlyTheIslandWhenItIsStill() {
    let geometry = IslandGeometry(screen: external)
    let shape = geometry.closed(IslandActivity(working: 2))
    XCTAssertEqual(geometry.windowFrame(of: shape, moving: false), geometry.frame(of: shape))
    let moving = geometry.windowFrame(of: shape, moving: true)
    XCTAssertEqual(moving.midX, external.frame.midX)
    XCTAssertEqual(moving.maxY, external.frame.maxY)
    XCTAssertTrue(moving.contains(geometry.frame(of: shape)))
  }

  func testOnlyScreensWithANotchHaveOneToClick() {
    let point = CGPoint(x: laptop.frame.midX, y: laptop.frame.maxY - 5)
    XCTAssertTrue(IslandGeometry(screen: laptop).isOnNotch(point))
    XCTAssertFalse(IslandGeometry(screen: laptop).isOnNotch(CGPoint(x: point.x + 120, y: point.y)))
    XCTAssertFalse(IslandGeometry(screen: external).isOnNotch(CGPoint(x: external.frame.midX, y: external.frame.maxY)))
  }
}
