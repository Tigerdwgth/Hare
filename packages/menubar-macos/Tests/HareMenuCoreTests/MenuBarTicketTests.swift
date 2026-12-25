import XCTest
import HareTicketStore
@testable import HareMenuCore

/// 装好的菜单栏按这几项找它的登录票，变了就等于把人登出。
final class MenuBarTicketTests: XCTestCase {
  func testTheTicketStaysWhereItWas() {
    let store = TokenStore.menuBar(account: "http://127.0.0.1:3000/")
    XCTAssertEqual(store.service, "com.hare.menubar")
    XCTAssertEqual(store.account, "http://127.0.0.1:3000/")
    XCTAssertEqual(store.access, .afterFirstUnlock)
  }

  func testAKeychainProblemIsExplained() {
    let error: any Error = TokenStore.StoreError.keychain(-25308)
    XCTAssertEqual(error.localizedDescription, MenuText.get("error.keychain", -25308))
  }
}
