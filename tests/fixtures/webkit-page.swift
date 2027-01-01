// A page in the engine of Safari and of the iPhone app, where nobody sees it and without anything kept on disk: webkit-page <address> <width> <height>
// Each line on stdin is the body of an async JavaScript function in JSON; its result comes back as a line of JSON.
import AppKit
import WebKit

@MainActor func serve(_ view: WKWebView) async throws {
  for try await line in FileHandle.standardInput.bytes.lines {
    let script = try JSONDecoder().decode(String.self, from: Data(line.utf8))
    let answer: [String: Any]
    do { answer = ["value": try await view.callAsyncJavaScript(script, contentWorld: .page) ?? NSNull()] } catch { answer = ["error": "\(error)"] }
    print(String(decoding: try JSONSerialization.data(withJSONObject: answer), as: UTF8.self))
    fflush(stdout)
  }
  exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let size = CommandLine.arguments[2...3].map { Int($0)! }
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: size[0], height: size[1]), configuration: configuration)
// Its window lies outside of every screen. Without one, or when WebKit notices that it is covered, the page counts as hidden: no frames are drawn
// and observers are told nothing
view.setValue(false, forKey: "windowOcclusionDetectionEnabled")
let window = NSWindow(contentRect: NSRect(x: -20_000, y: -20_000, width: size[0], height: size[1]), styleMask: .borderless, backing: .buffered, defer: false)
window.contentView = view
window.orderBack(nil)
view.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
Task { try await serve(view) }
app.run()
