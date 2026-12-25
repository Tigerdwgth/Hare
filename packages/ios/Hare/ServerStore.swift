import Foundation
import Observation

/// The servers on this phone, kept across restarts in one file. A change that cannot be written is not made.
@MainActor
@Observable
final class ServerStore {
  private(set) var book: ServerBook
  private let file: URL

  /// An unreadable file counts as empty: the app must still start.
  init(file: URL = .applicationSupportDirectory.appending(path: "servers.json")) {
    self.file = file
    book = (try? JSONDecoder().decode(ServerBook.self, from: Data(contentsOf: file))) ?? ServerBook()
  }

  func change(_ change: (inout ServerBook) -> Void) throws {
    var changed = book
    change(&changed)
    guard changed != book else { return }
    try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONEncoder().encode(changed).write(to: file, options: .atomic)
    book = changed
  }
}
