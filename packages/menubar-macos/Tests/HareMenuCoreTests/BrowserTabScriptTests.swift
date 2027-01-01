import Foundation
import XCTest
@testable import HareMenuCore

final class BrowserTabScriptTests: XCTestCase {
  private let workbox = "https://workbox.example.ts.net:3443"
  private let tailnet = "http://100.64.0.10:3000"

  func testFragmentUsesSameEncodingAsDeepLinkQuery() throws {
    let cfg = MenuBarConfig.defaults
    let url = try cfg.openSessionURL(machineId: "gpu.ts.net", sessionId: "a+b 论文")
    let fragment = cfg.openSessionFragment(machineId: "gpu.ts.net", sessionId: "a+b 论文")
    XCTAssertEqual(fragment, "open=gpu.ts.net%3A%3Aa%2Bb%20%E8%AE%BA%E6%96%87")
    XCTAssertEqual(url.query, fragment)   // 前端 parseOpenParam 对两处用同一套解码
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

  /// 脚本里认地址的那一段，用系统的 AppleScript 真跑（不碰浏览器）
  @MainActor
  func testAddressMatchesWholeOriginOnly() throws {
    func match(_ address: String) throws -> Int32 {
      let source = """
      \(BrowserTabScript.matcher)
      return hareOrigin(\(address), {\(BrowserTabScript.literal(workbox)), \(BrowserTabScript.literal(tailnet))})
      """
      var error: NSDictionary?
      let result = try XCTUnwrap(NSAppleScript(source: source)).executeAndReturnError(&error)
      XCTAssertNil(error)
      return result.int32Value
    }
    for page in ["/", "/m", "/m/", "/?open=a%3A%3Ab", "/#open=a%3A%3Ab", "/m#open=a%3A%3Ab"] {
      XCTAssertEqual(try match("\"\(workbox)\(page)\""), 1, page)
      XCTAssertEqual(try match("\"\(tailnet)\(page)\""), 2, page)
    }
    for other in ["\"https://workbox.example.ts.net:3443.evil.example/\"", "\"https://workbox.example.ts.net:34430/\"",
                  "\"https://workbox.example.ts.net/\"", "\"http://workbox.example.ts.net:3443/\"", "\"\(tailnet)0/\"",
                  "\"https://example.com/?next=\(workbox)/\"", "\"\(workbox)/preview/abc123/report.html\"",
                  "\"chrome://newtab/\"", "\"\"", "missing value"] {
      XCTAssertEqual(try match(other), 0, other)
    }
  }

  func testParsesFoundTabsAndDropsMalformedLines() {
    let tabs = HareTab.parse("1 0 71 902 2\n1 1 71 903 1\n2 1 88 17 1\n3 1 90 1 9\nnonsense\n", browser: .chrome, origins: [workbox, tailnet])
    XCTAssertEqual(tabs, [
      HareTab(browser: .chrome, place: .background, windowId: "71", tabId: "902", origin: tailnet),
      HareTab(browser: .chrome, place: .front, windowId: "71", tabId: "903", origin: workbox),
      HareTab(browser: .chrome, place: .active, windowId: "88", tabId: "17", origin: workbox),
    ])
    XCTAssertEqual(HareTab.parse("", browser: .safari, origins: [workbox]), [])
    let partly = "! -1728\n2 1 88 17 1\n! -1719\n"
    XCTAssertEqual(HareTab.parse(partly, browser: .chrome, origins: [workbox]).map(\.tabId), ["17"])
    XCTAssertEqual(HareTab.unreadable(partly), ["-1728", "-1719"])
  }

  /// 切标签页的脚本：窗口按 id 指，改地址排在最后（前面失败时标签页没动过）
  func testFocusAddressesByIdAndRetargetsLast() throws {
    let chrome = BrowserTabScript.focus(HareTab(browser: .chrome, place: .active, windowId: "71", tabId: "902", origin: workbox), fragment: "open=m%3A%3As")
    XCTAssertFalse(chrome.contains("in windows"))
    let steps = ["if p is 0 then return \"gone\"", "set minimized of window id \"71\" to false", "set active tab index of window id \"71\" to p",
                 "set index of window id \"71\" to 1", ##"set URL of active tab of window id "71" to base & "#open=m%3A%3As""##]
    let places = try steps.map { try XCTUnwrap(chrome.range(of: $0), $0).lowerBound }
    XCTAssertEqual(places, places.sorted())
    let safari = BrowserTabScript.focus(HareTab(browser: .safari, place: .active, windowId: "88", tabId: "3", origin: workbox), fragment: nil)
    XCTAssertTrue(safari.contains("set current tab of window id 88 to tab p of window id 88"))
    XCTAssertFalse(safari.contains("set URL"), "只切过去时不改地址")
  }

  /// 用系统的 AppleScript 编译器真编译一遍（要读浏览器的脚本词典，浏览器没装就跳过）。只编译不运行，不需要自动化权限。
  func testScriptsCompileAgainstInstalledBrowsers() async throws {
    var compiled = 0
    for browser in SupportedBrowser.allCases {
      let path = browser == .chrome ? "/Applications/Google Chrome.app" : "/Applications/Safari.app"
      guard FileManager.default.fileExists(atPath: path) else { continue }
      let tab = HareTab(browser: browser, place: .front, windowId: "71", tabId: "2", origin: workbox)
      for source in [
        BrowserTabScript.find(in: browser, origins: [workbox, tailnet]),
        BrowserTabScript.focus(tab, fragment: nil),
        BrowserTabScript.focus(tab, fragment: "open=m%3A%3As"),
        BrowserTabScript.reloadIfUnhandled(tab, fragment: "open=m%3A%3As"),
      ] {
        if case .failure(let failure) = await AppleScriptRunner.compile(source) { XCTFail("\(browser): \(failure.code)\n\(source)") }
        compiled += 1
      }
    }
    if compiled == 0 { throw XCTSkip("本机没装 Chrome / Safari") }
  }

  /// 脚本真跑（不碰浏览器）：等它的时候主线程不停，先点的先跑完，出错报错误码
  @MainActor
  func testRunnerLeavesTheMainThreadFreeAndKeepsOrder() async {
    var done: [String] = []
    let slow = Task { if case .success(let reply?) = await AppleScriptRunner.run("delay 0.5\nreturn \"slow\"") { done.append(reply) } }
    await Task.yield()
    let quick = Task { if case .success(let reply?) = await AppleScriptRunner.run("return \"quick\"") { done.append(reply) } }
    var ticks = 0
    while done.isEmpty {
      ticks += 1
      try? await Task.sleep(for: .milliseconds(20))
    }
    // 主线程被占住时一圈都转不了；没占住时转几圈看机器快慢，慢的构建机上 0.5 秒只有 5 圈
    XCTAssertGreaterThan(ticks, 2)
    await slow.value
    await quick.value
    XCTAssertEqual(done, ["slow", "quick"])
    let failed = await AppleScriptRunner.run("error \"x\" number -1712")
    XCTAssertEqual(failed, .failure(AppleScriptRunner.Failure(code: -1712)))
  }
}
