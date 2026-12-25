import Foundation

public enum IslandLink: Equatable, Sendable {
  case connecting
  case connected
  case disconnected(reason: String)
  case loggedOut
}

/// 收着的时候两侧显示什么
public struct IslandActivity: Equatable, Sendable {
  public enum Trouble: Equatable, Sendable { case disconnected, loggedOut }

  /// 等你确认或回答的会话数
  public var waiting = 0
  /// 刚做完（30 秒内）还没看的会话数
  public var justFinished = 0
  public var working = 0
  /// 没连上。只在菜单栏的灯被关掉时才有值：灯开着时由灯表示
  public var trouble: Trouble?

  public init(waiting: Int = 0, justFinished: Int = 0, working: Int = 0, trouble: Trouble? = nil) {
    self.waiting = waiting
    self.justFinished = justFinished
    self.working = working
    self.trouble = trouble
  }

  public var isEmpty: Bool { self == IslandActivity() }
}

/// 岛的全部状态：会话、连接、展开与收起。不碰屏幕，时间由调用方给。
public struct IslandState: Equatable, Sendable {
  public static let finishShownFor: TimeInterval = 30

  public private(set) var link: IslandLink
  public private(set) var panel = IslandPanel()
  /// 列表的顺序：等你的、做完没看的、工作中的、其余。同一组里照菜单的顺序，会话的状态不变就不挪位置
  public private(set) var rows: [TrackedSession] = []
  private var detector = IslandEventDetector()
  /// 刚做完的会话 → 对勾显示到什么时候
  private var finishedUntil: [String: Date] = [:]

  public init(link: IslandLink) {
    self.link = link
  }

  /// - Parameter lampHidden: 菜单栏的灯关着，没连上要由岛表示
  public func activity(lampHidden: Bool) -> IslandActivity {
    var result = IslandActivity(waiting: rows.count(where: \.isWaiting),
                                justFinished: rows.count { $0.isUnreadFinish && finishedUntil[$0.key] != nil },
                                working: rows.count { $0.phase == .working })
    if lampHidden {
      switch link {
      case .disconnected: result.trouble = .disconnected
      case .loggedOut: result.trouble = .loggedOut
      case .connecting, .connected: break
      }
    }
    return result
  }

  /// 下一次要调用 fire 的时刻；nil = 不用定时
  public var deadline: Date? {
    var due = Array(finishedUntil.values)
    if let next = panel.deadline { due.append(next) }
    return due.min()
  }

  // MARK: - 会话与连接

  /// 没连上时不显示会话：那是断开前的样子
  public mutating func linkChanged(_ new: IslandLink) {
    link = new
    guard new != .connected else { return }
    rows = []
    detector.connectionLost()
  }

  /// sessions 是这条消息处理完之后我的全部会话，按菜单的顺序
  public mutating func received(_ message: RelayMessage, sessions: [TrackedSession], now: Date) -> [IslandEvent] {
    rows = Self.ordered(sessions)
    let events = detector.observe(message, sessions: sessions)
    for case .finished(let key) in events { finishedUntil[key] = now + Self.finishShownFor }
    return events
  }

  static func ordered(_ sessions: [TrackedSession]) -> [TrackedSession] {
    let groups = Dictionary(grouping: sessions) { session in
      if session.isWaiting { return 0 }
      if session.isUnreadFinish { return 1 }
      return session.phase == .working ? 2 : 3
    }
    return (0...3).flatMap { groups[$0, default: []] }
  }

  // MARK: - 展开与收起

  public mutating func pointer(inside: Bool, now: Date) { panel.pointer(inside: inside, now: now) }

  public mutating func press(inside: Bool, onNotch: Bool, now: Date) {
    panel.press(inside: inside, onNotch: onNotch, now: now)
    acknowledgeFinishes()
  }

  public mutating func open(_ cause: IslandPanel.Cause, now: Date) {
    panel.open(cause, now: now)
    acknowledgeFinishes()
  }

  public mutating func close() { panel.close() }
  public mutating func show(_ page: IslandPanel.Page) { panel.show(page) }

  public mutating func fire(now: Date) {
    panel.fire(now: now)
    finishedUntil = finishedUntil.filter { $0.value > now }
    acknowledgeFinishes()
  }

  /// 你自己打开看过了，收起后不再显示对勾。自动展开的不算，人可能不在电脑前
  private mutating func acknowledgeFinishes() {
    if panel.cause == .click || panel.cause == .hover { finishedUntil = [:] }
  }
}
