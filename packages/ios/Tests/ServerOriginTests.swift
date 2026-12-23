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

  func testRejectsWhatIsNotAServerAddress() {
    for typed in ["", "workbox", "workbox:3000", "ftp://workbox", "http://", "javascript:alert(1)", "http://alice:secret@workbox", "http://work box"] {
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
}
