import SwiftUI

/// The relay's page over the whole screen, or why it could not be opened.
struct ServerPageView: View {
  let page: ServerPage
  let changeServer: () -> Void

  var body: some View {
    switch page.phase {
    case .loading, .shown:
      WebViewHost(webView: page.webView)
        .ignoresSafeArea()
        .overlay {
          if page.phase == .loading { ProgressView() }
        }
    case .failed(let reason):
      ContentUnavailableView {
        Label("page.failed \(page.origin.text)", systemImage: "wifi.exclamationmark")
      } description: {
        Text(verbatim: reason)
        Text("page.failed.hint")
      } actions: {
        Button("page.retry") { page.load() }
          .buttonStyle(.borderedProminent)
        Button("page.change", action: changeServer)
      }
    }
  }
}
