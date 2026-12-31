import XCTest

final class JourneyUITests: HareUITestCase {
  override func tearDown() async throws {
    XCUIDevice.shared.orientation = .portrait
  }

  func testFromTheFirstStartToTyping() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    assertAppears(text(startingWith: "Hare shows the terminal sessions of your own computers"))
    XCTAssertTrue(text(startingWith: "What you type goes to this server").isHittable, "said before anything is sent")
    for link in ["setup", "help", "privacy"] { XCTAssertTrue(app.buttons[link].exists, link) }
    screenshot("first-start")
    submit(address: "ftp://workbox")
    assertAppears(text(startingWith: "This is not a server address"))
    submit(address: relay.origin, replacing: "ftp://workbox")
    waitForSignInPage()
    assertAppears(app.buttons["switch-server"])
    signIn(to: relay)
    assertGoes(app.buttons["switch-server"])
    screenshot("signed-in")

    openSession(of: relay)
    composer.tap()
    let keyboard = app.keyboards.firstMatch
    assertAppears(keyboard)
    screenshot("keyboard")
    XCTAssertLessThanOrEqual(send.frame.maxY, keyboard.frame.minY + 1, "the keys are behind the keyboard")
    // Between the two are the bar above the keyboard and the page's own room for the home indicator.
    XCTAssertGreaterThan(send.frame.maxY, keyboard.frame.minY - keyboard.frame.height, "room is made for the keyboard once, not twice")
    try run(writing: "typed-42", to: "typed.txt", on: relay)
  }

  func testComingBackToTheSession() throws {
    let relay = try startInTheSession()
    // The relay goes away while the app is in the background.
    XCUIDevice.shared.press(.home)
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: patience))
    try finish { try await relay.control("/relay/restart") }
    app.activate()
    assertAppears(composer)
    try run(writing: "resumed-43", to: "resumed.txt", on: relay)

    XCUIDevice.shared.press(.home)
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: patience))
    app.terminate()
    launch(fresh: false)
    assertAppears(composer)
    XCTAssertFalse(web.secureTextFields.firstMatch.exists)
    try run(writing: "again-44", to: "again.txt", on: relay)
    screenshot("after-restart")
  }

  private func startInTheSession() throws -> LiveRelay {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    submit(address: relay.origin)
    signIn(to: relay)
    openSession(of: relay)
    return relay
  }

  /// A swipe from the left edge closes what is open in the page, and does nothing else.
  func testTheEdgeClosesTheDrawer() throws {
    _ = try startInTheSession()
    web.buttons["Sessions"].firstMatch.tap()
    let drawer = web.buttons["New folder"].firstMatch
    assertAppears(drawer)
    screenshot("drawer")
    swipeFromTheEdge()
    assertGoes(drawer)
    assertAppears(composer)
    swipeFromTheEdge()
    assertAppears(composer)
  }

  private func swipeFromTheEdge() {
    app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.4)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.4)))
  }

  func testTheScreenTurns() throws {
    _ = try startInTheSession()
    XCUIDevice.shared.orientation = .landscapeLeft
    // The page's own button at the right end of its header is beyond what a phone held upright shows.
    let more = web.buttons["More"].firstMatch
    let isWide = XCTNSPredicateExpectation(predicate: NSPredicate { [app] _, _ in MainActor.assumeIsolated { more.frame.minX > app.frame.height } }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [isWide], timeout: patience), .completed, "the page did not turn with the screen: \(more.frame) in \(app.frame)")
    XCTAssertTrue(app.frame.contains(composer.frame), "\(composer.frame) is outside \(app.frame)")
    screenshot("landscape")
    XCUIDevice.shared.orientation = .portrait
    assertAppears(composer)
  }

  func testTheListOfServers() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    submit(address: relay.origin)
    waitForSignInPage()
    screenshot("sign-in")
    app.buttons["switch-server"].tap()
    assertAppears(app.buttons["server"].firstMatch)
    for link in ["help", "privacy"] { XCTAssertTrue(app.buttons[link].isHittable, link) }
    app.buttons["server-actions"].firstMatch.tap()
    app.buttons["Rename"].firstMatch.tap()
    let name = app.alerts.textFields.firstMatch
    assertAppears(name)
    type("Home", into: name)
    app.alerts.buttons["Save"].tap()
    assertAppears(app.buttons.element(matching: NSPredicate(format: "identifier == 'server' AND label BEGINSWITH 'Home'")))
    try assertTheListFollowsThePhonesLook()

    app.buttons["close"].tap()
    assertAppears(english)
    app.buttons["switch-server"].tap()
    app.buttons["server-actions"].firstMatch.tap()
    app.buttons["Remove"].firstMatch.tap()
    assertAppears(app.alerts.firstMatch)
    app.alerts.buttons["Remove"].tap()
    assertAppears(app.textFields["server-address"])
  }

  /// The app cannot change the phone's setting, so whoever starts the tests says what it is.
  private func assertTheListFollowsThePhonesLook() throws {
    let isDark = ProcessInfo.processInfo.environment["HARE_PHONE_IS_DARK"] != nil
    screenshot(isDark ? "servers-dark" : "servers-light")
    let brightness = try brightness()
    XCTAssertTrue(isDark ? brightness < 0.2 : brightness > 0.8, "dark: \(isDark), brightness \(brightness)")
  }

  /// Any app or web page can send such a link, so nothing is opened before the user taps Connect.
  func testALinkFillsInTheForm() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    assertAppears(app.textFields["server-address"])
    // XCTest starts the app again for this.
    app.open(try XCTUnwrap(URL(string: "hare://add?url=\(relay.redirectOrigin)/m")))
    XCTAssertTrue(becomes(app.textFields["server-address"], "value == %@", relay.redirectOrigin))
    XCTAssertFalse(web.exists)
    app.buttons["connect"].tap()
    assertAppears(text(startingWith: "The server sends you on to \(relay.origin)"))
    screenshot("moved")
    app.buttons["confirm"].tap()
    assertAppears(english)
  }

  func testInChineseAnUnreachableServerIsExplained() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch(language: "zh-Hans", locale: "zh_CN")
    assertAppears(app.navigationBars["添加服务器"])
    // Nothing listens there, so the loopback address refuses at once.
    submit(address: "http://127.0.0.1:47123")
    assertAppears(text(startingWith: "没有应答"))
    // A documentation address: nobody answers, so the app is still trying when the person gives up.
    submit(address: "http://192.0.2.1", replacing: "http://127.0.0.1:47123")
    assertAppears(app.buttons["取消"])
    app.buttons["取消"].tap()
    submit(address: relay.entryOrigin, replacing: "http://192.0.2.1")
    assertAppears(english)

    try finish { try await relay.control("/entry/close") }
    app.terminate()
    launch(fresh: false, language: "zh-Hans", locale: "zh_CN")
    let failure = text(startingWith: "打不开 \(relay.entryOrigin)")
    let isExplained = failure.waitForExistence(timeout: patience)
    try finish { try await relay.control("/entry/open") }
    XCTAssertTrue(isExplained, app.debugDescription)
    screenshot("unreachable")
    XCTAssertTrue(app.buttons["切换服务器"].exists)
    app.buttons["重试"].tap()
    assertAppears(english)
  }

  /// packages/mobile-e2e/page/dialogs.html: each button asks one question and writes down the answer. The page does not
  /// know the app, like that of an old relay.
  func testAServerThatDoesNotKnowTheAppCanStillAsk() throws {
    launch()
    submit(address: try LiveRelay.fromEnvironment().otherOrigin)
    assertAppears(app.buttons["keep"])
    screenshot("silent")
    app.buttons["keep"].tap()
    let dialog = app.alerts.firstMatch
    let questions = [
      ("alert", "Saved", "OK", "undefined"),
      ("confirm", "Delete the folder?", "OK", "true"),
      ("confirm", "Delete the folder?", "Cancel", "false"),
      ("prompt", "New name", "OK", "notes"),
      ("prompt", "New name", "Cancel", "null"),
    ]
    for (kind, message, button, answer) in questions {
      assertAppears(web.buttons["Run \(kind)"])
      web.buttons["Run \(kind)"].tap()
      assertAppears(dialog.staticTexts[message])
      dialog.buttons[button].tap()
      assertAppears(web.staticTexts["\(kind) answered \(answer)"])
    }
    XCTAssertTrue(app.buttons["switch-server"].exists)
  }

  /// The number of a server can be copied by anyone, so two records become one only by the user's word.
  func testTheUserIsAskedWhetherTwoAddressesAreOneServer() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    submit(address: relay.origin)
    signIn(to: relay)
    web.buttons["Settings"].tap()
    let another = web.buttons["Switch server"].firstMatch
    assertAppears(another)
    another.tap()
    assertAppears(app.buttons["add-server"])
    app.buttons["add-server"].tap()
    submit(address: relay.entryOrigin)
    enterPassword(of: relay)
    assertAppears(text(startingWith: "Is this the same server?"))
    screenshot("same-server")
    for address in [relay.origin, relay.entryOrigin] {
      XCTAssertTrue(app.staticTexts.element(matching: NSPredicate(format: "label CONTAINS %@", address)).exists, app.debugDescription)
    }
    XCTAssertTrue(app.buttons["keep-apart"].exists)
    app.buttons["join"].tap()
    assertAppears(web.buttons[relay.sessionId].firstMatch)
    XCTAssertFalse(app.buttons["join"].exists)
  }
}
