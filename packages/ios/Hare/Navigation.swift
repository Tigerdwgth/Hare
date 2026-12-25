import Foundation

/// What to do when the page's main frame is about to go to another address.
enum Route: Equatable {
  case stay
  /// Open this address in the app instead.
  case load(URL)
  /// The server answered from another address than the one the app is bound to; the user has to agree first.
  case moved(ServerOrigin)
  /// Open it in the browser or in the app for it.
  case outside
  case refuse
}

enum Navigation {
  /// - Parameter arriving: the app opens its page and the server may redirect
  static func route(to url: URL, bound: ServerOrigin, arriving: Bool) -> Route {
    guard let origin = ServerOrigin(url) else { return opensOutside(url) ? .outside : .refuse }
    if arriving { return origin == bound ? .stay : .moved(origin) }
    // Its sign-in keeps cookies in this web view, so it cannot run in the browser.
    if isFeishu(origin) { return .stay }
    guard origin == bound else { return .outside }
    let path = url.standardized.path(percentEncoded: true)
    if path == "/m" || path.hasPrefix("/m/") || path == "/api/feishu/callback" { return .stay }
    // The desktop page; Feishu's sign-in returns there when it fails, with the reason in the query.
    if path.isEmpty || path == "/", var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) {
      parts.path = "/m"
      return .load(parts.url!)
    }
    return .outside
  }

  /// Links that may leave the app. Others (javascript:, file:, the schemes of other apps) could reach further than a link should.
  static func opensOutside(_ url: URL) -> Bool {
    ["http", "https", "mailto", "tel"].contains(url.scheme?.lowercased())
  }

  private static func isFeishu(_ origin: ServerOrigin) -> Bool {
    origin.isSecure && ["feishu.cn", "larksuite.com"].contains { origin.host == $0 || origin.host.hasSuffix(".\($0)") }
  }
}
