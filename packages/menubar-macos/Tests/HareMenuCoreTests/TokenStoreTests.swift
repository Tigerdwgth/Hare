import XCTest
@testable import HareMenuCore

/// 真钥匙串读写（用一次性的 service 名，测完删掉），不 mock Security framework
final class TokenStoreTests: XCTestCase {
  func testSaveLoadOverwriteDelete() throws {
    let store = TokenStore(service: "com.hare.menubar.test-\(UUID().uuidString)", account: "http://127.0.0.1:1/")
    defer { try? store.delete() }
    XCTAssertNil(try store.load())
    try store.save(AuthSession(token: "t1", username: "admin"))
    XCTAssertEqual(try store.load(), AuthSession(token: "t1", username: "admin"))
    try store.save(AuthSession(token: "t2", username: "admin"))   // 续期覆盖，不新增
    XCTAssertEqual(try store.load()?.token, "t2")
    try store.delete()
    XCTAssertNil(try store.load())
    try store.delete()   // 删两次不报错
  }
}
