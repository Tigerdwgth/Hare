import HareTicketStore
import SafariServices
import WebKit
import XCTest
@testable import Hare

/// The relay's page inside the app.
@MainActor
final class PageTests: XCTestCase {
  private struct Socket: Decodable {
    let url: String
    let whoami: String?
    let closed: Int?
  }

  func testTheSocketConnectsOverPlainHttpAndThePageKeepsItsScale() async throws {
    let app = try LiveApp()
    try await app.connect(to: app.relay.origin)
    try app.addDocumentStartScript("record-websocket")
    try await app.reopen()
    try await app.wait(for: "the page to be fixed at its own scale") { try app.page().webView.scrollView.maximumZoomScale == 1 }
    XCTAssertTrue(try app.page().needsBar, "the sign-in form has no button for another server")
    try await app.signIn()
    let sockets: [Socket] = try await app.run("return hareSockets")
    let connected = try XCTUnwrap(sockets.first { $0.whoami != nil }, "no socket received whoami: \(sockets)")
    XCTAssertEqual(connected.url, app.relay.origin.replacingOccurrences(of: "http://", with: "ws://") + "/ws")
    XCTAssertEqual(connected.whoami, app.relay.username)
    XCTAssertNil(connected.closed)
  }

  func testTheTicketIsInTheKeychainAndNowhereElse() async throws {
    let app = try await LiveApp.signedIn()
    let server = try XCTUnwrap(app.servers.first)
    let token = try XCTUnwrap(app.ticket(of: server)).token
    try await app.reopen()
    try await app.waitInPage(for: "the session list without signing in", "document.querySelector('.mobile-session-row')")
    let stored: [String] = try await app.run("return [...Object.values(localStorage), ...Object.values(sessionStorage), document.cookie, location.href]")
    XCTAssertFalse(stored.contains { $0.contains(token) })
    XCTAssertFalse(try String(decoding: JSONEncoder().encode(app.model.state), as: UTF8.self).contains(token))
    try await Task.sleep(for: .seconds(2))   // WebKit writes a page's storage a little later
    XCTAssertTrue(files(with: server.id.uuidString).contains { $0.hasSuffix("servers.json") }, "the search finds what is there")
    XCTAssertEqual(files(with: token), [])
  }

  /// The files of the app, website storage included, that hold `text` in one of the encodings WebKit uses.
  private func files(with text: String) -> [String] {
    let patterns = [text.data(using: .utf8)!, text.data(using: .utf16LittleEndian)!]
    let files = FileManager.default.enumerator(at: URL(filePath: NSHomeDirectory()), includingPropertiesForKeys: nil)!
    return files.compactMap { $0 as? URL }.filter { file in
      guard let content = try? Data(contentsOf: file, options: .mappedIfSafe) else { return false }
      return patterns.contains { content.range(of: $0) != nil }
    }.map(\.path)
  }

  func testWhatIsTypedRunsAndTheRelayMayRestart() async throws {
    let app = try await LiveApp.signedIn()
    try await app.openSession()
    try await app.enter("echo hare-$((40+2))")
    try await app.waitForOutput("hare-42")
    try await app.mark()
    try await app.relay.control("/relay/restart")
    try await app.enter("echo relay-$((20+4))")
    try await app.waitForOutput("relay-24")
    let isSame = try await app.isMarked()
    XCTAssertTrue(isSame, "the page recovered by itself")
  }

  func testTheSessionComesBackAfterTheWebProcessDied() async throws {
    let app = try await LiveApp.signedIn()
    try await app.openSession()
    try await app.enter("echo before-$((1+1))")
    try await app.waitForOutput("before-2")
    try await app.mark()
    XCTAssertTrue(try killWebProcess(app))
    try await app.waitForNewDocument()
    try await app.waitForTerminal()
    XCTAssertEqual(try app.page().session, app.session)
    try await app.enter("echo after-$((1+2))")
    try await app.waitForOutput("after-3")
  }

