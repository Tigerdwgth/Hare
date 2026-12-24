import XCTest

/// The system's share sheet in other apps, with Hare's extension in it. The extension runs in its own process, so these
/// also show that both sides use the same storage.
final class ShareUITests: HareUITestCase {
  func testALinkFromSafariWaitsUntilASessionIsPicked() throws {
    let relay = try signedIn()
    let link = "\(relay.otherOrigin)/"
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.open(try XCTUnwrap(URL(string: link)))
    passWelcome(of: safari)
    assertAppears(safari.webViews.staticTexts["Other origin"], in: safari)
    let share = safari.buttons["Share"].firstMatch
    if !share.waitForExistence(timeout: 10) {
      safari.buttons["More"].firstMatch.tap()
      assertAppears(share, in: safari)
    }
    share.tap()
    chooseHare(in: safari)

    app.activate()
    assertAppears(web.staticTexts[link])
    screenshot("share-link")
    app.terminate()
    launch(fresh: false)
    assertAppears(web.staticTexts[link])
    pick(relay.sessionId)
    assertAppears(composer)
    XCTAssertTrue(becomes(composer, "value == %@", link), composer.debugDescription)
  }

  /// The newest picture in the phone's library, which `xcrun simctl addmedia` put there.
  func testAPictureFromPhotosReachesTheMachine() throws {
    let sha256 = try XCTUnwrap(ProcessInfo.processInfo.environment["HARE_PHOTO_SHA256"], "add a PNG with simctl addmedia and pass its SHA-256")
    let relay = try signedIn()
    let photos = XCUIApplication(bundleIdentifier: "com.apple.mobileslideshow")
    photos.launch()
    passWelcome(of: photos)
    let pictures = photos.images.matching(identifier: "PXGGridLayout-Info")
    assertAppears(pictures.firstMatch, in: photos)
    note("photos", of: photos)
    pictures.element(boundBy: pictures.count - 1).tap()
    let share = photos.buttons["Share"].firstMatch
    assertAppears(share, in: photos)
    share.tap()
    chooseHare(in: photos)

    app.activate()
    pick(relay.sessionId)
    assertAppears(composer)
    var uploads: [LiveRelay.Upload] = []
    for _ in 0..<30 {
      uploads = try finish { try await relay.uploads(named: "") }
      if uploads.contains(where: { $0.sha256 == sha256 }) { return }
      Thread.sleep(forTimeInterval: 1)
    }
    XCTFail("the picture did not arrive as it was: \(uploads)")
  }

  private func signedIn() throws -> LiveRelay {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    submit(address: relay.origin)
    signIn(to: relay)
    return relay
  }

  // MARK: In other apps

  /// What Apple's apps show when they are opened for the first time.
  private func passWelcome(of other: XCUIApplication) {
    let button = other.buttons.matching(NSPredicate(format: "label IN {'Continue', 'Not Now'}")).firstMatch
    while button.waitForExistence(timeout: 8) { button.tap() }
  }

  /// Picks Hare in the open share sheet and lets the extension save.
  private func chooseHare(in other: XCUIApplication) {
    let hare = other.descendants(matching: .any).matching(NSPredicate(format: "label == 'Hare' AND elementType IN %@", [
      XCUIElement.ElementType.cell.rawValue, XCUIElement.ElementType.button.rawValue,
    ])).firstMatch
    let more = other.cells["More"].firstMatch
    XCTAssertTrue(hare.waitForExistence(timeout: 20) || more.waitForExistence(timeout: 20), other.debugDescription)
    note("share-sheet", of: other)
    if !hare.exists || !hare.isHittable {
      more.tap()
      assertAppears(hare, in: other)
      note("share-sheet-more", of: other)
    }
    hare.tap()
    let close = other.buttons["share-close"].firstMatch
    assertAppears(close, in: other)
    note("saved", of: other)
    XCTAssertTrue(other.staticTexts["Saved"].exists, other.debugDescription)
    close.tap()
    assertGoes(close)
  }

  private func assertAppears(_ element: XCUIElement, in other: XCUIApplication, line: UInt = #line) {
    if element.waitForExistence(timeout: patience) { return }
    note("missing", of: other)
    XCTFail(other.debugDescription, line: line)
  }

  /// Apple's apps change with every version of iOS, so what was on the screen is worth keeping.
  private func note(_ name: String, of other: XCUIApplication) {
    screenshot(name)
    let elements = XCTAttachment(string: other.debugDescription)
    elements.name = "\(name)-elements"
    elements.lifetime = .keepAlways
    add(elements)
  }

  // MARK: Back in Hare

  /// Picks a session in the page's question. The list of sessions under it has the same names.
  private func pick(_ session: String) {
    let choice = web.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS 'workbox'", session)).firstMatch
    assertAppears(choice)
    choice.tap()
  }
}
