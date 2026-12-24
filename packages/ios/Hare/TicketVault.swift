import Foundation
import HareTicketStore
import Security

/// The sign-in of each server, in the Keychain of this device only and never anywhere else.
struct TicketVault {
  let service: String

  init(service: String = "\(Bundle.main.bundleIdentifier!).ticket") {
    self.service = service
  }

  func read(_ server: UUID) throws -> AuthSession? { try store(server).load() }

  func save(_ ticket: AuthSession, for server: UUID) throws { try store(server).save(ticket) }

  /// Deletes the ticket only when it is still `token`: a newer sign-in stays.
  func clear(_ token: String, of server: UUID) throws {
    if try read(server)?.token == token { try forget(server) }
  }

  func forget(_ server: UUID) throws { try store(server).delete() }

  /// Keychain items outlive the app: after it was deleted and installed again, the old ones belong to no server.
  func forgetAll(except servers: Set<UUID>) throws {
    let kept = Set(servers.map(\.uuidString))
    for account in try accounts() where !kept.contains(account) { try store(account).delete() }
  }

  private func accounts() throws -> [String] {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecReturnAttributes as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess, let items = found as? [[String: Any]] else { throw TokenStore.StoreError.keychain(status) }
    return items.compactMap { $0[kSecAttrAccount as String] as? String }
  }

  private func store(_ server: UUID) -> TokenStore { store(server.uuidString) }

  private func store(_ account: String) -> TokenStore {
    TokenStore(service: service, account: account, label: "Hare", access: .afterFirstUnlockThisDeviceOnly)
  }
}

extension TokenStore.StoreError: @retroactive LocalizedError {
  public var errorDescription: String? {
    switch self {
    case .keychain(let status): String(localized: "problem.keychain \(Int(status))")
    }
  }
}
