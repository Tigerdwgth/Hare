import Foundation

/// 菜单里的一行：会话名 + 阶段。只有名字，没有任何消息或回答内容。
public struct TrackedSession: Equatable, Sendable {
  public var machineId: String
  public var sessionId: String
  public var cwd: String
  public var tool: String?
  public var isRunning: Bool
  /// daemon 带的权威阶段（running / idle / waiting / unknown）；旧 daemon 为 nil
  public var daemonPhase: String?
  public var phase: SessionPhase
  /// 我置顶它的时刻；nil = 没置顶
  public var pinnedAt: Double? = nil
  /// tmux 会话的创建时刻；旧 daemon 为 nil
  public var createdAt: Double? = nil
  public var folderId: String?
  public var folderOrder: Int?
  public var mtime: Double?
  /// 菜单里显示的名字：默认只有会话名，不带机器；与别的会话重名时才加后缀区分（见 MenuNames）
  public internal(set) var menuName = ""

  public var key: String { SessionTracker.key(machineId, sessionId) }
  public var isPinned: Bool { pinnedAt != nil }
  public var title: String { SessionTitle.runningSessionTitle(sessionId: sessionId, cwd: cwd) }
  public var machineLabel: String { SessionTitle.shortMachineId(machineId) }
}

/// 菜单名的去重：默认只显示会话名；重名时
///  · 机器不同 → 「名字 · 机器短名」；
///  · 同一台机器上也重名（如两个自动命名的会话 cwd 末段相同）→ 再加 sessionId 去前缀后的前 8 位。
enum MenuNames {
  static func assign(_ sessions: inout [TrackedSession]) {
    let byTitle = Dictionary(grouping: sessions.indices, by: { sessions[$0].title })
    for (title, idx) in byTitle {
      if idx.count == 1 {
        sessions[idx[0]].menuName = title
        continue
      }
      let byMachine = Dictionary(grouping: idx, by: { sessions[$0].machineLabel })
      for (machine, same) in byMachine {
        for i in same {
          sessions[i].menuName = same.count == 1
            ? "\(title) · \(machine)"
            : "\(title) · \(machine)/\(SessionTitle.stripSessionPrefix(sessions[i].sessionId).prefix(8))"
        }
      }
    }
  }
}

/// 菜单栏那一颗灯：取我的会话里最要紧的那个阶段（与 sessionPhase.ts rosterRank 同一顺序）。
public enum AggregateLight: String, Equatable, Sendable {
  case permission
  case done
  case working
  case idle
  /// 已连上，但没有属于我的会话
  case empty

  init(phase: SessionPhase) {
    switch phase {
    case .permission: self = .permission
    case .done: self = .done
    case .working: self = .working
    case .idle: self = .idle
    }
  }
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

  public func countText(in bundle: Bundle = .main) -> String {
    SessionPhase.ranked.compactMap { phase -> String? in
      guard phase != .idle, let count = counts[phase] else { return nil }
      let format = bundle.localizedString(forKey: "folder.count.\(phase.rawValue)", value: nil, table: "SessionStatus")
      return String(format: format, count)
    }.joined(separator: " · ")
  }
}

/// 灯的状态机：吃 relay 下行消息，维护「我的」会话与它们的阶段。纯值类型，不碰网络与界面。
///
/// 与 Dashboard 的对应关系：
///  · 按机器分区合并 active_sessions、按 machine_list 摘掉下线机器 —— session-merge.js
///    mergeActiveSessions / dropOfflineMachines；
///  · hook_event 先按 hookState 乐观改 isRunning（session-merge.js setSessionRunning），
///    阶段推进先 phaseFromHook 再 phaseFromRunning —— PixelView.jsx onHookEvent + 列表 effect 的先后；
///  · hook 只认已知会话（PixelView.jsx sessionKeyOfHook），sessionId 与 tmuxSession 两个候选都试，
///    外加 daemon 登记的「cc- 去前缀」名（lib/ws-client.js updateHookState）。
public enum MenuEntry: Equatable, Sendable {
  case folder(ProjectFolder, [MenuEntry], PhaseSummary)
  case session(TrackedSession)
}

