import UIKit
import XCTest

/// Takes the pictures of the App Store page. `.github/workflows/store-pictures.yml` runs it, against the made-up projects of
/// packages/mobile-e2e/store.mts, and passes in where the pictures go. `mobile.yml` names its tests and leaves this one out.
final class StorePictures: HareUITestCase {
  /// The state file of store.mts.
  private struct Samples: Decodable {
    let origin: String
    let username: String
    let password: String
    let language: String
    let folder: String
    let documents: [String]
  }

  /// What the page calls the things that are tapped here.
  private static let chinese = [
    "English": "简体中文", "Terminal input box": "终端输入框", "Sessions": "会话列表", "Folder": "文件夹", "Show all": "看全文",
    "Split view": "分屏", "Pick a session or project to open it here": "点一个会话或项目，就放在这里",
    "Back to list": "返回列表", "In the cache, please": "放缓存",
  ]
  private var isChinese = false
  private func word(_ english: String) -> String { isChinese ? Self.chinese[english]! : english }

  override func tearDown() async throws {
    XCUIDevice.shared.orientation = .portrait
  }

  func testThePictures() throws {
    guard let state = ProcessInfo.processInfo.environment["HARE_STORE"] else {
      throw XCTSkip("start packages/mobile-e2e/store.mts and pass its state file, or run through store-pictures.yml")
    }
    let samples = try JSONDecoder().decode(Samples.self, from: Data(state.utf8))
    isChinese = samples.language != "en"
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    if isPad { XCUIDevice.shared.orientation = .landscapeLeft }
    launch(language: isChinese ? "zh-Hans" : "en", locale: isChinese ? "zh_CN" : "en_US")
    submit(address: samples.origin)
    waitForSignInPage()
    let username = web.textFields.firstMatch
    // On a busy machine the page now and then gets no click for a tap. A person would tap again.
    for _ in 0..<3 where !username.exists {
      web.switches[word("English")].tap()
      _ = username.waitForExistence(timeout: 10)
    }
    type(samples.username, into: username)
    type(samples.password + "\n", into: web.secureTextFields.firstMatch)
    let checkout = web.buttons["checkout"].firstMatch
    assertAppears(checkout)
    if isPad { try takeOnPad(samples, from: checkout) } else { try takeOnPhone(samples, from: checkout) }
  }

  private func takeOnPhone(_ samples: Samples, from checkout: XCUIElement) throws {
    try picture("1-sessions")
    checkout.tap()
    let composer = web.textViews[word("Terminal input box")]
    assertAppears(composer)
    try picture("2-session")
    type(word("In the cache, please"), into: composer)
    try picture("3-answer")
    openProject(samples)
    try picture("4-project")
    web.buttons[word("Show all")].tap()
    assertAppears(web.buttons[word("Back to list")].firstMatch)
    try picture("5-document")
    web.buttons[word("Back to list")].firstMatch.tap()
    web.buttons[samples.documents[1]].firstMatch.tap()
    assertAppears(web.buttons[word("Back to list")].firstMatch)
    try picture("6-report")
  }

  private func takeOnPad(_ samples: Samples, from checkout: XCUIElement) throws {
    checkout.tap()
    assertAppears(web.textViews[word("Terminal input box")])
    try picture("1-list")
    web.buttons[word("Split view")].tap()
    // The list stands at the side all along: a session tapped before the second half is there takes the place of the first.
    assertAppears(web.staticTexts[word("Pick a session or project to open it here")])
    web.buttons["cart-total"].firstMatch.tap()
    try picture("2-two-sessions")
    openProject(samples)
    try picture("3-project")
    web.buttons[word("Show all")].tap()
    assertAppears(web.buttons[word("Back to list")].firstMatch)
    try picture("4-document")
  }

  private func openProject(_ samples: Samples) {
    let folder = web.buttons["\(word("Folder")) \(samples.folder)"].firstMatch
    // On an iPad the list stands beside the terminal already.
    if !folder.exists { web.buttons[word("Sessions")].firstMatch.tap() }
    assertAppears(folder)
    folder.tap()
    assertAppears(web.buttons[word("Show all")])
  }

  /// A file without transparency, which App Store Connect refuses.
  private func picture(_ name: String) throws {
    // What was tapped slides in, and a diagram is drawn after its text.
    Thread.sleep(forTimeInterval: 5)
    let screen = XCUIScreen.main.screenshot().image
    let format = UIGraphicsImageRendererFormat()
    format.scale = screen.scale
    format.opaque = true
    format.preferredRange = .standard
    let file = UIGraphicsImageRenderer(size: screen.size, format: format).pngData { _ in screen.draw(at: .zero) }
    let folder = try XCTUnwrap(ProcessInfo.processInfo.environment["HARE_PICTURES"])
    try file.write(to: URL(filePath: folder).appending(path: "\(name).png"))
  }
}
