import Foundation

/// 应用包里的词表，按 install.sh 的做法拼出来：Resources 里的 .lproj，加上从共享词表转成的 SessionStatus.strings。
struct MenuWords {
  static let languages = ["zh-Hans": "zh-CN", "en": "en"]
  private static let package = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

  let bundle: Bundle
  let menu: [String: String]
  private let folder: URL

  init(_ language: String) throws {
    let files = FileManager.default
    folder = files.temporaryDirectory.appendingPathComponent("hare-menu-words-\(UUID().uuidString)")
    try files.copyItem(at: Self.package.appendingPathComponent("Resources/\(language).lproj"), to: folder)
    let shared = try Data(contentsOf: Self.package.appendingPathComponent("../server/i18n/session-status.json"))
    let words = try JSONDecoder().decode([String: [String: String]].self, from: shared)
    try PropertyListEncoder().encode(words[Self.languages[language]!]).write(to: folder.appendingPathComponent("SessionStatus.strings"))
    menu = try PropertyListDecoder().decode([String: String].self, from: Data(contentsOf: folder.appendingPathComponent("Menu.strings")))
    bundle = Bundle(url: folder)!
  }

  func remove() { try? FileManager.default.removeItem(at: folder) }
}
