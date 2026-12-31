import Foundation
import Observation
import UIKit
import WebKit

/// The servers, the open page and which screen is in front.
@MainActor
@Observable
final class AppModel {
  enum Screen: String, Codable { case page, servers, add }

  /// Another address of a server, tapped in a list.
  struct Choice {
    let server: Server
    let origin: ServerOrigin
  }

  let servers: ServerStore
  let tickets: TicketVault
  /// What the share extension saved. Nil when whoever signed the app gave it no App Group.
  let shares: ShareInbox?
  /// The open server. It stays loaded while the native screens are in front.
  private(set) var page: ServerPage?
  var screen = Screen.page
  /// Waits for a second word because others can read what is sent there.
  var risky: Choice?
  /// Something could not be stored or deleted.
  var problem: String?
  /// Another app has shared something that no page has finished with.
  private(set) var isShareWaiting = false

  @ObservationIgnored private(set) lazy var adding = AddServer(
    isKnown: { [servers] in servers.book.server(at: $0) != nil },
    connect: { [weak self] in self?.connect(to: $0) })
  @ObservationIgnored private lazy var network = NetworkWatch { [weak self] in self?.page?.networkChanged() }
  /// Shares the user has seen in front of them.
  @ObservationIgnored private var shownShares: Set<String> = []

  init(servers: ServerStore = ServerStore(), tickets: TicketVault = TicketVault(), shares: ShareInbox? = ShareGroup.inbox) {
    self.servers = servers
    self.tickets = tickets
    self.shares = shares
  }

  func start(from saved: SavedState?) {
    _ = network
    attempt { try tickets.forgetAll(except: Set(servers.book.servers.map(\.id))) }
    Task { await removeWebsitesWithoutServer() }
    if let saved {
      screen = saved.screen
      adding.type(saved.address)
    }
    let waiting = lookForShares()
    // The page opened here asks about them, so `resume` need not bring it to the front again, over a link for example.
    shownShares.formUnion(waiting.map(\.id))
    let hasShares = !waiting.isEmpty && servers.book.lastServer != nil
    if screen != .page, !hasShares { return }
    if let server = servers.book.lastServer {
      open(server, at: server.current, session: saved?.server == server.id ? saved?.session : nil)
    } else {
      showList()
    }
  }

  var state: SavedState {
    SavedState(screen: screen, address: adding.address, server: page?.server.id, session: page?.session)
  }

  /// `hare://add?url=…` only fills in the form. Any app or web page can send it.
  func take(_ link: URL) {
    adding.fill(AddressInput.fromLink(link.absoluteString))
    screen = .add
  }

  /// The app is in front again. True when the user comes from sharing something: the page asks which session it is for.
  func resume() -> Bool {
    page?.resume()
    let new = lookForShares().map(\.id).filter { shownShares.insert($0).inserted }
    guard let page, !new.isEmpty else { return false }
    screen = .page
    page.offerShares()
    return true
  }

  /// The share extension has saved something while the app is in front.
  func shareArrived() {
    lookForShares()
    page?.offerShares()
  }

  func finishShare(_ id: String) throws {
    try shares?.finish(id)
    lookForShares()
  }

  @discardableResult
  private func lookForShares() -> [Share] {
    let unfinished = shares?.unfinished() ?? []
    isShareWaiting = !unfinished.isEmpty
    return unfinished
  }

  // MARK: Going to a server

  private func connect(to origin: ServerOrigin) {
    open(servers.book.server(at: origin) ?? Server(at: origin), at: origin, session: nil)
  }

  func open(_ server: Server, at origin: ServerOrigin, session: SessionRef?) {
    page?.close()
    let page = ServerPage(server: server, origin: origin, session: session, model: self)
    self.page = page
    screen = .page
    page.load()
  }

  /// Goes on with the server at an address the user has agreed to.
  func use(_ choice: Choice) {
    open(choice.server, at: choice.origin, session: page?.server.id == choice.server.id ? page?.lastSession : nil)
  }

