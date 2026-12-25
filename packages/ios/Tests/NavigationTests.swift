import XCTest
@testable import Hare

final class NavigationTests: XCTestCase {
  private let bound = ServerOrigin(address: "http://100.64.0.10:3000")!

  private func route(_ address: String, arriving: Bool = false) -> Route {
    Navigation.route(to: URL(string: address)!, bound: bound, arriving: arriving)
  }

  private func assertAll(_ route: Route, _ addresses: [String], line: UInt = #line) {
    for address in addresses { XCTAssertEqual(self.route(address), route, address, line: line) }
  }

  func testThePhonePageAndFeishusSignInStay() {
    assertAll(.stay, [
      "http://100.64.0.10:3000/m", "http://100.64.0.10:3000/m?open=workbox%3A%3Anotes", "http://100.64.0.10:3000/m/", "http://100.64.0.10:3000/m/x",
      "http://100.64.0.10:3000/api/feishu/callback?code=x&state=y",
      "https://accounts.feishu.cn/open-apis/authen/v1/authorize?x=1", "https://feishu.cn/", "https://open.larksuite.com/x",
    ])
  }

  func testTheDesktopPageBecomesThePhonePage() {
    XCTAssertEqual(route("http://100.64.0.10:3000/?feishu=sync_denied"), .load(URL(string: "http://100.64.0.10:3000/m?feishu=sync_denied")!))
    XCTAssertEqual(route("http://100.64.0.10:3000/"), .load(URL(string: "http://100.64.0.10:3000/m")!))
  }

  func testEverythingElseOpensOutside() {
    assertAll(.outside, [
      "http://100.64.0.10:3000/preview/token/index.html", "http://100.64.0.10:3000/api/feishu", "http://100.64.0.10:3000/mx",
      "http://100.64.0.10:3000/m/../preview/x", "https://100.64.0.10:3000/m", "http://100.64.0.10/m", "http://workbox:3000/m",
      "https://example.com/", "http://accounts.feishu.cn/", "https://feishu.cn.example.com/", "https://notfeishu.cn/",
      "mailto:alice@example.com", "tel:+15550100",
    ])
  }

  func testAddressesThatReachIntoAppsAreRefused() {
    assertAll(.refuse, ["javascript:alert(1)", "file:///etc/hosts", "data:text/html,x", "blob:http://100.64.0.10:3000/x", "hare://add?url=x", "itms-apps://x", "about:blank"])
  }

  func testAServerThatAnswersFromAnotherAddressAsksFirst() {
    XCTAssertEqual(route("https://hare.example.com/m", arriving: true), .moved(ServerOrigin(address: "https://hare.example.com")!))
    XCTAssertEqual(route("https://accounts.feishu.cn/x", arriving: true), .moved(ServerOrigin(address: "https://accounts.feishu.cn")!))
    // Another server may send /m to its front page. Sending it back would never end.
    XCTAssertEqual(route("http://100.64.0.10:3000/", arriving: true), .stay)
  }

  func testOnlyLinksForTheBrowserMailAndPhoneLeaveTheApp() {
    for address in ["https://example.com", "HTTP://example.com", "mailto:a@example.com", "tel:1"] { XCTAssertTrue(Navigation.opensOutside(URL(string: address)!), address) }
    for address in ["javascript:1", "file:///x", "data:text/html,x", "sms:1", "x"] { XCTAssertFalse(Navigation.opensOutside(URL(string: address)!), address) }
  }
}
