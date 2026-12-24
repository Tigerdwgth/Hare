import Network

/// Calls `changed` each time the phone gets another way to the internet: Wi-Fi, mobile data, a VPN.
@MainActor
final class NetworkWatch {
  private let monitor = NWPathMonitor()
  private let changed: @MainActor () -> Void
  /// The system starts by reporting the network that is already there.
  private var hasStarted = false

  init(changed: @escaping @MainActor () -> Void) {
    self.changed = changed
    monitor.pathUpdateHandler = { [weak self] path in
      let isConnected = path.status == .satisfied
      MainActor.assumeIsolated { self?.updated(isConnected) }
    }
    monitor.start(queue: .main)
  }

  deinit {
    monitor.cancel()
  }

  private func updated(_ isConnected: Bool) {
    defer { hasStarted = true }
    if hasStarted, isConnected { changed() }
  }
}
