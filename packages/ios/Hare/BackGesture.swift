import UIKit

/// A swipe from the left screen edge closes what is open in the page. Without anything to close it belongs to the page.
extension ServerPage: UIGestureRecognizerDelegate {
  /// Less is a touch that slipped.
  private static let shortestSwipe: CGFloat = 40

  func addBackGesture() {
    let swipe = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(swiped))
    swipe.edges = .left
    swipe.delegate = self
    webView.addGestureRecognizer(swipe)
    webView.scrollView.panGestureRecognizer.require(toFail: swipe)
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool { handlesBack }

  /// On the way back to the edge the user has thought better of it.
  @objc private func swiped(_ swipe: UIScreenEdgePanGestureRecognizer) {
    guard swipe.state == .ended, swipe.translation(in: webView).x >= Self.shortestSwipe, swipe.velocity(in: webView).x >= 0 else { return }
    goBack()
  }
}
