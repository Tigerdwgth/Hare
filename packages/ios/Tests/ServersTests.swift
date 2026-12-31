import WebKit
import XCTest
@testable import Hare

/// Several servers and several addresses of one, and what happens when one does not answer.
@MainActor
final class ServersTests: XCTestCase {
  func testTwoAddressesOfOneServerBecomeOneAndTheOtherHelpsOut() async throws {
    let app = try await LiveApp.signedIn()
    try await app.openSession()
    let first = try XCTUnwrap(app.servers.first)

    app.model.add()
    try await app.connect(to: app.relay.entryOrigin)
    try await app.wait(for: "a second record") { app.servers.count == 2 }   // until someone signs in there
    try await app.signIn()
    try await app.wait(for: "the question") { app.model.twin == first }
    XCTAssertEqual(app.servers.count, 2, "until the user says so, both stay")
    app.model.join(try app.page().server, with: first)
    XCTAssertEqual(app.servers.count, 1)
    let merged = try XCTUnwrap(app.servers.first)
    XCTAssertEqual(Set(merged.origins), [app.origin, app.entry])
    XCTAssertEqual(merged.current, app.entry)
    XCTAssertEqual(merged.username, app.relay.username)
    XCTAssertNotEqual(merged.id, first.id, "the record of the open page stays")
    XCTAssertNil(try app.ticket(of: first), "the other record's ticket is gone")
    XCTAssertNotNil(try app.ticket(of: merged))
    try await app.openSession()
    try await app.wait(for: "the session") { try app.page().lastSession == app.session }

    try await app.relay.control("/entry/close")
    do {
      try app.page().load()
      try await app.wait(for: "the failure") { if case .failed = app.model.page?.phase { true } else { false } }
      try await Task.sleep(for: .seconds(2))
      XCTAssertEqual(try app.page().origin, app.entry, "the app does not change the address by itself")
      XCTAssertEqual(merged.others(than: app.entry), [app.origin])
      app.model.choose(.init(server: merged, origin: app.origin))
      try await app.waitForPage(at: app.relay.origin)
      // The same ticket works here, and the session goes on.
      try await app.waitForTerminal()
      XCTAssertEqual(app.servers.first?.current, app.origin)
    } catch {
      try await app.relay.control("/entry/open")
      throw error
    }
    try await app.relay.control("/entry/open")
  }

  /// Whoever has an account on a server knows its number and its users, and can put up a page that says it is that server.
  func testAServerThatPretendsToBeAnotherGetsNothingOfIt() async throws {
    let app = try await LiveApp.signedIn()
    let real = try XCTUnwrap(app.servers.first)
    let serverId = try XCTUnwrap(real.serverId)
    app.model.add()
    try await app.connect(to: app.relay.silentOrigin)
    let pretender = try app.page()
    // Not before the real page is closed: right after the sign-in it asks the relay for a newer ticket and hands that one over too.
    let ticket = try XCTUnwrap(app.ticket(of: real)).token
    func pretend() async throws {
      let replies: [Bool] = try await app.run("""
        const messages = [['hello', { api: 1, capabilities: [] }], ['ticket.set', { token: 'made-up', username }],
          ['server.info', { serverId, username, features: [], entries: [] }]];
        const ask = async ([type, payload], i) =>
          JSON.parse(await webkit.messageHandlers.hareNative.postMessage(JSON.stringify({ v: 1, id: String(i), type, payload }))).ok;
        return Promise.all(messages.map(ask));
        """, ["serverId": serverId, "username": app.relay.username])
      XCTAssertEqual(replies, [true, true, true])
      XCTAssertEqual(app.model.servers.book[real.id], real)
      // Not printed: it is a sign-in.
      XCTAssertTrue(try app.ticket(of: real)?.token == ticket)
      XCTAssertEqual(app.servers.filter { $0.id != real.id }.map(\.origins), [[pretender.origin]])
    }
    try await pretend()
    XCTAssertEqual(app.model.twin, real, "the user is asked")
    app.model.keepApart(pretender.server, from: real)
    XCTAssertNil(app.model.twin)
    try await pretend()
    XCTAssertNil(app.model.twin, "it does not ask again")
  }

