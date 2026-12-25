import Foundation
import WebKit

/// Finds out which address answers and where it leads, before a page is opened there.
///
/// It asks with a web view, because App Transport Security lets only web content use plain http. The answer is dropped as
/// soon as its headers are there: nothing of it is shown or run, and nothing is kept.
@MainActor
final class RelayProbe {
  enum Outcome: Equatable {
    /// Where the redirects ended.
    case found(ServerOrigin)
    case unreachable(String)
    case untrustedCertificate
  }

  /// For each address.
  private let patience: Duration

  init(patience: Duration = .seconds(10)) {
    self.patience = patience
  }

  /// Tries `candidates` in order. A server with a bad certificate ends the search: plain http must not follow by itself.
  func find(_ candidates: [ServerOrigin]) async -> Outcome {
    var outcome = Outcome.unreachable("")
    for candidate in candidates {
      outcome = await ask(candidate)
      guard case .unreachable = outcome, !Task.isCancelled else { break }
    }
    return outcome
  }

  private func ask(_ origin: ServerOrigin) async -> Outcome {
    let question = Question()
    let timeout = Task {
      try await Task.sleep(for: patience)
      question.end(.unreachable(String(localized: "add.timeout")))
    }
    defer { timeout.cancel() }
    return await withTaskCancellationHandler {
      await question.ask(origin.page)
    } onCancel: {
      Task { @MainActor in question.end(.unreachable("")) }
    }
  }
}

@MainActor
private final class Question: NSObject, WKNavigationDelegate {
  private let webView: WKWebView
  private var waiting: CheckedContinuation<RelayProbe.Outcome, Never>?

  override init() {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = false
    webView = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    webView.navigationDelegate = self
  }

  func ask(_ page: URL) async -> RelayProbe.Outcome {
    await withCheckedContinuation {
      waiting = $0
      webView.load(URLRequest(url: page))
    }
  }

  func end(_ outcome: RelayProbe.Outcome) {
    waiting?.resume(returning: outcome)
    waiting = nil
    webView.stopLoading()
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
  ) {
    decisionHandler(.cancel)
    let response = navigationResponse.response
    guard let origin = response.url.flatMap(ServerOrigin.init), let status = (response as? HTTPURLResponse)?.statusCode else { return }
    end((200..<300).contains(status) ? .found(origin) : .unreachable("HTTP \(status)"))
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
    end(error.isAboutTheCertificate ? .untrustedCertificate : .unreachable(error.localizedDescription))
  }
}
