import Foundation
import WebKit

/// The scheme, host and port of a relay: what the user connects to and what the page bridge is bound to.
struct ServerOrigin: Equatable, Sendable {
  let scheme: String
  /// As WebKit writes it in an origin: lower case, IP addresses in their canonical form. An IPv6 address has no brackets.
  let host: String
  let port: Int

  private static let defaultPorts = ["http": 80, "https": 443]

  private init?(scheme: String, host: String, port: Int?) {
    let scheme = scheme.lowercased()
    guard let defaultPort = Self.defaultPorts[scheme], !host.isEmpty,
          let host = Self.canonical(host.lowercased().trimmingCharacters(in: ["[", "]"])) else { return nil }
    self.scheme = scheme
    self.host = host
    self.port = port ?? defaultPort
  }

  /// Writes an IP address the way the URL standard does, so that `0:0:0:0:0:0:0:1` is `::1` and `127.1` is `127.0.0.1`.
  /// Other hosts stay as they are. Nil when a host with a colon is not an IPv6 address.
  private static func canonical(_ host: String) -> String? {
    var ipv4 = in_addr()
    if inet_aton(host.hasSuffix(".") ? String(host.dropLast()) : host, &ipv4) != 0 { return String(cString: inet_ntoa(ipv4)) }
    guard host.contains(":") else { return host }
    var ipv6 = in6_addr()
    guard !host.contains("%"), inet_pton(AF_INET6, host, &ipv6) == 1 else { return nil }

    // Not inet_ntop: it ends some addresses in dotted decimals, as in `::ffff:192.0.2.7`, and WebKit does not.
    let groups = withUnsafeBytes(of: ipv6) { bytes in
      stride(from: 0, to: bytes.count, by: 2).map { UInt16(bytes[$0]) << 8 | UInt16(bytes[$0 + 1]) }
    }
    // `::` stands for the first of the longest runs of two or more zeros.
    var zeros = 0..<0
    var start = 0
    while start < groups.count {
      let end: Int = groups[start...].firstIndex(where: { $0 != 0 }) ?? groups.count
      if end - start > max(zeros.count, 1) { zeros = start..<end }
      start = end + 1
    }
    let text = groups.map { String($0, radix: 16) }
    guard !zeros.isEmpty else { return text.joined(separator: ":") }
    return text[..<zeros.lowerBound].joined(separator: ":") + "::" + text[zeros.upperBound...].joined(separator: ":")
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
