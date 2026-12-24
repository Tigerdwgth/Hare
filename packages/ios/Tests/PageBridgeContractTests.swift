import HareTicketStore
import UIKit
import XCTest
@testable import Hare

/// The app against the shared examples in packages/mobile-contract/bridge-v1.json.
@MainActor
final class PageBridgeContractTests: XCTestCase {
  /// Sharing into Hare and notifications do not exist on iOS yet. These get `unsupported`.
  private let unsupported: Set<String> = ["notifications.open", "share.read", "share.done"]

  private let vault = TicketVault(service: "test-\(UUID().uuidString)")
  private let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private lazy var model = AppModel(servers: ServerStore(file: directory.appending(path: "servers.json")), tickets: vault)
  private lazy var page = ServerPage(server: Server(at: origin), origin: origin, session: nil, model: model)
  private lazy var bridge = PageBridge(page: page)
  private let origin = ServerOrigin(address: "https://hare.example.com")!

  override func tearDown() async throws {
    try vault.forgetAll(except: [])
    try? FileManager.default.removeItem(at: directory)
  }

  func testAnswersEveryPageMessageByTheContract() async throws {
    UIPasteboard.general.string = "text of this app"   // iOS asks before an app reads the text of another one
    let contract = try object(Data(contentsOf: XCTUnwrap(Bundle(for: Self.self).url(forResource: "bridge-v1", withExtension: "json"))))
    XCTAssertEqual(contract["name"] as? String, PageBridge.name)
    XCTAssertEqual(contract["version"] as? Int, PageBridge.version)
    let messages = try XCTUnwrap(contract["pageToApp"] as? [String: [String: Any]])
    XCTAssertEqual(Set(PageBridge.Message.allCases.map(\.rawValue)), Set(messages.keys).subtracting(unsupported))
    for (type, message) in messages {
      let example = try XCTUnwrap(message["example"] as? [String: [String: Any]])
      let request = try XCTUnwrap(example["request"])
      let reply = try await answer(request)
      XCTAssertEqual(reply["v"] as? Int, 1, type)
      XCTAssertEqual(reply["id"] as? String, request["id"] as? String, type)
      if unsupported.contains(type) {
        XCTAssertEqual(reply["ok"] as? Bool, false, type)
        XCTAssertEqual(reply["error"] as? [String: String], ["code": "unsupported"], type)
      } else {
        XCTAssertEqual(reply["ok"] as? Bool, true, "\(type): \(reply)")
        let expected = try XCTUnwrap(example["reply"])
        if let fields = expected["result"] as? [String: Any] {
          XCTAssertEqual((reply["result"] as? [String: Any]).map { Set($0.keys) }, Set(fields.keys), type)
        } else {
          XCTAssertTrue(reply["result"] is NSNull, type)
        }
      }
    }
    let failure = try XCTUnwrap(contract["failure"] as? [String: [String: Any]])
    let unknown = try await answer(XCTUnwrap(failure["request"]))
    XCTAssertEqual(unknown as NSDictionary, try XCTUnwrap(failure["reply"]) as NSDictionary)
  }

