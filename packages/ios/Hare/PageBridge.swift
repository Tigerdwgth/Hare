import Foundation
import HareTicketStore
import UIKit
import WebKit

/// Answers the page's messages (packages/mobile-contract/bridge-v1.json).
///
/// WebKit shows the handler to every frame of every page, so each message is checked here: only the main frame
/// of the bound origin gets an answer. Sandboxed pages under /preview have an opaque origin and never match.
///
/// Each message is dealt with before the next one is taken, storage included, because the page may send `ticket.clear`
/// right after the `ticket.set` it is about.
@MainActor
final class PageBridge: NSObject, WKScriptMessageHandlerWithReply {
  static let name = "hareNative"
  static let version = 1

  /// What the app deals with. Everything else is `unsupported`, and the page does without.
  enum Message: String, CaseIterable {
    case hello
    case saveTicket = "ticket.set"
    case clearTicket = "ticket.clear"
    case serverInfo = "server.info"
    case appearance
    case copy = "clipboard.write"
    case paste = "clipboard.read"
    case backState = "back.state"
    case visibleSession = "session.visible"
    case openServers = "servers.open"
    case readShare = "share.read"
    case finishShare = "share.done"
  }

  /// WebKit keeps the bridge as long as the web view, and the page owns the web view.
  private weak var page: ServerPage?

  init(page: ServerPage) {
    self.page = page
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage,
    replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
  ) {
    let frame = message.frameInfo
    guard let page, frame.isMainFrame, ServerOrigin(frame.securityOrigin) == page.origin else {
      replyHandler(nil, "forbidden")
      return
    }
    answer(message.body as? String ?? "") { reply in
      replyHandler(reply, reply == nil ? "invalid" : nil)
    }
  }

  /// Gives the reply to one request, both as JSON text. Nil when the text is not a request of this version.
  func answer(_ text: String, reply: @escaping @MainActor @Sendable (String?) -> Void) {
    let data = Data(text.utf8)
    guard let page, let request = try? JSONDecoder().decode(Request.self, from: data), request.v == Self.version else { return reply(nil) }
    guard let message = Message(rawValue: request.type) else { return reply(request.failed("unsupported")) }
    if message == .paste {
      Task { reply(request.succeeded(["text": await Self.clipboardText()])) }
      return
    }
    do {
      reply(request.succeeded(try handle(message, data, on: page)))
    } catch {
      reply(request.failed("invalid"))
    }
    // After the reply: the page hears events from now on.
    if message == .hello { page.offerShares() }
  }

  private func handle(_ message: Message, _ data: Data, on page: ServerPage) throws -> Any {
    switch message {
    case .hello: return Self.description(ticket: try page.hello())
    case .saveTicket: try page.save(payload(data))
    case .clearTicket: try page.clearTicket((payload(data) as Token).token)
    case .serverInfo: try page.identify(payload(data))
    case .appearance: page.show(try payload(data))
    case .copy: UIPasteboard.general.string = try (payload(data) as Text).text
    case .paste: preconditionFailure("answered later")
    case .backState: page.depth = try (payload(data) as Depth).depth
    case .visibleSession: page.sessionOnScreen(try payload(data))
    case .openServers: page.model?.openServers()
    case .readShare:
      let part: SharePart = try payload(data)
      let chunk = try page.readShare(part.id, part.index, from: part.offset)
      return ["base64": chunk.bytes.base64EncodedString(), "done": chunk.isLast]
    case .finishShare: try page.finishShare((payload(data) as ShareId).id)
    }
    return NSNull()
  }

  private static func description(ticket: AuthSession?) -> [String: Any] {
    [
      "api": version,
      "platform": "ios",
      "appVersion": Bundle.main.infoDictionary!["CFBundleShortVersionString"]!,
      "capabilities": Message.allCases.filter { $0 != .hello }.map(\.rawValue),
      "ticket": ticket.map { ["token": $0.token, "username": $0.username] } ?? NSNull(),
    ]
  }

  /// Not on the main thread: iOS may ask the user first, and the call waits for the answer.
  private nonisolated static func clipboardText() async -> String {
    UIPasteboard.general.string ?? ""
  }

  private func payload<Value: Decodable>(_ data: Data) throws -> Value {
    try JSONDecoder().decode(Envelope<Value>.self, from: data).payload
  }

  private struct Envelope<Value: Decodable>: Decodable { let payload: Value }
  private struct Token: Decodable { let token: String }
  private struct Text: Decodable { let text: String }
  private struct Depth: Decodable { let depth: Int }
  private struct SharePart: Decodable { let id: String, index: Int, offset: Int }
  private struct ShareId: Decodable { let id: String }

  private struct Request: Decodable {
    let v: Int
    let id: String
    let type: String

    func succeeded(_ result: Any) -> String { PageBridge.text(["v": v, "id": id, "ok": true, "result": result]) }

    func failed(_ code: String) -> String { PageBridge.text(["v": v, "id": id, "ok": false, "error": ["code": code]]) }
  }

  /// An event of the app as JSON text.
  static func event(_ type: String, _ payload: some Encodable) -> String {
    String(decoding: try! JSONEncoder().encode(Event(v: version, type: type, payload: payload)), as: UTF8.self)
  }

  private struct Event<Payload: Encodable>: Encodable { let v: Int, type: String, payload: Payload }

  private nonisolated static func text(_ object: [String: Any]) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self)
  }
}

/// How the page looks right now.
struct Appearance: Decodable, Equatable {
  enum Theme: String, Decodable { case light, dark }

  let theme: Theme
  let background: UIColor

  private enum CodingKeys: CodingKey { case theme, background }

  init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    theme = try container.decode(Theme.self, forKey: .theme)
    let color = try container.decode(String.self, forKey: .background)
    guard color.wholeMatch(of: /#[0-9a-fA-F]{6}/) != nil, let rgb = Int(color.dropFirst(), radix: 16) else {
      throw DecodingError.dataCorruptedError(forKey: .background, in: container, debugDescription: "not #rrggbb")
    }
    background = UIColor(red: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255, blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
  }
}
