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

  /// An app screen does not zoom. Without this, WebKit magnifies the page to its limit of 5 when the user name field
  /// takes focus right after the language choice (seen on iOS 26.5).
  private static let fixedScale = WKUserScript(
    source: "document.querySelector('meta[name=viewport]')?.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover')",
    injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient)

  init(origin: ServerOrigin) {
    self.origin = origin
    let configuration = WKWebViewConfiguration()
    configuration.userContentController.addScriptMessageHandler(PageBridge(origin: origin), contentWorld: .page, name: PageBridge.name)
    configuration.userContentController.addUserScript(Self.fixedScale)
    webView = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    webView.navigationDelegate = self
    webView.uiDelegate = self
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
