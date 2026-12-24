import XCTest
@testable import Hare

/// The app's page against a real relay over plain http on a 100.64.0.0/10 address.
@MainActor
final class RelayTests: XCTestCase {
  private struct Socket: Decodable {
    let url: String
    let whoami: String?
    let closed: Int?
  }

  func testSignInOverPlainHttpAndTheWebSocketReceivesWhoami() async throws {
    let relay = try LiveRelay.fromEnvironment()
    let live = try await LivePage(relay.origin, in: self)
    try live.addDocumentStartScript("record-websocket")
    try live.addDocumentStartScript("sign-in")
    try await live.open()
    XCTAssertEqual(live.page.webView.url?.absoluteString, "\(relay.origin)/m")
    try await live.wait(for: "the page to be fixed at its own scale") { live.page.webView.scrollView.maximumZoomScale == 1 }

    let signedIn: Bool = try await live.run("return hareSignIn(username, password)", ["username": relay.username, "password": relay.password])
    XCTAssertTrue(signedIn)

    let socketAddress = relay.origin.replacingOccurrences(of: "http://", with: "ws://") + "/ws"
    var sockets: [Socket] = []
    for _ in 0..<100 where !sockets.contains(where: { $0.whoami != nil }) {
      try await Task.sleep(for: .milliseconds(100))
      sockets = try await live.run("return hareSockets")
    }
    let connected = try XCTUnwrap(sockets.first { $0.whoami != nil }, "no socket received whoami: \(sockets)")
    XCTAssertEqual(connected.url, socketAddress)
    XCTAssertEqual(connected.whoami, relay.username)
    XCTAssertNil(connected.closed)
  }

  func testACertificateNobodyVouchesForIsExplained() async throws {
    let live = try await LivePage(LiveRelay.fromEnvironment().untrustedOrigin, in: self)
    live.page.load()
    try await live.wait(for: "the refusal") { live.page.phase != .loading }
    guard case .failed(let reason) = live.page.phase else { return XCTFail("\(live.page.phase)") }
    XCTAssertTrue(reason.localizedCaseInsensitiveContains("certificate"), reason)
  }

  /// Shows that App Transport Security is on for this address, so the test above passes because of
  /// NSAllowsArbitraryLoadsInWebContent and not because the simulator lets everything through.
  func testNativeRequestsToTheSameAddressAreStillBlocked() async throws {
    let relay = try LiveRelay.fromEnvironment()
    do {
      _ = try await URLSession(configuration: .ephemeral).data(from: XCTUnwrap(URL(string: "\(relay.origin)/m")))
      XCTFail("App Transport Security let a native request through")
    } catch let error as URLError {
      XCTAssertEqual(error.code, .appTransportSecurityRequiresSecureConnection)
    }
  }
}
