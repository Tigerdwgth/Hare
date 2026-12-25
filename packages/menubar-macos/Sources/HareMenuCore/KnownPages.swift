import Foundation

/// Hare 页面的几个网址。同一个服务器有好几个入口（docs/multi-relay.md），每个入口是不同的网址，
/// 菜单栏自己连的 `serverURL` 只是其中一个，要在浏览器里认出已经开着的页面，得知道全部。来源：
///  · `open_pages`：relay 报来的、我现在连着的页面的网址，最近连上的在前（packages/server/open-pages.mts）；
///  · 以前见过的：标签页被浏览器休眠后没有连接，`open_pages` 里就没有它，所以见过的都记着；
///  · `whoami` 里的 `entries`、`publicHttpsOrigin`，以及 `serverURL` 自己。
/// 一律是规范的来源：`scheme://主机[:端口]`，小写，默认端口不写，结尾没有斜杠。
public struct KnownPages: Equatable, Sendable {
  /// 记住多少个见过的网址
  static let capacity = 24

  /// 存进偏好设置的部分
  public struct Saved: Codable, Equatable, Sendable {
    var username: String
    var learned: [String] = []
    /// 这台 Mac 上最近用的那个：最近一次在浏览器里找到的标签页
    var lastHere: String?
  }

  public private(set) var saved: Saved
  /// 现在连着的页面；nil = 这台 relay 不报（旧版）
  public private(set) var openNow: [String]?
  private var publicHttpsOrigin: String?
  private var entries: [String] = []
  private let server: String

  /// username 为 nil = 还没登录，沿用上次那个账号的。serverURL 不是网址时返回 nil
  public init?(config: MenuBarConfig, username: String?, saved: Saved?) {
    guard let origin = Self.origin(of: config.serverURL) else { return nil }
    server = origin
    self.saved = saved.flatMap { username == nil || $0.username == username ? $0 : nil } ?? Saved(username: username ?? "")
  }

  /// 地址 → 来源，与浏览器的 `URL.origin` 写法一致；不是 http(s) 地址返回 nil
  public static func origin(of address: String) -> String? {
    guard let parts = URLComponents(string: address), let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
          let host = parts.percentEncodedHost?.lowercased(), !host.isEmpty else { return nil }
    guard let port = parts.port, port != (scheme == "https" ? 443 : 80) else { return "\(scheme)://\(host)" }
    return "\(scheme)://\(host):\(port)"
  }

  /// 处理一条下行消息；返回「开着的页面变了」
  public mutating func apply(_ message: RelayMessage) -> Bool {
    switch message {
    case .whoami(let username, _, let https, let addresses):
      if username != saved.username { saved = Saved(username: username) }
      publicHttpsOrigin = https.flatMap(Self.origin)
      entries = addresses.compactMap(Self.origin)
      return false
    case .openPages(let addresses):
      let pages = addresses.compactMap(Self.origin)
      defer { openNow = pages }
      learn(pages)
      return pages != openNow
    default:
      return false
    }
  }

  /// 在这台 Mac 的浏览器里找到了它的标签页
  public mutating func foundHere(_ origin: String) {
    saved.lastHere = origin
    learn([origin])
  }

  private mutating func learn(_ origins: [String]) {
    saved.learned = Array(Self.distinct(origins + saved.learned).prefix(Self.capacity))
  }

  /// 认标签页用的全部网址，最近用的在前。现在连着的排在前面：没连着的可能是登录页，或者那个入口已经关了
  public var all: [String] {
    let open = openNow ?? []
    let here = saved.lastHere.map { [$0] } ?? []
    return Self.distinct(here.filter(open.contains) + open + here + saved.learned + [publicHttpsOrigin].compactMap { $0 } + entries + [server])
  }

  /// 这个网址上的页面现在连着 relay（已登录、在跑）。relay 不报时无从知道，当作连着
  public func isConnected(_ origin: String) -> Bool { openNow?.contains(origin) ?? true }

  private static func distinct(_ list: [String]) -> [String] {
    var seen = Set<String>()
    return list.filter { seen.insert($0).inserted }
  }

  // MARK: - 用哪个标签页

  /// 最合适的在前：先按位置，同一位置按网址的先后（`all`，最近用的在前），再按 tabs 原来的顺序（默认浏览器先找）
  func ranked(_ tabs: [HareTab]) -> [HareTab] {
    let origins = all
    return tabs.enumerated().sorted { a, b in
      let left = [a.element.place.rawValue, origins.firstIndex(of: a.element.origin)!, a.offset]
      let right = [b.element.place.rawValue, origins.firstIndex(of: b.element.origin)!, b.offset]
      return left.lexicographicallyPrecedes(right)
    }.map(\.element)
  }

  /// 用 `all` 找到的标签页里能切过去的，最合适的在前。
  /// 有网址现在连着 relay 的就只用它们：没连着的停在登录页，或者那个入口已经关了，正显示着也不去。
  /// 一个都没有时，先问一下那里还是不是 Hare：可能是登录页、被浏览器休眠了，也可能那个端口后来给了别的程序
  public func usable(_ tabs: [HareTab]) async -> [HareTab] {
    let ranked = ranked(tabs)
    let connected = ranked.filter { openNow?.contains($0.origin) == true }
    guard connected.isEmpty else { return connected }
    var hare = Set<String>()
    for (origin, check) in Self.checks(Self.distinct(ranked.map(\.origin))) where await check.value { hare.insert(origin) }
    return ranked.filter { hare.contains($0.origin) }
  }

  // MARK: - 能不能打开

  static let checkTimeout: TimeInterval = 1.5

  /// 没有开着的页面时新开哪个：这台 Mac 上最近用的 → 现在从别处连着的 → relay 配的 HTTPS 入口 → serverURL 自己。
  /// 前面几种要在这台 Mac 上打得开才用（可能只在手机上打得开）。同时问，最多等一个超时
  public func originToOpen() async -> String {
    let candidates = [saved.lastHere].compactMap { $0 } + (openNow ?? []) + [publicHttpsOrigin].compactMap { $0 }
    for (origin, check) in Self.checks(Self.distinct(candidates)) where await check.value { return origin }
    return server
  }

  /// 同时去问，按原来的次序等
  private static func checks(_ origins: [String]) -> [(origin: String, isHare: Task<Bool, Never>)] {
    origins.map { origin in (origin, Task { await answers(origin) }) }
  }

  /// 那里还是不是 Hare：`/api/build` 不用登录，应答里有 `buildId`。本机转发的端口后来可能给了别的程序
  private static func answers(_ origin: String) async -> Bool {
    struct Build: Decodable { let buildId: String }
    guard let url = URL(string: origin + "/api/build") else { return false }
    let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: checkTimeout)
    guard let (data, _) = try? await URLSession.shared.data(for: request) else { return false }
    return (try? JSONDecoder().decode(Build.self, from: data)) != nil
  }
}

/// 每个 `serverURL` 存一份，里面记着用户名；换了账号就不用旧的
public struct KnownPagesStore {
  private let defaults: UserDefaults
  private let key: String

  public init(serverURL: String, defaults: UserDefaults = .standard) {
    self.defaults = defaults
    key = "knownPages." + serverURL
  }

  public func load() -> KnownPages.Saved? {
    defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(KnownPages.Saved.self, from: $0) }
  }

  public func save(_ saved: KnownPages.Saved) throws {
    defaults.set(try JSONEncoder().encode(saved), forKey: key)
  }
}
