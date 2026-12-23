import Foundation
import WebKit

/// The scheme, host and port of a relay: what the user connects to and what the page bridge is bound to.
struct ServerOrigin: Equatable, Sendable {
  let scheme: String
  /// Lower case; an IPv6 address has no brackets.
  let host: String
  let port: Int

  private static let defaultPorts = ["http": 80, "https": 443]

  private init?(scheme: String, host: String, port: Int?) {
    let scheme = scheme.lowercased()
    guard let defaultPort = Self.defaultPorts[scheme], !host.isEmpty else { return nil }
    self.scheme = scheme
    self.host = host.lowercased().trimmingCharacters(in: ["[", "]"])
    self.port = port ?? defaultPort
  }

  /// Reads an address the user typed. A path is dropped, because people paste the address of an open page.
  init?(address: String) {
    let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let parts = URLComponents(string: text, encodingInvalidCharacters: false),
          parts.user == nil, parts.password == nil,
          let scheme = parts.scheme, let host = parts.encodedHost else { return nil }
    self.init(scheme: scheme, host: host, port: parts.port)
  }

  /// The origin WebKit reports for a frame. An opaque origin, such as a sandboxed page, has no host and gives nil.
  @MainActor
  init?(_ origin: WKSecurityOrigin) {
    self.init(scheme: origin.protocol, host: origin.host, port: origin.port == 0 ? nil : origin.port)
  }

  /// `scheme://host`, with the port when it is not the default one.
  var text: String {
    let name = host.contains(":") ? "[\(host)]" : host
    return port == Self.defaultPorts[scheme] ? "\(scheme)://\(name)" : "\(scheme)://\(name):\(port)"
  }

  /// The phone page of this relay.
  var page: URL {
    URL(string: "\(text)/m")!
  }
}
