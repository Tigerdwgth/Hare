import XCTest

final class LocalizationTests: XCTestCase {
  func testInterfaceIsInEnglishAndChinese() throws {
    let expected = ["en": "Connect to your server", "zh-Hans": "连接服务器"]
    for (language, title) in expected {
      let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"), language)
      XCTAssertEqual(Bundle(path: path)?.localizedString(forKey: "connect.title", value: nil, table: nil), title)
    }
  }
}
