import XCTest
@testable import Hare

/// The app against the shared examples in packages/mobile-contract/bridge-v1.json.
@MainActor
final class PageBridgeContractTests: XCTestCase {
  /// Messages the app answers so far. Every other one gets `unsupported`.
  private let supported: Set<String> = ["hello"]

  func testAnswersEveryPageMessageByTheContract() throws {
    let contract = try object(Data(contentsOf: XCTUnwrap(Bundle(for: Self.self).url(forResource: "bridge-v1", withExtension: "json"))))
    XCTAssertEqual(contract["name"] as? String, PageBridge.name)
    XCTAssertEqual(contract["version"] as? Int, PageBridge.version)
    let messages = try XCTUnwrap(contract["pageToApp"] as? [String: [String: Any]])
    XCTAssertTrue(supported.isSubset(of: messages.keys))
    for (type, message) in messages {
      let example = try XCTUnwrap(message["example"] as? [String: [String: Any]])
      let request = try XCTUnwrap(example["request"])
      let reply = try answer(request)
      XCTAssertEqual(reply["v"] as? Int, 1, type)
      XCTAssertEqual(reply["id"] as? String, request["id"] as? String, type)
      if supported.contains(type) {
        XCTAssertEqual(reply["ok"] as? Bool, true, type)
        let result = try XCTUnwrap(reply["result"] as? [String: Any])
        let expected = try XCTUnwrap(example["reply"]?["result"] as? [String: Any])
        XCTAssertEqual(Set(result.keys), Set(expected.keys), type)
      } else {
        XCTAssertEqual(reply["ok"] as? Bool, false, type)
        XCTAssertEqual(reply["error"] as? [String: String], ["code": "unsupported"], type)
      }
    }
    let failure = try XCTUnwrap(contract["failure"] as? [String: [String: Any]])
    XCTAssertEqual(try answer(XCTUnwrap(failure["request"])) as NSDictionary, try XCTUnwrap(failure["reply"]) as NSDictionary)
  }

  func testHelloDescribesThisApp() throws {
    let reply = try answer(["v": 1, "id": "a", "type": "hello", "payload": ["api": 1, "capabilities": [String]()]])
    let result = try XCTUnwrap(reply["result"] as? [String: Any])
    XCTAssertEqual(result["api"] as? Int, 1)
    XCTAssertEqual(result["platform"] as? String, "ios")
    XCTAssertEqual(result["appVersion"] as? String, Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
    XCTAssertTrue(result["ticket"] is NSNull)
  }

  func testTextThatIsNotARequestGetsNoAnswer() {
    for text in ["", "hello", "[]", #"{"v":2,"id":"1","type":"hello"}"#, #"{"v":1,"type":"hello"}"#] {
      XCTAssertNil(PageBridge.answer(text), text)
    }
  }

  private func answer(_ request: [String: Any]) throws -> [String: Any] {
    let text = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
    return try object(Data(XCTUnwrap(PageBridge.answer(text)).utf8))
  }

  private func object(_ data: Data) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }
}
