import Foundation

/// A session as the page names it.
struct SessionRef: Codable, Equatable, Sendable {
  let machineId: String
  let sessionId: String

  /// How `/m?open=` names a session.
  var key: String { "\(machineId)::\(sessionId)" }
}

/// Who the relay says it is (`server.info`).
struct ServerInfo: Decodable, Equatable {
  let serverId: String
  let username: String
  let features: [String]
  let entries: [String]
}

/// One server the user added. Its ticket (TicketVault) and the storage of its page are kept elsewhere, under `id`.
struct Server: Codable, Equatable, Identifiable {
  let id: UUID
  /// The name the user gave it.
  var label: String?
  /// From the relay: the same for every entry of one cluster. A number to tell servers apart, not a proof of who they are.
  var serverId: String?
  var username: String?
  /// Addresses the user typed or agreed to.
  var origins: [ServerOrigin]
  /// The one used last.
  var current: ServerOrigin
  /// Addresses the relay says it has. Using one takes a tap of the user.
  var entries: [ServerOrigin] = []

  init(id: UUID = UUID(), at origin: ServerOrigin) {
    self.id = id
    origins = [origin]
    current = origin
  }

  var name: String { label ?? current.name }

  /// The addresses to offer when `origin` does not answer.
  func others(than origin: ServerOrigin) -> [ServerOrigin] {
    (origins + entries).unique().filter { $0 != origin }
  }
}

/// All servers of this phone and the one to open when the app starts.
struct ServerBook: Codable, Equatable {
  private(set) var servers: [Server] = []
  private(set) var last: UUID?

  private static let maximumEntries = 20

  var lastServer: Server? { last.flatMap { self[$0] } }

  subscript(id: UUID) -> Server? { servers.first { $0.id == id } }

  func server(at origin: ServerOrigin) -> Server? { servers.first { $0.origins.contains(origin) } }

  /// `server` answered at `origin`: it is saved, and the app starts with it from now on.
  mutating func opened(_ server: Server, at origin: ServerOrigin) {
    var saved = self[server.id] ?? server
    saved.origins = (saved.origins + [origin]).unique()
    saved.current = origin
    if let place = servers.firstIndex(where: { $0.id == server.id }) { servers[place] = saved } else { servers.append(saved) }
    last = server.id
  }

  /// The relay said who it is. Other records of the same server and user are the same server at another address, so they
  /// become one. The record of the open page stays: the page and its ticket belong to it.
  mutating func identified(_ id: UUID, as info: ServerInfo) {
    guard var open = self[id] else { return }
    let isSame = { (one: Server) in one.id == id || (one.serverId == info.serverId && one.username == info.username) }
    let same = servers.filter(isSame)
    // It takes the place of the first of them, and nothing before that one goes away.
    let place = servers.firstIndex(where: isSame)!
    open.label = open.label ?? same.lazy.compactMap(\.label).first
    open.serverId = info.serverId
    open.username = info.username
    open.origins = (open.origins + same.flatMap(\.origins)).unique()
    open.entries = Array(info.entries.compactMap(ServerOrigin.init(address:)).unique().prefix(Self.maximumEntries))
    servers.removeAll(where: isSame)
    servers.insert(open, at: place)
  }

  mutating func rename(_ id: UUID, to label: String) {
    guard let place = servers.firstIndex(where: { $0.id == id }) else { return }
    let label = label.trimmingCharacters(in: .whitespacesAndNewlines)
    servers[place].label = label.isEmpty ? nil : label
  }

  mutating func remove(_ id: UUID) {
    servers.removeAll { $0.id == id }
    if last == id { last = nil }
  }
}

private extension Array where Element: Hashable {
  /// Each element once, where it first appears.
  func unique() -> [Element] {
    var seen: Set<Element> = []
    return filter { seen.insert($0).inserted }
  }
}
