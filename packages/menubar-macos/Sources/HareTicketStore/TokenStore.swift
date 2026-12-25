import Foundation
import Security

/// 登录票存系统钥匙串（generic password），菜单栏和 iOS app 共用。只存 relay 签的 JWT 与用户名，从不存密码。
/// 同一个 service 下按 account 区分服务器，互不覆盖。
public struct TokenStore: Sendable {
  /// 什么时候读得到
  public enum Access: Sendable {
    /// 开机后解锁过一次
    case afterFirstUnlock
    /// 同上，而且不跟着备份或 iCloud 去别的设备
    case afterFirstUnlockThisDeviceOnly

    var attribute: CFString {
      switch self {
      case .afterFirstUnlock: kSecAttrAccessibleAfterFirstUnlock
      case .afterFirstUnlockThisDeviceOnly: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      }
    }
  }

  public enum StoreError: Error, Equatable {
    case keychain(OSStatus)
  }

  public let service: String
  public let account: String
  /// 钥匙串里显示的名字
  public let label: String
  public let access: Access

  public init(service: String, account: String, label: String, access: Access) {
    self.service = service
    self.account = account
    self.label = label
    self.access = access
  }

  private var baseQuery: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: service,
     kSecAttrAccount as String: account]
  }

  public func load() throws -> AuthSession? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var out: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &out)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = out as? Data else { throw StoreError.keychain(status) }
    // 内容不是我们写的格式（被手工改过）就当没登录，下一次登录会覆盖它
    return try? JSONDecoder().decode(AuthSession.self, from: data)
  }

  public func save(_ auth: AuthSession) throws {
    let data = try JSONEncoder().encode(auth)
    let update = SecItemUpdate(baseQuery as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if update == errSecSuccess { return }
    guard update == errSecItemNotFound else { throw StoreError.keychain(update) }
    var add = baseQuery
    add[kSecValueData as String] = data
    add[kSecAttrLabel as String] = label
    add[kSecAttrAccessible as String] = access.attribute
    let status = SecItemAdd(add as CFDictionary, nil)
    guard status == errSecSuccess else { throw StoreError.keychain(status) }
  }

  public func delete() throws {
    let status = SecItemDelete(baseQuery as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw StoreError.keychain(status) }
  }
}
