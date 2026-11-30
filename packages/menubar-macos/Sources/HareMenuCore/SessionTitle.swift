import Foundation

// 会话与机器的显示名：照搬 Dashboard 的
//  · packages/server/frontend/src/session-list-utils.js  isAutoSessionId / stripSessionPrefix / getRunningSessionTitle
//  · packages/server/frontend/src/machine-name.js         shortMachineId
// 菜单栏只显示「机器:会话名」，不显示任何消息或回答内容。

public enum SessionTitle {
  static let sessionPrefixes = [
    "new-claude-", "new-codex-", "new-gemini-", "new-opencode-", "new-bash-", "new-zsh-", "new-vim-",
    "codex-", "gemini-", "bash-", "zsh-", "cc-",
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
    if sessionId.range(of: #"^(cc-|new-(claude|codex|gemini|opencode|bash|zsh|vim)-)"#, options: .regularExpression) != nil {
      return true
    }
    let uuid = #"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"#
    return sessionId.range(of: uuid, options: .regularExpression) != nil
  }

  public static func runningSessionTitle(sessionId: String, cwd: String) -> String {
    if !sessionId.isEmpty && !isAutoSessionId(sessionId) { return sessionId }
    let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
      return trimmed.split(separator: "/").last.map(String.init) ?? "/"
    }
    let stripped = stripSessionPrefix(sessionId)
    return stripped.isEmpty ? (sessionId.isEmpty ? "/" : sessionId) : stripped
  }

  /// 只剥 DNS 域名（`laptop-a.tailnet.ts.net` → `laptop-a`），故意不按 `-` 截断
  public static func shortMachineId(_ machineId: String) -> String {
    if machineId.isEmpty || machineId == "local" { return "local" }
    let first = machineId.split(separator: ".", omittingEmptySubsequences: false).first.map(String.init) ?? ""
    return first.isEmpty ? machineId : first
  }
}
