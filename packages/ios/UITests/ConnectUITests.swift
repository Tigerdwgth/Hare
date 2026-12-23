import XCTest

/// The app as a person uses it: type the address, sign in on the page, see the sessions.
@MainActor
final class ConnectUITests: XCTestCase {
  private struct Relay: Decodable {
    let origin: String
    let username: String
    let password: String
    let sessionId: String
  }

  func testConnectAndSignIn() throws {
    continueAfterFailure = false
    let text = try XCTUnwrap(ProcessInfo.processInfo.environment["HARE_E2E"], "start packages/mobile-e2e/serve.mts and pass its state file")
    let relay = try JSONDecoder().decode(Relay.self, from: Data(text.utf8))
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-server.address", ""]
    app.launch()

    let address = app.textFields["server-address"]
    XCTAssertTrue(address.waitForExistence(timeout: 20))
    address.tap()
    address.typeText("workbox\n")
    XCTAssertTrue(app.staticTexts.element(matching: NSPredicate(format: "label BEGINSWITH 'This is not a server address'")).waitForExistence(timeout: 5))
    address.tap()
    address.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 7) + relay.origin + "\n")

    let web = app.webViews.firstMatch
    // A button that carries aria-pressed is a switch to the accessibility tree.
    let english = web.switches["English"]
    XCTAssertTrue(english.waitForExistence(timeout: 30), web.debugDescription)
    english.tap()
    let username = web.textFields.firstMatch
    XCTAssertTrue(username.waitForExistence(timeout: 10), web.debugDescription)
    // The field takes focus by itself; the page must stay at its own size.
    XCTAssertTrue(app.frame.contains(username.frame), "\(username.frame) is outside \(app.frame)")
    username.tap()
    username.typeText(relay.username)
    let password = web.secureTextFields.firstMatch
    password.tap()
    password.typeText(relay.password + "\n")

    let session = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", relay.sessionId)).firstMatch
    XCTAssertTrue(session.waitForExistence(timeout: 30), web.debugDescription)
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = "signed-in"
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }

  func testAnUnreachableServerIsExplained() {
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN", "-server.address", ""]
    app.launch()
    let address = app.textFields["server-address"]
    XCTAssertTrue(address.waitForExistence(timeout: 20))
    address.tap()
    // Nothing listens there, so the loopback address refuses at once.
    address.typeText("http://127.0.0.1:47123\n")
    XCTAssertTrue(app.staticTexts["打不开 http://127.0.0.1:47123"].waitForExistence(timeout: 20))
    XCTAssertTrue(app.buttons["重试"].exists)
    app.buttons["换一个地址"].tap()
    XCTAssertTrue(address.waitForExistence(timeout: 5))
    // A documentation address: nobody answers, so the app is still loading when the person gives up.
    address.tap()
    address.typeText("http://192.0.2.1\n")
    XCTAssertTrue(app.buttons["换一个地址"].waitForExistence(timeout: 5))
    app.buttons["换一个地址"].tap()
    XCTAssertTrue(address.waitForExistence(timeout: 5))
  }
}
