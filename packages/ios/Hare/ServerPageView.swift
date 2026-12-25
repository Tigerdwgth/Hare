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
      if page.needsBar { bar }
      WebViewHost(webView: page.webView)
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
private struct WebViewHost: UIViewRepresentable {
  let webView: WKWebView

  func makeUIView(context: Context) -> WKWebView { webView }
  func updateUIView(_ uiView: WKWebView, context: Context) {}
}
