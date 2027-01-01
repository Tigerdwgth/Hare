// A page in the engine of Safari and of the iPhone app, without a window and without anything kept on disk: webkit-page <address> <width> <height>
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
app.setActivationPolicy(.prohibited)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let size = CommandLine.arguments[2...3].map { Int($0)! }
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: size[0], height: size[1]), configuration: configuration)
view.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
Task { try await serve(view) }
app.run()
