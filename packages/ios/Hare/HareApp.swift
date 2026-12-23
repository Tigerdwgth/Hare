import SwiftUI

@main
struct HareApp: App {
  @State private var page: ServerPage?

  var body: some Scene {
    WindowGroup {
      if let page {
        ServerPageView(page: page) { self.page = nil }
      } else {
        ConnectView { origin in
          let page = ServerPage(origin: origin)
          page.load()
          self.page = page
        }
      }
    }
  }
}