  /// The relay got another address after the server was added: the old one sends the page on.
  func testASavedServerThatMovedIsAskedAboutOnce() async throws {
    let app = try LiveApp()
    let old = try XCTUnwrap(ServerOrigin(address: app.relay.redirectOrigin))
    let server = Server(at: old)
    try app.model.servers.change { $0.opened(server, at: old) }
    app.model.start(from: nil)
    app.model.choose(.init(server: server, origin: old))
    try await app.wait(for: "the question") { app.model.page?.phase == .moved(app.origin) }
    XCTAssertEqual(app.servers.first?.origins, [old])
    XCTAssertEqual(try warnings(app), [String(localized: "origin.moved \(app.relay.origin)")])
    app.model.use(.init(server: server, origin: app.origin))
    try await app.waitForPage(at: app.relay.origin)
    try await app.wait(for: "the record") { app.servers.map(\.origins) == [[old, app.origin]] }
    XCTAssertEqual(app.servers.first?.current, app.origin)
    app.model.choose(.init(server: server, origin: old))
    try await app.waitForPage(at: app.relay.origin)
    XCTAssertEqual(app.servers.count, 1)
  }

  func testTheUserIsToldWhenTheSignInGoesToTheNewAddress() async throws {
    let app = try await LiveApp.signedIn()
    let signedIn = try XCTUnwrap(app.servers.first)
    let ticket = try XCTUnwrap(app.ticket(of: signedIn))
    app.model.remove(signedIn)
    let old = try XCTUnwrap(ServerOrigin(address: app.relay.redirectOrigin))
    let server = Server(at: old)
    try app.model.servers.change { $0.opened(server, at: old) }
    try app.model.tickets.save(ticket, for: server.id)
    app.model.choose(.init(server: server, origin: old))
    try await app.wait(for: "the question") { app.model.page?.phase == .moved(app.origin) }
    XCTAssertEqual(try warnings(app), [String(localized: "origin.moved.signedIn \(app.relay.origin)")])
    app.model.use(.init(server: server, origin: app.origin))
    try await app.waitForPage(at: app.relay.origin)
    try await app.waitInPage(for: "the session list without signing in", "document.querySelector('.mobile-session-row')")
  }

  private func warnings(_ app: LiveApp) throws -> [String] {
    ServerPageView(page: try app.page(), model: app.model).warnings(about: app.origin).texts
  }

  func testAnotherAddressThatOthersCanReadNeedsASecondWord() throws {
    let app = try LiveApp()
    let safe = try XCTUnwrap(ServerOrigin(address: "https://hare.example.com"))
    let risky = try XCTUnwrap(ServerOrigin(address: "http://hare.example.com"))
    var server = Server(at: safe)
    server.entries = [risky]
    app.model.choose(.init(server: server, origin: risky))
    XCTAssertEqual(app.model.risky?.origin, risky)
    XCTAssertNil(app.model.page)
    app.model.risky = nil
  }

  func testAServerThatDoesNotKnowTheAppIsExplained() async throws {
    let app = try LiveApp()
    try await app.connect(to: app.relay.silentOrigin)
    let page = try app.page()
    XCTAssertFalse(page.isSilent)
    try await app.wait(for: "the silence") { page.isSilent }
    XCTAssertEqual(app.servers, [])
    app.model.keep(page)
    XCTAssertEqual(app.servers.map(\.id), [page.server.id])
    XCTAssertTrue(page.needsBar, "its page has no button for another server")
  }

  func testRemovingAServerForgetsItsSignInAndItsPage() async throws {
    let app = try await LiveApp.signedIn()
    let server = try XCTUnwrap(app.servers.first)
    XCTAssertNotNil(try app.ticket(of: server))
    let websites = try app.page().webView.configuration.websiteDataStore
    let types: Set<String> = [WKWebsiteDataTypeLocalStorage]
    try await app.wait(for: "the page's storage") { await !websites.dataRecords(ofTypes: types).isEmpty }
    app.model.openServers()
    app.model.remove(server)
    XCTAssertEqual(app.servers, [])
    XCTAssertNil(try app.ticket(of: server))
    XCTAssertNil(app.model.page)
    XCTAssertEqual(app.model.screen, .add)
    try await app.wait(for: "the storage to be cleared") { await websites.dataRecords(ofTypes: types).isEmpty }
  }

  func testThePageKnowsWhenAnotherScreenIsInFront() async throws {
    let app = try await LiveApp.signedIn()
    XCTAssertFalse(try app.page().needsBar, "signed in, the page has the button itself")
    try await app.mark()
    // In the page's settings.
    try await app.click("document.querySelector('[aria-label=\"Settings\"]')")
    try await app.click("[...document.querySelectorAll('button')].find(b => b.textContent === 'Switch server')")
    try await app.wait(for: "the list") { app.model.screen == .servers }
    try await app.waitInPage(for: "the page to be hidden", "document.visibilityState === 'hidden'")
    app.model.choose(.init(server: app.servers[0], origin: app.origin))
    XCTAssertEqual(app.model.screen, .page)
    try await app.waitInPage(for: "the page to be visible", "document.visibilityState === 'visible'")
    let isSame = try await app.isMarked()
    XCTAssertTrue(isSame, "the same page, not a new one")
  }
}
