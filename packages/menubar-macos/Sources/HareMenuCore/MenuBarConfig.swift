import Foundation

/// 一条按工作目录排除的规则：某台开发机上、cwd 在 prefix 之下（含 prefix 本身）的无主会话不算我的。
public struct CwdExclusion: Codable, Equatable, Sendable {
  /// 台账里的 machineId（如 `workbox`）；`*` 表示任意机器
  public var machineId: String
  public var prefix: String

  public init(machineId: String, prefix: String) {
    self.machineId = machineId
    self.prefix = prefix
  }

  func matches(machineId mid: String, cwd: String) -> Bool {
    guard machineId == "*" || machineId == mid else { return false }
    let base = prefix.hasSuffix("/") ? String(prefix.dropLast()) : prefix
    guard !base.isEmpty else { return false }
    return cwd == base || cwd.hasPrefix(base + "/")
  }
}

/// `~/Library/Application Support/HareMenuBar/config.json`。文件里没写的键取默认值。
public struct MenuBarConfig: Codable, Equatable, Sendable {
  /// relay 地址（/ws 与 /api 在这个地址上）。打开页面时用哪个网址见 KnownPages
  public var serverURL: String
  /// 这些用户名下的会话一律不算我的（即使 relay 投影给了我）
  public var excludeOwners: [String]
  /// 无主会话里按工作目录排除的规则
  public var excludeCwdPrefixes: [CwdExclusion]
  /// 有会话转入「完成 · 等你」/「等你确认」时图标闪烁的秒数；0 = 不闪
  public var flashSeconds: Double

  /// 默认不排除任何人、任何目录：排除规则是各人自己的事，要用就写进配置文件。
  public static let defaults = MenuBarConfig(
    serverURL: "http://127.0.0.1:3000/",
    excludeOwners: [],
    excludeCwdPrefixes: [],
    flashSeconds: 4)

  public init(serverURL: String, excludeOwners: [String], excludeCwdPrefixes: [CwdExclusion], flashSeconds: Double) {
    self.serverURL = serverURL
    self.excludeOwners = excludeOwners
    self.excludeCwdPrefixes = excludeCwdPrefixes
    self.flashSeconds = flashSeconds
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let d = MenuBarConfig.defaults
    serverURL = try c.decodeIfPresent(String.self, forKey: .serverURL) ?? d.serverURL
    excludeOwners = try c.decodeIfPresent([String].self, forKey: .excludeOwners) ?? d.excludeOwners
    excludeCwdPrefixes = try c.decodeIfPresent([CwdExclusion].self, forKey: .excludeCwdPrefixes) ?? d.excludeCwdPrefixes
    flashSeconds = try c.decodeIfPresent(Double.self, forKey: .flashSeconds) ?? d.flashSeconds
  }

  /// relay 的 WS 地址：`ws(s)://host:port/ws`
  public func relayWebSocketURL(token: String) throws -> URL {
    var comps = try serverComponents()
    comps.scheme = comps.scheme == "https" ? "wss" : "ws"
    comps.path = "/ws"
    // ownOnly=1：管理员只收自己的 + 无主的会话与 hook 事件（relay.js 握手处、session-owners canAccess），
    // 别人的会话在服务端就不投递，连名字都不会到这台机器上。
    // own-pages/1：让 relay 报我开着的页面在哪些网址上（KnownPages）
    comps.queryItems = [URLQueryItem(name: "token", value: token), URLQueryItem(name: "ownOnly", value: "1"),
                        URLQueryItem(name: "capability", value: "own-pages/1")]
    guard let url = comps.url else { throw ConfigError.badServerURL(serverURL) }
    return url
  }

  /// 在浏览器里从另一个入口打开页面用的配置；就是 serverURL 自己的入口时原样返回（路径也留着）。
  /// 菜单栏自己的 WebSocket、登录和钥匙串始终用 serverURL
  public func forBrowser(origin: String) -> MenuBarConfig {
    guard origin != KnownPages.origin(of: serverURL) else { return self }
    var copy = self
    copy.serverURL = origin + "/"
    return copy
  }

