import Foundation
import WebKit

/// Answers the page's messages (packages/mobile-contract/bridge-v1.json).
/// WebKit shows the handler to every frame of every page, so each message is checked here: only the main frame
/// of the bound origin gets an answer. Sandboxed pages under /preview have an opaque origin and never match.
@MainActor
final class PageBridge: NSObject, WKScriptMessageHandlerWithReply {
  static let name = "hareNative"
  static let version = 1

  private let origin: ServerOrigin

  init(origin: ServerOrigin) {
    self.origin = origin
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage,
    replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
  ) {
    let frame = message.frameInfo
    guard frame.isMainFrame, ServerOrigin(frame.securityOrigin) == origin else {
      replyHandler(nil, "forbidden")
      return
    }
    guard let text = message.body as? String, let reply = Self.answer(text) else {
      replyHandler(nil, "invalid")
      return
    }
    replyHandler(reply, nil)
  }

  private struct Request: Decodable {
    let v: Int
    let id: String
    let type: String
  }

  /// The reply to one request, both as JSON text. Nil when the text is not a request of this version.
  static func answer(_ text: String) -> String? {
    guard let request = try? JSONDecoder().decode(Request.self, from: Data(text.utf8)), request.v == version else { return nil }
    var reply: [String: Any] = ["v": version, "id": request.id]
    switch request.type {
    case "hello":
      reply["ok"] = true
      reply["result"] = [
        "api": version,
        "platform": "ios",
        "appVersion": Bundle.main.infoDictionary!["CFBundleShortVersionString"]!,
        "capabilities": [String](),
        "ticket": NSNull(),
      ]
    default:
      reply["ok"] = false
      reply["error"] = ["code": "unsupported"]
    }
    return String(decoding: try! JSONSerialization.data(withJSONObject: reply), as: UTF8.self)
  }
}
