import XCTest
@testable import HareMenuCore

final class IslandSettingsTests: XCTestCase {
  func testDefaultsAndWhatIsKept() throws {
    let suite = "com.hare.menubar.test-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let settings = IslandSettings(defaults: defaults)
    XCTAssertTrue(settings.opensWhenWaiting)
    XCTAssertTrue(settings.showsLamp)
    XCTAssertNil(settings.screen)
    settings.opensWhenWaiting = false
    settings.showsLamp = false
    settings.screen = (id: "B", name: "Studio")
    let again = IslandSettings(defaults: defaults)
    XCTAssertFalse(again.opensWhenWaiting)
    XCTAssertFalse(again.showsLamp)
    XCTAssertEqual(again.screen?.id, "B")
    XCTAssertEqual(again.screen?.name, "Studio")
    again.screen = nil
    XCTAssertNil(settings.screen)
  }
}
