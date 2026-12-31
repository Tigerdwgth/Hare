import HareTicketStore
import UIKit
import WebKit
import XCTest
@testable import Hare

/// The app itself, in whose process these tests run, and the page inside it.
@MainActor
final class LiveApp {
  let relay: LiveRelay
  let model: AppModel
  let window: UIWindow
  let scene: SceneDelegate

  /// The app as after the first install.
  init() throws {
    relay = try LiveRelay.fromEnvironment()
    scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first?.delegate as? SceneDelegate)
    model = scene.model
    window = try XCTUnwrap(scene.window)
    window.rootViewController?.dismiss(animated: false)
    model.forgetEverything()
  }

  /// The relay's page, signed in.
  static func signedIn() async throws -> LiveApp {
    let app = try LiveApp()
    try await app.connect(to: app.relay.origin)
    try await app.signIn()
    return app
  }

  var origin: ServerOrigin { ServerOrigin(address: relay.origin)! }
  var entry: ServerOrigin { ServerOrigin(address: relay.entryOrigin)! }
  var servers: [Server] { model.servers.book.servers }
  var session: SessionRef { SessionRef(machineId: relay.machineId, sessionId: relay.sessionId) }

  func page(line: UInt = #line) throws -> ServerPage { try XCTUnwrap(model.page, "no page is open", line: line) }

  /// What covers the app's own screens and the page.
  var presented: UIViewController? { window.rootViewController?.presentedViewController }

  func ticket(of server: Server) throws -> AuthSession? { try model.tickets.read(server.id) }

  // MARK: Going to a page

  func submit(_ address: String) {
    model.adding.type(address)
    model.adding.submit()
  }

  /// Submits `address` and waits for what comes of it.
  func submit(_ address: String, until what: String, _ condition: () -> Bool) async throws {
    submit(address)
    // On a busy test machine WebKit may need longer to start than the app waits for an answer. A person would try again.
    let isLate = AddServer.Step.failed(.unreachable(String(localized: "add.timeout")))
    try await wait(for: what) {
      if model.adding.step == isLate { model.adding.submit() }
      return condition()
    }
  }

  func connect(to address: String, endingAt end: String? = nil) async throws {
    try await submit(address, until: "an answer from \(address)") { model.adding.step != .trying }
    try await waitForPage(at: end ?? address)
  }

  func waitForPage(at address: String) async throws {
    try await wait(for: "the page of \(address)") { model.page?.origin.text == address && model.page?.phase == .shown }
    try await waitInPage(for: "the document", "document.readyState === 'complete'")
  }

  /// Opens the page again the way the app does.
  func reopen() async throws { try await leave { $0.load() } }

  /// Does something that puts another document in the place of the present one.
  func leave(_ go: (ServerPage) throws -> Void) async throws {
    try await mark()
    try go(page())
    try await waitForNewDocument()
  }

  /// Puts a mark on this document, to tell it from a later one.
  func mark() async throws { let _: Bool = try await run("globalThis.hareMark = true; return true") }

  func isMarked() async throws -> Bool { try await run("return globalThis.hareMark === true") }

  func waitForNewDocument() async throws {
    try await waitInPage(for: "a new document", "!globalThis.hareMark && document.readyState === 'complete'")
  }

  // MARK: In the page

  static func script(_ name: String) throws -> String {
    let url = try XCTUnwrap(Bundle(for: LiveApp.self).url(forResource: name, withExtension: "js"), name)
    return try String(contentsOf: url, encoding: .utf8)
  }

  func addDocumentStartScript(_ name: String) throws {
    let script = WKUserScript(source: try Self.script(name), injectionTime: .atDocumentStart, forMainFrameOnly: true)
    try page().webView.configuration.userContentController.addUserScript(script)
  }

  /// Runs `body` as an async function in the page and decodes what it returns.
  func run<Value: Decodable>(_ body: String, _ arguments: [String: Any] = [:], as type: Value.Type = Value.self) async throws -> Value {
    let wrapped = "return JSON.stringify({ value: await (async () => { \(body) })() })"
    let text = try await page().webView.callAsyncJavaScript(wrapped, arguments: arguments, in: nil, contentWorld: .page) as? String
    return try JSONDecoder().decode(Returned<Value>.self, from: Data(XCTUnwrap(text).utf8)).value
  }

  private struct Returned<Value: Decodable>: Decodable { let value: Value }

  func signIn() async throws {
    let _: Bool = try await run(Self.script("sign-in") + "; return hareSignIn(username, password)", ["username": relay.username, "password": relay.password])
    try await waitInPage(for: "the session list", Self.sessionRow)
    // server.info comes after the list.
    try await wait(for: "the relay's identity") { model.page.map { model.servers.book[$0.server.id]?.serverId != nil } == true }
  }

  private static let sessionRow = "document.querySelector('.mobile-session-row .sess-name')"
  private static let terminal = "[...document.querySelectorAll('.xterm-rows')].find(e => e.checkVisibility())"
  static let composer = "[...document.querySelectorAll('[data-terminal-composer]')].find(e => e.checkVisibility())"
  static let moreKeys = "document.querySelector('.mobile-terminal-dock [aria-label=\"More\"]')"

  func openSession() async throws {
    try await click(Self.sessionRow)
    try await waitForTerminal()
  }

  /// The box can be typed in without a connection, the keys below it cannot be pressed.
  func waitForTerminal() async throws {
    try await waitInPage(for: "the terminal", "\(Self.terminal) && \(Self.composer) && !\(Self.composer).readOnly && document.querySelector('.mobile-key-scroll-wrap:enabled')")
  }

  /// Presses a control of the page. To WebKit a script of the app counts as the user.
  func click(_ element: String) async throws {
    try await waitInPage(for: element, "\(element) && !\(element).disabled")
    let _: Bool = try await run("\(element).click(); return true")
  }

  /// Writes a command into the box below the terminal and sends it.
  func enter(_ command: String) async throws {
    try await waitForTerminal()
    let _: Bool = try await run("""
      const box = \(Self.composer);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, command);
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true
      """, ["command": command])
    try await click("document.querySelector('.mobile-terminal-dock [aria-label^=\"Send the text\"]')")
  }

  func waitForOutput(_ text: String) async throws {
    try await waitInPage(for: "\(text) in the terminal", "\(Self.terminal)?.textContent.includes('\(text)')")
  }

  /// Whether the shell waits for a command and nothing is typed there yet.
  func isAtAnEmptyPrompt() async throws -> Bool {
    let line: String = try await run("return [...\(Self.terminal).children].map(row => row.textContent.trim()).filter(Boolean).at(-1) ?? ''")
    return line.hasSuffix("$")
  }

  /// Ctrl+C: the session outlives the test, and what is left at its prompt would become part of the next command.
  func clearPrompt() async throws {
    try await click("[...document.querySelectorAll('.mobile-terminal-keys button')].find(b => b.textContent === '^C')")
    try await wait(for: "the empty prompt") { try await isAtAnEmptyPrompt() }
  }

  // MARK: Waiting

  func waitInPage(for what: String, _ condition: String) async throws {
    // While a document goes away or a web process starts, a script may fail to run.
    try await wait(for: what) { (try? await run("return !!(\(condition))")) == true }
  }

  func wait(for what: String, _ condition: () async throws -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(45)
    while ContinuousClock.now < deadline {
      if try await condition() { return }
      try await Task.sleep(for: .milliseconds(100))
    }
    // Behind a dialog the page runs no script, and this would wait forever.
    let text: String? = presented is UIAlertController ? "a dialog is open" : try? await run("return document.body.innerText.slice(0, 600)")
    XCTFail("timed out waiting for \(what); screen \(model.screen), adding \(model.adding.step), page \(model.page.map { "\($0.origin.text) \($0.phase)" } ?? "none"): \(text ?? "no text")")
    throw CancellationError()
  }
}
