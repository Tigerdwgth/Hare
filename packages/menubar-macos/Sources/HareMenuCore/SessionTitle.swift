import Foundation

// 会话与机器的名字：照搬
//  · packages/server/session-phase.js                     isAutoSessionId / stripSessionPrefix / runningSessionTitle
//  · packages/server/frontend/src/session-list-utils.js   distinctIdPart
//  · packages/server/frontend/src/machine-name.js         shortMachineId
// 两边的测试读同一张表 Tests/session-names.json。
// 这里的会话名会出现在自己弹出来的地方，所以和通知用同一个函数，不看会话里 agent 的标题（自动起的标题概括了你的提问）。
// 你自己打开的菜单里才用标题，见 TrackedSession.displayTitle。

public enum SessionTitle {
  static let sessionPrefixes = [
    "new-claude-", "new-codex-", "new-agy-", "new-opencode-", "new-bash-", "new-zsh-", "new-vim-",
    "codex-", "agy-", "bash-", "zsh-", "cc-",
  ]

  public static func stripSessionPrefix(_ sessionId: String) -> String {
    for prefix in sessionPrefixes where sessionId.hasPrefix(prefix) {
      return String(sessionId.dropFirst(prefix.count))
    }
    return sessionId
  }

  /// dashboard 自建（cc- / new-*）或 claude UUID 的会话名无意义，标题改用 cwd 末段
  public static func isAutoSessionId(_ sessionId: String) -> Bool {
    if sessionId.isEmpty { return true }
    if sessionId.range(of: #"^(cc-|new-(claude|codex|agy|opencode|bash|zsh|vim)-)"#, options: .regularExpression) != nil {
      return true
    }
    let uuid = #"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"#
    return sessionId.range(of: uuid, options: .regularExpression) != nil
  }

  public static func runningSessionTitle(sessionId: String, cwd: String, autoSpawned: Bool) -> String {
    if !sessionId.isEmpty && (autoSpawned || !isAutoSessionId(sessionId)) { return sessionId }
    let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
      return trimmed.split(separator: "/").last.map(String.init) ?? "/"
    }
    let stripped = stripSessionPrefix(sessionId)
    return stripped.isEmpty ? (sessionId.isEmpty ? "/" : sessionId) : stripped
  }

  /// 同一台机器上两个会话显示同一个名字时靠什么分清：自动起的 id 取末四位（开头是时间戳，前几位都一样），起过的名字用整个
  public static func distinctIdPart(sessionId: String, autoSpawned: Bool) -> String {
    autoSpawned || !isAutoSessionId(sessionId) ? sessionId : String(stripSessionPrefix(sessionId).suffix(4))
  }

  /// 只剥 DNS 域名（`laptop-a.tailnet.ts.net` → `laptop-a`），故意不按 `-` 截断
  public static func shortMachineId(_ machineId: String) -> String {
    if machineId.isEmpty || machineId == "local" { return "local" }
    let first = machineId.split(separator: ".", omittingEmptySubsequences: false).first.map(String.init) ?? ""
    return first.isEmpty ? machineId : first
  }
}
