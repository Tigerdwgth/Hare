import SwiftUI
import XCTest
@testable import Hare

/// What happens between an address and a page: who answers, and what the user is asked.
@MainActor
final class AddServerTests: XCTestCase {
  func testInATailnetPlainHttpIsFoundWithoutAQuestion() async throws {
    let app = try LiveApp()
    XCTAssertEqual(app.model.screen, .add)
    try await app.submit(app.origin.name, until: "the page") { app.model.page != nil }
    XCTAssertEqual(try app.page().origin, app.origin)
    try await app.wait(for: "the record") { app.servers.map(\.origins) == [[app.origin]] }
    XCTAssertEqual(app.model.adding.address, "")
  }

  func testElsewherePlainHttpIsAskedAboutFirst() async throws {
    let app = try LiveApp()
    let server = try await PlainServer()
    let origin = try XCTUnwrap(ServerOrigin(address: "http://\(server.address)"))
    try await app.submit(server.address, until: "the question") { app.model.adding.step == .confirm(origin, isMoved: false) }
    XCTAssertNil(app.model.page, "nothing is opened before the user agrees")
    app.model.adding.cancel()
    XCTAssertEqual(app.model.adding.address, server.address)
    XCTAssertEqual(app.model.adding.step, .typing)
  }

  func testARedirectIsAskedAboutAndItsEndIsBound() async throws {
    let app = try LiveApp()
    try await app.submit(app.relay.redirectOrigin, until: "the question") { app.model.adding.step == .confirm(app.origin, isMoved: true) }
    XCTAssertNil(app.model.page)
    app.model.adding.accept(app.origin)
    try await app.waitForPage(at: app.relay.origin)
    try await app.wait(for: "the record") { app.servers.map(\.origins) == [[app.origin]] }
    // The address is known now: the same way in needs no second word, and makes no second record.
    app.model.add()
    try await app.connect(to: app.relay.redirectOrigin, endingAt: app.relay.origin)
    XCTAssertEqual(app.servers.count, 1)
  }

  /// Plain http must not follow by itself: the address is right, somebody else may be answering.
  func testABadCertificateEndsTheSearch() async throws {
    let app = try LiveApp()
    for address in [app.relay.untrustedOrigin, app.relay.untrustedOrigin.replacingOccurrences(of: "https://", with: "")] {
      try await app.submit(address, until: "the refusal of \(address)") { app.model.adding.step == .failed(.untrustedCertificate) }
    }
    XCTAssertNil(app.model.page)
  }

  func testServersThatDoNotAnswerAreExplained() async throws {
    let app = try LiveApp()
    app.submit("ftp://workbox")
    XCTAssertEqual(app.model.adding.step, .invalid)
    // Nothing listens there, so the loopback address refuses at once.
    try await app.submit("127.0.0.1:47123", until: "the refusal") { if case .failed(.unreachable(let reason)) = app.model.adding.step { !reason.isEmpty } else { false } }
    let broken = try await PlainServer(status: "502 Bad Gateway")
    try await app.submit("http://\(broken.address)", until: "the status") { app.model.adding.step == .failed(.unreachable("HTTP 502")) }
    XCTAssertNil(app.model.page)
    XCTAssertEqual(app.servers, [])
  }

  /// A documentation address: nobody ever answers.
  func testNobodyWaitsForever() async throws {
    let origin = try XCTUnwrap(ServerOrigin(address: "http://192.0.2.1"))
    let outcome = await RelayProbe(patience: .seconds(1)).find([origin])
    guard case .unreachable(let reason) = outcome else { return XCTFail("\(outcome)") }
    XCTAssertFalse(reason.isEmpty)
  }

  func testCodesAndLinksOnlyFillInTheForm() async throws {
    let app = try LiveApp()
    app.model.adding.fill(AddressInput.fromCode("WIFI:S:home;;"))
    XCTAssertEqual(app.model.adding.step, .noAddress)
    app.model.adding.fill(AddressInput.fromCode("\(app.relay.origin)/m"))
    XCTAssertEqual(app.model.adding.address, app.relay.origin)
    app.model.screen = .servers
    app.model.take(try XCTUnwrap(URL(string: "hare://add?url=\(app.relay.entryOrigin)/m")))
    XCTAssertEqual(app.model.screen, .add)
    XCTAssertEqual(app.model.adding.address, app.relay.entryOrigin)
    XCTAssertEqual(app.model.adding.step, .typing)
    try await Task.sleep(for: .seconds(2))
    XCTAssertNil(app.model.page)
  }

  /// The simulator has no camera the scanner could use, so this is how a scanner ends that cannot start.
  func testAScannerWithoutACameraSaysSo() async throws {
    let app = try LiveApp()
    var outcomes: [CodeScannerScreen.Outcome] = []
    app.window.rootViewController?.present(UIHostingController(rootView: CodeScannerScreen { outcomes.append($0) }), animated: false)
    try await app.wait(for: "the scanner's answer") { !outcomes.isEmpty }
    XCTAssertEqual(outcomes, [.cameraNotAvailable])
    app.window.rootViewController?.dismiss(animated: false)
  }

  /// Shows that App Transport Security is on for the relay's address, so the pages load because of
  /// NSAllowsArbitraryLoadsInWebContent and not because the simulator lets everything through.
  func testNativeRequestsToPlainHttpAreStillBlocked() async throws {
    let relay = try LiveRelay.fromEnvironment()
    do {
      _ = try await URLSession(configuration: .ephemeral).data(from: XCTUnwrap(URL(string: "\(relay.origin)/m")))
      XCTFail("App Transport Security let a native request through")
    } catch let error as URLError {
      XCTAssertEqual(error.code, .appTransportSecurityRequiresSecureConnection)
    }
  }
}
