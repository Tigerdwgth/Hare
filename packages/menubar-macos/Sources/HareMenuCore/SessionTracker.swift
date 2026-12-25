import Foundation

/// 菜单和岛里的一行：名字 + 阶段，没有任何消息或回答内容。
public struct TrackedSession: Equatable, Sendable {
  public var machineId: String
  public var sessionId: String
  public var cwd: String
  /// 见 ActiveSession.title
  public var title: String? = nil
  public var autoSpawned = false
  public var tool: String?
  public var phase: SessionPhase
  public var statusAt: Double
  public var completionId: String?
  public var completionUnread: Bool
  public var needsAttention: Bool {
    phase == .permission || phase == .question || (phase == .done && completionUnread)
  }

  public var receipt: CompletionReceipt? {
    guard completionUnread, let completionId else { return nil }
    return CompletionReceipt(machineId: machineId, sessionId: sessionId, completionId: completionId)
  }
  /// 我置顶它的时刻；nil = 没置顶
  public var pinnedAt: Double? = nil
  /// 终端会话的创建时刻；旧 daemon 为 nil
  public var createdAt: Double? = nil
  public var folderId: String?
  public var folderOrder: Int?
  public var mtime: Double?
  /// 菜单里显示的名字：有标题用标题，没有就用会话名。不带机器，与别的会话重名时才加后缀区分（见 MenuNames）
  public internal(set) var menuName = ""
  /// 岛里显示的名字：岛会自己展开，所以不用标题。机器写在第二行，同一台机器上重名才加后缀
  public internal(set) var islandName = ""

  public var key: String { SessionTracker.key(machineId, sessionId) }
  public var isPinned: Bool { pinnedAt != nil }
  /// 会话名，不含会话里的标题：自己弹出来的地方只能用它
  public var name: String { SessionTitle.runningSessionTitle(sessionId: sessionId, cwd: cwd, autoSpawned: autoSpawned) }
  /// 只用在你自己打开的列表里
  public var displayTitle: String { title ?? name }
  /// 菜单里的提示：完整的名字和会话地址
  public var tooltip: String { "\(displayTitle)\n\(machineId)/\(sessionId)" }
  public var machineLabel: String { SessionTitle.shortMachineId(machineId) }
}

/// 重名的加后缀。菜单和岛显示的名字不同，各自判断重不重名：
///  · 菜单：机器不同 → 「名字 · 机器短名」；同一台机器上也重名 → 再加 sessionId 里分得清的一段（SessionTitle.distinctIdPart）；
///  · 岛：机器写在第二行，只有同一台机器上重名（如两个自动命名的会话 cwd 末段相同）才加那一段。
/// 标题最长 80 个字，菜单会跟着变宽：菜单里只写开头，写出来一样的也算重名。
enum MenuNames {
  static func assign(_ sessions: inout [TrackedSession]) {
    for same in Dictionary(grouping: sessions.indices, by: { menuTitle(sessions[$0]) }).values {
      let machines = Dictionary(grouping: same, by: { sessions[$0].machineLabel })
      for i in same {
        let (title, machine) = (menuTitle(sessions[i]), sessions[i].machineLabel)
        if same.count == 1 { sessions[i].menuName = title }
        else if machines[machine]?.count == 1 { sessions[i].menuName = "\(title) · \(machine)" }
        else { sessions[i].menuName = "\(title) · \(machine)/\(idPart(sessions[i]))" }
      }
    }
    for same in Dictionary(grouping: sessions.indices, by: { [sessions[$0].name, sessions[$0].machineLabel] }).values {
      for i in same {
        let name = sessions[i].name
        sessions[i].islandName = same.count == 1 ? name : "\(name) · \(idPart(sessions[i]))"
      }
    }
  }

  private static let longest = 40

  private static func menuTitle(_ session: TrackedSession) -> String {
    guard let title = session.title, title.count > longest else { return session.displayTitle }
    return title.prefix(longest - 1).trimmingCharacters(in: .whitespaces) + "…"
  }

  private static func idPart(_ session: TrackedSession) -> String {
    SessionTitle.distinctIdPart(sessionId: session.sessionId, autoSpawned: session.autoSpawned)
  }
}

/// 菜单栏那一颗灯：取我的会话里最要紧的那个阶段（与 sessionPhase.ts rosterRank 同一顺序）。
public enum AggregateLight: String, Equatable, Sendable {
  case permission
  case question
  case done
  case working
  case idle
  /// 已连上，但没有属于我的会话
  case empty

