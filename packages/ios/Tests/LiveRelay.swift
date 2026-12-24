import UIKit
import WebKit
import XCTest
@testable import Hare

/// The relay that packages/mobile-e2e/serve.mts started, passed in as TEST_RUNNER_HARE_E2E.
struct LiveRelay: Decodable {
  let origin: String
  let otherOrigin: String
  let untrustedOrigin: String
  let username: String
  let password: String
  let previewUrl: String

  static func fromEnvironment() throws -> LiveRelay {
    let text = try XCTUnwrap(ProcessInfo.processInfo.environment["HARE_E2E"], "start packages/mobile-e2e/serve.mts and pass its state file")
    return try JSONDecoder().decode(LiveRelay.self, from: Data(text.utf8))
  }
}

/// The app's own ServerPage on screen, with the shared page scripts at hand.
@MainActor
final class LivePage {
  let page: ServerPage
  private let window: UIWindow

  /// Starts from a browser that has never seen the server: these tests share the app's storage with the UI tests.
  init(_ address: String, in test: XCTestCase) async throws {
    await Self.forgetWebsites()
    test.addTeardownBlock { await Self.forgetWebsites() }
    page = ServerPage(origin: try XCTUnwrap(ServerOrigin(address: address)))
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    window = UIWindow(windowScene: scene)
    let controller = UIViewController()
    controller.view = page.webView
    window.rootViewController = controller
    window.makeKeyAndVisible()
  }

  private static func forgetWebsites() async {
    await WKWebsiteDataStore.default().removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
  }

  static func script(_ name: String) throws -> String {
    let url = try XCTUnwrap(Bundle(for: PageBridgeContractTests.self).url(forResource: name, withExtension: "js"), name)
    return try String(contentsOf: url, encoding: .utf8)
  }

  func addDocumentStartScript(_ name: String) throws {
    page.webView.configuration.userContentController.addUserScript(
      WKUserScript(source: try Self.script(name), injectionTime: .atDocumentStart, forMainFrameOnly: true))
  }

  /// Opens the relay's phone page the way the app does.
  func open() async throws {
    page.load()
    try await wait(for: "the page") { self.page.phase != .loading && !self.page.webView.isLoading }
    XCTAssertEqual(page.phase, .shown)
  }

  func open(_ address: String) async throws {
    page.webView.load(URLRequest(url: try XCTUnwrap(URL(string: address))))
    try await wait(for: address) { self.page.webView.url?.absoluteString.hasPrefix(address) == true && !self.page.webView.isLoading }
  }

  /// Runs `body` as an async function in the page and decodes what it returns.
  func run<Value: Decodable>(_ body: String, _ arguments: [String: Any] = [:], as type: Value.Type = Value.self) async throws -> Value {
    let wrapped = "return JSON.stringify(await (async () => { \(body) })())"
    let text = try await page.webView.callAsyncJavaScript(wrapped, arguments: arguments, in: nil, contentWorld: .page) as? String
    return try JSONDecoder().decode(Value.self, from: Data(XCTUnwrap(text).utf8))
  }

  func wait(for what: String, _ condition: () -> Bool) async throws {
    for _ in 0..<300 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(100))
    }
    XCTFail("timed out waiting for \(what); phase \(page.phase), url \(page.webView.url?.absoluteString ?? "none")")
    throw CancellationError()
  }
}
