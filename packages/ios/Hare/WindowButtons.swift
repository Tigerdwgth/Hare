import SwiftUI

/// iPadOS 26 draws the close, minimise and full-screen buttons of a window on top of the app, in its leading corner. A
/// control or a hint that belongs at the top must move out of their way.
extension View {
  @ViewBuilder func besideWindowButtons() -> some View {
    if #available(iOS 26, *) { containerCornerOffset(.leading, sizeToFit: true) } else { self }
  }
}
