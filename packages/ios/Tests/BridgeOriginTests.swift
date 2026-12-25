import XCTest
@testable import Hare

/// Who can use the bridge: the main frame of the bound origin and nobody else.
@MainActor
final class BridgeOriginTests: XCTestCase {
  private struct Probe: Decodable {
    let origin: String
    let present: Bool
    let reply: String?
    let error: String?
  }

  func testOnlyTheMainFrameOfTheBoundOriginIsAnswered() async throws {
    let app = try LiveApp()
    let relay = app.relay
    try await app.connect(to: relay.origin)
    try app.addDocumentStartScript("bridge-probe")
    let inject = try LiveApp.script("bridge-probe") + LiveApp.script("report-probe")
    try await app.reopen()
    try await assertAnswered(app, "before")

    let frames: [(String, String, [String: String])] = [
      ("other origin in an iframe", relay.otherOrigin, ["src": relay.otherOrigin]),
      ("/preview in an iframe", "null", ["src": relay.previewUrl]),
      ("same origin in an iframe", relay.origin, ["src": "/api/build", "inject": inject]),
      ("srcdoc iframe", relay.origin, ["srcdoc": "<script>\(inject)</script>"]),
    ]
    for (name, origin, options) in frames {
      let probe: Probe = try await app.run("return hareProbeInFrame(options)", ["options": options])
      assertRefused(probe, origin: origin, name)
    }
    try await assertAnswered(app, "with the refused iframes gone")

    // The app opens other addresses outside. Without its rules they come into the main frame, and the bridge alone has to refuse.
    let page = try app.page()
    page.webView.navigationDelegate = nil
    for (name, origin, address) in [("other origin", relay.otherOrigin, relay.otherOrigin), ("/preview", "null", relay.previewUrl)] {
      try await app.leave { $0.webView.load(URLRequest(url: URL(string: address)!)) }
      let probe: Probe = try await app.run("return hareBridgeProbe()")
      assertRefused(probe, origin: origin, name)
    }
    page.webView.navigationDelegate = page
    try await app.reopen()
    try await assertAnswered(app, "after coming back")
  }

  private func assertAnswered(_ app: LiveApp, _ when: String) async throws {
    let probe: Probe = try await app.run("return hareBridgeProbe()")
    let reply = try XCTUnwrap(probe.reply, "\(when): \(probe)")
    XCTAssertTrue(reply.contains(#""platform":"ios""#), "\(when): \(reply)")
    XCTAssertNil(probe.error, when)
  }

  /// `forbidden` comes from the app's own check: the message arrived and was turned away.
  private func assertRefused(_ probe: Probe, origin: String, _ name: String) {
    XCTAssertEqual(probe.origin, origin, name)
    XCTAssertNil(probe.reply, name)
    XCTAssertEqual(probe.error, "forbidden", name)
  }
}