  public init(phase: SessionPhase) {
    self = Self(rawValue: phase.rawValue)!
  }

  public var phase: SessionPhase? { SessionPhase(rawValue: rawValue) }
}

public struct PhaseSummary: Equatable, Sendable {
  public private(set) var counts: [SessionPhase: Int] = [:]

  init(_ sessions: [TrackedSession]) {
    for session in sessions { counts[session.phase, default: 0] += 1 }
  }

  mutating func include(_ other: Self) {
    counts.merge(other.counts, uniquingKeysWith: +)
  }

  public var light: AggregateLight {
    SessionPhase.ranked.first { counts[$0] != nil }.map(AggregateLight.init) ?? .empty
  }

  public func countText(label: (SessionPhase) -> String) -> String {
    SessionPhase.ranked.compactMap { phase -> String? in
      guard phase != .idle, let count = counts[phase] else { return nil }
      return "\(count) \(label(phase))"
    }.joined(separator: " · ")
  }
}

public enum MenuEntry: Equatable, Sendable {
  case folder(ProjectFolder, [MenuEntry], PhaseSummary)
  case session(TrackedSession)
}

public struct SessionTracker: Sendable {
  private var folders: [ProjectFolder] = []
  public private(set) var config: MenuBarConfig
  public private(set) var selfUsername: String?
  public private(set) var isAdmin = false

  /// machineId → 这台机器上属于我的会话（开发机给的顺序）
  private var sessionsByMachine: [String: [ActiveSession]] = [:]

  public init(config: MenuBarConfig) {
    self.config = config
  }

  static func key(_ machineId: String, _ sessionId: String) -> String { "\(machineId)::\(sessionId)" }

  public mutating func updateConfig(_ config: MenuBarConfig) {
    self.config = config
  }

  /// 换账号 / 退出登录：别人的阶段记忆不能带过去
  public mutating func reset() {
    selfUsername = nil
    isAdmin = false
    folders = []
    sessionsByMachine = [:]
  }

  /// 处理一条下行消息。返回这条消息让哪些会话**新进入**「要你动手」（完成 · 等你 / 等你确认），
  /// 调用方据此闪灯；空数组 = 不用闪。
  @discardableResult
  public mutating func apply(_ message: RelayMessage) -> [String] {
    let before = attentionEvents
    switch message {
    case .projectFolders(let snapshot):
      folders = snapshot
    case .whoami(let username, let role, _, _):
      if let cur = selfUsername, cur != username { reset() }
      selfUsername = username
      isAdmin = role == "admin"
    case .openPages:
      break   // 打开页面用的，见 KnownPages
    case .machineList(let online):
      let set = Set(online)
      for mid in sessionsByMachine.keys where !set.contains(mid) { sessionsByMachine[mid] = nil }
    case .activeSessions(let machineId, let incoming):
      guard let me = selfUsername else { return [] }
      let filter = OwnershipFilter(selfUsername: me, config: config)
      sessionsByMachine[machineId] = incoming.filter { filter.isMine($0, machineId: machineId) }
    }
    return attentionEvents.compactMap { key, event in before[key] == event ? nil : key }.sorted()
  }

  /// Carry the event identity so a second completion of the same session can flash.
  private var attentionEvents: [String: String] {
    var events: [String: String] = [:]
    for (mid, list) in sessionsByMachine {
      for s in list {
        switch s.statusPhase {
        case .done where s.completionUnread: events[Self.key(mid, s.sessionId)] = s.completionId
        case .permission, .question: events[Self.key(mid, s.sessionId)] = s.statusPhase.rawValue
        default: continue
        }
      }
    }
    return events
  }

  /// 我的会话，按 rosterOrder 排：置顶的在最上面，其余按创建先后（与输入顺序、状态都无关，菜单不会跟着刷新抖动）
  public var sessions: [TrackedSession] {
    var out: [TrackedSession] = []
    for (mid, list) in sessionsByMachine {
      for s in list {
        out.append(TrackedSession(
          machineId: mid, sessionId: s.sessionId, cwd: s.cwd, title: s.title, autoSpawned: s.autoSpawned, tool: s.tool, phase: s.statusPhase,
          statusAt: s.statusAt, completionId: s.completionId, completionUnread: s.completionUnread,
          pinnedAt: s.pinnedAt, createdAt: s.createdAt, folderId: s.folderId, folderOrder: s.folderOrder, mtime: s.mtime))
      }
    }
    out.sort(by: Self.rosterOrder)
    MenuNames.assign(&out)
    return out
  }