  func choose(_ choice: Choice) {
    if let page, page.server.id == choice.server.id, page.origin == choice.origin {
      screen = .page
    } else if choice.origin.isReadableOnTheWay, !choice.server.origins.contains(choice.origin) {
      risky = choice
    } else {
      use(choice)
    }
  }

  /// A redirect to an address the user agreed to before is followed, but never from https to http.
  func follow(_ page: ServerPage, to origin: ServerOrigin) -> Bool {
    guard let server = servers.book[page.server.id], server.origins.contains(origin), origin.isSecure || !page.origin.isSecure else { return false }
    // Not from within the page's own navigation.
    Task { if self.page === page { open(server, at: origin, session: page.lastSession) } }
    return true
  }

  // MARK: Two records of one server

  /// Another record that has the same server and user as the open page, by that page's word.
  var twin: Server? {
    guard let page, page.phase == .shown, page.isSignedIn else { return nil }
    return servers.book.twin(of: page.server.id)
  }

  /// The user said that `other` is `server` at another address.
  func join(_ server: Server, with other: Server) {
    attempt {
      // In this order: when the joined record cannot be written, the other one stays, and so must its sign-in.
      try servers.change { $0.join(server.id, with: other.id) }
      try tickets.forget(other.id)
    }
  }

  func keepApart(_ server: Server, from other: Server) {
    attempt { try servers.change { $0.keepApart(server.id, from: other.id) } }
  }

  // MARK: The list

  func openServers() {
    screen = .servers
  }

  func add() {
    adding.fill("")
    screen = .add
  }

  func leaveAdding() {
    adding.cancel()
    if page != nil { screen = .page } else { showList() }
  }

  private func showList() {
    screen = servers.book.servers.isEmpty ? .add : .servers
  }

  /// Keeps a server that does not know the app.
  func keep(_ page: ServerPage) {
    attempt { try servers.change { $0.opened(page.server, at: page.origin) } }
  }

  func rename(_ server: Server, to label: String) {
    attempt { try servers.change { $0.rename(server.id, to: label) } }
  }

  func remove(_ server: Server) {
    if page?.server.id == server.id {
      page?.close()
      page = nil
    }
    attempt {
      try tickets.forget(server.id)
      try servers.change { $0.remove(server.id) }
      let websites = WKWebsiteDataStore(forIdentifier: server.id)
      Task { await websites.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) }
    }
    showList()
  }

  /// WebKit does not delete a store in use, so what was cleared or never became a server goes at the next start.
  private func removeWebsitesWithoutServer() async {
    // This starts WebKit. The call below crashes when nothing has done so before (iOS 26.5).
    _ = WKWebsiteDataStore.default()
    for id in await WKWebsiteDataStore.allDataStoreIdentifiers where servers.book[id] == nil && page?.server.id != id {
      try? await WKWebsiteDataStore.remove(forIdentifier: id)
    }
  }

  private func attempt(_ change: () throws -> Void) {
    do { try change() } catch { problem = error.localizedDescription }
  }

  #if DEBUG
  /// As after the first install. The tests start with it; the interface tests cannot reach the app's Keychain.
  func forgetEverything() {
    page?.close()
    page = nil
    for server in servers.book.servers { remove(server) }
    attempt { try shares?.removeAll() }
    lookForShares()
    add()
  }
  #endif
}

/// What the system keeps to put the app back where it was after it ended it.
struct SavedState: Codable, Equatable {
  var screen: AppModel.Screen
  var address: String
  var server: UUID?
  var session: SessionRef?

  /// Not made from the identifier of the running app: AltStore gives that a new one and leaves this list as it is.
  private static let activityType = (Bundle.main.infoDictionary!["NSUserActivityTypes"] as! [String])[0]
  private static let key = "state"
}

extension SavedState {
  init?(_ activity: NSUserActivity) {
    guard let data = activity.userInfo?[Self.key] as? Data, let state = try? JSONDecoder().decode(SavedState.self, from: data) else { return nil }
    self = state
  }

  var activity: NSUserActivity {
    let activity = NSUserActivity(activityType: Self.activityType)
    activity.isEligibleForHandoff = false
    activity.userInfo = [Self.key: try! JSONEncoder().encode(self)]
    return activity
  }
}
