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
    let relay = try LiveRelay.fromEnvironment()
    let live = try await LivePage(relay.origin, in: self)
    try live.addDocumentStartScript("bridge-probe")
    let inject = try LivePage.script("bridge-probe") + LivePage.script("report-probe")

    try await live.open()
    try await assertAnswered(live, "before")

    let frames: [(String, String, [String: String])] = [
      ("other origin in an iframe", relay.otherOrigin, ["src": relay.otherOrigin]),
      ("/preview in an iframe", "null", ["src": relay.previewUrl]),
      ("same origin in an iframe", relay.origin, ["src": "/api/build", "inject": inject]),
      ("srcdoc iframe", relay.origin, ["srcdoc": "<script>\(inject)</script>"]),
    ]
    for (name, origin, options) in frames {
      let probe: Probe = try await live.run("return hareProbeInFrame(options)", ["options": options])
      assertRefused(probe, origin: origin, name)
    }
    try await assertAnswered(live, "with the refused iframes gone")

    for (name, origin, address) in [("other origin", relay.otherOrigin, relay.otherOrigin), ("/preview", "null", relay.previewUrl)] {
      try await live.open(address)
      let probe: Probe = try await live.run("return hareBridgeProbe()")
      assertRefused(probe, origin: origin, name)
    }

    try await live.open()
    try await assertAnswered(live, "after coming back")
  }

  private func assertAnswered(_ live: LivePage, _ when: String) async throws {
    let probe: Probe = try await live.run("return hareBridgeProbe()")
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
