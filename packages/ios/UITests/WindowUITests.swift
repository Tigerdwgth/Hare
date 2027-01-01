import XCTest

/// The app in a small window on an iPad. iPadOS puts three buttons into the window's top left corner, on top of the app,
/// and a tap there is theirs.
final class WindowUITests: HareUITestCase {
  func testNothingIsUnderTheButtonsOfTheWindow() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "only an iPad has windows")
    let relay = try LiveRelay.fromEnvironment()
    launch()
    assertAppears(app.textFields["server-address"])
    makeTheWindowSmall()
    submit(address: relay.origin)
    waitForSignInPage()
    screenshot("window-sign-in")
    app.buttons["switch-server"].tap()
    assertAppears(app.buttons["server"].firstMatch)
    screenshot("window-servers")
    app.buttons["close"].tap()
    signIn(to: relay)
    let menu = web.buttons["Sessions"].firstMatch
    // The page's own menu button must not sit under the window's own row of buttons (measured from the window, not the
    // screen), and it must have got there and stayed there, not just be seen past it once while still on its way.
    let clears = XCTNSPredicateExpectation(predicate: NSPredicate { [app] _, _ in
      MainActor.assumeIsolated { menu.frame.minY - app.windows.firstMatch.frame.minY > 20 }
    }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [clears], timeout: patience), .completed, "the menu button is still at \(menu.frame) in window \(window)")
    screenshot("window-list")
    openSession(of: relay)
    web.buttons["Sessions"].firstMatch.tap()
    assertAppears(web.buttons["New folder"].firstMatch)
    screenshot("window-drawer")
  }

  private func makeTheWindowSmall() {
    let full = window
    app.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 1)).withOffset(CGVector(dx: -5, dy: -5))
      .press(forDuration: 0.4, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.7)))
    let isSmall = XCTNSPredicateExpectation(predicate: NSPredicate { [app] _, _ in MainActor.assumeIsolated { app.windows.firstMatch.frame.width < full.width * 0.8 } }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [isSmall], timeout: patience), .completed, "the window is still \(window)")
  }
}