  public var needsYou: [TrackedSession] {
    sessions.filter(\.needsAttention).sorted { a, b in
      if a.phase != b.phase { return SessionPhase.ranked.first { $0 == a.phase || $0 == b.phase } == a.phase }
      if a.statusAt != b.statusAt { return a.statusAt > b.statusAt }
      if a.machineId != b.machineId { return a.machineId < b.machineId }
      return a.sessionId < b.sessionId
    }
  }

  /// Same sidebar projection as folder-tree.js: pinned folders and sessions leave their original positions.
  public var menuEntries: [MenuEntry] {
    let roster = sessions
    let folderIds = Set(folders.map(\.id))
    let members = Dictionary(grouping: roster, by: \.folderId)
    let children = Dictionary(grouping: folders, by: \.parentId)
    var pinned: [(order: Int, entry: MenuEntry)] = []

    // Count actual memberships before lifting pinned rows and subtrees into the pinned section.
    func folderEntries(under parentId: String?) -> (entries: [MenuEntry], summary: PhaseSummary) {
      var entries: [MenuEntry] = []
      let rows = members[parentId, default: []]
      var summary = PhaseSummary(rows)
      for folder in children[parentId, default: []] {
        let child = folderEntries(under: folder.id)
        summary.include(child.summary)
        let item = MenuEntry.folder(folder, child.entries, child.summary)
        if let order = folder.pinnedOrder { pinned.append((order, item)) }
        else { entries.append(item) }
      }
      if parentId != nil {
        let visible = rows.filter { !$0.isPinned }.sorted { ($0.folderOrder ?? 0) < ($1.folderOrder ?? 0) }
        entries += visible.map(MenuEntry.session)
      }
      return (entries, summary)
    }
    let roots = folderEntries(under: nil).entries
    let unfiled = roster.filter { !$0.isPinned && !($0.folderId.map(folderIds.contains) ?? false) }
    return pinned.sorted { $0.order < $1.order }.map(\.entry) + roster.filter(\.isPinned).map(MenuEntry.session)
      + roots + unfiled.sorted(by: Self.activityOrder).map(MenuEntry.session)
  }

  private static func activityOrder(_ a: TrackedSession, _ b: TrackedSession) -> Bool {
    let left = a.mtime ?? 0, right = b.mtime ?? 0
    if left != right { return left > right }
    let locale = Locale(identifier: "en")
    let machine = a.machineId.compare(b.machineId, options: .numeric, locale: locale)
    if machine != .orderedSame { return machine == .orderedAscending }
    let title = a.displayTitle.compare(b.displayTitle, options: .numeric, locale: locale)
    if title != .orderedSame { return title == .orderedAscending }
    return a.sessionId.compare(b.sessionId, locale: locale) == .orderedAscending
  }

  /// 菜单顺序：置顶组在上（按置顶先后，与 Dashboard frontend/src/session-pins.js splitPinned 一致），
  /// 其余按终端会话创建先后（先建的在上）；旧 daemon 不带创建时刻的排在后面。同一时刻再按名字 → 机器 → key 定序。
  static func rosterOrder(_ a: TrackedSession, _ b: TrackedSession) -> Bool {
    if a.isPinned != b.isPinned { return a.isPinned }
    let (x, y) = a.isPinned ? (a.pinnedAt, b.pinnedAt) : (a.createdAt, b.createdAt)
    switch (x, y) {
    case let (x?, y?) where x != y: return x < y
    case (.some, nil): return true
    case (nil, .some): return false
    default: break
    }
    if a.name != b.name { return a.name.localizedStandardCompare(b.name) == .orderedAscending }
    if a.machineLabel != b.machineLabel { return a.machineLabel < b.machineLabel }
    return a.key < b.key
  }

  /// 排查用的一行摘要：聚合灯色 + 各阶段计数，不含任何会话名或内容
  public var summary: String {
    let summary = PhaseSummary(sessions)
    let parts = SessionPhase.ranked.map { "\($0.rawValue) \(summary.counts[$0] ?? 0)" }
    return "\(summary.light.rawValue) (\(parts.joined(separator: " · ")))"
  }

  /// 取最要紧的阶段（rank 最小）。不能取 sessions.first：菜单按置顶 / 创建先后排，排第一的不一定最要紧
  public var light: AggregateLight {
    PhaseSummary(sessions).light
  }

}