  func testHelloDescribesThisAppAndCarriesTheTicket() async throws {
    let first = try await ask("hello", ["api": 1, "capabilities": [String]()])
    XCTAssertEqual(first["api"] as? Int, 1)
    XCTAssertEqual(first["platform"] as? String, "ios")
    XCTAssertEqual(first["appVersion"] as? String, Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
    XCTAssertEqual(Set(try XCTUnwrap(first["capabilities"] as? [String])), [
      "ticket.set", "ticket.clear", "server.info", "appearance", "clipboard.write", "clipboard.read", "back.state", "session.visible", "servers.open",
    ])
    XCTAssertTrue(first["ticket"] is NSNull)
    XCTAssertEqual(model.servers.book.servers, [page.server], "a server that says hello is saved")

    _ = try await answer(request("ticket.set", ["token": "one", "username": "alice"]))
    let second = try await ask("hello", ["api": 1, "capabilities": [String]()])
    XCTAssertEqual(second["ticket"] as? [String: String], ["token": "one", "username": "alice"])
  }

  func testMessagesAreDoneInTheOrderTheyCome() throws {
    var replies: [String] = []
    for (type, payload) in [
      ("ticket.set", ["token": "one", "username": "alice"]), ("ticket.set", ["token": "two", "username": "alice"]),
      ("ticket.clear", ["token": "one"]), ("ticket.clear", ["token": "two"]), ("ticket.set", ["token": "three", "username": "alice"]),
    ] {
      try bridge.answer(text(request(type, payload))) { replies.append($0 ?? "none") }
    }
    XCTAssertEqual(replies.count, 5, "each is done before the next is taken")
    XCTAssertEqual(try vault.read(page.server.id)?.token, "three")
    XCTAssertTrue(page.isSignedIn)
  }

  /// A server can claim to be any other one. Only a sign-in of that user at this address makes them one.
  func testRecordsMergeOnlyAroundASignIn() async throws {
    let other = Server(at: ServerOrigin(address: "http://100.64.0.10:3000")!)
    try model.servers.change {
      $0.opened(other, at: other.current)
      $0.identified(other.id, as: ServerInfo(serverId: "cluster", username: "alice", features: [], entries: []))
    }
    try vault.save(AuthSession(token: "other", username: "alice"), for: other.id)
    _ = try await ask("hello", ["api": 1, "capabilities": [String]()])
    let info = request("server.info", ["serverId": "cluster", "username": "alice", "features": [String](), "entries": [String]()])
    _ = try await answer(info)
    XCTAssertEqual(model.servers.book.servers.count, 2)
    XCTAssertEqual(try vault.read(other.id)?.token, "other")

    _ = try await answer(request("ticket.set", ["token": "mine", "username": "alice"]))
    _ = try await answer(info)
    XCTAssertEqual(model.servers.book.servers.map(\.id), [page.server.id])
    XCTAssertEqual(model.servers.book.servers.first?.origins, [origin, other.current])
    XCTAssertNil(try vault.read(other.id), "no ticket without its record")
    XCTAssertEqual(try vault.read(page.server.id)?.token, "mine")
  }

  func testPayloadsThatAreNotRightAreInvalid() async throws {
    for (type, payload) in [
      ("ticket.set", ["token": "one"]), ("ticket.clear", [:]), ("appearance", ["theme": "blue", "language": "en", "background": "#101010"]),
      ("appearance", ["theme": "dark", "language": "en", "background": "red"]), ("back.state", ["depth": "one"]), ("session.visible", ["machineId": "workbox"]),
    ] as [(String, [String: Any])] {
      let reply = try await answer(request(type, payload))
      XCTAssertEqual(reply["error"] as? [String: String], ["code": "invalid"], type)
    }
  }

  func testTextThatIsNotARequestGetsNoAnswer() async {
    for text in ["", "hello", "[]", #"{"v":2,"id":"1","type":"hello"}"#, #"{"v":1,"type":"hello"}"#] {
      let reply = await withCheckedContinuation { waiting in bridge.answer(text) { waiting.resume(returning: $0) } }
      XCTAssertNil(reply, text)
    }
  }

  private func request(_ type: String, _ payload: [String: Any]) -> [String: Any] { ["v": 1, "id": "a", "type": type, "payload": payload] }

  private func ask(_ type: String, _ payload: [String: Any]) async throws -> [String: Any] {
    let reply = try await answer(request(type, payload))
    return try XCTUnwrap(reply["result"] as? [String: Any])
  }

  private func text(_ request: [String: Any]) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
  }

  private func answer(_ request: [String: Any]) async throws -> [String: Any] {
    let text = try text(request)
    let reply = await withCheckedContinuation { waiting in bridge.answer(text) { waiting.resume(returning: $0) } }
    return try object(Data(XCTUnwrap(reply).utf8))
  }

  private func object(_ data: Data) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }
}
