import CryptoKit
import UIKit
import XCTest
@testable import Hare

/// Text and pictures from other apps on their way into a terminal: from the inbox the extension fills, through the
/// relay's page, to the dev machine.
@MainActor
final class ShareTests: XCTestCase {
  private let temporary = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private var inbox: ShareInbox { ShareGroup.inbox! }

  override func setUp() async throws {
    try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
  }

  override func tearDown() async throws {
    try FileManager.default.removeItem(at: temporary)
  }

  /// What the extension does.
  private func share(_ providers: [NSItemProvider]) async throws {
    _ = try await inbox.add(providers)
    ShareGroup.tellTheApp()
  }

  private func picture(_ name: String) throws -> (provider: NSItemProvider, content: Data) {
    let (width, height) = (1000, 700)
    // Noise, so that the file is large enough to travel in several pieces.
    let pixels = Data((0..<width * height * 4).map { _ in UInt8.random(in: 0...255) })
    let image = try XCTUnwrap(CGImage(
      width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: XCTUnwrap(CGDataProvider(data: pixels as CFData)),
      decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    let content = try XCTUnwrap(UIImage(cgImage: image).pngData())
    let file = temporary.appending(path: "\(name).png")
    try content.write(to: file)
    let provider = try XCTUnwrap(NSItemProvider(contentsOf: file))
    provider.suggestedName = name
    return (provider, content)
  }

  private func assertArrived(_ content: Data, as name: String, on relay: LiveRelay, line: UInt = #line) async throws {
    let uploads = try await relay.uploads(named: name)
    XCTAssertEqual(uploads.map(\.size), [content.count], line: line)
    XCTAssertEqual(uploads.map(\.sha256), [SHA256.hash(data: content).map { String(format: "%02x", $0) }.joined()], line: line)
  }

  private static let choice = "document.querySelector('[data-share-session]')"

  func testAPictureArrivesByteForByteAndNothingIsSent() async throws {
    let app = try await LiveApp.signedIn()
    let (provider, content) = try picture("hare-shared-\(UUID().uuidString.prefix(8))")
    XCTAssertGreaterThan(content.count, 2 * 1024 * 1024, "several pieces")
    try await share([provider])
    try await app.click(Self.choice)
    try await app.waitForTerminal()
    try await app.waitForCard(provider.suggestedName!)
    try await assertArrived(content, as: "\(provider.suggestedName!).png", on: app.relay)
    try await app.wait(for: "the app's copy to be deleted") { inbox.unfinished().isEmpty }
    try await Task.sleep(for: .seconds(2))
    let output = try await app.output()
    XCTAssertFalse(output.contains(provider.suggestedName!), "nothing is sent until the user says so: \(output)")
    try await app.click(LiveApp.send)
    try await app.waitForOutput(provider.suggestedName!)
  }

  func testPicturesAndTextTogether() async throws {
    let app = try await LiveApp.signedIn()
    let suffix = UUID().uuidString.prefix(8)
    let (one, two) = (try picture("hare-one-\(suffix)"), try picture("hare-two-\(suffix)"))
    try await share([one.provider, NSItemProvider(object: "What is on these?" as NSString), two.provider, NSItemProvider(object: NSURL(string: "https://example.com/a?b=1")!)])
    try await app.click(Self.choice)
    for (name, content) in [("hare-one-\(suffix)", one.content), ("hare-two-\(suffix)", two.content)] {
      try await app.waitForCard(name)
      try await assertArrived(content, as: "\(name).png", on: app.relay)
    }
    let text: String = try await app.run("return \(LiveApp.composer).value")
    XCTAssertEqual(text, "What is on these?\nhttps://example.com/a?b=1")
  }

  func testSharedTextWaitsInTheInputBox() async throws {
    let app = try await LiveApp.signedIn()
    try await share([NSItemProvider(object: "echo typed-$((2+3))" as NSString)])
    try await app.click(Self.choice)
    try await app.waitInPage(for: "the text in the box", "\(LiveApp.composer)?.value === 'echo typed-$((2+3))'")
    try await Task.sleep(for: .seconds(2))
    let text: String = try await app.run("return document.body.innerText")
    XCTAssertFalse(text.contains("typed-5"), text)
    try await app.click(LiveApp.send)
    try await app.waitForOutput("typed-5")
  }

  /// The app is not signed in when something is shared, and the page goes away before the user has picked a session.
  func testAnUnfinishedShareComesBackAfterEveryLoad() async throws {
    let app = try LiveApp()
    XCTAssertFalse(app.model.isShareWaiting)
    try await share([NSItemProvider(object: "hello from another app" as NSString)])
    try await app.wait(for: "the form to hear of it") { app.model.isShareWaiting }
    try await app.connect(to: app.relay.origin)
    try await app.signIn()
    let sheet = "\(Self.choice) && document.body.innerText.includes('hello from another app')"
    try await app.waitInPage(for: "the shared text after signing in", sheet)
    try await app.reopen()
    try await app.waitInPage(for: "the shared text after loading again", sheet)
    XCTAssertEqual(inbox.unfinished().count, 1)

    try app.page().goBack()
    try await app.wait(for: "the app's copy to be deleted after the user closed the question") { inbox.unfinished().isEmpty }
    XCTAssertFalse(app.model.isShareWaiting)
    try await app.reopen()
    try await app.waitInPage(for: "the session list", "document.querySelector('.mobile-session-row')")
    try await Task.sleep(for: .seconds(1))
    let isAsked: Bool = try await app.run("return !!\(Self.choice)")
    XCTAssertFalse(isAsked)
  }

  /// "Open Hare to continue": whatever screen the app was left on, the question is what the user wants to see.
  func testAShareBringsThePageToTheFront() async throws {
    let app = try await LiveApp.signedIn()
    app.model.openServers()
    XCTAssertFalse(app.model.resume())
    XCTAssertEqual(app.model.screen, .servers)
    _ = try await inbox.add([NSItemProvider(object: "hello" as NSString)])
    XCTAssertTrue(app.model.resume())
    XCTAssertEqual(app.model.screen, .page)
    try await app.waitInPage(for: "the question", Self.choice)

    app.model.openServers()
    XCTAssertFalse(app.model.resume(), "once for each share")
    XCTAssertEqual(app.model.screen, .servers)

    // The system ended the app while the list was in front.
    let saved = app.model.state
    app.model.start(from: saved)
    XCTAssertEqual(app.model.screen, .page)
    try await app.waitInPage(for: "the question after a new start", Self.choice)
    app.model.forgetEverything()
    XCTAssertEqual(inbox.unfinished(), [])
  }

  /// The system starts the app with the link and then tells it that it is in front.
  func testALinkThatStartsTheAppIsNotCoveredByAnOldShare() async throws {
    let app = try await LiveApp.signedIn()
    _ = try await inbox.add([NSItemProvider(object: "hello" as NSString)])
    app.model.start(from: nil)
    app.model.take(try XCTUnwrap(URL(string: "hare://add?url=\(app.relay.entryOrigin)")))
    XCTAssertFalse(app.model.resume())
    XCTAssertEqual(app.model.screen, .add)
    XCTAssertEqual(app.model.adding.address, app.relay.entryOrigin)
    app.model.leaveAdding()
    try await app.waitInPage(for: "the question about the share", Self.choice)
    app.model.forgetEverything()
  }
}
