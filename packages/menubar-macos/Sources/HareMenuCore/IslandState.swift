import CoreGraphics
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
  /// 刚做完（30 秒内）还没看的会话数；菜单栏的灯被关掉时，是全部做完还没看的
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
  /// 为同一个会话自己展开过，这么久之内不再展开：连着批准几次权限时不反复弹出来（与手机通知的冷却一样长）
  public static let waitingCooldown: TimeInterval = 30

  public private(set) var link: IslandLink
  public private(set) var panel = IslandPanel()
  /// 列表的顺序：等你的、做完没看的、工作中的、其余。工作中的照菜单的顺序，别的组里最近变成这样的在前；会话的状态不变就不挪位置
  public private(set) var rows: [TrackedSession] = []
  private var detector = IslandEventDetector()
  /// 刚做完的会话 → 对勾显示到什么时候
  private var finishedUntil: [String: Date] = [:]
  /// 自己展开过岛的会话 → 什么时候
  private var openedAt: [String: Date] = [:]

  public init(link: IslandLink) {
    self.link = link
  }

  /// - Parameter lampHidden: 菜单栏的灯关着，没连上、做完没看的要由岛一直表示
  public func activity(lampHidden: Bool) -> IslandActivity {
    var result = IslandActivity(waiting: rows.count(where: \.isWaiting),
                                justFinished: rows.count { $0.isUnreadFinish && (lampHidden || finishedUntil[$0.key] != nil) },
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

  /// 窗口要不要留在屏幕上。灯关着时一直留着（收在刘海里或屏幕上沿外面，点击穿过去），不然 VoiceOver 什么都找不到
  public func needsWindow(lampHidden: Bool) -> Bool {
    lampHidden || panel.isOpen || panel.isPointerInside || !activity(lampHidden: lampHidden).isEmpty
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
    closeIfNobodyWaits()
  }

  /// sessions 是这条消息处理完之后我的全部会话，按菜单的顺序
  public mutating func received(_ message: RelayMessage, sessions: [TrackedSession], now: Date) -> [IslandEvent] {
    rows = Self.ordered(sessions)
    let events = detector.observe(message, sessions: sessions)
    for case .finished(let key) in events { finishedUntil[key] = now + Self.finishShownFor }
    closeIfNobodyWaits()
    return events
  }

  /// 自己展开以后，等你的都处理掉了（在终端里批准了、在手机上回答了），就不用再挡着；鼠标已经在岛上的不收
  private mutating func closeIfNobodyWaits() {
    if panel.cause == .waiting, !panel.isPointerOnIsland, !rows.contains(where: \.isWaiting) { close() }
  }

  static func ordered(_ sessions: [TrackedSession]) -> [TrackedSession] {
    let groups = Dictionary(grouping: sessions) { session in
      if session.isWaiting { return 0 }
      if session.isUnreadFinish { return 1 }
      return session.phase == .working ? 2 : 3
    }
    return (0...3).flatMap { group in
      let members = groups[group, default: []]
      guard group != 2 else { return members }
      // statusAt 只在状态变化时才变。同一时刻的照菜单的顺序
      return members.enumerated().sorted { a, b in
        a.element.statusAt != b.element.statusAt ? a.element.statusAt > b.element.statusAt : a.offset < b.offset
      }.map(\.element)
    }
  }

  // MARK: - 展开与收起

  public mutating func pointer(at point: CGPoint, inside: Bool, now: Date) {
    panel.pointer(at: point, inside: inside, now: now)
  }

  public mutating func press(inside: Bool, onNotch: Bool, now: Date) {
    panel.press(inside: inside, onNotch: onNotch, now: now)
    acknowledgeFinishes()
  }

  /// 你自己打开
  public mutating func open(now: Date) {
    panel.open(.click, pointer: nil, now: now)
    acknowledgeFinishes()
  }

  /// 这些会话刚开始等你：里面有没有该让岛自己展开的
  public func opensItself(for keys: [String], now: Date) -> Bool { !opening(keys, now: now).isEmpty }

  /// 因为这些会话在等你而自己展开；已经不等了、刚为它们展开过的不算
  public mutating func openItself(for keys: [String], pointer: CGPoint, now: Date) {
    let opening = opening(keys, now: now)
    guard !opening.isEmpty else { return }
    openedAt = openedAt.filter { now < $0.value + Self.waitingCooldown }
    for key in opening { openedAt[key] = now }
    panel.open(.waiting, pointer: pointer, now: now)
  }

  private func opening(_ keys: [String], now: Date) -> [String] {
    keys.filter { key in
      rows.contains { $0.key == key && $0.isWaiting } && openedAt[key].map { now >= $0 + Self.waitingCooldown } ?? true
    }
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
