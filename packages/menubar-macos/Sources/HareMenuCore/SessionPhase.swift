// 会话的工作阶段：照搬 Dashboard 的唯一判据
// packages/server/frontend/src/pixel-office/sessionPhase.ts（phaseFromRunning / phaseFromHook /
// phaseAfterFocus / rosterRank），颜色与文案照 pixel-components/SessionRoster.jsx 的 PHASE_LOOK、
// pixel-theme.js（working = T.working 黄、done/idle = T.success 绿、permission = T.danger 红）。
//
// 两路数据各有盲区（原文注释）：
//  · active_sessions 的 isRunning（与侧栏红绿灯同源）只有「在跑 / 不在跑」；
//  · hook_event 即时，知道 Stop / PermissionRequest。
// 所以阶段 = 「上一次看到的阶段 + 这一次的变化」。

/// 与 sessionPhase.ts 的 AgentPhase 一一对应。
public enum SessionPhase: String, Sendable, Codable, CaseIterable {
  case working
  case permission
  case done
  case idle

  /// 侧栏 / 小镇列表里的文案（SessionRoster.jsx PHASE_LOOK.text）
  public var label: String {
    switch self {
    case .working: return "工作中"
    case .permission: return "等你确认"
    case .done: return "完成 · 等你"
    case .idle: return "空闲"
    }
  }

  /// 「要你动手」的两档：会触发菜单栏闪烁（SessionRoster.jsx 的 attention 判据）
  public var needsAttention: Bool { self == .done || self == .permission }

  /// 列表排序档位（sessionPhase.ts rosterRank，不含离线档）：等权限 → 干完了 → 工作中 → 空闲
  public var rank: Int {
    switch self {
    case .permission: return 0
    case .done: return 1
    case .working: return 2
    case .idle: return 3
    }
  }

  static let ranked = allCases.sorted { $0.rank < $1.rank }
}

/// Dashboard 原样转发的 hook_event 里与阶段有关的字段。
public struct PhaseHook: Sendable, Equatable {
  public var hookEvent: String?
  /// Notification 的子类型（daemon 从 lib/daemon.js 起已转发）；有就以它为准
  public var notificationType: String?

  public init(hookEvent: String?, notificationType: String? = nil) {
    self.hookEvent = hookEvent
    self.notificationType = notificationType
  }
}

public enum PhaseRules {
  /// 与 hooks/status.js 的 WAITING_NOTIFICATIONS 对齐、去掉 idle_prompt（sessionPhase.ts PERMISSION_NOTIFICATIONS）
  static let permissionNotifications: Set<String> = ["permission_prompt", "elicitation_dialog", "ask_user"]

  /// sessionPhase.ts phaseFromRunning：每轮会话列表到达时的阶段推进。
  /// 「干完了」只认会话列表自己从在跑变成不在跑；卡在权限确认上时 daemon 把灯熄了，阶段保持不动。
  public static func fromRunning(_ cur: SessionPhase?, wasRunning: Bool?, running: Bool) -> SessionPhase {
    if running { return .working }
    if cur == .working && wasRunning == true { return .done }
    return cur ?? .idle
  }

  /// sessionPhase.ts phaseFromHook：hook 事件带来的阶段变化；与阶段无关的事件返回 cur 原样。
  public static func fromHook(_ cur: SessionPhase?, _ hook: PhaseHook) -> SessionPhase? {
    switch hook.hookEvent {
    case "UserPromptSubmit":
      return .working
    case "PermissionRequest":
      return .permission
    case "Notification", "PreToolUse":
      if let type = hook.notificationType, !type.isEmpty {
        return permissionNotifications.contains(type) ? .permission : cur
      }
      return hook.hookEvent == "Notification" && cur == .working ? .permission : cur
    case "Stop", "StopFailure":
      return cur == .working || cur == .permission ? .done : cur
    case "Interrupt", "SessionEnd":
      return cur == nil ? cur : .idle
    default:
      return cur
    }
  }

  /// sessionPhase.ts phaseAfterFocus：用户看过了，「干完了」的提醒到此为止，其余阶段不受影响。
  /// Dashboard 是「打开了它的终端」，菜单栏是「点开了菜单」。
  public static func afterFocus(_ cur: SessionPhase?) -> SessionPhase? {
    cur == .done ? .idle : cur
  }

  /// 菜单栏补充规则：daemon 在 active_sessions 里带的权威 phase
  /// （lib/ws-client.js phaseForHook：running / idle / waiting / unknown，waiting = PermissionRequest 或
  /// permission_prompt / elicitation_dialog）。Dashboard 的小镇只在开着时收得到 hook，菜单栏常驻也一样
  /// 会错过断线期间的 hook，所以用这个字段补两处盲区：
  ///  · 列表说 waiting 而灯没亮 → 等权限（启动时 / 断线期间卡在权限上的会话）；
  ///  · 我们记着等权限、列表却已经不是 waiting 且灯没亮 → 干完了（断线期间错过了 Stop）。
  /// 旧 daemon 不带 phase（nil）时不做任何补充，结果与 Dashboard 完全一致。
  public static func applyDaemonPhase(_ phase: SessionPhase, daemonPhase: String?, running: Bool) -> SessionPhase {
    guard let daemonPhase, !running else { return phase }
    if daemonPhase == "waiting" { return .permission }
    if phase == .permission { return .done }
    return phase
  }
}
