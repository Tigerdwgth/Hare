import Foundation

/// What people type, scan or tap to add a server.
enum AddressInput {
  /// The addresses to try, in this order; empty when `text` is not an address. Without a scheme: https, then http.
  static func candidates(_ text: String) -> [ServerOrigin] {
    let address = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if address.contains("://") { return [ServerOrigin(address: address)].compactMap { $0 } }
    return ["https", "http"].compactMap { ServerOrigin(address: "\($0)://\(address)") }
  }

  /// What to fill in for a scanned code: the address of a server's page, or a `hare://add` link. Nil for any other code.
  static func fromCode(_ text: String) -> String? {
    text.hasPrefix("hare:") ? fromLink(text) : ServerOrigin(address: text)?.text
  }

  /// What to fill in for `hare://add?url=…`: the host the app will ask and nothing after it, because a path can look like
  /// the name of another server.
  static func fromLink(_ link: String) -> String? {
    guard let parts = URLComponents(string: link), parts.scheme == "hare", parts.host == "add",
          let address = parts.queryItems?.first(where: { $0.name == "url" })?.value, let first = candidates(address).first else { return nil }
    return address.contains("://") ? first.text : first.name
  }
}
