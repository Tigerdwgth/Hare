import Foundation

/// 会话新进入「等你」或「刚做完」。值是会话的 key。
public enum IslandEvent: Equatable, Sendable {
  case waiting(String)
  case finished(String)
}

/// 从 relay 的消息里认出**新**事件，岛据此展开或弹一下。
///
/// 每台开发机的第一份会话列表只记下来、不算新事件：刚启动、断线重连、开发机掉线又回来时，
/// 停着的会话都不是刚发生的。relay 重启后各台机器是陆续报到的，所以按机器分别记。
/// 见过的事件跨重连保留，同一件事重发多少次都只算一次。
struct IslandEventDetector: Equatable, Sendable {
  private var username: String?
  /// 这次连接里已经报过列表的开发机
  private var reported: Set<String> = []
  /// 见过的事件：会话 key + 阶段 + completionId / statusAt。要全记着，不能只记最近一次：
  /// 提问还没答又弹出权限框，批准后回到的是原来那个提问
  private var seen: Set<String> = []

  mutating func connectionLost() { reported = [] }

  /// sessions 是这条消息处理完之后我的全部会话
  mutating func observe(_ message: RelayMessage, sessions: [TrackedSession]) -> [IslandEvent] {
    switch message {
    case .whoami(let name, _, _, _):
      if name != username { seen = [] }
      username = name
      reported = []
    case .machineList(let online):
      reported.formIntersection(online)
    case .activeSessions(let machineId, _):
      let isFirst = reported.insert(machineId).inserted
      var events: [IslandEvent] = []
      for session in sessions where session.machineId == machineId {
        guard let identity = Self.identity(session), seen.insert("\(session.key) \(identity)").inserted else { continue }
        if !isFirst { events.append(session.isWaiting ? .waiting(session.key) : .finished(session.key)) }
      }
      return events
    default:
      break
    }
    return []
  }

  private static func identity(_ session: TrackedSession) -> String? {
    if session.isWaiting { return "\(session.phase.rawValue)@\(session.statusAt)" }
    return session.isUnreadFinish ? session.completionId : nil
  }
}

extension TrackedSession {
  /// 停在那里等你确认或回答
  public var isWaiting: Bool { phase == .permission || phase == .question }
  /// 做完了你还没看
  public var isUnreadFinish: Bool { phase == .done && completionUnread }
}
