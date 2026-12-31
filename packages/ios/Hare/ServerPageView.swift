import SwiftUI
import WebKit

/// The relay's page over the whole screen, or why it is not there.
struct ServerPageView: View {
  let page: ServerPage
  let model: AppModel

  var body: some View {
    switch page.phase {
    case .loading, .shown:
      if page.isSilent, saved == nil {
        silent
      } else if let saved, let twin = model.twin {
        sameServer(saved, twin)
      } else {
        webPage
      }
    case .failed(let reason): failed(reason)
    case .moved(let origin): moved(to: origin)
    case .crashed: crashed
    }
  }

  /// The server's record; nil until the page has said hello or the user kept the server anyway.
  private var saved: Server? { model.servers.book[page.server.id] }

  private var server: Server { saved ?? page.server }

  private var webPage: some View {
    VStack(spacing: 0) {
      if page.needsBar { bar.besideWindowButtons() }
      GeometryReader { place in WebViewHost(webView: page.webView, windowButtons: place.windowButtons) }
        .ignoresSafeArea(edges: page.needsBar ? [.horizontal, .bottom] : .all)
    }
    // Behind the bar, up to the top of the screen.
    .background(Color(uiColor: page.appearance?.background ?? .systemBackground))
    .overlay {
      // An address nobody answers on takes a minute to fail, so there is a way out meanwhile.
      if page.phase == .loading {
        VStack(spacing: 24) {
          ProgressView()
          switchServer
        }
      }
    }
  }

  /// The page offers "switch server" only to people who are signed in, and an old relay's page never does.
  private var bar: some View {
    HStack {
      if page.isAway { Button("page.back", action: page.goBack).accessibilityIdentifier("back") }
      Text(verbatim: server.name).lineLimit(1)
      Spacer()
      if page.isSilent { Button("page.retry", action: page.load) }
      switchServer
    }
    .padding(.horizontal)
    .padding(.vertical, 8)
  }

  private var switchServer: some View {
    Button("page.switch", action: model.openServers).accessibilityIdentifier("switch-server")
  }

  private var retry: some View {
    Button("page.retry", action: page.load).buttonStyle(.borderedProminent).accessibilityIdentifier("retry")
  }

  private func failed(_ reason: String) -> some View {
    Notice(title: String(localized: "page.failed \(page.origin.text)"), systemImage: "wifi.exclamationmark") {
      Text(verbatim: reason)
      Text("unreachable.hint")
    } actions: {
      retry
      ForEach(server.others(than: page.origin), id: \.self) { origin in
        Button { model.choose(.init(server: server, origin: origin)) } label: {
          Text(verbatim: String(localized: "server.use \(origin.text)"))
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("entry")
      }
      switchServer
    }
  }

  private func moved(to origin: ServerOrigin) -> some View {
    Notice(title: String(localized: "confirm.title \(origin.text)"), systemImage: "arrow.triangle.turn.up.right.diamond") {
      warnings(about: origin)
    } actions: {
      Button("confirm.action") { model.use(.init(server: server, origin: origin)) }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("confirm")
      switchServer
    }
  }

  func warnings(about origin: ServerOrigin) -> OriginWarnings {
    OriginWarnings(origin: origin, isMoved: true, isSignedIn: (try? model.tickets.read(page.server.id)) != nil)
  }

  /// `server` claims to be `known`. Any server can, so both are shown with all their addresses, and only the user can say
  /// yes.
  private func sameServer(_ server: Server, _ known: Server) -> some View {
    Notice(title: String(localized: "join.title"), systemImage: "server.rack") {
      Text("join.claim")
      addresses(server)
      Text("join.other")
      addresses(known)
      Text("join.hint")
    } actions: {
      Button("join.action") { model.join(server, with: known) }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("join")
      Button("join.keepApart") { model.keepApart(server, from: known) }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("keep-apart")
      switchServer
    }
  }

  private func addresses(_ server: Server) -> some View {
    ForEach(server.origins, id: \.self) { Text(verbatim: $0.text).bold().foregroundStyle(Color.primary) }
  }

  private var crashed: some View {
    Notice(title: String(localized: "page.crashed"), systemImage: "exclamationmark.triangle") {
      Text("page.crashed.hint")
    } actions: {
      retry
      switchServer
    }
  }

  private var silent: some View {
    Notice(title: String(localized: "silent.title \(page.origin.text)"), systemImage: "questionmark.circle") {
      Text("silent.hint")
    } actions: {
      Button("silent.continue") { model.keep(page) }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("keep")
      switchServer
    }
  }
}

/// While another screen is in front the web view is in no window, so the page knows it is hidden.
private struct WebViewHost: UIViewControllerRepresentable {
  let webView: WKWebView
  let windowButtons: CGFloat

  func makeUIViewController(context: Context) -> PageHost { PageHost(webView: webView) }
  func updateUIViewController(_ host: PageHost, context: Context) { host.windowButtons = windowButtons }
}

/// The page keeps clear of what is outside its safe area. The buttons of a window on an iPad are inside, so this takes
/// them out.
private final class PageHost: UIViewController {
  /// How far they reach into the page from its top.
  var windowButtons: CGFloat = 0 { didSet { makeRoom() } }

  private let page = UIViewController()

  init(webView: WKWebView) {
    super.init(nibName: nil, bundle: nil)
    addChild(page)
    fill(view, with: page.view)
    page.didMove(toParent: self)
    fill(page.view, with: webView)
  }

  required init?(coder: NSCoder) { nil }

  private func fill(_ view: UIView, with content: UIView) {
    content.frame = view.bounds
    content.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(content)
  }

  override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    makeRoom()
  }

  private func makeRoom() {
    page.additionalSafeAreaInsets.top = max(0, windowButtons - view.safeAreaInsets.top)
  }
}

private extension GeometryProxy {
  /// How far the buttons that iPadOS puts into the top left corner of a window reach into this view from its top.
  @MainActor var windowButtons: CGFloat {
    // An iPhone has no such buttons; there the corners are those of the screen.
    guard #available(iOS 26, *), UIDevice.current.userInterfaceIdiom == .pad else { return 0 }
    return containerCornerInsets.topLeading.height
  }
}

private extension View {
  @ViewBuilder func besideWindowButtons() -> some View {
    if #available(iOS 26, *) { containerCornerOffset(.leading, sizeToFit: true) } else { self }
  }
}
