import Foundation
import XCTest
@testable import HareMenuCore

final class BrowserTabScriptTests: XCTestCase {
  func testFragmentUsesSameEncodingAsDeepLinkQuery() throws {
    let cfg = MenuBarConfig.defaults
    let url = try cfg.openSessionURL(machineId: "gpu.ts.net", sessionId: "a+b 论文")
    let fragment = cfg.openSessionFragment(machineId: "gpu.ts.net", sessionId: "a+b 论文")
    XCTAssertEqual(fragment, "open=gpu.ts.net%3A%3Aa%2Bb%20%E8%AE%BA%E6%96%87")
    XCTAssertEqual(url.query, fragment)   // 前端 parseOpenParam 对两处用同一套解码
  }

  func testDashboardTabPrefixIsOriginWithTrailingSlash() throws {
    var cfg = MenuBarConfig.defaults
    XCTAssertEqual(try cfg.dashboardTabPrefix(), "http://127.0.0.1:3000/")
    cfg.serverURL = "https://dash.example.test/m?x=1"
    XCTAssertEqual(try cfg.dashboardTabPrefix(), "https://dash.example.test/")
    cfg.serverURL = "not a url"
    XCTAssertThrowsError(try cfg.dashboardTabPrefix())
  }

  func testDefaultBrowserIsSearchedFirst() {
    XCTAssertEqual(SupportedBrowser.searchOrder(defaultBundleId: "com.apple.safari"), [.safari, .chrome])
    XCTAssertEqual(SupportedBrowser.searchOrder(defaultBundleId: "com.google.Chrome"), [.chrome, .safari])
    XCTAssertEqual(SupportedBrowser.searchOrder(defaultBundleId: "org.mozilla.firefox"), [.chrome, .safari])
    XCTAssertEqual(SupportedBrowser.searchOrder(defaultBundleId: nil), [.chrome, .safari])
  }

  func testLiteralEscapesQuotesAndBackslashes() {
    XCTAssertEqual(BrowserTabScript.literal(#"a"b\c"#), #""a\"b\\c""#)
  }

  func testScriptCarriesPrefixAndFragmentAsLiterals() {
    let s = BrowserTabScript.source(for: .chrome, prefix: "http://h:3000/", fragment: "open=m%3A%3As")
    XCTAssertTrue(s.contains(#"if u starts with "http://h:3000/" then"#))
    XCTAssertTrue(s.contains(##"set URL of t to base & "#" & "open=m%3A%3As""##))
    XCTAssertTrue(s.contains("set active tab index of w to i"))
    let safari = BrowserTabScript.source(for: .safari, prefix: "http://h:3000/", fragment: nil)
    XCTAssertTrue(safari.contains(#"if "" is not "" then"#))   // 只切过去时不改地址
    XCTAssertTrue(safari.contains("set current tab of w to t"))
  }

  /// 旧页面没接住 hash：只认挂着这个 fragment 的 Dashboard 标签页，去掉 hash、改成查询参数重新载入
  func testReloadScriptOnlyTouchesTabStillCarryingFragment() {
    let s = BrowserTabScript.reloadIfUnhandledSource(for: .chrome, prefix: "http://h:3000/", fragment: "open=m%3A%3As")
    XCTAssertTrue(s.contains(##"if u starts with "http://h:3000/" and u ends with "#open=m%3A%3As" then"##))
    XCTAssertTrue(s.contains(#"set URL of t to base & "?" & "open=m%3A%3As""#))
    XCTAssertTrue(s.contains(#"set URL of t to base & "&" & "open=m%3A%3As""#))
    XCTAssertFalse(s.contains("missing value"))
    let safari = BrowserTabScript.reloadIfUnhandledSource(for: .safari, prefix: "http://h:3000/", fragment: "open=x")
    XCTAssertTrue(safari.contains("if u is missing value then set u to \"\""))
  }

  /// 用系统的 AppleScript 编译器真编译一遍（要读浏览器的脚本词典，浏览器没装就跳过）。只编译不运行，不需要自动化权限。
  func testScriptsCompileAgainstInstalledBrowsers() throws {
    var compiled = 0
    for browser in SupportedBrowser.allCases {
      let path = browser == .chrome ? "/Applications/Google Chrome.app" : "/Applications/Safari.app"
      guard FileManager.default.fileExists(atPath: path) else { continue }
      let sources = [nil, "open=m%3A%3As"].map { BrowserTabScript.source(for: browser, prefix: "http://h/", fragment: $0) }
        + [BrowserTabScript.reloadIfUnhandledSource(for: browser, prefix: "http://h/", fragment: "open=m%3A%3As")]
      for source in sources {
        let script = try XCTUnwrap(NSAppleScript(source: source))
        var error: NSDictionary?
        XCTAssertTrue(script.compileAndReturnError(&error), "\(browser): \(String(describing: error))")
        compiled += 1
      }
    }
    if compiled == 0 { throw XCTSkip("本机没装 Chrome / Safari") }
  }
}
