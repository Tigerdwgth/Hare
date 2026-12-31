import Observation

/// Adding a server: an address typed, scanned or taken from a link, then a look at who answers, then the user's word.
@MainActor
@Observable
final class AddServer {
  enum Step: Equatable {
    case typing
    /// What was typed is not an address.
    case invalid
    /// The code or link does not hold an address.
    case noAddress
    case cameraNotAllowed
    /// Not on this device, or Screen Time or a device profile forbids it: there is nothing to turn on in Settings.
    case cameraNotAvailable
    case trying
    /// Asks before it goes on: the address leads to another one, or others can read what is sent there.
    case confirm(ServerOrigin, isMoved: Bool)
    case failed(RelayProbe.Outcome)
  }

  private(set) var address = ""
  private(set) var step = Step.typing

  /// The user has agreed to this address before.
  private let isKnown: @MainActor (ServerOrigin) -> Bool
  private let connect: @MainActor (ServerOrigin) -> Void
  private let probe = RelayProbe()
  @ObservationIgnored private var trying: Task<Void, Never>?

  init(isKnown: @escaping @MainActor (ServerOrigin) -> Bool, connect: @escaping @MainActor (ServerOrigin) -> Void) {
    self.isKnown = isKnown
    self.connect = connect
  }

  func type(_ text: String) {
    // SwiftUI also writes the text back when nothing was typed, which must not take a message away.
    guard text != address else { return }
    address = text
    step = .typing
  }

  /// Fills in what a code or link holds. Nothing is opened before the user taps Connect.
  func fill(_ text: String?) {
    cancel()
    if let text { address = text } else { step = .noAddress }
  }

  func cameraNotAllowed() {
    step = .cameraNotAllowed
  }

  func cameraNotAvailable() {
    step = .cameraNotAvailable
  }

  func submit() {
    let candidates = AddressInput.candidates(address)
    if candidates.isEmpty {
      step = .invalid
      return
    }
    step = .trying
    trying?.cancel()
    trying = Task {
      let outcome = await probe.find(candidates)
      if Task.isCancelled { return }
      guard case .found(let origin) = outcome else {
        step = .failed(outcome)
        return
      }
      let isMoved = !candidates.contains(origin)
      if isMoved || origin.isReadableOnTheWay, !isKnown(origin) {
        step = .confirm(origin, isMoved: isMoved)
      } else {
        accept(origin)
      }
    }
  }

  func accept(_ origin: ServerOrigin) {
    address = ""
    step = .typing
    connect(origin)
  }

  /// Back to the form, with the address still in it.
  func cancel() {
    trying?.cancel()
    step = .typing
  }
}
