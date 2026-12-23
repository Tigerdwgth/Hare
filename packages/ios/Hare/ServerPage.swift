import Observation
import SwiftUI
import WebKit

/// The phone page of one relay in a web view, with the bridge bound to that relay's origin.
@MainActor
@Observable
final class ServerPage: NSObject, WKNavigationDelegate {
  enum Phase: Equatable {
    case loading
    case shown
    case failed(String)
  }

  let origin: ServerOrigin
  let webView: WKWebView
  private(set) var phase = Phase.loading

  init(origin: ServerOrigin) {
    self.origin = origin
    let configuration = WKWebViewConfiguration()
    configuration.userContentController.addScriptMessageHandler(PageBridge(origin: origin), contentWorld: .page, name: PageBridge.name)
    webView = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    webView.navigationDelegate = self
    // The page lays itself out to the screen edges with env(safe-area-inset-*).
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    #if DEBUG
    webView.isInspectable = true
    #endif
  }

  func load() {
    phase = .loading
    webView.load(URLRequest(url: origin.page))
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    phase = .shown
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
    // A newer navigation replaced this one.
    if (error as NSError).domain == NSURLErrorDomain, (error as NSError).code == NSURLErrorCancelled { return }
    phase = .failed(error.localizedDescription)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    load()
  }
}

struct WebViewHost: UIViewRepresentable {
  let webView: WKWebView

  func makeUIView(context: Context) -> WKWebView { webView }
  func updateUIView(_ uiView: WKWebView, context: Context) {}
}
