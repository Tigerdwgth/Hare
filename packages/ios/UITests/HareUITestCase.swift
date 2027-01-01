import UIKit
import XCTest

/// The app as a person uses it, against a real relay.
@MainActor
class HareUITestCase: XCTestCase {
  /// CI simulators can take tens of seconds to show a screen.
  let patience: TimeInterval = 60
  let app = XCUIApplication()
  var web: XCUIElement { app.webViews.firstMatch }
  /// Where the app is on the screen, as the frames of its elements are. On an iPad it may be in a window, and its own frame
  /// starts at zero there.
  var window: CGRect { app.windows.firstMatch.frame }

  // MARK: Starting

  /// Starts the app as after the first install, or with what it has stored.
  func launch(fresh: Bool = true, language: String = "en", locale: String = "en_US") {
    continueAfterFailure = false
    app.launchArguments = ["-AppleLanguages", "(\(language))", "-AppleLocale", locale] + (fresh ? ["-fresh"] : [])
    app.launch()
  }

  func submit(address: String, replacing old: String = "") {
    let field = app.textFields["server-address"]
    assertAppears(field)
    // Behind the old text: a tap on it would put the cursor in the middle. To iOS 18 the empty end of the row is part of the
    // field, but a tap there does not reach it.
    bringUpKeyboard { field.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap() }
    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count) + address)
    XCTAssertTrue(becomes(field, "value == %@", address), field.debugDescription)
    field.typeText("\n")
  }

  // A button that carries aria-pressed is a switch to the accessibility tree.
  var english: XCUIElement { web.switches["English"] }

  /// Waits for the server whose address was submitted. On a busy test machine WebKit may need longer to start than the app
  /// waits for an answer. A person would try again.
  func waitForSignInPage(line: UInt = #line) {
    let isLateEnglish = text(startingWith: "No answer: the server took too long")
    let isLateChinese = text(startingWith: "没有应答：等了太久")   // Localizable.xcstrings add.unreachable + add.timeout
    for _ in 0..<4 where !english.waitForExistence(timeout: 20) {
      if isLateEnglish.exists || isLateChinese.exists { app.buttons["connect"].tap() }
    }
    assertAppears(english, line: line)
  }

  func signIn(to relay: LiveRelay) {
    enterPassword(of: relay)
    assertAppears(web.buttons[relay.sessionId].firstMatch)
  }

  func enterPassword(of relay: LiveRelay) {
    waitForSignInPage()
    english.tap()
    let username = web.textFields.firstMatch
    assertAppears(username)
    // The field takes focus by itself; the page must stay at its own size.
    XCTAssertTrue(window.contains(username.frame), "\(username.frame) is outside \(window)")
    type(relay.username, into: username)
    type(relay.password + "\n", into: web.secureTextFields.firstMatch)
  }

  // MARK: In the page

  var composer: XCUIElement { web.textViews["Terminal input box"] }
  var send: XCUIElement { web.buttons["Send the text in the box, or press Enter if it is empty"] }

  func openSession(of relay: LiveRelay) {
    web.buttons[relay.sessionId].firstMatch.tap()
    assertAppears(composer)
  }

  /// Types a command that writes `text` into a file, sends it, and looks for the file: what the terminal shows is hidden
  /// from the accessibility tree.
  func run(writing text: String, to file: String, on relay: LiveRelay) throws {
    let command = "echo \(text) > \(file)"
    assertAppears(composer)
    // A page that comes back while its keys arrive may lose some of them.
    for _ in 0..<3 {
      type(command, into: composer)
      if becomes(composer, "value == %@", command, within: 10) { break }
      // The check may give up while the text is still arriving: look again before undoing it.
      if composer.value as? String == command { break }
      type(String(repeating: XCUIKeyboardKey.delete.rawValue, count: (composer.value as? String ?? command).count), into: composer)
      XCTAssertTrue(becomes(composer, "value == %@", "", within: 5), composer.debugDescription)
    }
    XCTAssertEqual(composer.value as? String, command)
    var content = ""
    for _ in 0..<30 {
      // Without a connection the words stay in the box or come back to it, and the page says so. A person sends them again.
      if composer.value as? String == command { send.tap() }
      content = try finish { try await relay.projectFile(file) }
      if content.contains(text) { return }
      Thread.sleep(forTimeInterval: 1)
    }
    screenshot("no-\(file)")
    XCTFail("the session did not run the command: \(content.prefix(200))")
  }

  // MARK: Tools

  /// Waits for `work`. An async test would not stop at its first failure.
  func finish<Value: Sendable>(_ work: @escaping @Sendable () async throws -> Value) throws -> Value {
    let outcome = Outcome<Value>()
    let done = expectation(description: "the relay")
    Task.detached {
      do { outcome.result = .success(try await work()) } catch { outcome.result = .failure(error) }
      done.fulfill()
    }
    wait(for: [done], timeout: patience)
    return try XCTUnwrap(outcome.result).get()
  }

  /// Written once before the wait ends, read after it.
  private final class Outcome<Value: Sendable>: @unchecked Sendable {
    var result: Result<Value, any Error>?
  }

  func type(_ text: String, into field: XCUIElement) {
    bringUpKeyboard { field.tap() }
    field.typeText(text)
  }

  /// On a busy test machine the simulator's keyboard sometimes gives up on its way in and takes the focus with it. A person
  /// would tap again.
  func bringUpKeyboard(tap: () -> Void, line: UInt = #line) {
    let keyboard = app.keyboards.firstMatch
    for _ in 0..<4 {
      tap()
      if keyboard.waitForExistence(timeout: 15) { return }
    }
    assertAppears(keyboard, line: line)
  }

  func assertAppears(_ element: XCUIElement, line: UInt = #line) {
    XCTAssertTrue(element.waitForExistence(timeout: patience), app.debugDescription, line: line)
  }

  func assertGoes(_ element: XCUIElement, line: UInt = #line) {
    XCTAssertTrue(element.waitForNonExistence(timeout: patience), app.debugDescription, line: line)
  }

  /// Whether `format` gets true of the element, with `value` for each of its places.
  func becomes(_ element: XCUIElement, _ format: String, _ value: String, within time: TimeInterval? = nil) -> Bool {
    let places = format.components(separatedBy: "%@").count - 1
    let predicate = NSPredicate(format: format, argumentArray: Array(repeating: value, count: places))
    return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: element)], timeout: time ?? patience) == .completed
  }

  /// To iOS 26 it is a button, to iOS 27 a link.
  func link(_ identifier: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  func text(startingWith text: String) -> XCUIElement {
    app.staticTexts.element(matching: NSPredicate(format: "label BEGINSWITH %@", text))
  }

  func coordinate(_ place: CGPoint) -> XCUICoordinate {
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: place.x, dy: place.y))
  }

  /// How bright the screen is at a place, from 0 to 1.
  func brightness(at place: CGPoint) throws -> Double {
    let (screen, size) = (XCUIScreen.main.screenshot().image, app.frame.size)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    // Drawn, not cut out of its bitmap: that one stays upright when the device is held sideways.
    let spot = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1), format: format).image { _ in
      screen.draw(in: CGRect(origin: CGPoint(x: -place.x, y: -place.y), size: size))
    }
    let context = try XCTUnwrap(CGContext(
      data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
    context.draw(try XCTUnwrap(spot.cgImage), in: CGRect(x: 0, y: 0, width: 1, height: 1))
    return Double(try XCTUnwrap(context.data).load(as: UInt8.self)) / 255
  }

  func screenshot(_ name: String) {
    let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    screenshot.name = name
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }
}
