import XCTest

final class LocalizationTests: XCTestCase {
  func testInterfaceIsInEnglishAndChinese() throws {
    try assertText("connect.title", ["en": "Connect to your server", "zh-Hans": "连接服务器"])
  }

  /// iOS refuses the camera to an app that does not say what it is for, and may end the app.
  func testTheCameraPurposeIsInEnglishAndChinese() throws {
    let key = "NSCameraUsageDescription"
    XCTAssertNotNil(Bundle.main.infoDictionary?[key])
    try assertText(key, table: "InfoPlist", ["en": "Take a photo to send to a session.", "zh-Hans": "拍照并发到会话里。"])
  }

  private func assertText(_ key: String, table: String? = nil, _ expected: [String: String]) throws {
    for (language, text) in expected {
      let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"), language)
      XCTAssertEqual(Bundle(path: path)?.localizedString(forKey: key, value: nil, table: table), text)
    }
  }
}
