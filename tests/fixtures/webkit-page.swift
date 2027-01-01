// A page in the engine of Safari and of the iPhone app, where nobody sees it and without anything kept on disk: webkit-page <address> <width> <height>
// Each line on stdin is the body of an async JavaScript function in JSON; its result comes back as a line of JSON. Or it is a mouse, at a point of the page.
import AppKit
import WebKit

struct Mouse: Decodable { let mouse: String, x: Double, y: Double, clicks: Int }

/// The buttons that are down. WebKit asks the system for them, which knows nothing of our events
nonisolated(unsafe) var pressed = 0
let answer: @convention(block) (AnyClass) -> Int = { _ in pressed }
method_setImplementation(class_getClassMethod(NSEvent.self, #selector(getter: NSEvent.pressedMouseButtons))!, imp_implementationWithBlock(answer))

final class Page: WKWebView {
  // Where the page leaves the right button alone, the menu of the system would come up on the desk of whoever runs the test, and wait there
  override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) { menu.removeAllItems() }

  func send(_ at: Mouse) {
    let kinds: [String: (NSEvent.EventType, (NSEvent) -> Void)] = [
      "move": (.mouseMoved, mouseMoved), "down": (.leftMouseDown, mouseDown), "drag": (.leftMouseDragged, mouseDragged), "up": (.leftMouseUp, mouseUp),
      "right down": (.rightMouseDown, rightMouseDown), "right up": (.rightMouseUp, rightMouseUp),
    ]
    let (type, deliver) = kinds[at.mouse]!
    pressed = ["down": 1, "drag": 1, "right down": 2][at.mouse] ?? 0
    deliver(NSEvent.mouseEvent(with: type, location: NSPoint(x: at.x, y: bounds.height - at.y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: window!.windowNumber, context: nil, eventNumber: 0, clickCount: at.clicks, pressure: 1)!)
  }
}

@MainActor func serve(_ view: Page) async throws {
  for try await line in FileHandle.standardInput.bytes.lines {
    let answer: [String: Any]
    if let mouse = try? JSONDecoder().decode(Mouse.self, from: Data(line.utf8)) {
      view.send(mouse)
      answer = [:]
    } else {
      let script = try JSONDecoder().decode(String.self, from: Data(line.utf8))
      do { answer = ["value": try await view.callAsyncJavaScript(script, contentWorld: .page) ?? NSNull()] } catch { answer = ["error": "\(error)"] }
    }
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
let view = Page(frame: NSRect(x: 0, y: 0, width: size[0], height: size[1]), configuration: configuration)
// Its window lies outside of every screen. Without one, or when WebKit notices that it is covered, the page counts as hidden: no frames are drawn
// and observers are told nothing
view.setValue(false, forKey: "windowOcclusionDetectionEnabled")
let window = NSWindow(contentRect: NSRect(x: -20_000, y: -20_000, width: size[0], height: size[1]), styleMask: .borderless, backing: .buffered, defer: false)
window.contentView = view
window.orderBack(nil)
view.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
Task { try await serve(view) }
app.run()
