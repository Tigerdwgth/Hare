import SwiftUI

struct RootView: View {
  @Bindable var model: AppModel
  let setStyle: (UIUserInterfaceStyle) -> Void

  var body: some View {
    screen
    .onChange(of: style, initial: true) { setStyle(style) }
    .alert("confirm.title \(model.risky?.origin.text ?? "")", isPresented: isPresent($model.risky), presenting: model.risky) { choice in
      Button("confirm.action") { model.use(choice) }
      Button("dialog.cancel", role: .cancel) {}
    } message: { choice in
      Text(verbatim: String(localized: "origin.plain \(choice.origin.text)"))
    }
    .alert("problem.title", isPresented: isPresent($model.problem), presenting: model.problem) { _ in
      Button("dialog.ok") {}
    } message: { Text(verbatim: $0) }
  }

  @ViewBuilder
  private var screen: some View {
    switch model.screen {
    case .page:
      if let page = model.page { ServerPageView(page: page, model: model).id(ObjectIdentifier(page)) }
    case .servers: ServersView(model: model)
    case .add: AddServerView(adding: model.adding, isShareWaiting: model.isShareWaiting, cancel: leaveAdding)
    }
  }

  private var leaveAdding: (() -> Void)? {
    if model.page == nil, model.servers.book.servers.isEmpty { return nil }
    return { model.leaveAdding() }
  }

  /// The page has its own theme, apart from the phone's. The status bar, the keyboard and the app's bar follow it.
  private var style: UIUserInterfaceStyle {
    guard model.screen == .page, let page = model.page, page.phase == .shown else { return .unspecified }
    return switch page.appearance?.theme {
    case .light: .light
    case .dark: .dark
    case nil: .unspecified
    }
  }
}

/// Whether there is a value; "no" takes it away.
@MainActor
func isPresent<Value: Sendable>(_ value: Binding<Value?>) -> Binding<Bool> {
  Binding { value.wrappedValue != nil } set: { if !$0 { value.wrappedValue = nil } }
}

/// A message in the middle of the screen, with what the user can do about it below.
struct Notice<Details: View, Actions: View>: View {
  let title: String
  let systemImage: String
  @ViewBuilder let details: Details
  @ViewBuilder let actions: Actions

  var body: some View {
    // On a phone on its side, or with large text, it may need more than the screen.
    ViewThatFits(in: .vertical) {
      content
      ScrollView { content }
    }
  }

  private var content: some View {
    ContentUnavailableView {
      Label { Text(verbatim: title) } icon: { Image(systemName: systemImage) }
    } description: {
      details
    } actions: {
      actions
    }
  }
}

/// Why the app asks before it uses an address.
struct OriginWarnings: View {
  let origin: ServerOrigin
  let isMoved: Bool
  /// The app holds a sign-in for this server and gives it to the page at `origin`.
  var isSignedIn = false

  var texts: [String] {
    var texts: [String] = []
    if isMoved { texts.append(isSignedIn ? String(localized: "origin.moved.signedIn \(origin.text)") : String(localized: "origin.moved \(origin.text)")) }
    if origin.isReadableOnTheWay { texts.append(String(localized: "origin.plain \(origin.text)")) }
    return texts
  }

  var body: some View {
    // Verbatim: Text would turn the address into a link.
    ForEach(texts, id: \.self) { Text(verbatim: $0) }
  }
}
