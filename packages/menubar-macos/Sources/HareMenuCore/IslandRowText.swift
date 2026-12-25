import Foundation

/// 列表里一行的第二行文字：状态以外的部分（多久了、哪台机器、什么工具）。
public enum IslandRowText {
  /// 没有时刻的会话不带「多久了」
  public static func details(_ session: TrackedSession, now: Date) -> String {
    let elapsed = session.statusAt > 0 ? elapsed(since: session.statusAt, now: now, isPast: session.phase == .done) : nil
    return [elapsed, session.machineLabel, session.tool.map(toolName)].compactMap { $0 }.joined(separator: " · ")
  }

  /// statusAt 来自 relay 或开发机的时钟，可能比本机快一点
  /// - Parameter isPast: 那件事已经完了，写成「26 分钟前」；不然是已经持续了多久，写成「26 分钟」
  static func elapsed(since statusAt: Double, now: Date, isPast: Bool) -> String {
    let minutes = Int(max(0, now.timeIntervalSince1970 - statusAt / 1000) / 60)
    if minutes < 1 { return MenuText.get("island.elapsed.now") }
    if minutes < 60 { return MenuText.get(isPast ? "island.ago.minutes" : "island.elapsed.minutes", minutes) }
    if minutes < 24 * 60 { return MenuText.get(isPast ? "island.ago.hours" : "island.elapsed.hours", minutes / 60) }
    return MenuText.get(isPast ? "island.ago.days" : "island.elapsed.days", minutes / (24 * 60))
  }

  static func toolName(_ tool: String) -> String {
    ["claude": "Claude", "codex": "Codex", "opencode": "OpenCode", "gemini": "Gemini"][tool] ?? tool
  }
}