  func testAPageThatKeepsCrashingIsExplained() async throws {
    let app = try LiveApp()
    try await app.connect(to: app.relay.origin)
    // Each new process dies before its page can say hello.
    try await app.wait(for: "the app to give up") {
      if try app.page().phase == .crashed { return true }
      _ = try killWebProcess(app)
      return false
    }
    try app.page().load()
    try await app.waitForPage(at: app.relay.origin)
    try await app.waitInPage(for: "the sign-in page", "document.querySelector('form, button[data-locale]')")
  }

  /// WebKit has no public way to end the process of a page, so the system does it, as it does when memory runs out.
  private func killWebProcess(_ app: LiveApp) throws -> Bool {
    let pid = try XCTUnwrap(app.page().webView.value(forKey: "_webProcessIdentifier") as? pid_t)
    return pid > 0 && kill(pid, SIGKILL) == 0
  }

  func testTheAppGoesOnWhereItWasEnded() async throws {
    let app = try await LiveApp.signedIn()
    try await app.openSession()
    try await app.wait(for: "the session") { try app.page().session == app.session }
    let saved = try XCTUnwrap(SavedState(app.model.state.activity))
    XCTAssertEqual(saved, app.model.state)
    XCTAssertEqual(saved.server, app.servers.first?.id)

    // What the page itself remembers is not needed.
    let _: Bool = try await app.run("localStorage.clear(); return true")
    app.model.start(from: saved)
    try await app.waitForPage(at: app.relay.origin)
    try await app.waitForTerminal()
    XCTAssertEqual(try app.page().session, app.session)
  }

  func testBackClosesWhatIsOpenInThePage() async throws {
    let app = try await LiveApp.signedIn()
    try await app.openSession()
    let page = try app.page()
    XCTAssertFalse(page.handlesBack)
    try await app.click("document.querySelector('[aria-label=\"Sessions\"]')")
    try await app.wait(for: "the drawer") { page.handlesBack }
    page.goBack()
    try await app.wait(for: "the drawer to close") { !page.handlesBack }
    try await app.waitForTerminal()
    XCTAssertEqual(page.session, app.session)
  }

  func testLinksOpenOutsideAndThePageStays() async throws {
    let app = try await LiveApp.signedIn()
    try await app.mark()
    try await assertOpensOutside(app, "https://example.com/new-window", "a.target = '_blank'")
    try await assertOpensOutside(app, "https://example.com/same-window")
    try await assertOpensOutside(app, app.relay.previewUrl, "a.onclick = (e) => { e.preventDefault(); window.open(a.href, '_blank', 'noopener,noreferrer') }")
    try await assertOpensOutside(app, app.relay.previewUrl)
    try await assertOpensOutside(app, "https://docs.feishu.cn/docx/x", "a.target = '_blank'")
    try await click(app, linkTo: "file:///etc/hosts")
    try await Task.sleep(for: .seconds(2))
    XCTAssertNil(app.presented, "a link into the phone does nothing")
    let isSame = try await app.isMarked()
    XCTAssertTrue(isSame)

    try await app.leave { $0.webView.evaluateJavaScript("location.href = '/?feishu=sync_denied'") }
    let path: String = try await app.run("return location.pathname")
    XCTAssertEqual(path, "/m")
  }

  private func click(_ app: LiveApp, linkTo address: String, _ setUp: String = "") async throws {
    let _: Bool = try await app.run("""
      const a = document.createElement('a');
      a.href = address;
      \(setUp);
      document.body.append(a);
      a.click();
      a.remove();
      return true
      """, ["address": address])
  }

  private func assertOpensOutside(_ app: LiveApp, _ address: String, _ setUp: String = "", line: UInt = #line) async throws {
    try await click(app, linkTo: address, setUp)
    try await app.wait(for: "\(address) to open outside") { app.presented is SFSafariViewController }
    await withCheckedContinuation { closed in app.window.rootViewController?.dismiss(animated: false) { closed.resume() } }
    try await Task.sleep(for: .milliseconds(500))
    XCTAssertNil(app.presented, "it opened twice", line: line)
  }

