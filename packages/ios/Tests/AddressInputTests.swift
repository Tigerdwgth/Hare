import XCTest
@testable import Hare

final class AddressInputTests: XCTestCase {
  private func candidates(_ text: String) -> [String] { AddressInput.candidates(text).map(\.text) }

  func testWithoutASchemeHttpsComesFirst() {
    XCTAssertEqual(candidates(" workbox:3000/m "), ["https://workbox:3000", "http://workbox:3000"])
    XCTAssertEqual(candidates("hare.example.com"), ["https://hare.example.com", "http://hare.example.com"])
    XCTAssertEqual(candidates("[fd7a:115c:a1e0::1]:3000"), ["https://[fd7a:115c:a1e0::1]:3000", "http://[fd7a:115c:a1e0::1]:3000"])
  }

  func testAWrittenSchemeIsTheOnlyOneTried() {
    XCTAssertEqual(candidates("https://hare.example.com/m"), ["https://hare.example.com"])
    XCTAssertEqual(candidates("http://hare.example.com"), ["http://hare.example.com"])
  }

  func testWhatIsNotAnAddressIsNotTried() {
    for text in ["", "   ", "ftp://workbox", "javascript:alert(1)", "alice@example.com", "https://alice:secret@workbox", "work box", "https://", "workbox:99999"] {
      XCTAssertEqual(candidates(text), [], text)
    }
  }

  func testCodesHoldTheAddressOfAPageOrALink() {
    XCTAssertEqual(AddressInput.fromCode("https://hare.example.com/m"), "https://hare.example.com")
    XCTAssertEqual(AddressInput.fromCode("hare://add?url=http%3A%2F%2F100.64.0.10%3A3000%2Fm"), "http://100.64.0.10:3000")
    for code in ["hello", "WIFI:S:home;T:WPA;P:secret;;", "mailto:alice@example.com", "hare://open?server=x", "hare:add"] {
      XCTAssertNil(AddressInput.fromCode(code), code)
    }
  }

  func testLinksShowTheWholeHostAndNothingAfterIt() {
    let cases = [
      "hare://add?url=https%3A%2F%2Fhare.example.com%2Fm%3Fopen%3Da": "https://hare.example.com",
      "hare://add?url=https://hare.example.com/m": "https://hare.example.com",
      "hare://add/?url=workbox:3000": "workbox:3000",
      "hare://add?url=laptop-a.example.com%2Fhare.example.com": "laptop-a.example.com",
      "hare://add?url=laptop-a.example.com%23hare.example.com": "laptop-a.example.com",
      "hare://add?url=laptop-a.example.com%3Fhare.example.com": "laptop-a.example.com",
      "hare://add?url=%20laptop-a.example.com:3000/hare.example.com": "laptop-a.example.com:3000",
      "hare://add?url=[fd7a:115c:a1e0::1]:3000/m": "[fd7a:115c:a1e0::1]:3000",
    ]
    for (link, address) in cases { XCTAssertEqual(AddressInput.fromLink(link), address, link) }
    for link in [
      "hare://add", "hare://add?url=", "hare://add?url=javascript:alert(1)", "hare://add?url=https://alice:secret@workbox",
      "hare://open?url=https://hare.example.com", "https://add?url=https://hare.example.com",
    ] { XCTAssertNil(AddressInput.fromLink(link), link) }
  }
}
