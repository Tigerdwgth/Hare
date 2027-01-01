import UIKit
import XCTest

final class JourneyUITests: HareUITestCase {
  override func tearDown() async throws {
    XCUIDevice.shared.orientation = .portrait
    // testInChineseAnUnreachableServerIsExplained closes this while it runs. If a timeout ends it before it opens the
    // entry again, the next test would fail for a reason that has nothing to do with it. Open already is fine (serve.mts).
    try? await (try? LiveRelay.fromEnvironment())?.control("/entry/open")
  }

  func testFromTheFirstStartToTyping() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    assertAppears(text(startingWith: "Hare shows the terminal sessions of your own computers"))
    XCTAssertTrue(text(startingWith: "What you type goes to this server").isHittable, "said before anything is sent")
    for name in ["setup", "help", "privacy"] { XCTAssertTrue(link(name).exists, name) }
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
    assertTheKeysKeepTheKeyboard()
  }

  /// The page's own keys are buttons, and a button takes the focus from the input box unless the page prevents it.
  private func assertTheKeysKeepTheKeyboard(line: UInt = #line) {
    bringUpKeyboard { composer.tap() }
    for key in [web.buttons["Escape"].firstMatch, send] {
      key.tap()
      XCTAssertFalse(app.keyboards.firstMatch.waitForNonExistence(timeout: 2), "\(key) took the keyboard away", line: line)
    }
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
    try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "there the list stands beside the terminal")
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

  /// Two fingers on a picture in a document: the picture grows, nothing around it does, and the document is where it was.
  func testAPictureInADocumentIsEnlarged() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    submit(address: relay.origin)
    signIn(to: relay)
    web.buttons["Session actions"].firstMatch.tap()
    for words in ["Project docs", "Board README"] {
      let button = web.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", words)).firstMatch
      assertAppears(button)
      button.tap()
    }
    let picture = web.images["A map"].firstMatch
    assertAppears(picture)
    // To the middle of the window, a little at a time: a flick could carry it past.
    for _ in 0..<20 where picture.frame.midY > app.frame.midY + 20 {
      drag(from: CGPoint(x: app.frame.width * 0.75, y: app.frame.height * 0.75), by: CGVector(dx: 0, dy: -min(picture.frame.midY - app.frame.midY, app.frame.height / 4)))
    }
    Thread.sleep(forTimeInterval: 1)
    let inTheDocument = picture.frame
    picture.tap()
    let close = web.buttons["Close"].firstMatch
    assertAppears(close)
    Thread.sleep(forTimeInterval: 1)
    let (whole, button) = (picture.frame, close.frame)
    XCTAssertTrue(app.frame.insetBy(dx: -1, dy: -1).contains(whole), "\(whole) is outside \(app.frame)")
    screenshot("picture")

    // Two taps: what was under the finger stays there. The picture gets brighter from its left edge to its right one, and that
    // says what is where: XCTest gives no place to the left of the window.
    let tapped = CGPoint(x: whole.minX + whole.width * 0.7, y: whole.midY)
    let spot = try brightness(at: tapped)
    XCTAssertEqual(spot, 0.7, accuracy: 0.05)
    coordinate(tapped).doubleTap()
    Thread.sleep(forTimeInterval: 1)
    screenshot("picture-tapped-twice")
    XCTAssertEqual(picture.frame.width, whole.width * 2.5, accuracy: 3)
    XCTAssertEqual(try brightness(at: tapped), spot, accuracy: 0.03)
    coordinate(tapped).doubleTap()
    Thread.sleep(forTimeInterval: 1)
    XCTAssertEqual(picture.frame.width, whole.width, accuracy: 1)

    picture.pinch(withScale: 2.5, velocity: 3)
    Thread.sleep(forTimeInterval: 1)
    let large = picture.frame
    XCTAssertGreaterThan(large.width, whole.width * 1.4, "\(large) after \(whole)")
    XCTAssertEqual(close.frame, button, "the page itself has been zoomed")
    screenshot("picture-pinched")

    // One finger moves it about.
    let middle = CGPoint(x: app.frame.midX, y: app.frame.midY)
    let before = try brightness(at: middle)
    drag(from: middle, by: CGVector(dx: -app.frame.width * 0.3, dy: 0))
    Thread.sleep(forTimeInterval: 1)
    XCTAssertGreaterThan(try brightness(at: middle), before + 0.05)
    coordinate(middle).doubleTap()
    Thread.sleep(forTimeInterval: 1)
    XCTAssertEqual(picture.frame.width, whole.width, accuracy: 1)

    close.tap()
    assertGoes(close)
    XCTAssertEqual(picture.frame, inTheDocument)
  }

  /// With a rest at the end, so that nothing glides on: a tap on what still moves only stops it.
  private func drag(from start: CGPoint, by way: CGVector) {
    coordinate(start).press(forDuration: 0.05, thenDragTo: coordinate(start).withOffset(way), withVelocity: .slow, thenHoldForDuration: 0.3)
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

  /// An iPad has room for the list beside the terminal, also while the keyboard is up.
  func testTypingBesideTheList() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "a phone has no room for both")
    let relay = try startInTheSession()
    let row = web.buttons[relay.sessionId].firstMatch
    let newFolder = web.buttons["New folder"].firstMatch
    for (name, orientation) in [("upright", UIDeviceOrientation.portrait), ("sideways", .landscapeLeft)] {
      XCUIDevice.shared.orientation = orientation
      assertAppears(newFolder)
      assertTheKeysKeepTheKeyboard()
      screenshot("typing-\(name)")
      XCTAssertGreaterThanOrEqual(composer.frame.minX, row.frame.maxX, "the list stands beside the terminal")
      XCTAssertLessThanOrEqual(send.frame.maxY, app.keyboards.firstMatch.frame.minY + 1, "the keys are behind the keyboard")
      XCTAssertTrue(window.contains(composer.frame), "\(composer.frame) is outside \(window)")
    }
    // Sideways the keyboard leaves little room, and the header is one line until it is tapped.
    web.buttons["Expand header"].firstMatch.tap()
    web.buttons["Sessions"].firstMatch.tap()
    assertGoes(newFolder)
    screenshot("without-the-list")
    web.buttons["Sessions"].firstMatch.tap()
    assertAppears(newFolder)
  }

  func testTheListOfServers() throws {
    let relay = try LiveRelay.fromEnvironment()
    launch()
    submit(address: relay.origin)
    waitForSignInPage()
    screenshot("sign-in")
    app.buttons["switch-server"].tap()
    assertAppears(app.buttons["server"].firstMatch)
    for name in ["help", "privacy"] { XCTAssertTrue(link(name).isHittable, name) }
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
    let brightness = try brightness(at: CGPoint(x: 2, y: app.frame.midY))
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
