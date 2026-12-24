import XCTest

final class LocalizationTests: XCTestCase {
  func testInterfaceIsInEnglishAndChinese() throws {
    try assertText("add.title", ["en": "Add a server", "zh-Hans": "添加服务器"])
    let keys = try ["en", "zh-Hans"].map { language in
      let path = try XCTUnwrap(Bundle.main.path(forResource: "Localizable", ofType: "strings", inDirectory: nil, forLocalization: language), language)
      return try XCTUnwrap(NSDictionary(contentsOfFile: path)?.allKeys as? [String], language).sorted()
    }
    XCTAssertEqual(keys[0], keys[1])
  }

  /// iOS refuses the camera and the photo library to an app that does not say what they are for, and may end the app.
  func testPermissionPurposesAreInEnglishAndChinese() throws {
    let purposes = [
      "NSCameraUsageDescription": ["en": "Scan the QR code of your server, or take a photo to send to a session.", "zh-Hans": "扫服务器的二维码，或拍照发到会话里。"],
      "NSPhotoLibraryAddUsageDescription": ["en": "Save an image you pressed and held on the page.", "zh-Hans": "把你在页面里长按的图片存进相册。"],
    ]
    for (key, texts) in purposes {
      XCTAssertNotNil(Bundle.main.infoDictionary?[key], key)
      try assertText(key, table: "InfoPlist", texts)
    }
  }

  private func assertText(_ key: String, table: String? = nil, _ expected: [String: String]) throws {
    for (language, text) in expected {
      let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"), language)
      XCTAssertEqual(Bundle(path: path)?.localizedString(forKey: key, value: nil, table: table), text)
    }
  }
}
