import Foundation

// relay → 浏览器协议里菜单栏用得到的几条消息（packages/server/relay.js）。
// 菜单栏只显示状态，忽略 tasks、pty_data 等内容消息。

/// 会话对象上的 owner 字段有三种形态，含义不同，必须分开：
///  · 缺省：relay 只给管理员投影 owner（relay.js _filterSessions 的 withOwner），普通用户收到的列表里
///    没有这个字段 —— 此时 relay 只下发本人的 + 共享给他的会话；
///  · null：管理员视角下的无主会话；
///  · 字符串：归属台账里的主人。
public enum SessionOwner: Equatable, Sendable {
  case absent
  case unowned
  case user(String)
}

/// active_sessions.sessions[] 的一项（开发机 lib/ws-client.js _enrichedActiveSessions + relay 投影）。
public struct ActiveSession: Equatable, Sendable {
  public var sessionId: String
  public var cwd: String
  /// 会话里 agent 的标题，只在该用它代替会话名时才有。自动起的标题概括了你的提问，只能用在你自己打开的列表里
  public var title: String?
  /// 任务自动开的 worker：会话名有意义，哪怕像自动起的
  public var autoSpawned: Bool
  public var tool: String?
  public var statusPhase: SessionPhase
  public var statusAt: Double
  public var completionId: String?
  public var completionUnread: Bool
  public var owner: SessionOwner
  /// 别人共享给我的会话：值是主人名（relay.js _filterSessions）
  public var sharedBy: String?
  /// 我置顶它的时刻（毫秒）：relay 只给置顶了它的人带这个字段（relay.js _filterSessions）
  public var pinnedAt: Double?
  /// 开发机报告的终端会话创建时刻（毫秒）；旧 daemon 不带
  public var createdAt: Double?
  public var folderId: String?
  public var folderOrder: Int?
  public var mtime: Double?

  public init(sessionId: String, cwd: String = "", title: String? = nil, autoSpawned: Bool = false,
              tool: String? = nil, statusPhase: SessionPhase = .idle, statusAt: Double = 0, completionId: String? = nil, completionUnread: Bool = false, owner: SessionOwner = .absent, sharedBy: String? = nil,
              pinnedAt: Double? = nil, createdAt: Double? = nil, mtime: Double? = nil) {
    self.sessionId = sessionId
    self.cwd = cwd
    self.title = title
    self.autoSpawned = autoSpawned
    self.tool = tool
    self.statusPhase = statusPhase
    self.statusAt = statusAt
    self.completionId = completionId
    self.completionUnread = completionUnread
    self.owner = owner
    self.sharedBy = sharedBy
    self.pinnedAt = pinnedAt
    self.createdAt = createdAt
    self.mtime = mtime
  }

  init?(json: [String: Any]) {
    // relay.js sessionIdOf：active_sessions 用 sessionId，session_list 用 id
    guard let sid = (json["sessionId"] as? String) ?? (json["id"] as? String), !sid.isEmpty else { return nil }
    sessionId = sid
    cwd = json["cwd"] as? String ?? ""
    title = json["title"] as? String
    autoSpawned = json["autoSpawned"] as? Bool ?? false
    tool = json["tool"] as? String
    guard let raw = json["statusPhase"] as? String, let phase = SessionPhase(rawValue: raw),
          let time = json["statusAt"] as? Double, let unread = json["completionUnread"] as? Bool else { return nil }
    statusPhase = phase
    statusAt = time
    completionUnread = unread
    completionId = json["completionId"] as? String
    switch json["owner"] {
    case .none: owner = .absent
    case let name as String: owner = .user(name)
    default: owner = .unowned   // NSNull
    }
    sharedBy = json["sharedBy"] as? String
    pinnedAt = json["pinnedAt"] as? Double
    createdAt = json["createdAt"] as? Double
    folderId = json["folderId"] as? String
    folderOrder = json["folderOrder"] as? Int
    if let iso = json["mtime"] as? String {
      let format = Date.ISO8601FormatStyle(includingFractionalSeconds: iso.contains("."))
      mtime = (try? format.parse(iso)).map { $0.timeIntervalSince1970 * 1000 }
    } else {
      mtime = json["mtime"] as? Double
    }
  }
}

/// Sent for the exact completion the user opened, even if a newer snapshot has arrived.
public struct CompletionReceipt: Encodable, Equatable, Sendable {
  public let type = "read_session_completion"
  public let machineId: String
  public let sessionId: String
  public let completionId: String
}

public struct ProjectFolder: Decodable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let parentId: String?
  public let pinnedOrder: Int?
}

public enum RelayMessage: Equatable, Sendable {
  case projectFolders([ProjectFolder])
  /// publicHttpsOrigin：relay 配置的 HTTPS 入口（如 `https://relay.example.com`），没配时为 nil；
  /// entries：集群各节点的地址（只有管理员收得到）
  case whoami(username: String, role: String, publicHttpsOrigin: String?, entries: [String] = [])
  /// 我现在连着的 Hare 页面的网址，最近连上的在前（握手时带 capability=own-pages/1 才有）
  case openPages([String])
  /// 在线开发机（machine_list.machines[].machineId）
  case machineList([String])
  case activeSessions(machineId: String, sessions: [ActiveSession])

  /// 解一条 relay 下行文本；不关心的类型返回 nil。
  public static func decode(_ text: String) -> RelayMessage? {
    guard let data = text.data(using: .utf8) else { return nil }
    return decode(data)
  }

  public static func decode(_ data: Data) -> RelayMessage? {
    guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let type = obj["type"] as? String else { return nil }
    switch type {
    case "project_folders":
      struct Snapshot: Decodable { let folders: [ProjectFolder] }
      guard let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) else { return nil }
      return .projectFolders(snapshot.folders)
    case "whoami":
      guard let username = obj["username"] as? String else { return nil }
      return .whoami(username: username, role: obj["role"] as? String ?? "user",
                     publicHttpsOrigin: obj["publicHttpsOrigin"] as? String, entries: obj["entries"] as? [String] ?? [])
    case "open_pages":
      guard let origins = obj["origins"] as? [String] else { return nil }
      return .openPages(origins)
    case "machine_list":
      let machines = (obj["machines"] as? [[String: Any]] ?? []).compactMap { $0["machineId"] as? String }
      return .machineList(machines)
    case "active_sessions":
      guard let machineId = obj["machineId"] as? String else { return nil }
      let sessions = (obj["sessions"] as? [[String: Any]] ?? []).compactMap(ActiveSession.init(json:))
      return .activeSessions(machineId: machineId, sessions: sessions)
    default:
      return nil
    }
  }
}
