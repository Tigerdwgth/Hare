import Foundation
import Security

/// 登录票存 macOS 钥匙串（generic password）。只存 relay 签的 JWT 与用户名，从不存密码。
///  service = `com.hare.menubar`，account = Dashboard 地址（换服务器互不覆盖）。
public struct TokenStore: Sendable {
  public static let defaultService = "com.hare.menubar"

  public var service: String
  public var account: String

  public init(service: String = TokenStore.defaultService, account: String) {
    self.service = service
    self.account = account
  }

  public enum StoreError: Error, CustomStringConvertible {
    case keychain(OSStatus)

    public var description: String {
      switch self {
      case .keychain(let s):
        let msg = SecCopyErrorMessageString(s, nil) as String? ?? "未知错误"
        return "钥匙串操作失败（\(s)）：\(msg)"
      }
    }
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
    add[kSecAttrLabel as String] = "Hare 菜单栏登录票"
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    let status = SecItemAdd(add as CFDictionary, nil)
    guard status == errSecSuccess else { throw StoreError.keychain(status) }
  }

  public func delete() throws {
    let status = SecItemDelete(baseQuery as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw StoreError.keychain(status) }
  }
}
