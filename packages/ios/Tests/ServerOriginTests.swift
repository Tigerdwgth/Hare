import XCTest
@testable import Hare

final class ServerOriginTests: XCTestCase {
  func testAddressesPeopleType() {
    let cases = [
      "https://hare.example.com": "https://hare.example.com",
      "https://hare.example.com:443/": "https://hare.example.com",
      "  HTTP://Workbox:3000/m?open=a#b \n": "http://workbox:3000",
      "http://100.64.0.10:3000/m": "http://100.64.0.10:3000",
      "http://192.0.2.7:80": "http://192.0.2.7",
      "http://[fd7a:115c:a1e0::1]:3000": "http://[fd7a:115c:a1e0::1]:3000",
    ]
    for (typed, origin) in cases {
      XCTAssertEqual(ServerOrigin(address: typed)?.text, origin, typed)
    }
    XCTAssertEqual(ServerOrigin(address: "http://workbox:3000/preview/x")?.page.absoluteString, "http://workbox:3000/m")
  }

  /// The right side is what `location.origin` says in WebKit for the address on the left.
  func testIPAddressesAreWrittenTheWayWebKitDoes() {
    let cases = [
      "[0:0:0:0:0:0:0:1]": "[::1]",
      "[0::1]": "[::1]",
      "[FD7A:115C:A1E0::0001]": "[fd7a:115c:a1e0::1]",
      "[::]": "[::]",
      "[1:0:0:2:0:0:0:3]": "[1:0:0:2::3]",
      "[1:0:0:2:3:0:0:4]": "[1::2:3:0:0:4]",
      "[1:0:2:3:4:5:6:7]": "[1:0:2:3:4:5:6:7]",
      "[1:2:3:4:5:6:0:0]": "[1:2:3:4:5:6::]",
      "[::ffff:192.0.2.7]": "[::ffff:c000:207]",
      "192.0.2.07": "192.0.2.7",
      "192.0.2.7.": "192.0.2.7",
      "127.1": "127.0.0.1",
    ]
    for (typed, host) in cases {
      let origin = ServerOrigin(address: "http://\(typed):3000")
      XCTAssertEqual(origin?.text, "http://\(host):3000", typed)
      XCTAssertEqual(origin, ServerOrigin(address: "http://\(host):3000"), typed)
    }
  }

  func testRejectsWhatIsNotAServerAddress() {
    for typed in ["", "workbox", "workbox:3000", "ftp://workbox", "http://", "javascript:alert(1)", "http://alice:secret@workbox", "http://work box", "http://[1::2::3]", "http://[fe80::1%25en0]", "http://workbox:99999", "http://workbox:0"] {
      XCTAssertNil(ServerOrigin(address: typed), typed)
    }
  }

  func testSchemeHostAndPortAllCount() {
    let origin = ServerOrigin(address: "https://hare.example.com")
    XCTAssertEqual(origin, ServerOrigin(address: "https://HARE.example.com:443"))
    XCTAssertNotEqual(origin, ServerOrigin(address: "http://hare.example.com:443"))
    XCTAssertNotEqual(origin, ServerOrigin(address: "https://hare.example.com:8443"))
    XCTAssertNotEqual(origin, ServerOrigin(address: "https://hare.example.com.example.org"))
  }

  func testPlainHttpIsReadableOnTheWayOutsideATailnet() {
    for address in [
      "https://hare.example.com", "http://100.64.0.10:3000", "http://100.127.255.255", "http://[fd7a:115c:a1e0::1]:3000", "http://workbox.example.ts.net",
    ] { XCTAssertEqual(ServerOrigin(address: address)?.isReadableOnTheWay, false, address) }
    for address in [
      "http://hare.example.com", "http://workbox:3000", "http://192.0.2.7", "http://127.0.0.1", "http://100.63.255.255", "http://100.128.0.1",
      "http://[fd7a:115c:a1e1::1]", "http://100.64.0.10.example.com", "http://ts.net.example.com",
      // Octal: WebKit connects to 100.52.0.1.
      "http://100.064.0.1",
    ] { XCTAssertEqual(ServerOrigin(address: address)?.isReadableOnTheWay, true, address) }
  }

  func testNamesLeaveTheSchemeOut() {
    XCTAssertEqual(ServerOrigin(address: "http://100.64.0.10:3000/m")?.name, "100.64.0.10:3000")
    XCTAssertEqual(ServerOrigin(address: "http://[fd7a:115c:a1e0::1]")?.name, "[fd7a:115c:a1e0::1]")
  }
}
