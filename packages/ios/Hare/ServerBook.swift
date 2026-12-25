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
  /// Records that say they are this server too, but the user said no. Nil in files from before the app asked.
  var apartFrom: Set<UUID>?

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

  func isKept(apartFrom other: UUID) -> Bool { apartFrom?.contains(other) == true }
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

  /// The page of this record said who its server is. That is only its word, so it changes no other record.
  mutating func identified(_ id: UUID, as info: ServerInfo) {
    guard let place = place(of: id) else { return }
    servers[place].serverId = info.serverId
    servers[place].username = info.username
    servers[place].entries = Array(info.entries.compactMap(ServerOrigin.init(address:)).unique().prefix(Self.maximumEntries))
  }

  /// Another record with the same server and user: the same server at another address, or one that only claims to be it.
  func twin(of id: UUID) -> Server? {
    guard let one = self[id], let serverId = one.serverId else { return nil }
    return servers.first {
      $0.id != id && $0.serverId == serverId && $0.username == one.username && !$0.isKept(apartFrom: id) && !one.isKept(apartFrom: $0.id)
    }
  }

  mutating func keepApart(_ id: UUID, from other: UUID) {
    guard let place = place(of: id) else { return }
    servers[place].apartFrom = (servers[place].apartFrom ?? []).union([other])
  }

  /// The user said that both records are one server: from now on one sign-in goes to the addresses of both. `id` stays,
  /// the record of the open page, because the page and its ticket belong to it.
  mutating func join(_ id: UUID, with other: UUID) {
    guard id != other, var one = self[id], let absorbed = self[other], let place = servers.firstIndex(where: { [id, other].contains($0.id) }) else { return }
    one.label = one.label ?? absorbed.label
    one.origins = (one.origins + absorbed.origins).unique()
    one.apartFrom = (one.apartFrom ?? []).union(absorbed.apartFrom ?? [])
    // It takes the place of the first of the two, and nothing before that one goes away.
    servers.removeAll { [id, other].contains($0.id) }
    servers.insert(one, at: place)
    // Whoever was kept apart from the record that goes stays apart from the one that is left.
    for place in servers.indices where servers[place].isKept(apartFrom: other) { servers[place].apartFrom?.insert(id) }
    if last == other { last = id }
  }

  mutating func rename(_ id: UUID, to label: String) {
    guard let place = place(of: id) else { return }
    let label = label.trimmingCharacters(in: .whitespacesAndNewlines)
    servers[place].label = label.isEmpty ? nil : label
  }

  mutating func remove(_ id: UUID) {
    servers.removeAll { $0.id == id }
    if last == id { last = nil }
  }

  private func place(of id: UUID) -> Int? { servers.firstIndex { $0.id == id } }
}

private extension Array where Element: Hashable {
  /// Each element once, where it first appears.
  func unique() -> [Element] {
    var seen: Set<Element> = []
    return filter { seen.insert($0).inserted }
  }
}
