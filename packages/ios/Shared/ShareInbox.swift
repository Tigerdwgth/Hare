import Foundation

/// What another app shared into Hare, as the page gets to know it (`share` in packages/mobile-contract/bridge-v1.json).
struct Share: Codable, Equatable, Sendable {
  let id: String
  let items: [ShareItem]
}

struct ShareItem: Codable, Equatable, Sendable {
  enum Kind: String, Codable { case text, file }

  let kind: Kind
  let name: String
  let mime: String
  let size: Int
  var text: String?
}

/// A piece of a shared file.
struct ShareChunk: Equatable, Sendable {
  let bytes: Data
  let isLast: Bool
}

enum ShareError: Error {
  /// Nothing of a kind Hare takes.
  case nothing
  /// More than the extension takes over in one go.
  case tooLarge
  /// The page asked for something that is not there.
  case missing
}

/// Holds shared text and files until the page has taken them: the extension writes them, the app reads them, each in its
/// own process. Files are kept under numbers, never under the names other apps gave them.
struct ShareInbox: Sendable {
  /// What the page and the dev machine take: 20 MB. Larger files are only named.
  static let largestFile = 20 * 1024 * 1024
  static let mostInOneShare = 200 * 1024 * 1024
  private static let chunk = 1024 * 1024
  private static let kept: TimeInterval = 24 * 60 * 60
  private static let contents = "share.json"

  let directory: URL

  init(directory: URL) {
    self.directory = directory
  }

  /// Nil when whoever signed the app did not give it the group.
  init?(group: String) {
    guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return nil }
    self.init(directory: container.appending(path: "shares", directoryHint: .isDirectory))
  }

  /// `save` writes the files into the folder it gets and says what they are. It is not listed before it is complete.
  @MainActor
  func add(_ save: @MainActor (URL) async throws -> [ShareItem]) async throws -> Share {
    try prepare()
    let id = UUID().uuidString
    let folder = directory.appending(path: id, directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    do {
      let share = Share(id: id, items: try await save(folder))
      try Task.checkCancellation()
      // Written last: a share without it is not complete.
      try JSONEncoder().encode(share).write(to: folder.appending(path: Self.contents), options: .atomic)
      return share
    } catch {
      try? FileManager.default.removeItem(at: folder)
      throw error
    }
  }

  /// Shares wait here for a day at most, so they do not belong in a backup.
  private func prepare() throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var directory = directory
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try directory.setResourceValues(values)
    removeOld()
  }

  /// What the page has not finished yet, the oldest first.
  func unfinished() -> [Share] {
    removeOld()
    return folders().sorted { changed($0) < changed($1) }.compactMap(contents)
  }

  /// Up to a megabyte of file `index`, from byte `offset` on. The page can only name shares that are here.
  func read(_ id: String, _ index: Int, from offset: Int) throws -> ShareChunk {
    guard offset >= 0, let folder = find(id), let items = contents(folder)?.items, items.indices.contains(index), items[index].kind == .file else {
      throw ShareError.missing
    }
    let file = try FileHandle(forReadingFrom: folder.appending(path: String(index)))
    defer { try? file.close() }
    let length = Int(try file.seekToEnd())
    guard offset <= length else { throw ShareError.missing }
    try file.seek(toOffset: UInt64(offset))
    let bytes = try file.read(upToCount: Self.chunk) ?? Data()
    return ShareChunk(bytes: bytes, isLast: offset + bytes.count == length)
  }

  func finish(_ id: String) throws {
    if let folder = find(id) { try FileManager.default.removeItem(at: folder) }
  }

  func removeAll() throws {
    for folder in folders() { try FileManager.default.removeItem(at: folder) }
  }

  /// Also what a killed extension left half done.
  private func removeOld() {
    for folder in folders() where changed(folder).timeIntervalSinceNow < -Self.kept { try? FileManager.default.removeItem(at: folder) }
  }

  /// Nil for a share that is still being written.
  private func contents(_ folder: URL) -> Share? {
    guard let data = try? Data(contentsOf: folder.appending(path: Self.contents)) else { return nil }
    return try? JSONDecoder().decode(Share.self, from: data)
  }

  /// By comparing names: an id from the page is never part of a path.
  private func find(_ id: String) -> URL? { folders().first { $0.lastPathComponent == id } }

  private func folders() -> [URL] {
    (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
  }

  private func changed(_ folder: URL) -> Date {
    (try? folder.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
  }
}
