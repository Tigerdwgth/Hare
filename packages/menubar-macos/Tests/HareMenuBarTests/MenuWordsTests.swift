import Foundation
import Testing
import HareMenuCore

@Test func bothLanguagesHaveTheSameWords() throws {
  let chinese = try MenuWords("zh-Hans"), english = try MenuWords("en")
  defer { chinese.remove(); english.remove() }
  #expect(Set(chinese.menu.keys) == Set(english.menu.keys))
  for (key, text) in chinese.menu {
    #expect(text.components(separatedBy: "%").count == english.menu[key]?.components(separatedBy: "%").count, "\(key)")
  }
}

/// 代码里用到的词条都在词表里，否则界面上会露出 `island.menu` 这样的键名
@Test func everyWordUsedInTheSourcesExists() throws {
  let words = try MenuWords("en")
  defer { words.remove() }
  let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../Sources").standardizedFileURL
  let files = try #require(FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil))
  var used = Set<String>()
  for case let file as URL in files where file.pathExtension == "swift" {
    let source = try String(contentsOf: file, encoding: .utf8)
    used.formUnion(source.matches(of: /"((?:island|menu|login|edit|error|action)\.[a-zA-Z.]+)"/).map { String($0.1) })
  }
  #expect(used.count > 40)
  #expect(used.subtracting(words.menu.keys) == [])
}

@Test func theSecondLineSaysHowLongWhereAndWithWhat() throws {
  let words = try MenuWords("en")
  defer { words.remove() }
  let now = Date(timeIntervalSince1970: 1_790_000_000)
  func details(_ minutesAgo: Double?, tool: String? = "codex", phase: SessionPhase = .working) -> String {
    var tracker = SessionTracker(config: .defaults)
    tracker.apply(.whoami(username: "alice", role: "user", publicHttpsOrigin: nil))
    tracker.apply(.activeSessions(machineId: "gpubox1.example.ts.net", sessions: [
      ActiveSession(sessionId: "api", tool: tool, statusPhase: phase,
                    statusAt: minutesAgo.map { (now.timeIntervalSince1970 - $0 * 60) * 1000 } ?? 0),
    ]))
    return MenuText.$bundle.withValue(words.bundle) { IslandRowText.details(tracker.sessions[0], now: now) }
  }
  #expect(details(0.5) == "just now · gpubox1 · Codex")
  #expect(details(-3) == "just now · gpubox1 · Codex")   // 那台机器的钟快了 3 分钟
  #expect(details(59.9) == "59 min · gpubox1 · Codex")
  #expect(details(125) == "2 hr · gpubox1 · Codex")
  #expect(details(60 * 50) == "2 d · gpubox1 · Codex")
  // 做完的说是多久以前，不是做了多久
  #expect(details(0.5, phase: .done) == "just now · gpubox1 · Codex")
  #expect(details(26, phase: .done) == "26 min ago · gpubox1 · Codex")
  #expect(details(125, phase: .done) == "2 hr ago · gpubox1 · Codex")
  #expect(details(60 * 50, phase: .done) == "2 d ago · gpubox1 · Codex")
  #expect(details(26, phase: .permission) == "26 min · gpubox1 · Codex")
  #expect(details(nil, tool: "aider") == "gpubox1 · aider")
  #expect(details(nil, tool: nil) == "gpubox1")
}
