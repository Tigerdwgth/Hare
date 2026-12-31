import XCTest

/// The system's share sheet in other apps, with Hare's extension in it. The extension runs in its own process, so these
/// also show that both sides use the same storage.
final class ShareUITests: HareUITestCase {
  /// Shared before the app knows any server, as somebody may do right after the installation.
  func testALinkFromSafariWaitsUntilASessionIsPicked() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    assertAppears(app.textFields["server-address"])
    let link = "\(relay.otherOrigin)/"
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.open(try XCTUnwrap(URL(string: link)))
    passWelcome(of: safari)
    assertAppears(safari.webViews.staticTexts["Other origin"], in: safari)
    let share = safari.buttons["Share"].firstMatch
    // Safari explains this menu the first time, and the first tap only closes the explanation. iOS 26 says "More", iOS 27 "Page Menu".
    let more = safari.buttons.matching(NSPredicate(format: "label IN {'More', 'Page Menu'}")).firstMatch
    for _ in 0..<3 where !share.exists {
      XCTAssertTrue(more.exists, safari.debugDescription)
      more.tap()
      _ = share.waitForExistence(timeout: 10)
    }
    assertAppears(share, in: safari)
    share.tap()
    chooseHare(in: safari)

    app.activate()
    assertAppears(text(startingWith: "What you shared is waiting here"))
    screenshot("share-waits-for-a-server")
    submit(address: relay.origin)
    enterPassword(of: relay)
    assertAppears(web.staticTexts[link])
    screenshot("share-link")
    app.terminate()
    launch(fresh: false)
    assertAppears(web.staticTexts[link])
    pickTheSession()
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
    let share = photos.buttons["Share"].firstMatch
    // On a busy test machine the first-time questions come after the pictures, and swallow the tap.
    for _ in 0..<4 where !share.exists {
      // Photos calls its pictures "not hittable", so the tap goes to the place.
      pictures.element(boundBy: pictures.count - 1).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
      if !share.waitForExistence(timeout: 15) { passWelcome(of: photos) }
    }
    assertAppears(share, in: photos)
    share.tap()
    chooseHare(in: photos)

    app.activate()
    pickTheSession()
    assertAppears(composer)
    var uploads: [LiveRelay.Upload] = []
    // The page uploads it once the terminal is connected.
    for _ in 0..<120 {
      uploads = try finish { try await relay.uploads(named: "") }
      if uploads.contains(where: { $0.sha256 == sha256 }) { return }
      Thread.sleep(forTimeInterval: 1)
    }
    note("not-arrived", of: app)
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
    let words = NSPredicate(format: "label IN {'Continue', 'Not Now', 'Don’t Allow'}")
    let welcome = other.buttons.matching(words).firstMatch
    let permission = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons.matching(words).firstMatch
    while true {
      let shown = welcome.waitForExistence(timeout: 6) ? welcome : permission
      guard shown.waitForExistence(timeout: 6) else { return }
      shown.tap()
      // On a slow machine the button is still there for a while after its tap. If it stays, it is the one of the next screen.
      _ = shown.waitForNonExistence(timeout: 6)
    }
  }

  /// Picks Hare in the open share sheet and lets the extension save.
  private func chooseHare(in other: XCUIApplication) {
    let hare = other.descendants(matching: .any).matching(NSPredicate(format: "label == 'Hare'")).firstMatch
    let apps = other.cells.matching(NSPredicate(format: "label IN {'Reminders', 'Messages', 'Mail', 'Journal', 'Freeform', 'News', 'More', 'Hare'}"))
    assertAppears(apps.firstMatch, in: other)
    note("share-sheet", of: other)
    // The row of apps goes on beyond the right edge and ends with "More", which lists all of them.
    for _ in 0..<4 where !isInSight(hare, of: other) {
      let more = other.cells["More"].firstMatch
      if isInSight(more, of: other) {
        more.tap()
        assertAppears(hare, in: other)
        note("share-sheet-more", of: other)
      } else {
        let height = apps.firstMatch.frame.midY / other.frame.height
        other.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: height))
          .press(forDuration: 0.05, thenDragTo: other.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: height)))
      }
    }
    hare.tap()
    let close = other.buttons["share-close"].firstMatch
    assertAppears(close, in: other)
    note("saved", of: other)
    XCTAssertTrue(other.staticTexts["Saved"].exists, other.debugDescription)
    close.tap()
    assertGoes(close)
  }

  private func isInSight(_ element: XCUIElement, of other: XCUIApplication) -> Bool {
    element.exists && other.frame.contains(CGPoint(x: element.frame.midX, y: element.frame.midY)) && element.isHittable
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

  /// Picks the only session in the page's question. Its name is in two pieces, so the machine's name tells the button.
  private func pickTheSession() {
    let choice = web.buttons.matching(NSPredicate(format: "label CONTAINS 'workbox'")).firstMatch
    assertAppears(choice)
    choice.tap()
  }
}
