import XCTest

/// The app as a person uses it: type the address, sign in on the page, see the sessions.
@MainActor
final class ConnectUITests: XCTestCase {
  private struct Relay: Decodable {
    let origin: String
    let otherOrigin: String
    let username: String
    let password: String
    let sessionId: String
  }

  /// CI simulators can take tens of seconds to show a screen.
  private let patience: TimeInterval = 60
  private let app = XCUIApplication()

  func testConnectAndSignIn() throws {
    let relay = try relay()
    launch(language: "en", locale: "en_US")

    submit(address: "workbox")
    assertAppears(app.staticTexts.element(matching: NSPredicate(format: "label BEGINSWITH 'This is not a server address'")))
    submit(address: relay.origin, replacing: "workbox")

    let web = app.webViews.firstMatch
    // A button that carries aria-pressed is a switch to the accessibility tree.
    let english = web.switches["English"]
    assertAppears(english)
    english.tap()
    let username = web.textFields.firstMatch
    assertAppears(username)
    // The field takes focus by itself; the page must stay at its own size.
    XCTAssertTrue(app.frame.contains(username.frame), "\(username.frame) is outside \(app.frame)")
    type(relay.username, into: username)
    type(relay.password + "\n", into: web.secureTextFields.firstMatch)

    assertAppears(web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", relay.sessionId)).firstMatch)
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = "signed-in"
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }

  func testAnUnreachableServerIsExplained() {
    launch(language: "zh-Hans", locale: "zh_CN")
    // Nothing listens there, so the loopback address refuses at once.
    submit(address: "http://127.0.0.1:47123")
    assertAppears(app.staticTexts["打不开 http://127.0.0.1:47123"])
    XCTAssertTrue(app.buttons["重试"].exists)
    app.buttons["换一个地址"].tap()
    // A documentation address: nobody answers, so the app is still loading when the person gives up.
    submit(address: "http://192.0.2.1")
    assertAppears(app.buttons["换一个地址"])
    app.buttons["换一个地址"].tap()
    assertAppears(app.textFields["server-address"])
  }

  /// packages/mobile-e2e/page/dialogs.html: each button asks one question and writes down the answer.
  func testThePageCanAsk() throws {
    launch(language: "en", locale: "en_US")
    submit(address: try relay().otherOrigin)
    let web = app.webViews.firstMatch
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
  }

  private func relay() throws -> Relay {
    let text = try XCTUnwrap(ProcessInfo.processInfo.environment["HARE_E2E"], "start packages/mobile-e2e/serve.mts and pass its state file")
    return try JSONDecoder().decode(Relay.self, from: Data(text.utf8))
  }

  private func launch(language: String, locale: String) {
    continueAfterFailure = false
    app.launchArguments = ["-AppleLanguages", "(\(language))", "-AppleLocale", locale, "-server.address", ""]
    app.launch()
  }

  private func submit(address: String, replacing old: String = "") {
    let field = app.textFields["server-address"]
    assertAppears(field)
    type(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count) + address, into: field)
    let typed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", address), object: field)
    XCTAssertEqual(XCTWaiter.wait(for: [typed], timeout: patience), .completed, "the field holds \(String(describing: field.value))")
    field.typeText("\n")
  }

  private func type(_ text: String, into field: XCUIElement) {
    field.tap()
    field.typeText(text)
  }

  private func assertAppears(_ element: XCUIElement, line: UInt = #line) {
    XCTAssertTrue(element.waitForExistence(timeout: patience), app.debugDescription, line: line)
  }
}
