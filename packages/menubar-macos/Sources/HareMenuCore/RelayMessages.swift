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
  public var tool: String?
  public var isRunning: Bool
  /// daemon 的权威阶段：running / idle / waiting / unknown；旧 daemon 不带
  public var phase: String?
  public var owner: SessionOwner
  /// 别人共享给我的会话：值是主人名（relay.js _filterSessions）
  public var sharedBy: String?
  /// 我置顶它的时刻（毫秒）：relay 只给置顶了它的人带这个字段（relay.js _filterSessions）
  public var pinnedAt: Double?
  /// tmux 会话的创建时刻（毫秒，lib/ws-client.js getTmuxSessions 的 session_created）；旧 daemon 不带
  public var createdAt: Double?
  /// agent 向人提了问题、还没人答（relay.js _filterSessions 的 askOpen，agent-questions.js）：当「等你确认」
  public var askOpen: Bool
  public var folderId: String?
  public var folderOrder: Int?
  public var mtime: Double?

  public init(sessionId: String, cwd: String = "", tool: String? = nil, isRunning: Bool = false,
              phase: String? = nil, owner: SessionOwner = .absent, sharedBy: String? = nil,
              pinnedAt: Double? = nil, createdAt: Double? = nil, askOpen: Bool = false, mtime: Double? = nil) {
    self.sessionId = sessionId
    self.cwd = cwd
    self.tool = tool
    self.isRunning = isRunning
    self.phase = phase
    self.owner = owner
    self.sharedBy = sharedBy
    self.pinnedAt = pinnedAt
    self.createdAt = createdAt
    self.askOpen = askOpen
    self.mtime = mtime
  }

  init?(json: [String: Any]) {
    // relay.js sessionIdOf：active_sessions 用 sessionId，session_list 用 id
    guard let sid = (json["sessionId"] as? String) ?? (json["id"] as? String), !sid.isEmpty else { return nil }
    sessionId = sid
    cwd = json["cwd"] as? String ?? ""
    tool = json["tool"] as? String
    isRunning = json["isRunning"] as? Bool ?? false
    phase = json["phase"] as? String
    switch json["owner"] {
    case .none: owner = .absent
    case let name as String: owner = .user(name)
    default: owner = .unowned   // NSNull
    }
    sharedBy = json["sharedBy"] as? String
    pinnedAt = json["pinnedAt"] as? Double
    createdAt = json["createdAt"] as? Double
    askOpen = json["askOpen"] as? Bool ?? false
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

/// hook_event（开发机 lib/daemon.js 发出，relay 加上 machineId 广播，按 VISIBILITY.hook_event 过滤）。
public struct HookEvent: Equatable, Sendable {
  public var machineId: String
  public var hookEvent: String?
  /// running / done（hooks/status.js hookStateFor），与灯无关的事件没有
  public var hookState: String?
  /// agent 侧会话 ID（claude 的 UUID），可能与列表里的 tmux 名不同域
  public var sessionId: String?
  public var tmuxSession: String?
  public var notificationType: String?

  public init(machineId: String, hookEvent: String?, hookState: String? = nil, sessionId: String? = nil,
              tmuxSession: String? = nil, notificationType: String? = nil) {
    self.machineId = machineId
    self.hookEvent = hookEvent
    self.hookState = hookState
    self.sessionId = sessionId
    self.tmuxSession = tmuxSession
    self.notificationType = notificationType
  }
}

public struct ProjectFolder: Decodable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let parentId: String?
  public let pinnedOrder: Int?
}

public enum RelayMessage: Equatable, Sendable {
  case projectFolders([ProjectFolder])
  /// publicHttpsOrigin：relay 配置的 HTTPS 入口（如 `https://relay.example.com`），没配时为 nil
  case whoami(username: String, role: String, publicHttpsOrigin: String?)
  /// 在线开发机（machine_list.machines[].machineId）
  case machineList([String])
  case activeSessions(machineId: String, sessions: [ActiveSession])
  case hookEvent(HookEvent)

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
                     publicHttpsOrigin: obj["publicHttpsOrigin"] as? String)
    case "machine_list":
      let machines = (obj["machines"] as? [[String: Any]] ?? []).compactMap { $0["machineId"] as? String }
      return .machineList(machines)
    case "active_sessions":
      guard let machineId = obj["machineId"] as? String else { return nil }
      let sessions = (obj["sessions"] as? [[String: Any]] ?? []).compactMap(ActiveSession.init(json:))
      return .activeSessions(machineId: machineId, sessions: sessions)
    case "hook_event":
      guard let machineId = obj["machineId"] as? String else { return nil }
      return .hookEvent(HookEvent(
        machineId: machineId,
        hookEvent: obj["hookEvent"] as? String,
        hookState: obj["hookState"] as? String,
        sessionId: obj["sessionId"] as? String,
        tmuxSession: obj["tmuxSession"] as? String,
        notificationType: obj["notificationType"] as? String))
    default:
      return nil
    }
  }
}