  /// 打开 Dashboard 并直达某个会话的终端：`<serverURL>?open=<encodeURIComponent(machineId::sessionId)>`
  /// （格式见前端 packages/server/frontend/src/deep-link.js）
  public func openSessionURL(machineId: String, sessionId: String) throws -> URL {
    var comps = try serverComponents()
    comps.percentEncodedQueryItems = [URLQueryItem(name: "open", value: Self.openValue(machineId, sessionId))]
    guard let url = comps.url else { throw ConfigError.badServerURL(serverURL) }
    return url
  }

  /// 已经开着的 Dashboard 标签页只改 hash：`open=<同样编码>`。改 hash 不刷新页面，前端在 hashchange 里打开会话
  public func openSessionFragment(machineId: String, sessionId: String) -> String {
    "open=\(Self.openValue(machineId, sessionId))"
  }

  public func dashboardURL() throws -> URL {
    guard let url = try serverComponents().url else { throw ConfigError.badServerURL(serverURL) }
    return url
  }

  /// 新开一个 Dashboard，直接打开开发机面板（前端 Dashboard.jsx 只在载入时读一次 `?panel=machines`）
  public func machinesPanelURL() throws -> URL {
    var comps = try serverComponents()
    comps.path = "/"   // 手机版 /m 没有这个面板
    comps.queryItems = [URLQueryItem(name: "panel", value: "machines")]
    guard let url = comps.url else { throw ConfigError.badServerURL(serverURL) }
    return url
  }

  /// 与 JS 的 encodeURIComponent 同一字符集：URLQueryItem 不编码 `+`，而 URLSearchParams 会把 `+` 解成空格
  private static func openValue(_ machineId: String, _ sessionId: String) -> String {
    let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
    return "\(machineId)::\(sessionId)".addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
  }

  private func serverComponents() throws -> URLComponents {
    guard let components = URLComponents(string: serverURL), let scheme = components.scheme,
          ["http", "https"].contains(scheme), let host = components.host, !host.isEmpty else {
      throw ConfigError.badServerURL(serverURL)
    }
    return components
  }

  public func apiURL(_ path: String) throws -> URL {
    var comps = try serverComponents()
    comps.path = path
    comps.query = nil
    guard let url = comps.url else { throw ConfigError.badServerURL(serverURL) }
    return url
  }
}

public enum ConfigError: LocalizedError, Equatable {
  case badServerURL(String)

  public var errorDescription: String? {
    switch self {
    case .badServerURL: return MenuText.get("error.address")
    }
  }
}

public enum ConfigStore {
  /// `~/Library/Application Support/HareMenuBar/config.json`
  public static var defaultURL: URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Application Support/HareMenuBar/config.json")
  }

  /// 读配置；文件不存在时写一份默认值（方便用户照着改），再返回默认值。
  public static func loadOrCreate(at url: URL = defaultURL) throws -> MenuBarConfig {
    let fm = FileManager.default
    if fm.fileExists(atPath: url.path) {
      return try JSONDecoder().decode(MenuBarConfig.self, from: Data(contentsOf: url))
    }
    try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    try encoder.encode(MenuBarConfig.defaults).write(to: url, options: .atomic)
    return .defaults
  }
}

/// 「属于我」的判定。relay 已按 ownOnly=1 在服务端过滤过一遍，这里再按用户的排除规则收窄：
///  1. 别人共享给我的（sharedBy 有值）不算；
///  2. 主人在 excludeOwners 里的不算；
///  3. 有主人的：主人就是我才算；
///  4. 无主的（owner: null）：cwd 命中 excludeCwdPrefixes 的不算，其余算；
///  5. 没有 owner 字段（非管理员视角，relay 只下发本人的 + 共享的）：同 4，按 cwd 再排除一次。
public struct OwnershipFilter: Sendable {
  public var selfUsername: String
  public var excludeOwners: Set<String>
  public var excludeCwdPrefixes: [CwdExclusion]

  public init(selfUsername: String, config: MenuBarConfig) {
    self.selfUsername = selfUsername
    self.excludeOwners = Set(config.excludeOwners)
    self.excludeCwdPrefixes = config.excludeCwdPrefixes
  }

  public func isMine(_ s: ActiveSession, machineId: String) -> Bool {
    if s.sharedBy != nil { return false }
    switch s.owner {
    case .user(let name):
      return name == selfUsername && !excludeOwners.contains(name)
    case .unowned, .absent:
      return !excludeCwdPrefixes.contains { $0.matches(machineId: machineId, cwd: s.cwd) }
    }
  }
}