  /// WebKit ends the app when a question of the page never gets its answer.
  func testALinkAnswersTheDialogItTakesAway() async throws {
    let app = try LiveApp()
    try await app.connect(to: app.relay.otherOrigin)
    app.model.keep(try app.page())
    let link = try XCTUnwrap(URL(string: "hare://add?url=\(app.relay.origin)"))
    for (question, answer) in [("alert('Saved')", "undefined"), ("confirm('Delete the folder?')", "false"), ("prompt('New name', 'notes')", "null")] {
      try await app.wait(for: "the page on screen") { try app.page().webView.window != nil }
      // Not at once: while the page waits for an answer, WebKit does not deliver what the script has returned.
      let _: Bool = try await app.run("globalThis.hareAnswer = ''; setTimeout(() => { hareAnswer = String(\(question)) }, 500); return true")
      try await app.wait(for: "the dialog") { (app.presented as? UIAlertController)?.isBeingPresented == false }
      app.scene.open(link)
      XCTAssertEqual(app.model.screen, .add)
      XCTAssertEqual(app.model.adding.address, app.relay.origin)
      app.model.leaveAdding()
      try await app.waitInPage(for: "the answer \(answer)", "hareAnswer === '\(answer)'")
    }
  }

  func testCopyAndPasteUseThePhonesClipboard() async throws {
    let app = try await LiveApp.signedIn()
    try await app.openSession()
    try await app.enter("echo copied-$((3+4))")
    try await app.waitForOutput("copied-7")
    try await app.click(LiveApp.moreKeys)
    try await app.click("document.querySelector('[aria-label^=\"Copy the selection\"]')")
    try await app.wait(for: "the copy") { UIPasteboard.general.string?.contains("copied-7") == true }

    UIPasteboard.general.string = "echo pasted-$((5+6))"
    try await app.click(LiveApp.moreKeys)
    try await app.click("document.querySelector('[aria-label^=\"Paste clipboard\"]')")
    try await app.waitForOutput("echo pasted-")
    try await app.click("document.querySelector('.mobile-terminal-dock [aria-label^=\"Send the text\"]')")
    try await app.waitForOutput("pasted-11")
  }

  /// The page has its own theme, apart from the phone's, and the status bar has to be readable on it.
  func testTheStatusBarFollowsThePagesTheme() async throws {
    let app = try await LiveApp.signedIn()
    let bar = try XCTUnwrap(app.window.windowScene?.statusBarManager)
    try await app.wait(for: "light text on the dark page") { app.window.overrideUserInterfaceStyle == .dark && bar.statusBarStyle != .darkContent }
    app.model.openServers()
    try await app.wait(for: "the phone's own look") { app.window.overrideUserInterfaceStyle == .unspecified }
    app.model.screen = .page
    try await app.click("document.querySelector('.mobile-header-more')")
    try await app.click("[...document.querySelectorAll('[role=dialog] button')].find(b => /theme/i.test(b.textContent))")
    try await app.wait(for: "dark text on the light page") { app.window.overrideUserInterfaceStyle == .light }
    XCTAssertEqual(try app.page().appearance?.theme, .light)
  }

  /// The sound comes when the relay reports that a session has finished: nobody has tapped anything at that moment.
  func testTheSoundOfAFinishedSessionIsHeard() async throws {
    let app = try LiveApp()
    try await app.connect(to: app.relay.origin)
    try app.addDocumentStartScript("record-audio")
    try await app.reopen()
    try await app.signIn()
    let _: Bool = try await app.run("localStorage.setItem('hare:soundEnabled', 'on'); return true")
    try await app.relay.control("/session/\(app.relay.sessionId)/done")
    try await app.waitInPage(for: "the page's sound", "hareAudio.length === 1")
    try await app.waitInPage(for: "the sound to play", "hareAudio[0].state === 'running' && hareAudio[0].currentTime > 0")
    try await app.relay.control("/session/\(app.relay.sessionId)/idle")
  }

  func testANetworkChangeReachesThePage() async throws {
    let app = try await LiveApp.signedIn()
    let _: Bool = try await app.run("globalThis.hareEvents = []; addEventListener('hare-native', (e) => hareEvents.push(JSON.parse(e.detail).type)); return true")
    try app.page().networkChanged()
    try await app.waitInPage(for: "the event", "hareEvents.join() === 'network'")
  }
}
