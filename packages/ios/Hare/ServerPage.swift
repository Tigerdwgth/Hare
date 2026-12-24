import HareTicketStore
import Observation
import UIKit
import WebKit

/// The phone page of one server in a web view, with the bridge bound to one origin of that server. Another origin or
/// another server gets another ServerPage. Where the main frame may go is in PageNavigation.swift.
@MainActor
@Observable
final class ServerPage: NSObject {
  enum Phase: Equatable {
    case loading
    case shown
    case failed(String)
    /// The server answers from an address the user has not agreed to.
    case moved(ServerOrigin)
    /// The web process died again before the page was up.
    case crashed
  }

  let server: Server
  let origin: ServerOrigin
  let webView: WKWebView
  var phase = Phase.loading

  /// False on the sign-in form, and always for a relay from before the bridge.
  private(set) var isSignedIn: Bool
  /// The page is up but has not said hello: an old relay, or no Hare at all.
  private(set) var isSilent = false
  private(set) var appearance: Appearance?
  /// The main frame shows a page of another site: Feishu's sign-in.
  private(set) var isAway = false

  /// How many layers are open in the page, for "back" to close.
  @ObservationIgnored var depth = 0
  /// The session on screen; stays what it was while the page is out of sight.
  private(set) var session: SessionRef?
  /// The session to go on with at another address of this server.
  private(set) var lastSession: SessionRef?

  @ObservationIgnored private(set) weak var model: AppModel?
  /// The document on screen has said hello and hears events. Those before that would get lost.
  @ObservationIgnored private var isListening = false
  @ObservationIgnored private var silence: Task<Void, Never>?
  @ObservationIgnored private var isRecovering = false
  @ObservationIgnored private var loadsOnForeground = false

  private static let helloTimeout = Duration.seconds(10)

  /// An app screen does not zoom. Without this, WebKit magnifies the page to its limit of 5 when the user name field
  /// takes focus right after the language choice (seen on iOS 26.5).
  private static let fixedScale = WKUserScript(
    source: "document.querySelector('meta[name=viewport]')?.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover')",
    injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient)

  init(server: Server, origin: ServerOrigin, session: SessionRef?, model: AppModel) {
    self.server = server
    self.origin = origin
    self.session = session
    self.model = model
    lastSession = session
    isSignedIn = (try? model.tickets.read(server.id)) != nil
    let configuration = WKWebViewConfiguration()
    // Each server's page keeps its cookies and settings apart, so removing one server removes all it left behind.
    configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: server.id)
    configuration.userContentController.addUserScript(Self.fixedScale)
    webView = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    configuration.userContentController.addScriptMessageHandler(PageBridge(page: self), contentWorld: .page, name: PageBridge.name)
    webView.navigationDelegate = self
    webView.uiDelegate = self
    // The page lays itself out to the screen edges with env(safe-area-inset-*).
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    // Nothing white before the page has painted.
    webView.isOpaque = false
    webView.backgroundColor = .systemBackground
    addBackGesture()
    #if DEBUG
    webView.isInspectable = true
    #endif
  }

  /// Whether the app itself has to offer another server: the page does so only for people who are signed in.
  var needsBar: Bool { phase == .shown && (!isSignedIn || isSilent || isAway) }

  func load() {
    isRecovering = false
    arrive()
  }

  private func arrive() {
    phase = .loading
    isSilent = false
    isListening = false
    silence?.cancel()
    webView.load(URLRequest(url: address))
  }

  private var address: URL {
    guard let session else { return origin.page }
    return URL(string: "\(origin.page.absoluteString)?open=\(session.key.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)")!
  }

  func close() {
    silence?.cancel()
    webView.navigationDelegate = nil
    webView.uiDelegate = nil
    webView.configuration.userContentController.removeAllScriptMessageHandlers()
    webView.stopLoading()
  }

  /// The app is in front again.
  func resume() {
    guard loadsOnForeground else { return }
    loadsOnForeground = false
    arrive()
  }

  func networkChanged() {
    if case .failed = phase { load() } else { send("network") }
  }

  /// Closes the topmost layer in the page, or leaves the other site.
  func goBack() {
    if isAway { arrive() } else { send("back") }
  }

  var handlesBack: Bool { phase == .shown && (isAway || depth > 0) }

  /// Hands the page what other apps shared and no page has finished with. The same share again is fine.
  func offerShares() {
    for share in model?.shares?.unfinished() ?? [] { send("share", share) }
  }

  private func send(_ event: String, _ payload: some Encodable = [String: String]()) {
    guard isListening else { return }
    webView.callAsyncJavaScript(
      "window.dispatchEvent(new CustomEvent('hare-native', { detail }))",
      arguments: ["detail": PageBridge.event(event, payload)], in: nil, in: .page)
  }

  // MARK: What the page asks for or reports

  /// A page has loaded and listens for events from now on. Returns the sign-in to use.
  func hello() throws -> AuthSession? {
    guard let model else { return nil }
    let ticket = try model.tickets.read(server.id)
    try model.servers.change { $0.opened(server, at: origin) }
    isListening = true
    isSilent = false
    silence?.cancel()
    isRecovering = false
    depth = 0
    isSignedIn = ticket != nil
    return ticket
  }

  func save(_ ticket: AuthSession) throws {
    isSignedIn = true
    try model?.tickets.save(ticket, for: server.id)
  }

  func clearTicket(_ token: String) throws {
    isSignedIn = false
    try model?.tickets.clear(token, of: server.id)
  }

  func identify(_ info: ServerInfo) throws {
    // Any server can claim any serverId. Records become one only around a sign-in of this user at this address, and the
    // tickets of the other records are dropped, never handed to this page.
    guard let model, try model.tickets.read(server.id)?.username == info.username else { return }
    var merged = model.servers.book
    merged.identified(server.id, as: info)
    // First the tickets: none may outlive its record.
    for gone in model.servers.book.servers where merged[gone.id] == nil { try model.tickets.forget(gone.id) }
    try model.servers.change { $0 = merged }
  }

  func show(_ appearance: Appearance) {
    self.appearance = appearance
    webView.backgroundColor = appearance.background
    webView.underPageBackgroundColor = appearance.background
  }

  func readShare(_ id: String, _ index: Int, from offset: Int) throws -> ShareChunk {
    guard let shares = model?.shares else { throw ShareError.missing }
    return try shares.read(id, index, from: offset)
  }

  func finishShare(_ id: String) throws {
    try model?.shares?.finish(id)
  }

  func sessionOnScreen(_ session: SessionRef?) {
    // A hidden page reports nil, but the user is still in that session when it comes back.
    let isVisible = webView.window != nil && UIApplication.shared.applicationState != .background
    if session != nil || isVisible { self.session = session }
    if let session { lastSession = session }
  }

  // MARK: What happens to the page

  /// A new document replaced the old one.
  func committed() {
    isAway = webView.url.flatMap(ServerOrigin.init) != origin
    isListening = false
    depth = 0
    phase = .shown
    silence?.cancel()
    if isAway { return }
    silence = Task { [weak self] in
      try? await Task.sleep(for: Self.helloTimeout)
      guard !Task.isCancelled, let self else { return }
      isSilent = true
      // It has been up for a while, so the next crash is a first one again.
      isRecovering = false
    }
  }

  func webProcessDied() {
    if isRecovering {
      phase = .crashed
    } else if UIApplication.shared.applicationState == .background {
      // Out of sight the system takes the web process to free memory; a new one would only be taken again.
      loadsOnForeground = true
    } else {
      arrive()
    }
    isRecovering = true
  }
}