public struct SessionTracker: Sendable {
  private var folders: [ProjectFolder] = []
  public private(set) var config: MenuBarConfig
  public private(set) var selfUsername: String?
  /// relay 的 HTTPS 入口，打开页面时用（MenuBarConfig.forBrowser）
  public private(set) var publicHttpsOrigin: String?

  /// machineId → 这台机器上属于我的会话（开发机给的顺序）
  private var sessionsByMachine: [String: [ActiveSession]] = [:]
  private var phaseByKey: [String: SessionPhase] = [:]
  /// 上一轮列表里的 isRunning（phaseFromRunning 的 wasRunning）
  private var runningByKey: [String: Bool] = [:]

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
    publicHttpsOrigin = nil
    folders = []
    sessionsByMachine = [:]
    phaseByKey = [:]
    runningByKey = [:]
  }

  /// 处理一条下行消息。返回这条消息让哪些会话**新进入**「要你动手」（完成 · 等你 / 等你确认），
  /// 调用方据此闪灯；空数组 = 不用闪。
  @discardableResult
  public mutating func apply(_ message: RelayMessage) -> [String] {
    let before = attentionKeys()
    switch message {
    case .projectFolders(let snapshot):
      folders = snapshot
    case .whoami(let username, _, let httpsOrigin):
      if let cur = selfUsername, cur != username { reset() }
      selfUsername = username
      publicHttpsOrigin = httpsOrigin
    case .machineList(let online):
      let set = Set(online)
      for mid in sessionsByMachine.keys where !set.contains(mid) { sessionsByMachine[mid] = nil }
      pruneGoneKeys()
    case .activeSessions(let machineId, let incoming):
      ingest(machineId: machineId, incoming: incoming)
    case .hookEvent(let hook):
      applyHook(hook)
    }
    return attentionKeys().subtracting(before).sorted()
  }

  /// 用户点开了菜单：「完成 · 等你」都算看过了（sessionPhase.ts phaseAfterFocus）。返回是否有变化。
  @discardableResult
  public mutating func acknowledge() -> Bool {
    var changed = false
    for (key, phase) in phaseByKey {
      if let next = PhaseRules.afterFocus(phase), next != phase {
        phaseByKey[key] = next
        changed = true
      }
    }
    return changed
  }

  /// 我的会话，按 rosterOrder 排：置顶的在最上面，其余按创建先后（与输入顺序、状态都无关，菜单不会跟着刷新抖动）
  public var sessions: [TrackedSession] {
    var out: [TrackedSession] = []
    for (mid, list) in sessionsByMachine {
      for s in list {
        let key = Self.key(mid, s.sessionId)
        out.append(TrackedSession(
          machineId: mid, sessionId: s.sessionId, cwd: s.cwd, tool: s.tool, isRunning: s.isRunning,
          daemonPhase: s.phase, phase: s.askOpen ? .permission : (phaseByKey[key] ?? (s.isRunning ? .working : .idle)),
          pinnedAt: s.pinnedAt, createdAt: s.createdAt, folderId: s.folderId, folderOrder: s.folderOrder, mtime: s.mtime))
      }
    }
    out.sort(by: Self.rosterOrder)
    MenuNames.assign(&out)
    return out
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
    let title = a.title.compare(b.title, options: .numeric, locale: locale)
    if title != .orderedSame { return title == .orderedAscending }
    return a.sessionId.compare(b.sessionId, locale: locale) == .orderedAscending
  }

  /// 菜单顺序：置顶组在上（按置顶先后，与 Dashboard frontend/src/session-pins.js splitPinned 一致），
  /// 其余按 tmux 会话创建先后（先建的在上）；旧 daemon 不带创建时刻的排在后面。同一时刻再按名字 → 机器 → key 定序。
  static func rosterOrder(_ a: TrackedSession, _ b: TrackedSession) -> Bool {
    if a.isPinned != b.isPinned { return a.isPinned }
    let (x, y) = a.isPinned ? (a.pinnedAt, b.pinnedAt) : (a.createdAt, b.createdAt)
    switch (x, y) {
    case let (x?, y?) where x != y: return x < y
    case (.some, nil): return true
    case (nil, .some): return false
    default: break
    }
    if a.title != b.title { return a.title.localizedStandardCompare(b.title) == .orderedAscending }
    if a.machineLabel != b.machineLabel { return a.machineLabel < b.machineLabel }
    return a.key < b.key
  }

  /// 排查用的一行摘要：聚合灯色 + 各阶段计数，不含任何会话名或内容
  public var summary: String {
    let summary = PhaseSummary(sessions)
    let parts = SessionPhase.ranked.map { "\($0.label) \(summary.counts[$0] ?? 0)" }
    return "灯=\(summary.light.rawValue)（\(parts.joined(separator: " · "))）"
  }

  /// 取最要紧的阶段（rank 最小）。不能取 sessions.first：菜单按置顶 / 创建先后排，排第一的不一定最要紧
  public var light: AggregateLight {
    PhaseSummary(sessions).light
  }

  public func phase(machineId: String, sessionId: String) -> SessionPhase? {
    phaseByKey[Self.key(machineId, sessionId)]
  }

  // MARK: - 内部

  /// 要你动手的会话：阶段是「完成 · 等你 / 等你确认」，或有没人答的提问（askOpen，答完 relay 撤掉才消失）
  private func attentionKeys() -> Set<String> {
    var keys = Set(phaseByKey.filter { $0.value.needsAttention }.map(\.key))
    for (mid, list) in sessionsByMachine {
      for s in list where s.askOpen { keys.insert(Self.key(mid, s.sessionId)) }
    }
    return keys
  }

  private mutating func ingest(machineId: String, incoming: [ActiveSession]) {
    // whoami 总是 relay 发的第一条（relay.js _addBrowser）；还不知道我是谁时不下结论
    guard let me = selfUsername else { return }
    let filter = OwnershipFilter(selfUsername: me, config: config)
    let mine = incoming.filter { filter.isMine($0, machineId: machineId) }
    sessionsByMachine[machineId] = mine
    for s in mine {
      let key = Self.key(machineId, s.sessionId)
      var next = PhaseRules.fromRunning(phaseByKey[key], wasRunning: runningByKey[key], running: s.isRunning)
      next = PhaseRules.applyDaemonPhase(next, daemonPhase: s.phase, running: s.isRunning)
      runningByKey[key] = s.isRunning
      phaseByKey[key] = next
    }
    pruneGoneKeys()
  }

  private mutating func pruneGoneKeys() {
    var alive = Set<String>()
    for (mid, list) in sessionsByMachine {
      for s in list { alive.insert(Self.key(mid, s.sessionId)) }
    }
    for key in phaseByKey.keys where !alive.contains(key) { phaseByKey[key] = nil }
    for key in runningByKey.keys where !alive.contains(key) { runningByKey[key] = nil }
  }

  /// hook 指的是我的哪个会话；认不出（别人的、UUID 与 tmux 名对不上）就 nil，绝不新建。
  private func index(of hook: HookEvent) -> (key: String, index: Int)? {
    guard let list = sessionsByMachine[hook.machineId] else { return nil }
    var candidates: [String] = []
    if let sid = hook.sessionId, !sid.isEmpty { candidates.append(sid) }
    if let tmux = hook.tmuxSession, !tmux.isEmpty {
      candidates.append(tmux)
      if tmux.hasPrefix("cc-") { candidates.append(String(tmux.dropFirst(3))) }
    }
    for sid in candidates {
      if let i = list.firstIndex(where: { $0.sessionId == sid }) {
        return (Self.key(hook.machineId, sid), i)
      }
    }
    return nil
  }

  private mutating func applyHook(_ hook: HookEvent) {
    guard let (key, i) = index(of: hook) else { return }
    let cur = phaseByKey[key]
    var next = PhaseRules.fromHook(cur, PhaseHook(hookEvent: hook.hookEvent, notificationType: hook.notificationType))
    if let state = hook.hookState, !state.isEmpty {
      let running = state == "running"
      let wasRunning = sessionsByMachine[hook.machineId]![i].isRunning
      if wasRunning != running {
        sessionsByMachine[hook.machineId]![i].isRunning = running
        next = PhaseRules.fromRunning(next, wasRunning: wasRunning, running: running)
      }
    }
    phaseByKey[key] = next
  }
}
