import SwiftUI

/// The project's own pages, in the language of the app.
enum Website {
  private static let home = URL(string: String(localized: "about.website"))!
  /// The part of the first page that ends with a running server and its first account.
  static let setup = URL(string: "#quickstart", relativeTo: home)!.absoluteURL
  static let help = home.appending(path: "support.html")
  static let privacy = home.appending(path: "privacy.html")
}

/// The last rows of a form or a list. The App Store wants both links within easy reach.
struct AboutLinks: View {
  var body: some View {
    Section {
      Link("about.help", destination: Website.help).accessibilityIdentifier("help")
      Link("about.privacy", destination: Website.privacy).accessibilityIdentifier("privacy")
    }
  }
}
