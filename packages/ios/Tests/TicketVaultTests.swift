import HareTicketStore
import XCTest
@testable import Hare

/// Against the real Keychain, under a service name of its own.
final class TicketVaultTests: XCTestCase {
  private let vault = TicketVault(service: "test-\(UUID().uuidString)")
  private let (home, work) = (UUID(), UUID())

  override func tearDown() async throws {
    try vault.forgetAll(except: [])
  }

  func testEachServerHasItsOwnTicketAndANewerOneReplacesIt() throws {
    XCTAssertNil(try vault.read(home))
    try vault.save(AuthSession(token: "one", username: "alice"), for: home)
    try vault.save(AuthSession(token: "two", username: "bob"), for: work)
    try vault.save(AuthSession(token: "three", username: "alice"), for: home)
    XCTAssertEqual(try vault.read(home), AuthSession(token: "three", username: "alice"))
    XCTAssertEqual(try vault.read(work), AuthSession(token: "two", username: "bob"))
  }

  /// The page may sign out while a renewed ticket is on its way, and then names both, one or none of them.
  func testClearingDeletesOnlyTheTicketItNames() throws {
    try vault.save(AuthSession(token: "old", username: "alice"), for: home)
    try vault.save(AuthSession(token: "renewed", username: "alice"), for: home)
    try vault.clear("old", of: home)
    XCTAssertEqual(try vault.read(home)?.token, "renewed")
    try vault.clear("renewed", of: home)
    XCTAssertNil(try vault.read(home))
    try vault.clear("renewed", of: home)
  }

  func testTicketsWithoutAServerAreForgotten() throws {
    try vault.save(AuthSession(token: "one", username: "alice"), for: home)
    try vault.save(AuthSession(token: "two", username: "bob"), for: work)
    try vault.forgetAll(except: [home])
    XCTAssertEqual(try vault.read(home)?.token, "one")
    XCTAssertNil(try vault.read(work))
  }

  /// Neither a backup nor iCloud takes the ticket to another device.
  func testTheTicketStaysOnThisDevice() throws {
    try vault.save(AuthSession(token: "one", username: "alice"), for: home)
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: vault.service,
      kSecReturnAttributes as String: true,
    ]
    var found: CFTypeRef?
    XCTAssertEqual(SecItemCopyMatching(query as CFDictionary, &found), errSecSuccess)
    let item = try XCTUnwrap(found as? [String: Any])
    XCTAssertEqual(item[kSecAttrAccessible as String] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    // An App Group also is a place in the Keychain, one the share extension could read.
    XCTAssertNotEqual(item[kSecAttrAccessGroup as String] as? String, ShareGroup.name)
    XCTAssertNotNil(item[kSecAttrAccessGroup as String])
    XCTAssertEqual(item[kSecAttrSynchronizable as String] as? Bool ?? false, false)
  }
}
