import SwiftUI
import UIKit

/// Puts what the user shares into the inbox and says so. It has no sign-in and talks to no server: picking a session
/// happens in the app, which iOS does not let a share extension open.
final class ShareViewController: UIViewController {
  private let progress = SavingProgress()
  private var saving: Task<Void, Never>?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let screen = UIHostingController(rootView: SavingView(progress: progress, close: { [weak self] in self?.close() }))
    addChild(screen)
    screen.view.frame = view.bounds
    screen.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(screen.view)
    screen.didMove(toParent: self)
    saving = Task { await save() }
  }

  private func save() async {
    do {
      guard let inbox = ShareGroup.inbox else { return progress.state = .failed(String(localized: "share.noGroup")) }
      let items = extensionContext!.inputItems as! [NSExtensionItem]
      _ = try await inbox.add(items.flatMap { $0.attachments ?? [] })
      ShareGroup.tellTheApp()
      progress.state = .saved
    } catch ShareError.nothing {
      progress.state = .failed(String(localized: "share.nothing"))
    } catch ShareError.tooLarge {
      progress.state = .failed(String(localized: "share.tooLarge \(ShareInbox.mostInOneShare / 1024 / 1024)"))
    } catch {
      progress.state = .failed(error.localizedDescription)
    }
  }

  private func close() {
    saving?.cancel()
    if progress.state == .saved {
      extensionContext!.completeRequest(returningItems: nil)
    } else {
      extensionContext!.cancelRequest(withError: CocoaError(.userCancelled))
    }
  }
}

@MainActor
@Observable
final class SavingProgress {
  enum State: Equatable {
    case saving, saved
    case failed(String)
  }

  var state = State.saving
}

struct SavingView: View {
  let progress: SavingProgress
  let close: () -> Void

  var body: some View {
    // On a phone on its side, or with large text, it may need more than the screen.
    ViewThatFits(in: .vertical) {
      content
      ScrollView { content }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  @ViewBuilder
  private var content: some View {
    switch progress.state {
    case .saving:
      VStack(spacing: 24) {
        ProgressView { Text("share.saving") }
        Button("share.cancel", role: .cancel, action: close)
      }
    case .saved: notice("share.saved", systemImage: "checkmark.circle", details: String(localized: "share.saved.hint"))
    case .failed(let reason): notice("share.failed", systemImage: "exclamationmark.triangle", details: reason)
    }
  }

  private func notice(_ title: LocalizedStringKey, systemImage: String, details: String) -> some View {
    ContentUnavailableView {
      Label(title, systemImage: systemImage)
    } description: {
      Text(verbatim: details)
    } actions: {
      Button("share.close", action: close).buttonStyle(.borderedProminent).accessibilityIdentifier("share-close")
    }
  }
}
